package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"net"
	"net/netip"
	"testing"
	"time"
)

func TestFreshIPv4RetryExchangesASecondWitnessedSocket(t *testing.T) {
	ip := netip.MustParseAddr("127.0.0.1")
	server, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 2)})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	go func() {
		var buf [1200]byte
		for {
			_, from, err := server.ReadFromUDPAddrPort(buf[:])
			if err != nil {
				return
			}
			resp := append([]byte(nil), buf[:20]...)
			binary.BigEndian.PutUint16(resp, 0x101)
			address := []byte{0, 1, 0, 0, 0, 0, 0, 0}
			binary.BigEndian.PutUint16(address[2:], from.Port()^uint16(cookie>>16))
			for i, b := range from.Addr().As4() {
				address[4+i] = b ^ resp[4+i]
			}
			resp = appendAttr(resp, 0x20, address)
			proof := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32))
			server.WriteToUDPAddrPort(appendAttr(resp, 0xc061, []byte(proof)), from)
		}
	}()
	x, _ := loopbackExchange(t, ip, true)
	x.cmd.IPv4Only = true
	x.cmd.Stun = []string{reflectorFor(t)}
	x.cmd.Witness = &witness{URL: "stun:" + server.LocalAddr().String(), Token: "local-witness-ticket"}
	for _, round := range []int{0, 2, 3} {
		x.cmd.RetryRound = round
		if round == 3 {
			x.cmd.Witness.IPv4URL = x.cmd.Witness.URL
		}
		groups, _ := x.gather(x.ctx)
		want := 1
		if round != 0 {
			want = 2
		}
		if len(groups) != want {
			t.Fatalf("round %d: got %d groups, want %d", round, len(groups), want)
		}
		for _, g := range groups {
			if g.Proof == "" || len(g.Samples) != 1 || g.Samples[0].Port != g.socket.LocalAddr().(*net.UDPAddr).Port {
				t.Fatal("missing receipt or mismatched source socket")
			}
		}
		if round != 0 {
			a, b := groups[0], groups[1]
			if round == 2 && b.ProofPort != 0 {
				t.Fatal("sent a proof port to a legacy coordinator")
			}
			if round == 3 && (b.ProofPort != b.Samples[0].Port || classify(b.group).kind != cone) {
				t.Fatal("lost the verified source port on the single-sample retry")
			}
			if a.socket == b.socket || a.ID == b.ID || !validGroups([]group{a.group, b.group}, 1, true) {
				t.Fatal("retry did not produce a distinct candidate")
			}
			paths := observedPaths(orderedPairs(groups, []group{a.group, b.group}, true))
			if len(paths) != 4 {
				t.Fatal("all four original and alternate endpoint pairs must be checked")
			}
			if allowed := permittedLocal(groups, []string{a.ID}); len(allowed) != 1 || allowed[0] != a {
				t.Fatal("unapproved retry socket leaked into local candidates")
			}
		}
		for _, g := range groups {
			x.release(g.socket)
		}
	}
}

func TestRetryMappingRejectsInsufficientEvidence(t *testing.T) {
	primary := &localGroup{group: groupFor(44123)}
	addr := netip.MustParseAddrPort("203.0.113.1:44124")
	w := observation{reflector: reflector{server: -1, addr: netip.MustParseAddrPort("192.0.2.1:3479")},
		endpoint: addr, proof: base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32))}
	stun := observation{reflector: reflector{server: 0, addr: netip.MustParseAddrPort("192.0.2.2:3478")}, endpoint: addr}
	for _, reason := range []string{"missing-proof", "same-server", "different-port", "repeated-mapping"} {
		a, b := w, stun
		switch reason {
		case "missing-proof":
			a.proof = ""
		case "same-server":
			b.addr = netip.MustParseAddrPort("192.0.2.1:3478")
		case "different-port":
			b.endpoint = netip.AddrPortFrom(addr.Addr(), 44125)
		case "repeated-mapping":
			a.endpoint = netip.AddrPortFrom(addr.Addr(), 44123)
			b.endpoint = a.endpoint
		}
		if verifiedRetryGroup(primary, []observation{a, b}) != nil {
			t.Fatalf("accepted %s", reason)
		}
	}
}

func TestSamplingSharesTimeoutAndPreservesSendOrder(t *testing.T) {
	ip := netip.MustParseAddr("127.0.0.1")
	x, _ := loopbackExchange(t, ip, true)
	conn := x.bind(ip)
	if conn == nil {
		t.Fatal("cannot bind observation socket")
	}
	var refs []reflector
	var servers []*net.UDPConn
	for i := 0; i < 6; i++ {
		server, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		defer server.Close()
		servers = append(servers, server)
		refs = append(refs, reflector{server: i, addr: server.LocalAddr().(*net.UDPAddr).AddrPort()})
	}
	// The first three servers are black holes. The next one loses the first
	// packet and the final two respond in reverse order.
	start := time.Now()
	done := make(chan []observation, 1)
	go func() {
		got, _ := x.observeAll(x.ctx, conn, refs)
		done <- got
	}()
	for request, i := range []int{5, 4, 3, 3} {
		server := servers[i]
		server.SetReadDeadline(start.Add(1500 * time.Millisecond))
		var packet [1200]byte
		_, from, err := server.ReadFromUDPAddrPort(packet[:])
		if err != nil {
			t.Fatal(err)
		}
		reply := append([]byte(nil), packet[:20]...)
		binary.BigEndian.PutUint16(reply, 0x101)
		address := []byte{0, 1, 0, 0, 0, 0, 0, 0}
		binary.BigEndian.PutUint16(address[2:], uint16(40000+i)^uint16(cookie>>16))
		for j, b := range ip.As4() {
			address[4+j] = b ^ packet[4+j]
		}
		reply = appendAttr(reply, 0x20, address)
		if request == 2 {
			// A real transaction from a different server must be ignored.
			servers[0].WriteToUDPAddrPort(reply, from)
			continue
		}
		if _, err := server.WriteToUDPAddrPort(reply, from); err != nil {
			t.Fatal(err)
		}
	}
	got := <-done
	if len(got) != 3 || time.Since(start) >= 1500*time.Millisecond {
		t.Fatalf("unexpected samples or accumulated timeout: %v after %s", got, time.Since(start))
	}
	for i, obs := range got {
		if obs.server != i+3 || int(obs.endpoint.Port()) != 40003+i {
			t.Fatal("arrival order corrupted the mapping sequence", got)
		}
	}
}

func TestWitnessDoesNotConsumeTheNextPredictedMapping(t *testing.T) {
	s := session{host: &host{allowLocal: true}, cmd: command{
		Stun:    []string{"stun:127.0.0.1:3478", "stun:127.0.0.1:3480", "stun:127.0.0.2:3478"},
		Witness: &witness{URL: "stun:127.0.0.1:3479", Token: "ticket"},
	}}
	refs := s.resolve(context.Background())
	if len(refs) != 4 || refs[0].server != -1 || refs[1].server != 0 || refs[2].server != 1 || refs[3].server != 2 {
		t.Fatal("witness must precede the numbered observations", refs)
	}
	if pair := independentReflectors(refs[1:]); len(pair) != 2 || pair[1].server != 2 {
		t.Fatal("health check did not span two distinct IPs", pair)
	}
	if len(independentReflectors(refs[1:3])) != 0 {
		t.Fatal("two ports on one server must not trip the circuit breaker")
	}
}

func TestLimitGroupsPreservesVerifiedFamilies(t *testing.T) {
	for _, proof := range []string{"", "verified"} {
		groups := make([]*localGroup, 19)
		for i := range groups {
			groups[i] = &localGroup{group: group{Family: 6}}
		}
		groups[17].Proof = "verified"
		groups[18].Family, groups[18].Proof = 4, proof
		got := limitGroups(groups)
		if len(got) != 16 || got[0].Proof == "" || got[0].Family != 6 {
			t.Fatal("lost the witnessed IPv6 group")
		}
		found := false
		for _, g := range got {
			found = found || g.Family == 4 && g.Proof == proof
		}
		if !found {
			t.Fatal("IPv6 crowding dropped the only IPv4 group")
		}
	}
}
