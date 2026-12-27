package main

import (
	"net"
	"net/netip"
	"testing"
	"time"
)

// Model a separate mapping for each destination, with a filter that only
// accepts the exact reverse pair. The two allocators can have different
// strides and other traffic can consume slots between STUN and the first ask.
func TestBothLinearCrossesSkippedAllocations(t *testing.T) {
	for _, groups := range [][2]group{
		{groupFor(41000, 41002, 41004), groupFor(50000, 49999, 49998, 49997, 49996)},
		{groupFor(33004, 33002, 33000), groupFor(42000, 42001, 42002)},
	} {
		host, viewer := classify(groups[0]), classify(groups[1])
		plan := func(local, remote mapping, g group, sharer bool) []uint16 {
			a := selectAction(local, remote, sharer, 0, 0, true, false)
			ports := destinations(g, a)
			if a.guesses != 12 || a.fan != 0 || len(ports) != 12+remote.ports {
				t.Fatalf("changed the first phase budget: %+v %v", a, ports)
			}
			for i := 0; i < 3; i++ {
				if int(ports[i]) != remote.last+(i+1)*remote.step {
					t.Fatal("lost the opening lockstep predictions", ports)
				}
			}
			return ports[:a.guesses]
		}
		fromHost := plan(host, viewer, groups[1], true)
		fromViewer := plan(viewer, host, groups[0], false)
		for h := 0; h <= 3; h++ {
			for v := 0; v <= 3; v++ {
				matched := false
				for i, dst := range fromHost {
					for j, reverse := range fromViewer {
						if int(reverse) == host.last+(h+i+1)*host.step && int(dst) == viewer.last+(v+j+1)*viewer.step {
							matched = true
						}
					}
				}
				if !matched {
					t.Fatalf("no reciprocal mapping after host skipped %d and viewer skipped %d: %v / %v", h, v, fromHost, fromViewer)
				}
			}
		}
	}
}

func TestBirthdaySharesOneBudgetAcrossVerifiedExits(t *testing.T) {
	groupAt := func(ip string, ports ...int) group {
		g := groupFor(ports...)
		g.ID = ip
		for i := range g.Samples {
			g.Samples[i].IP = ip
		}
		return g
	}
	base := &localGroup{group: groupFor(40100, 40101, 40102), socket: new(net.UDPConn)}
	other := &localGroup{group: groupFor(40200, 40201, 40202), socket: new(net.UDPConn)}
	first := pair{base, groupAt("203.0.113.10", 40000, 40002, 40004)}
	second := pair{base, groupAt("203.0.113.11", 41000, 41002, 41009)}
	pairs := []pair{first, second, second, {base, groupAt("203.0.113.12", 45000)},
		{other, groupAt("203.0.113.13", 44000, 44011, 44004)}}
	for _, mode := range []string{"mixed-birthday", "both-random-birthday", "cone-birthday-send"} {
		a := action{mode: mode, guesses: 100}
		targets := probeTargets(pairs, first, a)
		seen := map[netip.AddrPort]bool{}
		counts := map[string]int{}
		for _, target := range targets {
			if seen[target] || target.Port() < 1024 {
				t.Fatal("invalid or repeated target", target)
			}
			seen[target] = true
			counts[target.Addr().String()]++
		}
		if len(counts) != 2 || counts["203.0.113.10"] != 53 || counts["203.0.113.11"] != 53 ||
			targets[0].Addr() == targets[1].Addr() {
			t.Fatalf("%s failed to share a single budget across exits: %v", mode, counts)
		}
	}
	opening := selectAction(classify(base.group), classify(first.remote), true, 0, 0, true, false)
	if targets := probeTargets(pairs, first, opening); len(targets) != 15 || targets[0].Port() != 40006 {
		t.Fatalf("altered the opening prediction: %v", targets)
	}
}

// Only the second exit's next mapping works. Neither the sampled ports
// nor a prediction sent to the first IP can reach this peer.
func TestMixedBirthdayAdoptsSecondExitPrediction(t *testing.T) {
	ip := netip.MustParseAddr("127.0.0.1")
	x, base := loopbackExchange(t, ip, true)
	peer, actual := loopbackExchange(t, ip, false)
	blocked, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 2)})
	if err != nil {
		t.Fatal(err)
	}
	defer blocked.Close()
	linearExit := func(c *net.UDPConn) group {
		addr := c.LocalAddr().(*net.UDPAddr).AddrPort()
		p := int(addr.Port())
		g := groupFor(p-3, p-2, p-1)
		g.ID = addr.Addr().String()
		for i := range g.Samples {
			g.Samples[i].IP = g.ID
		}
		return g
	}
	local := &localGroup{group: groupFor(42172, 47328, 41677), localIP: ip, socket: base}
	pairs := []pair{{local, linearExit(blocked)}, {local, linearExit(actual)}}
	done := make(chan bool, 1)
	go func() { done <- x.loop(pairs) }()
	deadline := time.After(2 * time.Second)
	for {
		select {
		case msg := <-peer.packets:
			peer.receive(msg)
		case ok := <-done:
			if !ok || x.adopted.Load().winner.peer != actual.LocalAddr().(*net.UDPAddr).AddrPort() {
				t.Fatal("failed to adopt the predicted secondary mapping")
			}
			return
		case <-deadline:
			t.Fatal("no authenticated handshake with the secondary mapping")
		}
	}
}

func TestSkippedReflectorKeepsBoundedPrediction(t *testing.T) {
	for _, tc := range []struct {
		g    group
		step int
	}{
		{groupFor(20000, 20002, 20004, 20008), 2},
		{groupFor(20000, 19999, 19997, 19996), -1},
		{groupFor(20000, 20002, 20004, 20007), 0},
		{groupFor(20000, 20002, 20004, 20000), 0},
		{groupFor(20000, 20002, 20004, 50000), 0},
	} {
		m := classify(tc.g)
		if m.kind != randomSymmetric || recentStride(tc.g, m) != tc.step {
			t.Fatalf("unexpected prediction for %v, want %d", tc.g, tc.step)
		}
		a := selectAction(m, m, false, 1, time.Second, true, false)
		targets := destinations(tc.g, a)
		if len(targets) != m.ports+100 || (tc.step != 0 && int(targets[0]) != m.last+tc.step) {
			t.Fatal("missing prediction or changed budget", targets)
		}
	}
}
