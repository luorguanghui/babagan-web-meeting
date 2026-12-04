package main

import (
	"crypto/rand"
	"testing"
	"time"
)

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
