package main

import (
	"context"
	"crypto/rand"
	"net"
	"testing"
	"time"
)

func TestMediaProofStartsICEWithoutWaitingForRetransmitTick(t *testing.T) {
	listen := func() *net.UDPConn {
		c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		return c
	}
	wire, peer, adapter := listen(), listen(), listen()
	events := make(chan event, 2)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := &session{ctx: ctx, host: &host{emit: func(e event) { events <- e }}}
	b := newBridge(s, path{wire, peer.LocalAddr().(*net.UDPAddr).AddrPort()}, adapter, nonce{2})
	var err error
	b.proof, err = newQualification(make([]byte, 32), true, nonce{1}, nonce{2})
	if err != nil {
		t.Fatal(err)
	}
	other, err := newQualification(make([]byte, 32), false, nonce{2}, nonce{1})
	if err != nil {
		t.Fatal(err)
	}
	rtp, err := other.tx.protectRTP(1, allSeen)
	if err != nil {
		t.Fatal(err)
	}
	go b.qualifyWithTicks(nil)
	b.proof.input <- rtp
	b.proof.input <- other.tx.protectDTLS(1, allSeen)
	select {
	case e := <-events:
		if e["event"] != "hit" {
			t.Fatal(e)
		}
	case <-time.After(time.Second):
		t.Fatal("verified proof waited for an unrelated retry tick")
	}
	peer.SetReadDeadline(time.Now().Add(time.Second))
	var seen byte
	for range 2 {
		buf := make([]byte, qualificationSize)
		n, _, err := peer.ReadFromUDP(buf)
		if err != nil {
			t.Fatal(err)
		}
		kind, mask := other.rx.open(buf[:n])
		if mask != allSeen {
			t.Fatal("peer needs both authenticated receipts before both ends start ICE", mask)
		}
		seen |= kind
	}
	if seen != allSeen {
		t.Fatal(seen)
	}
}

func TestAuthenticatedMediaPreflightRecords(t *testing.T) {
	var key [32]byte
	rand.Read(key[:])
	var a, b nonce
	rand.Read(a[:])
	rand.Read(b[:])
	sender, e := newQualification(key[:], true, a, b)
	if e != nil {
		t.Fatal(e)
	}
	viewer, e := newQualification(key[:], false, b, a)
	if e != nil {
		t.Fatal(e)
	}
	rtp, e := sender.tx.protectRTP(5, allSeen)
	if e != nil {
		t.Fatal(e)
	}
	dtls := sender.tx.protectDTLS(9, dtlsSeen)
	for i, p := range [][]byte{rtp, dtls} {
		if len(p) != qualificationSize {
			t.Fatal(len(p))
		}
		corrupt := append([]byte(nil), p...)
		corrupt[len(corrupt)-2] ^= 1
		if kind, _ := viewer.rx.open(corrupt); kind != 0 {
			t.Fatal("accepted tamper")
		}
		kind, mask := viewer.rx.open(p)
		if i == 0 && (kind != srtpSeen || mask != allSeen) || i == 1 && (kind != dtlsSeen || mask != dtlsSeen) {
			t.Fatal("wrong receipt", kind, mask)
		}
		if kind, _ := sender.rx.open(p); kind != 0 {
			t.Fatal("accepted reflected record")
		}
	}
	if string(sender.tx.protectDTLS(8, 0)) == string(sender.tx.protectDTLS(9, 0)) {
		t.Fatal("reused DTLS record")
	}
}

func TestFailedSRTPPreflightDoesNotExposeICE(t *testing.T) {
	ref := reflectorFor(t)
	events := []chan event{make(chan event, 64), make(chan event, 64)}
	hosts := []*host{}
	for i, role := range []string{"sharer", "viewer"} {
		h := &host{sessions: map[string]*session{}, allowLocal: true, dropPreflightSRTP: i == 1, emit: func(e event) { events[i] <- e }}
		hosts = append(hosts, h)
		defer h.shutdown()
		c := testCommand(ref)
		c.Role = role
		h.handle(c)
	}
	groups := [][]group{take(t, events[0], "samples")["groups"].([]group), take(t, events[1], "samples")["groups"].([]group)}
	for i, h := range hosts {
		h.handle(command{Op: "peer", ID: "session", Groups: groups[1-i], LocalIDs: []string{groups[i][0].ID}})
	}
	for _, ch := range events {
		take(t, ch, "probe-hit")
	}
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	for i, ch := range events {
	waitClosed:
		for {
			select {
			case <-timer.C:
				t.Fatal("preflight did not terminate")
			case e := <-ch:
				switch e["event"] {
				case "closed":
					if e["reason"] != "media-preflight-timeout" {
						t.Fatal(e)
					}
					break waitClosed
				case "hit", "media", "ice-check":
					t.Fatalf("failed check exposed media or an ICE endpoint: %v", e)
				}
			}
		}
		hosts[i].mu.Lock()
		left := hosts[i].sockets
		hosts[i].mu.Unlock()
		if left != 0 {
			t.Fatalf("%d leaked sockets", left)
		}
	}
}
