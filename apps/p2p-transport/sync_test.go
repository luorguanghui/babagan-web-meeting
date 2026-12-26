package main

import (
	"net"
	"testing"
	"time"
)

func TestSynchronizedProbeDelaysFirstDatagramOnSampledSocket(t *testing.T) {
	for _, tc := range []struct {
		name            string
		delay, expected int
		cancel          bool
	}{
		{"half-rtt", 140, 140, false},
		{"clamped", 9000, 400, false},
		{"cancel", 160, 160, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			target, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
			if err != nil {
				t.Fatal(err)
			}
			defer target.Close()
			ch := make(chan event, 16)
			h := &host{allowLocal: true, sessions: map[string]*session{}, emit: func(e event) { ch <- e }}
			defer h.shutdown()
			c := testCommand(reflectorFor(t))
			c.Role = "sharer"
			h.handle(c)
			samples := take(t, ch, "samples")
			if samples["probeDelay"] != 1 {
				t.Fatal("worker did not advertise delay support")
			}
			local := samples["groups"].([]group)[0]
			remote := group{ID: "other", Family: 4, Samples: []sample{{0, "127.0.0.1", target.LocalAddr().(*net.UDPAddr).Port}}}
			start := time.Now()
			h.handle(command{Op: "peer", ID: c.ID, Groups: []group{remote}, LocalIDs: []string{local.ID}, DelayMs: tc.delay})
			var data [128]byte
			if tc.cancel {
				time.Sleep(20 * time.Millisecond)
				h.handle(command{Op: "stop", ID: c.ID})
				if e := take(t, ch, "closed"); e["reason"] != "cancelled" {
					t.Fatal(e)
				}
				target.SetReadDeadline(start.Add(300 * time.Millisecond))
				if _, _, err := target.ReadFromUDP(data[:]); err == nil {
					t.Fatal("sent after cancellation")
				}
				h.mu.Lock()
				defer h.mu.Unlock()
				if h.sockets != 0 || len(h.sessions) != 0 {
					t.Fatal("sync cancellation leaked a socket")
				}
				return
			}
			target.SetReadDeadline(start.Add(2 * time.Second))
			n, from, err := target.ReadFromUDP(data[:])
			elapsed := time.Since(start)
			if err != nil || n != 64 || data[6] != ask || from.Port != local.Samples[0].Port {
				t.Fatalf("missing check on gathered port: %v from %v", err, from)
			}
			if elapsed < time.Duration(tc.expected)*time.Millisecond {
				t.Fatalf("first datagram at %s before the planned start", elapsed)
			}
			if e := take(t, ch, "probe-start"); e["round"] != 1 || e["mode"] != "observed" {
				t.Fatal("synchronization consumed a probe phase", e)
			}
		})
	}
}
