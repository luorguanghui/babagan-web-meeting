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
	URL   string `json:"url"`
	Token string `json:"token"`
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
	for _, rr := range results {
		for _, r := range rr {
			if !seen[r.addr] || r.server == -1 {
				out = append(out, r)
				seen[r.addr] = true
			}
		}
	}
	return out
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
			// resolve selects at most one witness per address family. Its
			// IPv6 receipt covers the whole mapped endpoint, including the port.
			var witnessed netip.AddrPort
			var receipt string
			var groups []*localGroup
			bound := socket.LocalAddr().(*net.UDPAddr).AddrPort()
			translated := false
			for _, r := range refs {
				if ctx.Err() != nil || family(r.addr.Addr()) != family(ip) {
					continue
				}
				result, proof, ok := s.observe(ctx, socket, r)
				if !ok || family(result.Addr()) != family(ip) {
					continue
				}
				if result != bound {
					translated = true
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
	sort.SliceStable(out, func(i, j int) bool { return out[i].Family > out[j].Family })
	if s.cmd.IPv4Only {
		return out, ""
	}
	return out, ipv6Status(ips, boundSockets, refs, out)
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

func (s *session) observe(ctx context.Context, conn *net.UDPConn, r reflector) (netip.AddrPort, string, bool) {
	request, id := binding(r.token)
	var packet [1200]byte
	for _, timeout := range []time.Duration{250 * time.Millisecond, 500 * time.Millisecond} {
		if ctx.Err() != nil || !s.host.permit(s, false) {
			return netip.AddrPort{}, "", false
		}
		if _, e := conn.WriteToUDPAddrPort(request, r.addr); e != nil {
			return netip.AddrPort{}, "", false
		}
		conn.SetReadDeadline(time.Now().Add(timeout))
		for ctx.Err() == nil {
			n, src, e := conn.ReadFromUDPAddrPort(packet[:])
			if e != nil {
				break
			}
			if src != r.addr {
				continue
			}
			if addr, proof, ok := mapped(packet[:n], id); ok {
				return addr, proof, true
			}
		}
	}
	return netip.AddrPort{}, "", false
}
