package main

import (
	"context"
	"encoding/base64"
	"fmt"
	"net"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type witness struct {
	URL     string `json:"url"`
	IPv4URL string `json:"ipv4Url,omitempty"`
	Token   string `json:"token"`
}
type resolved struct {
	Server int    `json:"server"`
	IP     string `json:"ip"`
}
type reflector struct {
	server int
	addr   netip.AddrPort
	token  string
}
type localGroup struct {
	group
	socket     *net.UDPConn
	localIP    netip.Addr
	reflectors []reflector
}

func splitSTUN(uri string) (string, uint16, bool) {
	if !strings.HasPrefix(uri, "stun:") {
		return "", 0, false
	}
	h := strings.TrimPrefix(uri, "stun:")
	if len(h) == 0 || strings.ContainsAny(h, "/?#@%\x00\r\n\t ") {
		return "", 0, false
	}
	host, port, e := net.SplitHostPort(h)
	if e != nil {
		if strings.Contains(h, ":") && !strings.HasSuffix(h, "]") {
			return "", 0, false
		}
		host = strings.Trim(h, "[]")
		port = "3478"
	}
	n, e := strconv.ParseUint(port, 10, 16)
	return host, uint16(n), e == nil && n != 0 && host != ""
}
func family(ip netip.Addr) int {
	if ip.Is4() {
		return 4
	}
	return 6
}
func network(ip netip.Addr) string {
	if ip.Is4() {
		return "udp4"
	}
	return "udp6"
}
func (s *session) resolve(ctx context.Context) []reflector {
	targets := append([]string(nil), s.cmd.Stun...)
	if s.cmd.Witness != nil {
		targets = append(targets, s.cmd.Witness.URL)
	}
	results := make([][]reflector, len(targets))
	var wg sync.WaitGroup
	for i, v := range targets {
		wg.Add(1)
		go func() {
			defer wg.Done()
			host, port, ok := splitSTUN(v)
			if !ok {
				return
			}
			server := i
			token := ""
			if i >= len(s.cmd.Stun) {
				server = -1
				token = s.cmd.Witness.Token
			}
			var ips []netip.Addr
			for _, r := range s.cmd.Resolved {
				if r.Server == server {
					if ip, e := netip.ParseAddr(r.IP); e == nil {
						ips = append(ips, ip)
					}
				}
			}
			if len(ips) == 0 {
				ips, _ = net.DefaultResolver.LookupNetIP(ctx, "ip", host)
			}
			seen := map[int]bool{}
			for _, ip := range ips {
				ip = ip.Unmap()
				if ip.IsUnspecified() || ip.IsMulticast() || ip.Zone() != "" || ip.IsLinkLocalUnicast() || s.cmd.IPv4Only && !ip.Is4() || seen[family(ip)] {
					continue
				}
				if !s.host.allowLocal && !ip.IsGlobalUnicast() {
					continue
				}
				seen[family(ip)] = true
				results[i] = append(results[i], reflector{server: server, addr: netip.AddrPortFrom(ip, port), token: token})
			}
		}()
	}
	wg.Wait()
	var out []reflector
	seen := map[netip.AddrPort]bool{}
	// Send the witness request before the ordinary sequence. A mapping
	// created after the last STUN sample would shift a linear prediction.
	if s.cmd.Witness != nil {
		out = append(out, results[len(targets)-1]...)
		results = results[:len(targets)-1]
		// Numeric address supplied by the API. Do not reuse the primary
		// witness's DNS hint or send this ticket to any ordinary reflector.
		if host, port, ok := splitSTUN(s.cmd.Witness.IPv4URL); ok {
			if ip, err := netip.ParseAddr(host); err == nil && ip.Is4() && (publicPeerIP(ip) || s.host.allowLocal) {
				out = append(out, reflector{server: -2, addr: netip.AddrPortFrom(ip, port), token: s.cmd.Witness.Token})
			}
		}
	}
	for _, rr := range results {
		for _, r := range rr {
			if !seen[r.addr] {
				out = append(out, r)
				seen[r.addr] = true
			}
		}
	}
	return out
}

// The signaling contract admits sixteen groups. Preserve witnessed exits
// and at least one group per family before filling from the remaining list.
func limitGroups(groups []*localGroup) []*localGroup {
	if len(groups) <= 16 {
		return groups
	}
	sort.SliceStable(groups, func(i, j int) bool {
		return groups[i].Proof != "" && groups[j].Proof == ""
	})
	for i, g := range groups {
		if g.Family != groups[0].Family {
			if i >= 16 {
				groups[15] = g
			}
			break
		}
	}
	return groups[:16]
}

func interfaces(refs []reflector, allowLocal, ipv4Only bool) []netip.Addr {
	var ips []netip.Addr
	count := map[int]int{}
	seen := map[netip.Addr]bool{}
	add := func(ip netip.Addr) {
		ip = ip.Unmap()
		f := family(ip)
		if seen[ip] || count[f] >= 3 || ip.IsUnspecified() || ip.Zone() != "" || !ip.IsGlobalUnicast() && !(allowLocal && ip.IsLoopback()) {
			return
		}
		seen[ip] = true
		count[f]++
		ips = append(ips, ip)
	}
	// Discover the kernel-selected interface first. This works on Android versions
	// which restrict interface enumeration for unprivileged applications.
	for _, r := range refs {
		c, e := net.DialUDP(network(r.addr.Addr()), nil, net.UDPAddrFromAddrPort(r.addr))
		if e == nil {
			add(c.LocalAddr().(*net.UDPAddr).AddrPort().Addr())
			c.Close()
		}
	}
	usable := map[int]bool{}
	for _, r := range refs {
		usable[family(r.addr.Addr())] = true
	}
	if !allowLocal {
		addrs, _ := net.InterfaceAddrs()
		for _, a := range addrs {
			p, e := netip.ParsePrefix(a.String())
			if e == nil && (usable[family(p.Addr())] || !ipv4Only && p.Addr().Is6() && publicPeerIP(p.Addr())) {
				add(p.Addr())
			}
		}
		if !ipv4Only && count[6] == 0 {
			// A UDP connect only asks the kernel for its preferred source; no
			// datagram is emitted. This also works when Android hides netlink.
			c, e := net.DialUDP("udp6", nil, &net.UDPAddr{IP: net.ParseIP("2001:db8::1"), Port: 9})
			if e == nil {
				ip := c.LocalAddr().(*net.UDPAddr).AddrPort().Addr()
				c.Close()
				if publicPeerIP(ip) {
					add(ip)
				}
			}
		}
	}
	return ips
}

// Reserve a slot per physical interface before adding temporary addresses.
// Otherwise three ULAs on one NIC can crowd out another NIC's global IPv6.
func physicalIPs(sources []physicalSource, ipv4Only bool) []netip.Addr {
	var ips []netip.Addr
	count := map[int]int{}
	seen := map[netip.Addr]bool{}
	used := map[int]map[uint32]bool{4: {}, 6: {}}
	for _, extra := range []bool{false, true} {
		for _, source := range sources {
			ip := source.IP
			f := family(ip)
			if count[f] >= 3 || seen[ip] || (ipv4Only && f == 6) || (!extra && used[f][source.Index]) {
				continue
			}
			ips = append(ips, ip)
			count[f]++
			seen[ip] = true
			used[f][source.Index] = true
		}
	}
	return ips
}

// Report only the collection stage. An observed receipt still needs server
// verification and does not imply that the peer has a usable IPv6 path.
func ipv6Status(ips []netip.Addr, bound []bool, refs []reflector, groups []*localGroup) string {
	source, socket, server, witness, sample := false, false, false, false, false
	for i, ip := range ips {
		if ip.Is6() {
			source = true
			socket = socket || bound[i]
		}
	}
	if !source {
		return "no-source"
	}
	if !socket {
		return "bind-failed"
	}
	for _, r := range refs {
		if r.addr.Addr().Is6() {
			server = true
			witness = witness || r.server == -1
		}
	}
	for _, g := range groups {
		if g.Family == 6 {
			sample = true
			if g.Host && g.Proof != "" {
				return "receipt"
			}
		}
	}
	switch {
	case !server:
		return "no-server"
	case !sample:
		return "no-sample"
	case !witness:
		return "no-witness"
	default:
		return "no-receipt"
	}
}

func (s *session) gather(ctx context.Context) ([]*localGroup, string) {
	resolveCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	refs := s.resolve(resolveCtx)
	cancel()
	var ips []netip.Addr
	if s.cmd.PhysicalSources == nil {
		ips = interfaces(refs, s.host.allowLocal, s.cmd.IPv4Only)
	} else {
		ips = physicalIPs(s.cmd.PhysicalSources, s.cmd.IPv4Only)
	}
	got := make([][]*localGroup, len(ips))
	boundSockets := make([]bool, len(ips))
	var wg sync.WaitGroup
	for i, ip := range ips {
		wg.Add(1)
		go func() {
			defer wg.Done()
			socket := s.bind(ip)
			if socket == nil {
				return
			}
			boundSockets[i] = true
			byAddress := map[netip.Addr]*localGroup{}
			var witnessed netip.AddrPort
			var receipt string
			var groups []*localGroup
			bound := socket.LocalAddr().(*net.UDPAddr).AddrPort()
			translated := false
			var targets []reflector
			for _, r := range refs {
				if family(r.addr.Addr()) == family(ip) {
					targets = append(targets, r)
				}
			}
			observations, _ := s.observeAll(ctx, socket, targets)
			for _, observation := range observations {
				r, result, proof := observation.reflector, observation.endpoint, observation.proof
				if family(result.Addr()) != family(ip) {
					continue
				}
				if result != bound {
					translated = true
				}
				if r.server == -2 {
					continue
				}
				if r.server == -1 {
					if raw, e := base64.RawURLEncoding.DecodeString(proof); e == nil && len(raw) == 32 {
						witnessed, receipt = result, proof
					}
					continue
				}
				if result.Port() < 1024 {
					continue
				}
				g := byAddress[result.Addr()]
				if g == nil {
					g = &localGroup{group: group{ID: fmt.Sprintf("n%d-%d", i, len(groups)), Family: family(ip)}, localIP: ip, socket: socket}
					byAddress[result.Addr()] = g
					groups = append(groups, g)
				}
				g.Samples = append(g.Samples, sample{Server: r.server, IP: result.Addr().String(), Port: int(result.Port())})
				g.reflectors = append(g.reflectors, r)
			}
			if g := byAddress[witnessed.Addr()]; g != nil {
				g.Proof = receipt
			}
			if ip.Is4() && s.cmd.Witness != nil && s.cmd.Witness.IPv4URL != "" {
				attachIPv4Receipts(byAddress, observations)
				if recovered := s.recheckExit(ctx, ip, groups, targets, observations); recovered != nil {
					groups = append(groups, recovered)
				}
			}
			if host := virtualIPv6Group(bound, translated, fmt.Sprintf("n%d-host", i), witnessed, receipt); host != nil {
				entry := &localGroup{group: *host, socket: socket, localIP: ip}
				if g := byAddress[netip.MustParseAddr(host.Samples[0].IP)]; g != nil {
					entry.reflectors = g.reflectors
				}
				groups = append([]*localGroup{entry}, groups...)
			}
			socket.SetReadDeadline(time.Time{})
			if len(groups) == 0 {
				s.release(socket)
			}
			got[i] = groups
		}()
	}
	wg.Wait()
	var out []*localGroup
	for _, gg := range got {
		out = append(out, gg...)
	}
	if s.cmd.RetryRound >= 2 && s.cmd.IPv4Only && s.cmd.Witness != nil {
		if spare := s.retryMapping(ctx, refs, out); spare != nil {
			out = append(out, spare)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Family > out[j].Family })
	if s.cmd.IPv4Only {
		return out, ""
	}
	return out, ipv6Status(ips, boundSockets, refs, out)
}

// Receipts are per socket and per egress IP, even when two addresses
// originate on the same NIC. Preserve the ordinary STUN sample order.
func attachIPv4Receipts(groups map[netip.Addr]*localGroup, observations []observation) {
	for _, o := range observations {
		if o.server >= 0 || o.endpoint.Port() < 1024 {
			continue
		}
		g := groups[o.endpoint.Addr()]
		if g == nil || g.ProofPort != 0 {
			continue
		}
		if raw, err := base64.RawURLEncoding.DecodeString(o.proof); err == nil && len(raw) == 32 {
			g.Proof = o.proof
			g.ProofPort = int(o.endpoint.Port())
		}
	}
}

// A return path can fail consistently for one source port. If an observed
// exit lacks its witness, retry once on a fresh socket and keep only the
// samples collected by that socket. Never transfer a proof to another port.
func (s *session) recheckExit(ctx context.Context, ip netip.Addr, groups []*localGroup, targets []reflector, observations []observation) *localGroup {
	var missing *localGroup
	for _, g := range groups {
		if classify(g.group).kind == linear {
			return nil
		}
		if g.Proof == "" && missing == nil {
			missing = g
		}
	}
	if missing == nil || ctx.Err() != nil {
		return nil
	}
	var retry []reflector
	for _, r := range targets {
		if r.server >= 0 {
			continue
		}
		answered := false
		for _, o := range observations {
			if o.server == r.server && o.proof != "" {
				answered = true
			}
		}
		if !answered {
			retry = append(retry, r)
		}
	}
	if len(retry) == 0 {
		return nil
	}
	conn := s.bind(ip)
	if conn == nil {
		return nil
	}
	observed, _ := s.observeAll(ctx, conn, append(retry, missing.reflectors...))
	addr := netip.MustParseAddr(missing.Samples[0].IP)
	g := &localGroup{group: group{ID: missing.ID + "-fresh", Family: 4}, socket: conn, localIP: ip}
	for _, o := range observed {
		if o.server >= 0 && o.endpoint.Addr() == addr && o.endpoint.Port() >= 1024 {
			g.Samples = append(g.Samples, sample{Server: o.server, IP: addr.String(), Port: int(o.endpoint.Port())})
			g.reflectors = append(g.reflectors, o.reflector)
		}
	}
	attachIPv4Receipts(map[netip.Addr]*localGroup{addr: g}, observed)
	if len(g.Samples) == 0 || g.Proof == "" || ctx.Err() != nil {
		s.release(conn)
		return nil
	}
	conn.SetReadDeadline(time.Time{})
	return g
}

// On a fresh retry, let both sides learn one more actual source port. This
// helps when a restricted filter admits only a specific public endpoint
// pair. Unadvertised fan sockets can't coordinate that pair on their own.
func (s *session) retryMapping(ctx context.Context, refs []reflector, groups []*localGroup) *localGroup {
	var primary *localGroup
	for _, g := range groups {
		if g.Family != 4 || g.Proof == "" {
			continue
		}
		if primary != nil || classify(g.group).kind == linear {
			// Already have alternate exits, or another binding could consume
			// the next port in a predictable allocation sequence.
			return nil
		}
		primary = g
	}
	if primary == nil || ctx.Err() != nil {
		return nil
	}
	var targets []reflector
	for _, r := range refs {
		if r.server == -1 && r.addr.Addr().Is4() {
			targets = append(targets, r)
			break
		}
	}
	if len(targets) == 0 {
		return nil
	}
	// Only repeat previously responsive STUN destinations. Include a
	// different host from the witness, even if the list begins with aliases.
	servers := independentReflectors(primary.reflectors)
	if len(servers) == 0 && len(primary.reflectors) > 0 && primary.reflectors[0].addr.Addr() != targets[0].addr.Addr() {
		servers = primary.reflectors[:1]
	}
	if len(servers) == 0 {
		return nil
	}
	conn := s.bind(primary.localIP)
	if conn == nil {
		return nil
	}
	observations, _ := s.observeAll(ctx, conn, append(targets, servers...))
	extra := verifiedRetryGroup(primary, observations)
	if extra == nil || ctx.Err() != nil {
		s.release(conn)
		return nil
	}
	conn.SetReadDeadline(time.Time{})
	// Only the negotiated multi-exit protocol admits proofPort. The
	// independent witness and all STUN responses agree on this socket.
	if s.cmd.Witness.IPv4URL != "" {
		extra.ProofPort = extra.Samples[0].Port
	}
	extra.socket = conn
	return extra
}

func verifiedRetryGroup(primary *localGroup, observations []observation) *localGroup {
	if len(observations) < 2 || observations[0].server != -1 {
		return nil
	}
	w := observations[0]
	if proof, err := base64.RawURLEncoding.DecodeString(w.proof); err != nil || len(proof) != 32 ||
		!w.endpoint.Addr().Is4() || w.endpoint.Port() < 1024 {
		return nil
	}
	addr, port := w.endpoint.Addr().String(), int(w.endpoint.Port())
	for _, sample := range primary.Samples {
		if sample.IP == addr && sample.Port == port {
			return nil
		}
	}
	g := &localGroup{group: group{Family: 4, ID: primary.ID + "-retry", Proof: w.proof}, localIP: primary.localIP}
	independent := false
	for _, o := range observations[1:] {
		if o.endpoint != w.endpoint || o.server < 0 {
			return nil
		}
		independent = independent || o.addr.Addr() != w.addr.Addr()
		g.Samples = append(g.Samples, sample{Server: o.server, IP: addr, Port: port})
		g.reflectors = append(g.reflectors, o.reflector)
	}
	if !independent {
		return nil
	}
	return g
}

func virtualIPv6Group(bound netip.AddrPort, translated bool, id string, witnessed netip.AddrPort, proof string) *group {
	endpoint := bound
	if bound.Addr().Is6() && bound.Addr().IsPrivate() && proof != "" {
		// Behind NAT66, keep the ULA-bound socket but offer only the exact
		// public endpoint reported by the witness for server verification.
		endpoint = witnessed
	} else if translated {
		return nil
	}
	ip := endpoint.Addr()
	if !ip.Is6() || !publicPeerIP(ip) || endpoint.Port() < 1024 {
		return nil
	}
	return &group{ID: id, Family: 6, Host: true, Proof: proof, Samples: []sample{{Server: -1, IP: ip.String(), Port: int(endpoint.Port())}}}
}

type observation struct {
	reflector
	endpoint netip.AddrPort
	proof    string
}

// Keep one reader on the actual media socket. Outstanding transactions
// share a timeout, so a dead reflector doesn't delay all following checks.
// Return in send order, never reply order. The bool distinguishes lost
// replies from an incomplete check (e.g. the host packet budget was busy).
func (s *session) observeAll(ctx context.Context, conn *net.UDPConn, refs []reflector) ([]observation, bool) {
	type transaction struct {
		observation
		request []byte
		id      txID
	}
	checks := make([]transaction, len(refs))
	for i, r := range refs {
		checks[i].reflector = r
		checks[i].request, checks[i].id = binding(r.token)
	}
	complete := true
	remaining := len(checks)
	var packet [1200]byte
	for _, timeout := range []time.Duration{250 * time.Millisecond, 500 * time.Millisecond} {
		if remaining == 0 || ctx.Err() != nil {
			break
		}
		for i := range checks {
			c := &checks[i]
			if c.endpoint.IsValid() {
				continue
			}
			if ctx.Err() != nil || !s.host.permit(s, false) {
				complete = false
				continue
			}
			if _, err := conn.WriteToUDPAddrPort(c.request, c.addr); err != nil {
				complete = false
			}
		}
		conn.SetReadDeadline(time.Now().Add(timeout))
		for remaining > 0 && ctx.Err() == nil {
			n, src, e := conn.ReadFromUDPAddrPort(packet[:])
			if e != nil {
				break
			}
			for i := range checks {
				c := &checks[i]
				if src != c.addr || c.endpoint.IsValid() {
					continue
				}
				if addr, proof, ok := mapped(packet[:n], c.id); ok && family(addr.Addr()) == family(src.Addr()) {
					c.endpoint, c.proof = addr, proof
					remaining--
					break
				}
			}
		}
	}
	var results []observation
	for _, c := range checks {
		if c.endpoint.IsValid() {
			results = append(results, c.observation)
		}
	}
	return results, complete && ctx.Err() == nil
}
