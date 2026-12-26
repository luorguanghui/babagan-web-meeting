package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"net"
	"net/netip"
	"testing"
	"time"
)

// The four local UDP services model two Internet exits on the same
// physical socket. The alternate witness can lose the entire first flow.
func exitServer(t *testing.T, ip string, witness, loseFirst bool) string {
	t.Helper()
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	go func() {
		var packet [1024]byte
		var first uint16
		for {
			n, from, err := c.ReadFromUDPAddrPort(packet[:])
			if err != nil {
				return
			}
			if first == 0 {
				first = from.Port()
			}
			if n < 20 || (loseFirst && from.Port() == first) {
				continue
			}
			resp := append([]byte(nil), packet[:20]...)
			binary.BigEndian.PutUint16(resp, 0x101)
			address := make([]byte, 8)
			address[1] = 1
			binary.BigEndian.PutUint16(address[2:], from.Port()^0x2112)
			for i, b := range netip.MustParseAddr(ip).As4() {
				address[4+i] = b ^ packet[4+i]
			}
			resp = appendAttr(resp, 0x20, address)
			if witness {
				proof := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{address[7]}, 32))
				resp = appendAttr(resp, 0xc061, []byte(proof))
			}
			c.WriteToUDPAddrPort(resp, from)
		}
	}()
	return "stun:" + c.LocalAddr().String()
}

func TestIndependentIPv4ExitsAndFreshWitnessRecovery(t *testing.T) {
	for _, loseFirst := range []bool{false, true} {
		x, _ := loopbackExchange(t, netip.MustParseAddr("127.0.0.1"), true)
		x.cmd.IPv4Only = true
		x.cmd.Stun = []string{exitServer(t, "11.22.33.44", false, false), exitServer(t, "51.52.53.54", false, false)}
		x.cmd.Witness = &witness{URL: exitServer(t, "11.22.33.44", true, false),
			IPv4URL: exitServer(t, "51.52.53.54", true, loseFirst), Token: "test-witness-ticket"}
		groups, _ := x.gather(x.ctx)
		var approved []*localGroup
		for _, g := range groups {
			if g.Proof != "" {
				approved = append(approved, g)
			}
		}
		if len(approved) != 2 || approved[0].Proof == approved[1].Proof {
			t.Fatal("lost or confused the two receipts")
		}
		if (approved[0].socket != approved[1].socket) != loseFirst {
			t.Fatal("replaced the wrong mapping")
		}
		for _, g := range approved {
			if g.ProofPort != g.socket.LocalAddr().(*net.UDPAddr).Port || g.Samples[0].Port != g.ProofPort || classify(g.group).kind != cone {
				t.Fatal("another socket's evidence was applied to this exit")
			}
		}
	}
}

func TestBirthdayFanChecksEachVerifiedExitBeforeExpansion(t *testing.T) {
	ip := netip.MustParseAddr("127.0.0.1")
	x, base := loopbackExchange(t, ip, true)
	var destinations []*net.UDPConn
	var remote []group
	for _, id := range []string{"first", "second"} {
		c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		destinations = append(destinations, c)
		port := c.LocalAddr().(*net.UDPAddr).Port
		remote = append(remote, group{ID: id, Family: 4, ProofPort: port, Samples: []sample{{0, ip.String(), port}}})
	}
	local := &localGroup{group: groupFor(41000, 43100, 49210), socket: base, localIP: ip}
	done := make(chan bool, 1)
	go func() { done <- x.loop(orderedPairs([]*localGroup{local}, remote, true)) }()
	defer func() { x.cancel(); <-done }()
	deadline := time.Now().Add(2800 * time.Millisecond)
	for _, c := range destinations {
		c.SetReadDeadline(deadline)
		sources := map[uint16]bool{}
		var buf [128]byte
		for len(sources) < 15 {
			_, from, err := c.ReadFromUDPAddrPort(buf[:])
			if err != nil {
				t.Fatalf("only %d source ports on %v: %v", len(sources), c.LocalAddr(), err)
			}
			sources[from.Port()] = true
		}
	}
}

func TestRandomPortBudgetAndBackoff(t *testing.T) {
	g := groupFor(50000, 49901, 50123, 49999, 50087)
	m := classify(g)
	if probeCooldown(m, m, 0) != 8*time.Second || probeCooldown(m, m, 1) != 15*time.Second {
		t.Fatal("unexpected cooldown")
	}
	a := selectAction(mapping{kind: cone}, m, true, 0, 4*time.Second, true, false)
	ports := destinations(g, a)
	near := 0
	for _, p := range ports {
		if p&^1023 == uint16(m.last)&^1023 {
			near++
		}
	}
	if len(ports) != 505 || near < 130 {
		t.Fatalf("port budget=%d, matching block=%d", len(ports), near)
	}
	if observedBlock(groupFor(2200, 3212, 5432, 9812), m) != 0 {
		t.Fatal("assumed a block from scattered samples")
	}
}
