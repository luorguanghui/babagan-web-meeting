package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"testing"
	"time"
)

func TestRetryRoundStartValidation(t *testing.T) {
	for _, test := range []struct {
		round    int
		ipv4Only bool
		valid    bool
	}{
		{0, false, true}, {0, true, true}, {2, true, true}, {3, true, true},
		{2, false, false}, {3, false, false}, {1, true, false}, {4, true, false}, {-1, true, false},
	} {
		c := testCommand("stun:localhost")
		body := fmt.Sprintf(`{"retryRound":%d,"ipv4Only":%t}`, test.round, test.ipv4Only)
		if err := json.Unmarshal([]byte(body), &c); err != nil {
			t.Fatal(err)
		}
		if got := validStart(c); got != test.valid {
			t.Errorf("validStart(%s) = %v, want %v", body, got, test.valid)
		}
	}
}

func TestRetryRoundUsesFreshSingleCycleWithLogicalOrdinal(t *testing.T) {
	for _, test := range []struct {
		round      int
		mode       string
		cooldownMs int64
	}{
		{2, "cone-cross-bind", 5_000},
		{3, "cone-predict", 120_000},
	} {
		t.Run(fmt.Sprint(test.round), func(t *testing.T) {
			t.Parallel()
			c := testCommand("stun:localhost")
			if err := json.Unmarshal([]byte(fmt.Sprintf(`{"retryRound":%d,"ipv4Only":true}`, test.round)), &c); err != nil {
				t.Fatal(err)
			}
			ip := netip.MustParseAddr("127.0.0.1")
			ctx, cancel := context.WithCancel(context.Background())
			messages := make(chan event, 16)
			h := &host{sessions: map[string]*session{}, allowLocal: true, emit: func(e event) { messages <- e }}
			// The fixture exercises scheduling and pair selection without sending probes to the test addresses.
			s := &session{ctx: ctx, cancel: cancel, host: h, cmd: c, sockets: map[*net.UDPConn]bool{}, total: 10_000}
			h.sessions[c.ID] = s
			defer h.shutdown()
			base := s.bind(ip)
			if base == nil {
				t.Fatal("base bind failed")
			}
			fixtureGroup := func(id string, ports ...int) group {
				g := group{ID: id, Family: 4}
				for i, port := range ports {
					g.Samples = append(g.Samples, sample{Server: i, IP: ip.String(), Port: port})
				}
				return g
			}
			local := &localGroup{group: fixtureGroup("local", 45000, 45000, 45000), socket: base, localIP: ip}
			pairs := []pair{
				{local: local, remote: fixtureGroup("unknown", 45101)},
				{local: local, remote: fixtureGroup("cone", 45103, 45103, 45103)},
				{local: local, remote: fixtureGroup("linear", 45105, 45107, 45109)},
			}
			x := &exchange{session: s, sharer: true}
			done := make(chan bool, 1)
			started := time.Now()
			go func() { done <- x.loop(pairs) }()
			first := take(t, messages, "probe-start")
			if test.round == 2 {
				if first["mode"] != "observed" || first["round"] != test.round {
					t.Fatalf("missing base socket retry before fan-out: %v", first)
				}
				first = take(t, messages, "probe-start")
			}
			if first["round"] != test.round || first["mode"] != test.mode || first["cooldownMs"] != test.cooldownMs {
				t.Fatalf("first probe = %v, want round %d, mode %s, cooldown %d", first, test.round, test.mode, test.cooldownMs)
			}
			deadline := time.NewTimer(24 * time.Second)
			defer deadline.Stop()
			for {
				select {
				case adopted := <-done:
					if adopted {
						t.Fatal("adopted a path without an authenticated peer")
					}
					if elapsed := time.Since(started); elapsed < 19*time.Second {
						t.Fatalf("fresh retry stopped after %v, before its 20-second cycle ended", elapsed)
					}
					return
				case next := <-messages:
					if next["round"] != test.round {
						t.Fatalf("fresh retry advanced beyond its single cycle: %v", next)
					}
				case <-deadline.C:
					t.Fatal("fresh retry did not end after one 20-second cycle")
				}
			}
		})
	}
}
