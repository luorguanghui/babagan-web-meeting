package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/bits"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/coder/websocket"
	"github.com/quic-go/quic-go"
	wt "github.com/quic-go/webtransport-go"
	"golang.org/x/sys/windows"
)

type route struct {
	Index  uint32
	Source netip.Addr
	Target netip.Addr
}

type desktopRequest struct {
	Token  string
	Routes []route
}

func (r route) valid() bool {
	return r.Index > 0 && r.Source.IsGlobalUnicast() && r.Target.IsGlobalUnicast() &&
		r.Source.Is4() == r.Target.Is4() && !r.Target.IsPrivate() &&
		!r.Source.Is4In6() && !r.Target.Is4In6() &&
		!netip.MustParsePrefix("198.18.0.0/15").Contains(r.Target) &&
		!netip.MustParsePrefix("100.64.0.0/10").Contains(r.Target)
}

// The shell supplies only verified physical adapters and per-interface DNS
// answers. Bind both the address and Winsock interface, just as for P2P.
func (r route) dial(ctx context.Context, cfg *tls.Config, opt *quic.Config) (*quic.Conn, error) {
	if !r.valid() {
		return nil, invalid
	}
	network, level, index := "udp6", windows.IPPROTO_IPV6, r.Index
	if r.Source.Is4() {
		network, level, index = "udp4", windows.IPPROTO_IP, bits.ReverseBytes32(index)
	}
	listen := net.ListenConfig{Control: func(_, _ string, raw syscall.RawConn) error {
		var bindErr error
		if err := raw.Control(func(fd uintptr) {
			const unicastInterface = 31
			bindErr = windows.SetsockoptInt(windows.Handle(fd), level, unicastInterface, int(index))
		}); err != nil {
			return err
		}
		return bindErr
	}}
	socket, err := listen.ListenPacket(ctx, network, netip.AddrPortFrom(r.Source, 0).String())
	if err != nil {
		return nil, err
	}
	peer := net.UDPAddrFromAddrPort(netip.AddrPortFrom(r.Target, 443))
	conn, err := quic.Dial(ctx, socket, peer, cfg, opt)
	if err != nil {
		socket.Close()
		return nil, err
	}
	context.AfterFunc(conn.Context(), func() { socket.Close() })
	return conn, nil
}

// Race TLS handshakes, never CONNECTs. Only the verified winner receives a
// credential. Changing a VPN cannot retire a healthy physical socket.
func (r desktopRequest) dial(ctx context.Context, _ string, cfg *tls.Config, opt *quic.Config) (*quic.Conn, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	results := make(chan *quic.Conn)
	for _, path := range r.Routes {
		go func() {
			conn, _ := path.dial(ctx, cfg.Clone(), opt.Clone())
			select {
			case results <- conn:
			case <-ctx.Done():
				if conn != nil {
					conn.CloseWithError(0, "")
				}
			}
		}()
	}
	for range r.Routes {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case conn := <-results:
			if conn != nil {
				return conn, nil
			}
		}
	}
	return nil, invalid
}

type localSocket struct {
	ctx    context.Context
	socket *websocket.Conn
}

func (s localSocket) ReadMessage() ([]byte, error) {
	typ, data, err := s.socket.Read(s.ctx)
	if err != nil {
		return nil, err
	}
	if typ != websocket.MessageBinary {
		return nil, invalid
	}
	return data, nil
}
func (s localSocket) WriteMessage(data []byte) error {
	return s.socket.Write(s.ctx, websocket.MessageBinary, data)
}
func (s localSocket) Close() error { return s.socket.CloseNow() }

func allowed(r *http.Request, addr, key string) bool {
	if r.Host != addr || r.URL.RequestURI() != "/moq" || r.Header.Get("Origin") != origin {
		return false
	}
	protocols := strings.Split(r.Header.Get("Sec-WebSocket-Protocol"), ",")
	return len(protocols) == 2 && strings.TrimSpace(protocols[0]) == subprotocol && strings.TrimSpace(protocols[1]) == "auth."+key
}

func run(input io.Reader, output io.Writer) error {
	reader := bufio.NewReaderSize(input, 8192)
	line, err := reader.ReadSlice('\n')
	var req desktopRequest
	if err != nil || json.Unmarshal(line, &req) != nil || !validToken(req.Token) ||
		len(req.Routes) == 0 || len(req.Routes) > 12 {
		return invalid
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _, _ = io.Copy(io.Discard, reader); cancel() }()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer listener.Close()
	var secret [32]byte
	rand.Read(secret[:])
	key := base64.RawURLEncoding.EncodeToString(secret[:])
	addr := listener.Addr().String()
	var claimed atomic.Bool
	srv := &http.Server{ReadHeaderTimeout: 3 * time.Second, MaxHeaderBytes: 8192}
	defer srv.Close()
	timeout := time.AfterFunc(7*time.Second, cancel)
	defer timeout.Stop()
	srv.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !allowed(r, addr, key) || !claimed.CompareAndSwap(false, true) {
			http.NotFound(w, r)
			return
		}
		defer cancel()
		socket, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			OriginPatterns: []string{origin}, Subprotocols: []string{subprotocol},
		})
		if err != nil {
			return
		}
		timeout.Stop()
		listener.Close()
		socket.SetReadLimit(maxRecord)
		_ = serve(ctx, localSocket{ctx, socket}, func(timeout context.Context) (*wt.Session, error) {
			return connect(timeout, req.Token, &wt.Transport{TLSClientConfig: &tls.Config{ServerName: relayHost}, DialAddr: req.dial})
		})
	})
	if err := json.NewEncoder(output).Encode(map[string]string{"address": addr, "credential": key}); err != nil {
		return err
	}
	go func() {
		_ = srv.Serve(listener)
		if !claimed.Load() {
			cancel()
		}
	}()
	<-ctx.Done()
	return nil
}
