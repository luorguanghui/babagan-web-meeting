// This process carries one authorized MoQT session. It never chooses a relay,
// parses media, or grants access. Both ends speak draft-18 over independent
// streams. Only the hop to the client process uses QMux.
package main

import (
	"context"
	"errors"
	"io"
	"math"
	"net/http"
	"regexp"
	"time"

	"github.com/okdaichi/qmux-go/qmux"
	"github.com/quic-go/quic-go"
	wt "github.com/quic-go/webtransport-go"
)

const (
	relayHost   = "draft-18.cloudflare.mediaoverquic.com"
	protocol    = "moqt-18"
	subprotocol = "qmux-02." + protocol
	origin      = "https://meet.babagan.cloud"
	maxRecord   = 16382
	maxStreams  = 48
)

var tokenPattern = regexp.MustCompile("^[A-Za-z0-9_-][A-Za-z0-9_.-]*$")
var invalid = errors.New("invalid MoQ transport input")

func connect(ctx context.Context, token string, dialer *wt.Transport) (*wt.Session, error) {
	if !validToken(token) {
		return nil, invalid
	}
	dialer.ApplicationProtocols = []string{protocol}
	dialer.QUICConfig = &quic.Config{
		EnableDatagrams: true, EnableStreamResetPartialDelivery: true,
		KeepAlivePeriod: 6 * time.Second, MaxIdleTimeout: 25 * time.Second,
		MaxIncomingStreams: maxStreams, MaxIncomingUniStreams: maxStreams,
		MaxStreamReceiveWindow: 2 << 20, MaxConnectionReceiveWindow: 6 << 20,
	}
	// Don't pass the credential through argv, the environment, or diagnostics.
	_, peer, err := dialer.Dial(ctx, "https://"+relayHost+":443/"+token, http.Header{"Origin": []string{origin}})
	if err != nil {
		return nil, err
	}
	if peer.SessionState().ApplicationProtocol != protocol {
		peer.CloseWithError(0, "")
		return nil, invalid
	}
	return peer, nil
}

func serve(parent context.Context, messages qmux.MessageConn, open func(context.Context) (*wt.Session, error)) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	defer messages.Close()
	local, err := qmux.ServerMessages(ctx, messages, &qmux.Config{
		EnableDatagrams: true, MaxIncomingStreams: maxStreams, MaxIncomingUniStreams: maxStreams,
		MaxRecordSize: maxRecord, KeepAlivePeriod: 6 * time.Second, MaxIdleTimeout: 25 * time.Second,
		InitialStreamReceiveWindow: 512 << 10, InitialConnectionReceiveWindow: 2 << 20,
	})
	if err != nil {
		return err
	}
	defer local.Close()
	stop := context.AfterFunc(local.Context(), cancel)
	defer stop()
	deadline, done := context.WithTimeout(ctx, 6*time.Second)
	remote, err := open(deadline)
	done()
	if err != nil {
		return err
	}
	defer remote.CloseWithError(0, "")
	// A closed session cancels both directions, including pending stream opens.
	go bridgeStreams(ctx, cancel, local, remote)
	go bridgeStreams(ctx, cancel, remote, local)
	go bridgeDatagrams(ctx, cancel, local, remote)
	go bridgeDatagrams(ctx, cancel, remote, local)
	select {
	case <-ctx.Done():
	case <-remote.Context().Done():
	}
	return nil
}

type datagrams interface {
	ReceiveDatagram(context.Context) ([]byte, error)
	SendDatagram([]byte) error
}

func bridgeDatagrams(ctx context.Context, cancel context.CancelFunc, from, to datagrams) {
	defer cancel()
	for {
		packet, err := from.ReceiveDatagram(ctx)
		if err != nil {
			return
		}
		// A datagram larger than the other hop's MTU may be dropped.
		if len(packet) <= 1200 {
			_ = to.SendDatagram(packet)
		}
	}
}

type input[T ~uint32 | ~uint64] interface {
	io.Reader
	CancelRead(T)
}
type output[T ~uint32 | ~uint64] interface {
	io.WriteCloser
	CancelWrite(T)
	Context() context.Context
}
type duplex[T ~uint32 | ~uint64] interface {
	input[T]
	output[T]
}
type streams[T ~uint32 | ~uint64, B duplex[T], R input[T], W output[T]] interface {
	AcceptStream(context.Context) (B, error)
	AcceptUniStream(context.Context) (R, error)
	OpenStreamSync(context.Context) (B, error)
	OpenUniStreamSync(context.Context) (W, error)
}

// The two libraries use different stream types and error code widths.
// Opening in accept order preserves the request / control stream ordering.
func bridgeStreams[A, B ~uint32 | ~uint64, AB duplex[A], AR input[A], AW output[A], BB duplex[B], BR input[B], BW output[B]](
	ctx context.Context, cancel context.CancelFunc, from streams[A, AB, AR, AW], to streams[B, BB, BR, BW]) {
	defer cancel()
	go func() {
		defer cancel()
		for {
			in, err := from.AcceptUniStream(ctx)
			if err != nil {
				return
			}
			out, err := to.OpenUniStreamSync(ctx)
			if err != nil {
				return
			}
			go pump(in, out)
		}
	}()
	for {
		in, err := from.AcceptStream(ctx)
		if err != nil {
			return
		}
		out, err := to.OpenStreamSync(ctx)
		if err != nil {
			return
		}
		go pump(in, out)
		go pump(out, in)
	}
}

func resetCode(err error) uint32 {
	var q *quic.StreamError
	if errors.As(err, &q) && q.ErrorCode <= math.MaxUint32 {
		return uint32(q.ErrorCode)
	}
	var w *wt.StreamError
	if errors.As(err, &w) {
		return uint32(w.ErrorCode)
	}
	return 0
}

func pump[A, B ~uint32 | ~uint64](src input[A], dst output[B]) {
	// STOP_SENDING must also release an idle upstream read (e.g. unsubscribe).
	stop := context.AfterFunc(dst.Context(), func() { src.CancelRead(A(resetCode(context.Cause(dst.Context())))) })
	_, err := io.Copy(dst, src)
	stop()
	if err != nil {
		code := resetCode(err)
		src.CancelRead(A(code))
		dst.CancelWrite(B(code))
		return
	}
	_ = dst.Close()
}

func validToken(token string) bool { return len(token) <= 4000 && tokenPattern.MatchString(token) }
