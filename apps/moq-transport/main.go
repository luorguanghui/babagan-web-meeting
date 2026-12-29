package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"io"
	"log"
	"os"

	wt "github.com/quic-go/webtransport-go"
)

func main() {
	// Only the parent is allowed to report failure. Library errors may contain
	// the full CONNECT URL.
	log.SetOutput(io.Discard)
	if len(os.Args) != 1 || run(os.Stdin, os.Stdout) != nil {
		os.Exit(1)
	}
}

// One length-prefixed record per WebSocket message on the API's private pipe.
// Bound the record before allocating, independently of the HTTP server.
type records struct {
	in  io.Reader
	out io.Writer
}

func (r records) ReadMessage() ([]byte, error) {
	var header [2]byte
	if _, err := io.ReadFull(r.in, header[:]); err != nil {
		return nil, err
	}
	size := binary.BigEndian.Uint16(header[:])
	if size == 0 || size > maxRecord {
		return nil, invalid
	}
	b := make([]byte, size)
	_, err := io.ReadFull(r.in, b)
	return b, err
}
func (r records) WriteMessage(b []byte) error {
	if len(b) == 0 || len(b) > maxRecord {
		return invalid
	}
	buf := make([]byte, len(b)+2)
	binary.BigEndian.PutUint16(buf, uint16(len(b)))
	copy(buf[2:], b)
	_, err := r.out.Write(buf)
	return err
}
func (r records) Close() error { return nil }

func api(input io.Reader, output io.Writer) error {
	r := bufio.NewReaderSize(input, 4096)
	head, err := r.ReadSlice('\n')
	if err != nil {
		return invalid
	}
	token := string(head[:len(head)-1])
	if !validToken(token) {
		return invalid
	}
	return serve(context.Background(), records{r, output}, func(ctx context.Context) (*wt.Session, error) {
		return connect(ctx, token, &wt.Transport{})
	})
}
