// Windows WebView2 has no API for selecting a NIC for a LiveKit peer.
// Only that peer gets an ephemeral loopback TURN/TCP endpoint. The media
// remains DTLS/SRTP between WebRTC and LiveKit. All external traffic is UDP
// on the physical address selected for the trusted RTC origin by the shell.
package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"github.com/pion/turn/v4"
	"io"
	"net"
	"net/netip"
	"os"
	"sync"
)

type rtcRoute struct {
	Source physicalSource `json:"source"`
	Peer   netip.Addr     `json:"peer"`
}
type rtcConfig struct {
	Address    string `json:"address"`
	Username   string `json:"username"`
	Credential string `json:"credential"`
}

func (r rtcRoute) Validate() error {
	if !r.Source.IP.Is4() || r.Source.Index == 0 || !r.Peer.Is4() {
		return errors.New("missing physical route")
	}
	return nil
}

func (r rtcRoute) allows(a net.Addr) bool {
	addr, ok := a.(*net.UDPAddr)
	return ok && addr.AddrPort().Addr().Unmap() == r.Peer && addr.Port >= 50000 && addr.Port <= 60000
}

// Restrict both directions to the configured LiveKit media range,
// including packets sent over a previously authenticated TURN channel.
type rtcSocket struct {
	net.PacketConn
	route rtcRoute
}

func (s *rtcSocket) WriteTo(b []byte, a net.Addr) (int, error) {
	if !s.route.allows(a) {
		return 0, errors.New("not a meeting peer")
	}
	return s.PacketConn.WriteTo(b, a)
}
func (s *rtcSocket) ReadFrom(b []byte) (int, net.Addr, error) {
	for {
		n, a, err := s.PacketConn.ReadFrom(b)
		if err != nil || s.route.allows(a) {
			return n, a, err
		}
	}
}
func (r rtcRoute) AllocatePacketConn(network string, requestedPort int) (net.PacketConn, net.Addr, error) {
	if r.Validate() != nil || network != "udp4" || requestedPort != 0 {
		return nil, nil, errors.New("invalid meeting allocation")
	}
	conn, err := listenPhysicalUDP(context.Background(), r.Source.IP, r.Source.Index)
	if err != nil {
		return nil, nil, err
	}
	return &rtcSocket{conn, r}, conn.LocalAddr(), nil
}
func (r rtcRoute) AllocateConn(string, int) (net.Conn, net.Addr, error) {
	return nil, nil, errors.New("only UDP media is supported")
}

func serveMeeting(r rtcRoute) (rtcConfig, func(), error) {
	var cfg rtcConfig
	if err := r.Validate(); err != nil {
		return cfg, nil, err
	}
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return cfg, nil, err
	}
	var secret [32]byte
	if _, err = rand.Read(secret[:]); err != nil {
		l.Close()
		return cfg, nil, err
	}
	cfg = rtcConfig{l.Addr().String(), "meeting", base64.RawURLEncoding.EncodeToString(secret[:])}
	const realm = "babagan-meeting"
	srv, err := turn.NewServer(turn.ServerConfig{
		Realm: realm,
		AuthHandler: func(u, domain string, src net.Addr) ([]byte, bool) {
			from, ok := src.(*net.TCPAddr)
			if !ok || !from.IP.IsLoopback() || u != cfg.Username || domain != realm {
				return nil, false
			}
			return turn.GenerateAuthKey(u, domain, cfg.Credential), true
		},
		ListenerConfigs: []turn.ListenerConfig{{Listener: l, RelayAddressGenerator: r,
			PermissionHandler: func(_ net.Addr, dest net.IP) bool { return dest.Equal(net.IP(r.Peer.AsSlice())) }}},
	})
	if err != nil {
		l.Close()
		return cfg, nil, err
	}
	return cfg, sync.OnceFunc(func() { _ = srv.Close() }), nil
}

// Separate pipe lifetime from the screen punch worker. Losing a screen,
// toggling a virtual adapter or switching control must not close voice.
func init() {
	if len(os.Args) != 2 || os.Args[1] != "--meeting-rtc" {
		return
	}
	var route rtcRoute
	if json.NewDecoder(io.LimitReader(os.Stdin, 1024)).Decode(&route) != nil ||
		!publicPeerIP(route.Peer) || !route.Source.IP.IsGlobalUnicast() {
		os.Exit(2)
	}
	config, closeServer, err := serveMeeting(route)
	if err != nil {
		os.Exit(3)
	}
	if json.NewEncoder(os.Stdout).Encode(config) == nil {
		_, _ = io.Copy(io.Discard, os.Stdin)
	}
	closeServer()
	os.Exit(0)
}
