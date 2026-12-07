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
	initialICE   netip.AddrPort
	inboundICE   map[txID]time.Time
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
	b := &bridge{session: s, winner: p, adapter: adapter, remoteNonce: remote, transactions: map[txID]time.Time{}, traffic: map[string]trafficCount{}, activity: time.Now()}
	if s.cmd.Role == "sharer" && s.cmd.LocalPwd != "" {
		localIP := adapter.LocalAddr().(*net.UDPAddr).AddrPort().Addr().Unmap()
		for _, endpoint := range s.cmd.LocalICE {
			if endpoint.Addr() == localIP && endpoint.Port() >= 1024 && endpoint != adapter.LocalAddr().(*net.UDPAddr).AddrPort() {
				b.initialICE = endpoint
				b.inboundICE = make(map[txID]time.Time)
				break
			}
		}
	}
	return b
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
		validated := false
		if !b.pc.IsValid() && auth && b.isLocal(src.Addr()) {
			b.pc = src
		}
		if !b.checked && kind == "ice" && src == b.initialICE && (!b.pc.IsValid() || b.pc == src) && b.acceptInitialResponse(data) {
			b.pc = src
			b.checked = true
			b.activity = time.Now()
			validated = true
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
		if validated {
			b.event("ice-check", event{})
		}
		if !ok {
			continue
		}
		if _, err := b.winner.conn.WriteToUDPAddrPort(data, b.winner.peer); err == nil {
			b.count("out", kind, len(data))
		}
	}
}

// Called with b.mu held. The local socket must answer a current authenticated
// request before it can carry any traffic for this session.
func (b *bridge) acceptInitialResponse(data []byte) bool {
	var id txID
	copy(id[:], data[8:20])
	checked, ok := b.inboundICE[id]
	return ok && time.Since(checked) < 15*time.Second &&
		iceAuth(data, 0x101, b.cmd.LocalUfrag+":"+b.cmd.RemoteUfrag, b.cmd.LocalPwd)
}

func (b *bridge) fromNetwork(data []byte) {
	kind := packetKind(data)
	if kind == "" {
		return
	}
	b.mu.Lock()
	pc := b.pc
	if !pc.IsValid() {
		// A controlling ICE agent on a previously selected TURN pair may
		// wait for a triggered check. Deliver the remote agent's authenticated
		// request to the advertised local socket to let standard ICE proceed.
		if kind == "ice" && b.initialICE.IsValid() &&
			iceAuth(data, 1, b.cmd.LocalUfrag+":"+b.cmd.RemoteUfrag, b.cmd.LocalPwd) {
			now := time.Now()
			for id, at := range b.inboundICE {
				if now.Sub(at) >= 15*time.Second {
					delete(b.inboundICE, id)
				}
			}
			if len(b.inboundICE) < 8 {
				var id txID
				copy(id[:], data[8:20])
				b.inboundICE[id] = now
				pc = b.initialICE
			}
		}
		b.mu.Unlock()
		if pc.IsValid() {
			_, _ = b.adapter.WriteToUDPAddrPort(data, pc)
		}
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
