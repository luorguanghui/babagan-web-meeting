package main

import (
	"net/http/httptest"
	"net/netip"
	"testing"
)

func TestLoopbackAndPhysicalBoundary(t *testing.T) {
	q := httptest.NewRequest("GET", "/moq", nil)
	q.Host = "127.0.0.1:52611"
	q.Header.Set("Origin", origin)
	q.Header.Set("Sec-WebSocket-Protocol", subprotocol+", auth.sample")
	if !allowed(q, q.Host, "sample") {
		t.Fatal("trusted local connection rejected")
	}
	for _, intent := range []string{"origin", "credential", "target", "authority", "protocol"} {
		r := q.Clone(q.Context())
		switch intent {
		case "origin":
			r.Header.Set("Origin", "https://elsewhere.example")
		case "credential":
			r.Header.Set("Sec-WebSocket-Protocol", subprotocol+",auth.invalid")
		case "target":
			r.URL.RawQuery = "url=example.org"
		case "authority":
			r.Host = "example.org"
		case "protocol":
			r.Header.Set("Sec-WebSocket-Protocol", "webtransport, auth.sample")
		}
		if allowed(r, q.Host, "sample") {
			t.Fatal("accepted", intent)
		}
	}
	path := route{Index: 1, Source: netip.MustParseAddr("192.168.1.1"), Target: netip.MustParseAddr("162.159.207.8")}
	if !path.valid() {
		t.Fatal("physical path rejected")
	}
	for _, target := range []string{"198.18.2.8", "127.0.0.1", "10.0.0.1", "192.168.1.1", "224.0.0.1", "::1", "100.64.1.1", "169.254.169.254"} {
		path.Target = netip.MustParseAddr(target)
		if path.valid() {
			t.Fatal("accepted", target)
		}
	}
}
