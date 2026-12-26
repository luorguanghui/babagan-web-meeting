package main

import (
	"bytes"
	"context"
	"net"
	"net/netip"
	"testing"
	"time"
)

// The cone fixture does not admit any of the base socket's predicted mappings.
// It admits the first new source port in the birthday phase. The planner, clocks,
// sockets and all four authenticated handshake messages are the production ones.
func TestLinearPredictionExpiresAndBirthdaySocketWins(t *testing.T) {
	testProbeWinsOnNewSourcePort(t, []int{45000, 45002, 45004}, "linear-to-cone", "symmetric-birthday-bind")
}

// A single observed mapping is valid but gives no evidence about the NAT's
// behavior. Simulate a path that rejects the original mapping only.
func TestObservedIPv4CanRecoverOnANewSourcePort(t *testing.T) {
	testProbeWinsOnNewSourcePort(t, []int{45000}, "observed", "observed-source-retry")
}

func TestIrregularIPv4TriesObservedPeerBeforeBirthday(t *testing.T) {
	testProbeWinsOnNewSourcePort(t, []int{49913, 49916, 49918, 49920}, "observed", "observed-source-retry")
}

func TestRecentStrideOnlyReordersExistingBirthdayBudget(t *testing.T) {
	for _, tc := range []struct {
		g    group
		step int
	}{
		{groupFor(49913, 49916, 49918, 49920), 2},
		{groupFor(52010, 52005, 52004, 52003), -1},
		{groupFor(12000, 17000, 17003, 17006), 0},
		{groupFor(40001, 40000, 40003, 40006), 0},
		{groupFor(14000, 15001, 37001, 28003), 0},
		{groupFor(41000, 41003, 41004), 0},
		{groupFor(65528, 65531, 65533, 65535), 2},
	} {
		m := classify(tc.g)
		if m.kind != randomSymmetric || recentStride(tc.g, m) != tc.step {
			t.Fatalf("unexpected classification: %v %+v", tc.g, m)
		}
		for _, local := range []natKind{cone, linear, randomSymmetric} {
			a := selectAction(mapping{kind: local}, m, true, 0, 4*time.Second, true, false)
			ports := destinations(tc.g, a)
			seen := map[uint16]bool{}
			for _, p := range ports {
				if p < 1024 || seen[p] {
					t.Fatal("invalid or duplicate destination", p)
				}
				seen[p] = true
			}
			if len(ports) != m.ports+a.guesses {
				t.Fatal("changed birthday budget", len(ports), a)
			}
			if tc.step != 0 && m.last != 65535 && int(ports[0]) != m.last+tc.step {
				t.Fatal("missed strongest hypothesis", ports[0])
			}
			if tc.step == 0 && int(ports[0]) != tc.g.Samples[0].Port {
				t.Fatal("inferred a stride from unrelated observations")
			}
		}
		if len(destinations(tc.g, action{mode: "observed"})) != m.ports {
			t.Fatal("predictions escaped the birthday stage")
		}
	}
}

func TestIPv4OnlyPeerUsesStableMappingFirst(t *testing.T) {
	stable := &localGroup{group: groupFor(56513, 56513, 56513)}
	irregular := &localGroup{group: groupFor(49913, 49916, 49918, 49920)}
	v6 := &localGroup{group: groupFor(4567)}
	v6.Family = 6
	peer := groupFor(42000, 42000, 42000)
	pairs := orderedPairs([]*localGroup{irregular, v6, stable}, []group{peer}, false)
	if len(pairs) != 2 || pairs[0].local != stable || pairs[1].local != irregular {
		t.Fatal("IPv4-only peer must prefer the stable IPv4 source and keep the alternate")
	}
	for _, ports := range [][]int{{49913, 49916, 49918, 49920}, {4001, 4002, 4003}} {
		m := classify(groupFor(ports...))
		r := classify(peer)
		a := selectAction(m, r, false, 0, 0, true, false)
		if a.pause != 0 || a.fan != 0 || a.guesses != 0 {
			t.Fatalf("first check should use the original socket and verified peer immediately: %+v", a)
		}
		if m.kind == randomSymmetric {
			if a := selectAction(r, m, true, 0, 0, true, false); a.mode != "observed" {
				t.Fatalf("peer skipped the observed mappings: %+v", a)
			}
		}
	}
}

func TestStablePortsAtOneReflectorIPCanRecoverOnANewSourcePort(t *testing.T) {
	// The local side sampled several IPs, while its peer used only the three
	// ports operated by the primary reflector.
	testProbeWinsOnNewSourcePort(t, []int{45000, 45000, 45000, 45000, 45000}, "observed", "observed-source-retry",
		reflector{server: 0, addr: netip.MustParseAddrPort("127.0.0.1:3478")},
		reflector{server: 1, addr: netip.MustParseAddrPort("127.0.0.1:3480")},
		reflector{server: 2, addr: netip.MustParseAddrPort("127.0.0.1:3481")},
		reflector{server: 3, addr: netip.MustParseAddrPort("127.0.0.2:3478")},
		reflector{server: 4, addr: netip.MustParseAddrPort("127.0.0.3:3478")})
}

func testProbeWinsOnNewSourcePort(t *testing.T, localPorts []int, initial, retry string, reflectors ...reflector) {
	t.Helper()
	ip := netip.MustParseAddr("127.0.0.1")
	public, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.AddrPortFrom(ip, 0)))
	if err != nil {
		t.Fatal(err)
	}
	defer public.Close()
	ctx, cancel := context.WithCancel(context.Background())
	messages := make(chan event, 64)
	h := &host{sessions: map[string]*session{}, allowLocal: true, emit: func(e event) { messages <- e }}
	key := bytes.Repeat([]byte{17}, 32)
	s := &session{ctx: ctx, cancel: cancel, key: key, host: h, cmd: testCommand("stun:localhost"), sockets: map[*net.UDPConn]bool{}}
	h.sessions[s.cmd.ID] = s
	defer h.shutdown()
	base := s.bind(ip)
	if base == nil {
		t.Fatal("base bind failed")
	}
	original := base.LocalAddr().(*net.UDPAddr).AddrPort()
	other := public.LocalAddr().(*net.UDPAddr).AddrPort()
	groupFor := func(id string, ports ...int) group {
		g := group{ID: id, Family: 4}
		for i, port := range ports {
			g.Samples = append(g.Samples, sample{Server: i, IP: ip.String(), Port: port})
		}
		return g
	}
	p := pair{local: &localGroup{group: groupFor("local", localPorts...), socket: base, localIP: ip, reflectors: reflectors},
		remote: groupFor("cone", int(other.Port()), int(other.Port()), int(other.Port()))}
	probe := &exchange{session: s, sharer: true, local: nonce{1}, allowed: map[netip.Addr]bool{ip: true}, packets: make(chan received, 32)}
	opposite := &exchange{session: &session{key: key}, local: nonce{2}}
	probe.listen(base)
	accepted := make(chan netip.AddrPort, 1)
	go func() {
		var b [128]byte
		for {
			n, from, err := public.ReadFromUDPAddrPort(b[:])
			if err != nil {
				return
			}
			if from == original {
				continue
			}
			msg, ok := opposite.parse(b[:n])
			if !ok {
				continue
			}
			switch msg.kind {
			case ask:
				public.WriteToUDPAddrPort(opposite.frame(reply, msg.nonce), from)
			case commit:
				if msg.echo == opposite.local {
					public.WriteToUDPAddrPort(opposite.frame(ack, msg.nonce), from)
					accepted <- from
					return
				}
			}
		}
	}()
	done := make(chan bool, 1)
	go func() { done <- probe.loop([]pair{p}) }()
	first := take(t, messages, "probe-start")
	if first["mode"] != initial {
		t.Fatalf("initial stage %v, want %s", first, initial)
	}
	second := take(t, messages, "probe-start")
	if second["mode"] != retry {
		t.Fatalf("retry stage %v, want %s", second, retry)
	}
	if second["localSamples"] != len(localPorts) || second["peerSamples"] != 3 || second["peerPorts"] != 1 {
		t.Fatalf("wrong selected socket observations: %v", second)
	}
	select {
	case ok := <-done:
		if !ok {
			t.Fatal("no path adopted")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("birthday round did not converge")
	}
	select {
	case winner := <-accepted:
		if winner == original || probe.adopted.Load().winner.conn.LocalAddr().(*net.UDPAddr).AddrPort() != winner {
			t.Fatal("media socket differs from the admitted temporary mapping")
		}
	default:
		t.Fatal("peer never acknowledged the temporary socket")
	}
}
