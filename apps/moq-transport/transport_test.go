package main

import (
	"bytes"
	"context"
	"errors"
	"github.com/quic-go/quic-go"
	wt "github.com/quic-go/webtransport-go"
	"io"
	"strings"
	"testing"
	"time"
)

func TestGrantValidation(t *testing.T) {
	for _, s := range []string{"", "https://example.org", "../../foo", "a?b", "a\r\n", " .", strings.Repeat("a", 4001)} {
		if validToken(s) {
			t.Fatal("accepted a non-token")
		}
	}
	if !validToken("a._-03") || !validToken(strings.Repeat("A", 4000)) {
		t.Fatal("rejected a valid token")
	}
	if !errors.Is(api(strings.NewReader("https://example.org/\n"), io.Discard), invalid) {
		t.Fatal("address accepted")
	}
}
func TestBridgeRecords(t *testing.T) {
	var b bytes.Buffer
	r := records{in: &b, out: &b}
	payloads := [][]byte{[]byte("first"), bytes.Repeat([]byte{7}, maxRecord)}
	for _, data := range payloads {
		if err := r.WriteMessage(data); err != nil {
			t.Fatal(err)
		}
	}
	for _, want := range payloads {
		got, err := r.ReadMessage()
		if err != nil || !bytes.Equal(got, want) {
			t.Fatal("record boundary lost")
		}
	}
	for _, p := range [][]byte{nil, make([]byte, maxRecord+1)} {
		if !errors.Is(r.WriteMessage(p), invalid) {
			t.Fatal("invalid size")
		}
	}
	for _, bad := range [][]byte{{0, 0}, {255, 255}, {0, 3, 1}, {1}} {
		if _, err := (records{in: bytes.NewReader(bad)}).ReadMessage(); err == nil {
			t.Fatal("truncated or oversized record accepted")
		}
	}
}

type rx struct {
	io.Reader
	canceled chan uint32
}

func (r rx) CancelRead(code uint32) {
	select {
	case r.canceled <- code:
	default:
	}
	if closer, ok := r.Reader.(io.Closer); ok {
		_ = closer.Close()
	}
}

type tx struct {
	bytes.Buffer
	ctx    context.Context
	closed bool
	code   uint64
}

func (w *tx) Context() context.Context { return w.ctx }
func (w *tx) CancelWrite(code uint64)  { w.code = code }
func (w *tx) Close() error             { w.closed = true; return nil }

func TestBridgeStreamsAndResets(t *testing.T) {
	data := strings.Repeat("test", 32768)
	dst := &tx{ctx: context.Background()}
	pump(rx{strings.NewReader(data), make(chan uint32, 1)}, dst)
	if dst.String() != data || !dst.closed {
		t.Fatal("copy or FIN missing")
	}
	if resetCode(&wt.StreamError{ErrorCode: 27}) != 27 || resetCode(&quic.StreamError{ErrorCode: 18}) != 18 ||
		resetCode(&quic.StreamError{ErrorCode: 1 << 40}) != 0 {
		t.Fatal("stream reset code translation")
	}
	ctx, cancel := context.WithCancelCause(context.Background())
	r, w := io.Pipe()
	defer w.Close()
	src := rx{r, make(chan uint32, 2)}
	exited := make(chan struct{})
	go func() { defer close(exited); pump(src, &tx{ctx: ctx}) }()
	cancel(&quic.StreamError{ErrorCode: 32})
	select {
	case <-exited:
	case <-time.After(time.Second):
		t.Fatal("unsubscribed stream is still blocked")
	}
	if <-src.canceled != 32 {
		t.Fatal("lost STOP_SENDING code")
	}
}
