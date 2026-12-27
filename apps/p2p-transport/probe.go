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
	recheck       path
	recheckAt     time.Time
	rechecksLeft  int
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
func (x *exchange) send(p path, kind byte, to nonce) bool {
	if x.ctx.Err() == nil && x.host.permit(x.session, kind != ask) {
		p.conn.WriteToUDPAddrPort(x.frame(kind, to), p.peer)
		return true
	}
	return false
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

// A short-lived NAT mapping may only turn up once in a birthday round.
// Reserve two ordinary probe ticks for the authenticated path. Repeated
// packets cannot extend this burst or displace a commit in progress.
func (x *exchange) rememberHit(p path) {
	if x.pending.conn != nil || x.rechecksLeft != 0 {
		return
	}
	x.recheck = p
	x.rechecksLeft = 2
	x.recheckAt = time.Now().Add(120 * time.Millisecond)
	if x.sharer {
		x.send(p, ask, nonce{})
	}
}

func (x *exchange) receive(r received) bool {
	switch r.kind {
	case ask:
		x.send(r.path, reply, r.nonce)
		// Only the sharer can commit. A viewer may have discovered a mapping
		// outside our current schedule. Check it back on the same socket,
		// still requiring the normal echoed reply and commit/ack exchange.
		if x.sharer {
			x.rememberHit(r.path)
		}
	case reply:
		if r.echo != x.local {
			break
		}
		if !x.sharer {
			// The viewer can repeat its check but cannot nominate the pair.
			x.rememberHit(r.path)
		} else if x.pending.conn == nil || time.Now().After(x.expiry) {
			x.rechecksLeft = 0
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
	groups = limitGroups(groups)
	public := make([]group, len(groups))
	for i, g := range groups {
		public[i] = g.group
	}
	report := event{"groups": public, "probeDelay": 1}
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
	// The delay comes from the local coordinator's measured half RTT.
	// Prepare the socket readers inside that time, outside the probe budget.
	startAt := time.Now().Add(time.Duration(min(max(peer.DelayMs, 0), 400)) * time.Millisecond)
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
	if delay := time.Until(startAt); delay > 0 {
		wait := time.NewTimer(delay)
		defer wait.Stop()
		select {
		case <-s.ctx.Done():
			return
		case <-wait.C:
		}
	}
	if x.loop(pairs) {
		return
	}
	if s.ctx.Err() == nil {
		s.end(s.probeEndReason())
	}
}

// A host listening on multiple ports is still one failure domain.
func independentReflectors(refs []reflector) []reflector {
	for i := 1; i < len(refs); i++ {
		if refs[i].addr.Addr() != refs[0].addr.Addr() {
			return []reflector{refs[0], refs[i]}
		}
	}
	return nil
}

func (x *exchange) reachable(g *localGroup) bool {
	refs := independentReflectors(g.reflectors)
	if len(refs) == 0 {
		return true
	}
	conn := x.bind(g.localIP)
	if conn == nil {
		return true
	}
	defer x.release(conn)
	observations, complete := x.observeAll(x.ctx, conn, refs)
	return !complete || len(observations) != 0
}

// The same socket and endpoint may be advertised both as host and STUN.
// Visit distinct paths first, before revisiting extra ports of any one pair.
func observedPaths(pairs []pair) []path {
	seen := make(map[path]bool)
	var paths []path
	for i := 0; i < 8; i++ {
		for _, p := range pairs {
			if i >= len(p.remote.Samples) {
				continue
			}
			s := p.remote.Samples[i]
			target := path{p.local.socket, netip.AddrPortFrom(netip.MustParseAddr(s.IP), uint16(s.Port))}
			if !seen[target] {
				seen[target] = true
				paths = append(paths, target)
			}
		}
	}
	return paths
}

func probeCooldown(l, r mapping, round int) time.Duration {
	if l.kind < linear && r.kind < linear {
		return 5 * time.Second
	}
	if round == 0 {
		return 8 * time.Second
	}
	return 15 * time.Second
}

// Fan sockets are already bound to a physical source. Cycle each socket
// through verified stable exits on the other side, including an exit seen
// only at the second witness. Never open another fan per destination.
func stableTargets(pairs []pair, current pair) []netip.AddrPort {
	var targets []netip.AddrPort
	seen := make(map[netip.AddrPort]bool)
	add := func(g group) {
		s := g.Samples[0]
		endpoint := netip.AddrPortFrom(netip.MustParseAddr(s.IP), uint16(s.Port))
		if !seen[endpoint] {
			seen[endpoint] = true
			targets = append(targets, endpoint)
		}
	}
	add(current.remote)
	for _, p := range pairs {
		if p.local.socket == current.local.socket && classify(p.remote).ports == 1 {
			add(p.remote)
		}
	}
	return targets
}

// A peer can reach different destinations through different public IPs.
// The IP seen by the first reflector need not be the one used towards us.
// Split one birthday budget across the peer's verified changing exits,
// retaining the ordered prediction phase and the original source socket.
func probeTargets(pairs []pair, current pair, a action) []netip.AddrPort {
	exits := []group{current.remote}
	switch a.mode {
	case "mixed-birthday", "both-random-birthday", "cone-birthday-send":
		seen := map[string]bool{current.remote.Samples[0].IP: true}
		for _, p := range pairs {
			ip := p.remote.Samples[0].IP
			if p.local.socket == current.local.socket && p.remote.Family == 4 && !seen[ip] && classify(p.remote).kind >= linear {
				seen[ip] = true
				exits = append(exits, p.remote)
			}
		}
	}
	lists := make([][]uint16, len(exits))
	ips := make([]netip.Addr, len(exits))
	longest := 0
	for i, g := range exits {
		plan := a
		plan.guesses = a.guesses / len(exits)
		if i < a.guesses%len(exits) {
			plan.guesses++
		}
		ips[i] = netip.MustParseAddr(g.Samples[0].IP)
		lists[i] = destinations(g, plan)
		longest = max(longest, len(lists[i]))
	}
	var targets []netip.AddrPort
	for i := 0; i < longest; i++ {
		for j, ports := range lists {
			if i < len(ports) {
				targets = append(targets, netip.AddrPortFrom(ips[j], ports[i]))
			}
		}
	}
	return targets
}

func (x *exchange) loop(pairs []pair) bool {
	const cycle = 20 * time.Second
	const ipv6Lead = 1500 * time.Millisecond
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
	v6Paths, v4Paths := observedPaths(primary), observedPaths(backup)
	var v6Index, v4Index, checks int
	var sockets []*net.UDPConn
	var stable []netip.AddrPort
	var targets []netip.AddrPort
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
			if mode != "cone-birthday-send" && current.local != nil && c != current.local.socket {
				if x.recheck.conn == c {
					x.rechecksLeft = 0
				}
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
				checks = 0
				healthStarted = false
				x.pending = path{}
				x.rechecksLeft = 0
				rand.Read(x.local[:])
				continue
			}
			if x.pending.conn != nil {
				// Keep the nominated socket alive across phase changes while
				// retransmitting the commit, until its normal two-second expiry.
				continue
			}
			var p pair
			// Give globally routed IPv6 a head start, then allow a full IPv4
			// prediction/upgrade interval. Rotate interfaces on later epochs.
			if len(primary) > 0 && (len(backup) == 0 || elapsed < ipv6Lead) {
				p = primary[round%len(primary)]
			} else {
				p = backup[round%len(backup)]
				if len(primary) > 0 {
					elapsed -= ipv6Lead
				}
			}
			l, r := classify(p.local.group), classify(p.remote)
			ipv4 := p.remote.Family == 4
			if ipv4 && l.kind == cone && r.kind == cone && elapsed < limitedMappingWindow &&
				(samplesShareReflectorIP(p.local.group, ipv4Reflectors) || samplesShareReflectorIP(p.remote, ipv4Reflectors)) {
				// Check the observed endpoints from the original and fresh sockets
				// before committing the rest of the round to crossing probes.
				r.kind = unknown
			}
			// A failed recheck on one interface cannot rule out other routes.
			if elapsed >= 10*time.Second && !healthStarted && len(pairs) == 1 && len(p.local.reflectors) > 1 {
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
				targets = probeTargets(backup, p, a)
				stable = nil
				if ipv4 && a.fan > 0 && r.kind == cone {
					stable = stableTargets(backup, p)
				}
				if mode == "cone-birthday-send" {
					// Alternate across physical interfaces as well as the
					// initial pair. Share a single target list and send rate.
					sockets = []*net.UDPConn{p.local.socket}
					seen := map[*net.UDPConn]bool{p.local.socket: true}
					for _, candidate := range backup {
						if candidate.remote.ID == p.remote.ID && !seen[candidate.local.socket] &&
							classify(candidate.local.group).kind == cone {
							sockets = append(sockets, candidate.local.socket)
							seen[candidate.local.socket] = true
						}
					}
				}
				n = 0
				if len(sockets) == 0 {
					sockets = []*net.UDPConn{p.local.socket}
				}
				cooldown = probeCooldown(l, r, round)
				x.event("probe-start", event{
					"mode": mode, "family": p.remote.Family, "round": round + 1, "cooldownMs": cooldown.Milliseconds(),
					"localSamples": len(p.local.Samples), "localPorts": l.ports,
					"peerSamples": len(p.remote.Samples), "peerPorts": r.ports,
				})
			}
			if x.rechecksLeft > 0 && !now.Before(x.recheckAt) {
				x.send(x.recheck, ask, nonce{})
				x.rechecksLeft--
				x.recheckAt = now.Add(240 * time.Millisecond)
				continue
			}
			if elapsed < a.pause || len(targets) == 0 {
				continue
			}
			if !ipv4 {
				if x.send(v6Paths[v6Index%len(v6Paths)], ask, nonce{}) {
					v6Index++
				}
				continue
			}
			// Interleave the verified base paths within the existing packet
			// budget. Keep the first symmetric prediction sequence intact.
			checks++
			if len(v6Paths) > 0 && checks%16 == 0 {
				if x.send(v6Paths[v6Index%len(v6Paths)], ask, nonce{}) {
					v6Index++
				}
				continue
			}
			if (a.mode == "observed" && len(v4Paths) > 1 && checks%2 == 0) ||
				(checks%8 == 4 && (a.mode != "both-linear" || n >= len(targets))) {
				if x.send(v4Paths[v4Index%len(v4Paths)], ask, nonce{}) {
					v4Index++
				}
				continue
			}
			if len(sockets) <= a.fan {
				if c := x.bind(p.local.localIP); c != nil {
					sockets = append(sockets, c)
					x.listen(c)
				}
			}
			target := targets[(n/len(sockets))%len(targets)]
			if len(stable) > 1 {
				target = stable[(n%len(sockets)+n/len(sockets))%len(stable)]
			}
			if x.send(path{sockets[n%len(sockets)], target}, ask, nonce{}) {
				n++
			}
		}
	}
	return false
}
