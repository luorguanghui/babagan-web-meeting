package main

import (
	"encoding/binary"
	"net"
	"net/netip"
	"sync"
	"time"
)

// bridge is a packet adapter for the existing ICE agent. It neither terminates
// ICE nor fabricates responses. Both endpoints' ICE agents check one another;
// DTLS, SRTP and DataChannel traffic stays encrypted end to end.
type bridge struct {
	*session
	proof        *qualification
	winner       path
	adapter      *net.UDPConn
	remoteNonce  nonce
	mu           sync.Mutex
	pc           netip.AddrPort
	transactions map[txID]time.Time
	checked      bool
	traffic      map[string]trafficCount
	activity     time.Time
}

type trafficCount struct {
	packets, bytes uint64
	last           time.Time
}

func (b *bridge) count(direction, kind string, length int) {
	if kind != "rtp" && kind != "dtls" && kind != "dtls-app" {
		return
	}
	now := time.Now()
	b.mu.Lock()
	k := direction + "-" + kind
	c := b.traffic[k]
	c.packets++
	c.bytes += uint64(length)
	report := now.Sub(c.last) >= time.Second
	if report {
		c.last = now
	}
	b.traffic[k] = c
	b.mu.Unlock()
	if report {
		b.event("media", event{"direction": direction, "kind": kind, "packets": c.packets, "bytes": c.bytes})
	}
}

func newBridge(s *session, p path, adapter *net.UDPConn, remote nonce) *bridge {
	return &bridge{session: s, winner: p, adapter: adapter, remoteNonce: remote, transactions: map[txID]time.Time{}, traffic: map[string]trafficCount{}, activity: time.Now()}
}
func (b *bridge) isLocal(ip netip.Addr) bool {
	if ip.IsLoopback() || ip == b.adapter.LocalAddr().(*net.UDPAddr).AddrPort().Addr() {
		return true
	}
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		p, e := netip.ParsePrefix(a.String())
		if e == nil && p.Addr().Unmap() == ip {
			return true
		}
	}
	return false
}
func (b *bridge) localLoop() {
	packet := make([]byte, 65535)
	for {
		b.adapter.SetReadDeadline(time.Now().Add(5 * time.Second))
		n, src, e := b.adapter.ReadFromUDPAddrPort(packet)
		if e != nil {
			if ne, ok := e.(net.Error); !ok || !ne.Timeout() {
				return
			}
			b.mu.Lock()
			idle := time.Since(b.activity)
			b.mu.Unlock()
			if idle >= 60*time.Second {
				b.end("ice-adapter-idle")
				return
			}
			continue
		}
		data := packet[:n]
		kind := packetKind(data)
		if kind == "" {
			continue
		}
		b.mu.Lock()
		if time.Since(b.activity) >= 60*time.Second {
			b.mu.Unlock()
			b.end("ice-adapter-idle")
			return
		}
		auth := kind == "ice" && iceAuth(data, 1, b.cmd.RemoteUfrag+":"+b.cmd.LocalUfrag, b.cmd.RemotePwd)
		if !b.pc.IsValid() && auth && b.isLocal(src.Addr()) {
			b.pc = src
		}
		ok := b.pc == src && (kind == "ice" || b.checked)
		if ok && auth {
			var id txID
			copy(id[:], data[8:20])
			for tx, t := range b.transactions {
				if time.Since(t) > 15*time.Second {
					delete(b.transactions, tx)
				}
			}
			if len(b.transactions) < 32 {
				b.transactions[id] = time.Now()
			}
		}
		b.mu.Unlock()
		if !ok {
			continue
		}
		if _, err := b.winner.conn.WriteToUDPAddrPort(data, b.winner.peer); err == nil {
			b.count("out", kind, len(data))
		}
	}
}
func (b *bridge) fromNetwork(data []byte) {
	kind := packetKind(data)
	if kind == "" {
		return
	}
	b.mu.Lock()
	pc := b.pc
	if !pc.IsValid() {
		b.mu.Unlock()
		return
	}
	validated := false
	if kind == "ice" && binary.BigEndian.Uint16(data) == 0x101 {
		var id txID
		copy(id[:], data[8:20])
		if ts, ok := b.transactions[id]; ok && time.Since(ts) < 15*time.Second && iceAuth(data, 0x101, b.cmd.RemoteUfrag+":"+b.cmd.LocalUfrag, b.cmd.RemotePwd) {
			delete(b.transactions, id)
			validated = !b.checked
			b.checked = true
			b.activity = time.Now()
		}
	}
	ok := kind == "ice" || b.checked
	if b.checked && ok {
		b.activity = time.Now()
	}
	b.mu.Unlock()
	if validated {
		b.event("ice-check", event{})
	}
	if ok {
		if _, err := b.adapter.WriteToUDPAddrPort(data, pc); err == nil {
			b.count("in", kind, len(data))
		}
	}
}
