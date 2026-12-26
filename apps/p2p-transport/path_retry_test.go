package main

import (
	"bytes"
	"context"
	"net"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"
)

func loopbackExchange(t *testing.T, ip netip.Addr, sharer bool) (*exchange, *net.UDPConn) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h := &host{sessions: map[string]*session{}, emit: func(event) {}, allowLocal: true}
	s := &session{ctx: ctx, cancel: cancel, key: bytes.Repeat([]byte{9}, 32), host: h,
		cmd: testCommand("stun:localhost"), sockets: map[*net.UDPConn]bool{}}
	local := nonce{2}
	if sharer {
		s.cmd.Role = "sharer"
		local = nonce{1}
	}
	h.sessions[s.cmd.ID] = s
	t.Cleanup(h.shutdown)
	conn := s.bind(ip)
	if conn == nil {
		t.Fatalf("cannot bind %s", ip)
	}
	x := &exchange{session: s, sharer: sharer, local: local, allowed: map[netip.Addr]bool{ip: true}, packets: make(chan received, 16)}
	x.listen(conn)
	return x, conn
}

func TestViewerFirstHitTriggersCheckOnExactPath(t *testing.T) {
	ip := netip.MustParseAddr("127.0.0.1")
	x, conn := loopbackExchange(t, ip, true)
	viewer := &exchange{session: &session{key: x.key}, local: nonce{2}}
	peer, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.AddrPortFrom(ip, 0)))
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	p := path{conn, peer.LocalAddr().(*net.UDPAddr).AddrPort()}
	// Only the viewer knows which temporary mapping worked. It cannot commit
	// a reply. The sharer must check this path without waiting for rediscovery.
	x.receive(received{p, handshake{kind: ask, nonce: viewer.local}})
	peer.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
	var packet [128]byte
	for _, want := range []byte{reply, ask} {
		n, src, err := peer.ReadFromUDPAddrPort(packet[:])
		h, ok := viewer.parse(packet[:n])
		if err != nil || !ok || h.kind != want || src != conn.LocalAddr().(*net.UDPAddr).AddrPort() {
			t.Fatalf("missing authenticated packet %d on viewer's path: %v", want, err)
		}
	}
	if x.adopted.Load() != nil || x.pending.conn != nil {
		t.Fatal("adopted or committed without a reply")
	}
}

func TestUnadvertisedPortSurvivesLostReverseCheck(t *testing.T) {
	ip := netip.MustParseAddr("127.0.0.1")
	for _, sharer := range []bool{true, false} {
		x, conn := loopbackExchange(t, ip, sharer)
		peer := &exchange{session: &session{key: x.key}, sharer: !sharer, local: nonce{7}}
		listen := func() *net.UDPConn {
			c, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.AddrPortFrom(ip, 0)))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { c.Close() })
			return c
		}
		advertised, actual := listen(), listen()
		sampleGroup := func(c *net.UDPConn) group {
			return group{ID: "base", Family: 4, Samples: []sample{{0, ip.String(), c.LocalAddr().(*net.UDPAddr).Port}}}
		}
		p := pair{local: &localGroup{group: sampleGroup(conn), socket: conn, localIP: ip}, remote: sampleGroup(advertised)}
		done := make(chan bool, 1)
		go func() { done <- x.loop([]pair{p}) }()
		target := conn.LocalAddr().(*net.UDPAddr).AddrPort()
		send := func(kind byte) {
			if _, err := actual.WriteToUDPAddrPort(peer.frame(kind, x.local), target); err != nil {
				t.Fatal(err)
			}
		}
		// This endpoint is not part of any sampled or predicted set.
		if sharer {
			send(ask)
		} else {
			send(reply)
		}
		actual.SetReadDeadline(time.Now().Add(2 * time.Second))
		var packet [1500]byte
		dropped := false
		for {
			n, from, err := actual.ReadFromUDPAddrPort(packet[:])
			if err != nil || from != target {
				t.Fatalf("sharer=%t lost the only matching mapping: %v", sharer, err)
			}
			msg, ok := peer.parse(packet[:n])
			if !ok {
				continue
			}
			if msg.kind == ask {
				if !dropped {
					dropped = true
					continue
				}
				if sharer {
					send(reply)
				} else {
					send(commit)
				}
			}
			if sharer && msg.kind == commit {
				send(ack)
				break
			}
			if !sharer && msg.kind == ack {
				break
			}
		}
		select {
		case ok := <-done:
			if !ok || !dropped || x.adopted.Load().winner.peer.Port() != uint16(actual.LocalAddr().(*net.UDPAddr).Port) {
				t.Fatal("lost the actual source endpoint")
			}
		case <-time.After(time.Second):
			t.Fatal("no adoption after authenticated recovery")
		}
	}
}

func TestFirstRoundChecksOtherVerifiedInterfaces(t *testing.T) {
	for _, address := range []string{"::1", "127.0.0.1"} {
		t.Run(address, func(t *testing.T) {
			ip := netip.MustParseAddr(address)
			peer, err := net.ListenUDP(network(ip), net.UDPAddrFromAddrPort(netip.AddrPortFrom(ip, 0)))
			if err != nil {
				if ip.Is6() {
					t.Skip("IPv6 loopback unavailable")
				}
				t.Fatal(err)
			}
			defer peer.Close()
			x, first := loopbackExchange(t, ip, true)
			alternate := x.bind(ip)
			if alternate == nil {
				t.Fatal("cannot bind second interface")
			}
			x.listen(alternate)
			makeGroup := func(conn *net.UDPConn, id string) group {
				port := int(conn.LocalAddr().(*net.UDPAddr).Port)
				g := group{ID: id, Family: family(ip), Host: ip.Is6(), Samples: []sample{{-1, address, port}}}
				if ip.Is4() {
					g.Samples = []sample{{0, address, port}, {1, address, port}}
				}
				return g
			}
			pairs := orderedPairs([]*localGroup{
				{group: makeGroup(first, "a"), localIP: ip, socket: first},
				{group: makeGroup(alternate, "b"), localIP: ip, socket: alternate},
			}, []group{makeGroup(peer, "peer")}, true)
			done := make(chan bool, 1)
			go func() { done <- x.loop(pairs) }()
			defer func() { x.cancel(); <-done }()
			peer.SetReadDeadline(time.Now().Add(900 * time.Millisecond))
			var packet [128]byte
			seen := map[netip.AddrPort]int{}
			for seen[alternate.LocalAddr().(*net.UDPAddr).AddrPort()] < 2 || seen[first.LocalAddr().(*net.UDPAddr).AddrPort()] < 2 {
				_, from, err := peer.ReadFromUDPAddrPort(packet[:])
				if err != nil {
					t.Fatalf("did not retry both base mappings in the opening window: %v (%v)", seen, err)
				}
				seen[from]++
			}
		})
	}
}

func TestRestrictedPeersRecoverWithStaggerAndLostHandshake(t *testing.T) {
	testRestrictedPair(t, false)
}

func TestRestrictedPeersOnlyAdmitBothSpareMappings(t *testing.T) {
	testRestrictedPair(t, true)
}

func testRestrictedPair(t *testing.T, spareOnly bool) {
	// Simulate endpoint-independent mappings and address/port-dependent
	// filtering on both sides. Only one inside port is mapped, and
	// only after sending to the exact public endpoint of the other side.
	ip := netip.MustParseAddr("127.0.0.1")
	var peers [2]*exchange
	var inside, outside [2]*net.UDPConn
	var opened [2]atomic.Bool
	var groups [2]group
	for i := range peers {
		peers[i], inside[i] = loopbackExchange(t, ip, i == 0)
		c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		outside[i] = c
		port := c.LocalAddr().(*net.UDPAddr).Port
		groups[i] = group{Family: 4, ID: "stable", Samples: []sample{{0, ip.String(), port}, {1, ip.String(), port}}}
	}
	done := make(chan bool, 2)
	for i := range peers {
		j := 1 - i
		source := inside[i].LocalAddr().(*net.UDPAddr).AddrPort()
		target := inside[j].LocalAddr().(*net.UDPAddr).AddrPort()
		go func() {
			var packet [1500]byte
			dropped := map[byte]bool{}
			for {
				n, from, err := outside[j].ReadFromUDPAddrPort(packet[:])
				if err != nil {
					return
				}
				if from != source {
					continue
				}
				opened[i].Store(true)
				if !opened[j].Load() {
					continue
				}
				if n == 64 && packet[0] == 5 && !dropped[packet[6]] {
					dropped[packet[6]] = true
					continue
				}
				outside[i].WriteToUDPAddrPort(packet[:n], target)
			}
		}()
		local := []*localGroup{{group: groups[i], socket: inside[i], localIP: ip}}
		remote := []group{groups[j]}
		if spareOnly {
			// Make the first source and destination unusable. Only the
			// last of the four possible pairs can pass both filters.
			blocked, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
			if err != nil {
				t.Fatal(err)
			}
			defer blocked.Close()
			port := blocked.LocalAddr().(*net.UDPAddr).Port
			dead := group{Family: 4, ID: "first", Samples: []sample{{0, ip.String(), port}, {1, ip.String(), port}}}
			unusable := peers[i].bind(ip)
			if unusable == nil {
				t.Fatal("cannot bind first source")
			}
			peers[i].listen(unusable)
			local = append(local, &localGroup{group: dead, socket: unusable, localIP: ip})
			remote = append(remote, dead)
			peers[i].cmd.RetryRound = 2
			peers[i].cmd.IPv4Only = true
		}
		pairs := orderedPairs(local, remote, peers[i].sharer)
		if i == 1 {
			time.Sleep(150 * time.Millisecond)
		}
		go func() { done <- peers[i].loop(pairs) }()
	}
	deadline := time.After(3 * time.Second)
	for range peers {
		select {
		case ok := <-done:
			if !ok {
				t.Fatal("no authenticated path")
			}
		case <-deadline:
			t.Fatal("handshake did not recover after losing first packets")
		}
	}
	for i, x := range peers {
		b := x.adopted.Load()
		if b.winner.conn != inside[i] || b.winner.peer != outside[1-i].LocalAddr().(*net.UDPAddr).AddrPort() {
			t.Fatal("adopted a different mapping")
		}
		for !b.proof.ready.Load() {
			select {
			case <-deadline:
				t.Fatal("media preflight did not complete")
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
}

func TestBothLinearChecksNextMappingFirst(t *testing.T) {
	for _, g := range []group{groupFor(41000, 41002, 41004), groupFor(50005, 50004, 50003)} {
		m := classify(g)
		a := selectAction(m, m, true, 0, 0, true, false)
		ports := destinations(g, a)
		if a.fan != 0 || int(ports[0]) != m.last+m.step {
			t.Fatalf("opening packet should use the sampled socket and the next mapping, got %+v %v", a, ports)
		}
	}
}
