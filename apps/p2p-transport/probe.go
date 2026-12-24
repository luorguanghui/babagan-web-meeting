package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"net"
	"net/netip"
	"sync/atomic"
	"time"
)

const (
	ask byte = 1 + iota
	reply
	commit
	ack
)

type nonce [12]byte
type handshake struct {
	kind        byte
	nonce, echo nonce
}
type path struct {
	conn *net.UDPConn
	peer netip.AddrPort
}
type received struct {
	path
	handshake
}
type exchange struct {
	*session
	sharer        bool
	local         nonce
	allowed       map[netip.Addr]bool
	packets       chan received
	adopted       atomic.Pointer[bridge]
	peerNonce     nonce
	pending       path
	retry, expiry time.Time
}

func (x *exchange) frame(kind byte, to nonce) []byte {
	b := make([]byte, 32, 64)
	copy(b[:6], "\x05BBPN1")
	b[6] = kind
	if x.sharer {
		b[7] = 1
	}
	copy(b[8:20], x.local[:])
	copy(b[20:], to[:])
	mac := hmac.New(sha256.New, x.key)
	mac.Write(b)
	return mac.Sum(b)
}
func (x *exchange) parse(b []byte) (handshake, bool) {
	if len(b) != 64 || !bytes.Equal(b[:6], []byte("\x05BBPN1")) || b[6] < ask || b[6] > ack || b[7] > 1 || (b[7] == 1) == x.sharer {
		return handshake{}, false
	}
	mac := hmac.New(sha256.New, x.key)
	mac.Write(b[:32])
	if !hmac.Equal(mac.Sum(nil), b[32:]) {
		return handshake{}, false
	}
	h := handshake{kind: b[6]}
	copy(h.nonce[:], b[8:20])
	copy(h.echo[:], b[20:32])
	return h, true
}
func (x *exchange) send(p path, kind byte, to nonce) {
	if x.ctx.Err() == nil && x.host.permit(x.session, kind != ask) {
		p.conn.WriteToUDPAddrPort(x.frame(kind, to), p.peer)
	}
}
func (x *exchange) listen(conn *net.UDPConn) {
	go func() {
		buf := make([]byte, 65535)
		for {
			n, from, e := conn.ReadFromUDPAddrPort(buf)
			if e != nil {
				return
			}
			if !x.allowed[from.Addr()] || from.Port() < 1024 {
				continue
			}
			packet := buf[:n]
			b := x.adopted.Load()
			if b != nil && (b.winner.conn != conn || b.winner.peer != from) {
				continue
			}
			if n == 64 && packet[0] == 5 {
				if h, ok := x.parse(packet); ok {
					r := received{path{conn, from}, h}
					if b != nil {
						if !x.sharer && h.kind == commit && h.echo == x.local && h.nonce == b.remoteNonce {
							x.send(r.path, ack, h.nonce)
						}
						continue
					}
					select {
					case x.packets <- r:
					default:
					}
				}
				continue
			}
			if b != nil && !b.proof.consume(packet, x.host.dropPreflightSRTP) && b.proof.ready.Load() {
				b.fromNetwork(packet)
			}
		}
	}()
}
func (x *exchange) adopt(p path, other nonce) bool {
	ip := p.conn.LocalAddr().(*net.UDPAddr).AddrPort().Addr().Unmap()
	adapter := x.bindUDP(ip, true)
	if adapter == nil {
		return false
	}
	b := newBridge(x.session, p, adapter, other)
	proof, err := newQualification(x.key, x.sharer, x.local, other)
	if err != nil {
		x.release(adapter)
		return false
	}
	b.proof = proof
	x.adopted.Store(b)
	x.keepOnly(p.conn, adapter)
	x.event("probe-hit", event{"peerIp": p.peer.Addr().String(), "peerPort": p.peer.Port()})
	go b.qualify()
	return true
}
func (x *exchange) receive(r received) bool {
	switch r.kind {
	case ask:
		x.send(r.path, reply, r.nonce)
	case reply:
		if x.sharer && r.echo == x.local && (x.pending.conn == nil || time.Now().After(x.expiry)) {
			x.pending = r.path
			x.peerNonce = r.nonce
			x.expiry = time.Now().Add(2 * time.Second)
			x.retry = time.Now().Add(120 * time.Millisecond)
			x.send(r.path, commit, r.nonce)
		}
	case commit:
		if !x.sharer && r.echo == x.local && x.adopt(r.path, r.nonce) {
			x.send(r.path, ack, r.nonce)
			return true
		}
	case ack:
		if x.sharer && r.path == x.pending && r.nonce == x.peerNonce && r.echo == x.local {
			return x.adopt(r.path, r.nonce)
		}
	}
	return false
}
func permittedLocal(groups []*localGroup, ids []string) []*localGroup {
	approved := make(map[string]bool, len(ids))
	for _, id := range ids {
		approved[id] = true
	}
	var permitted []*localGroup
	for _, g := range groups {
		if approved[g.ID] {
			permitted = append(permitted, g)
		}
	}
	return permitted
}

func (s *session) run() {
	groups, v6 := s.gather(s.ctx)
	if s.ctx.Err() != nil {
		return
	}
	if len(groups) == 0 {
		if v6 != "" {
			s.event("ipv6-status", event{"ipv6Status": v6})
		}
		s.end("no-stun-observation")
		return
	}
	if len(groups) > 16 {
		groups = groups[:16]
	}
	public := make([]group, len(groups))
	for i, g := range groups {
		public[i] = g.group
	}
	report := event{"groups": public}
	if v6 != "" {
		report["ipv6Status"] = v6
	}
	s.event("samples", report)
	timer := time.NewTimer(15 * time.Second)
	defer timer.Stop()
	var peer command
	select {
	case <-s.ctx.Done():
		return
	case <-timer.C:
		s.end("peer-samples-timeout")
		return
	case peer = <-s.peer:
	}
	groups = permittedLocal(groups, peer.LocalIDs)
	remote := peer.Groups
	pairs := orderedPairs(groups, remote, s.cmd.Role == "sharer")
	if len(pairs) == 0 {
		s.end("no-same-family")
		return
	}
	x := &exchange{session: s, sharer: s.cmd.Role == "sharer", allowed: map[netip.Addr]bool{}, packets: make(chan received, 64)}
	rand.Read(x.local[:])
	for _, g := range remote {
		x.allowed[netip.MustParseAddr(g.Samples[0].IP)] = true
	}
	base := map[*net.UDPConn]bool{}
	for _, g := range groups {
		if !base[g.socket] {
			base[g.socket] = true
			x.listen(g.socket)
		}
	}
	if x.loop(pairs) {
		return
	}
	if s.ctx.Err() == nil {
		s.end("probe-budget-or-timeout")
	}
}

// Recheck two previously answering reflectors on the active interface. A
// single failing STUN server is insufficient evidence for the circuit breaker.
func (x *exchange) reachable(g *localGroup) bool {
	conn := x.bind(g.localIP)
	if conn == nil {
		return true
	}
	defer x.release(conn)
	for _, r := range g.reflectors[:2] {
		if _, _, ok := x.observe(x.ctx, conn, r); ok {
			return true
		}
	}
	return false
}

func (x *exchange) loop(pairs []pair) bool {
	const cycle = 20 * time.Second
	const shortCooldown = 5 * time.Second
	const limitedMappingWindow = 6 * time.Second
	tick := time.NewTicker(12 * time.Millisecond)
	defer tick.Stop()
	var primary, backup []pair
	ipv4Reflectors := make(map[int]netip.Addr)
	for _, p := range pairs {
		if p.remote.Family == 6 {
			primary = append(primary, p)
		} else {
			backup = append(backup, p)
			for _, reflector := range p.local.reflectors {
				ipv4Reflectors[reflector.server] = reflector.addr.Addr()
			}
		}
	}
	var sockets []*net.UDPConn
	var ports []uint16
	var current pair
	var mode string
	var n int
	round, lastRound := 0, 2
	if x.cmd.RetryRound != 0 {
		round = x.cmd.RetryRound - 1
		lastRound = round
	}
	cooldown := shortCooldown
	health := make(chan bool, 1)
	healthStarted := false
	start := time.Now()
	clearFan := func() {
		for _, c := range sockets {
			if current.local != nil && c != current.local.socket {
				x.release(c)
			}
		}
		sockets = nil
	}
	for round <= lastRound {
		select {
		case <-x.ctx.Done():
			return false
		case reachable := <-health:
			if !reachable {
				x.end("network-unreachable")
				return false
			}
		case r := <-x.packets:
			if x.receive(r) {
				return true
			}
		case now := <-tick.C:
			if x.pending.conn != nil {
				if now.After(x.expiry) {
					x.pending = path{}
				} else if now.After(x.retry) {
					x.send(x.pending, commit, x.peerNonce)
					x.retry = now.Add(120 * time.Millisecond)
				}
			}
			elapsed := now.Sub(start)
			if elapsed >= cycle {
				if len(sockets) > 0 {
					clearFan()
					mode = ""
				}
				if round == lastRound {
					return false
				}
				timer := time.NewTimer(cooldown)
				select {
				case <-x.ctx.Done():
					timer.Stop()
					return false
				case <-timer.C:
				}
				round++
				start = time.Now()
				healthStarted = false
				x.pending = path{}
				rand.Read(x.local[:])
				continue
			}
			var p pair
			// Give globally routed IPv6 a head start, then allow a full IPv4
			// prediction/upgrade interval. Rotate interfaces on later epochs.
			if len(primary) > 0 && (len(backup) == 0 || elapsed < 1500*time.Millisecond) {
				p = primary[round%len(primary)]
			} else {
				p = backup[round%len(backup)]
			}
			l, r := classify(p.local.group), classify(p.remote)
			ipv4 := p.remote.Family == 4
			if ipv4 && l.kind == cone && r.kind == cone && elapsed < limitedMappingWindow &&
				(samplesShareReflectorIP(p.local.group, ipv4Reflectors) || samplesShareReflectorIP(p.remote, ipv4Reflectors)) {
				// Check the observed endpoints from the original and fresh sockets
				// before committing the rest of the round to crossing probes.
				r.kind = unknown
			}
			if elapsed >= 10*time.Second && !healthStarted && len(p.local.reflectors) > 1 {
				healthStarted = true
				go func(g *localGroup) { health <- x.reachable(g) }(p.local)
			}
			v6Direct := p.local.Host && p.remote.Host
			a := selectAction(l, r, x.sharer, round, elapsed, ipv4, v6Direct)
			if mode != a.mode || current.local != p.local || current.remote.ID != p.remote.ID {
				// Keep live mappings and in-flight replies when expanding the
				// same pair's source set after the observed-port retry.
				if current.local != p.local || current.remote.ID != p.remote.ID || len(sockets) > a.fan+1 {
					clearFan()
				}
				current = p
				mode = a.mode
				ports = destinations(p.remote, a)
				n = 0
				if len(sockets) == 0 {
					sockets = []*net.UDPConn{p.local.socket}
				}
				cooldown = shortCooldown
				if l.kind == randomSymmetric || r.kind == randomSymmetric || l.kind == linear || r.kind == linear {
					cooldown = 120 * time.Second
				}
				x.event("probe-start", event{
					"mode": mode, "family": p.remote.Family, "round": round + 1, "cooldownMs": cooldown.Milliseconds(),
					"localSamples": len(p.local.Samples), "localPorts": l.ports,
					"peerSamples": len(p.remote.Samples), "peerPorts": r.ports,
				})
			}
			if elapsed < a.pause || len(ports) == 0 {
				continue
			}
			if len(sockets) <= a.fan {
				if c := x.bind(p.local.localIP); c != nil {
					sockets = append(sockets, c)
					x.listen(c)
				}
			}
			target := netip.AddrPortFrom(netip.MustParseAddr(p.remote.Samples[0].IP), ports[(n/len(sockets))%len(ports)])
			x.send(path{sockets[n%len(sockets)], target}, ask, nonce{})
			n++
		}
	}
	return false
}
