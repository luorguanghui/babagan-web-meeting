package main

import (
	"crypto/rand"
	"encoding/binary"
	"net/netip"
	"sort"
	"time"
)

type sample struct {
	Server int    `json:"server"`
	IP     string `json:"ip"`
	Port   int    `json:"port"`
}

type group struct {
	Host      bool     `json:"host,omitempty"`
	ID        string   `json:"id"`
	Family    int      `json:"family"`
	Samples   []sample `json:"samples"`
	Proof     string   `json:"proof,omitempty"`
	ProofPort int      `json:"proofPort,omitempty"`
}

type natKind int

const (
	unknown natKind = iota
	cone
	linear
	randomSymmetric
)

type mapping struct {
	kind              natKind
	last, step, ports int
}

func classify(g group) mapping {
	if g.Host && len(g.Samples) == 1 {
		return mapping{kind: cone, last: g.Samples[0].Port, ports: 1}
	}
	seen := make(map[int]bool)
	distinct := make(map[int]bool)
	var ports []int
	for _, s := range g.Samples {
		if !seen[s.Server] {
			seen[s.Server] = true
			ports = append(ports, s.Port)
			distinct[s.Port] = true
		}
	}
	if len(ports) == 0 {
		return mapping{}
	}
	m := mapping{last: ports[len(ports)-1], ports: len(distinct)}
	if len(ports) < 2 {
		if g.Family == 4 && g.ProofPort == m.last {
			// STUN and the separately authenticated witness port agree.
			m.kind = cone
		}
		return m
	}
	step := ports[1] - ports[0]
	constant := true
	for i := 2; i < len(ports); i++ {
		if ports[i]-ports[i-1] != step {
			constant = false
		}
	}
	switch {
	case constant && step == 0:
		m.kind = cone
	case len(distinct) < 3: // Two distinct external ports cannot establish a predictable stride.
	case constant:
		m.kind = linear
		m.step = step
	default:
		m.kind = randomSymmetric
	}
	return m
}

// Equal mappings on different ports of one reflector do not establish that
// the mapping stays the same when sending to a different IP address.
func samplesShareReflectorIP(g group, reflectorIPs map[int]netip.Addr) bool {
	first := reflectorIPs[g.Samples[0].Server]
	if !first.IsValid() {
		return false
	}
	for _, sample := range g.Samples[1:] {
		if reflectorIPs[sample.Server] != first {
			return false
		}
	}
	return true
}

type pair struct {
	local  *localGroup
	remote group
}

func pairPriority(p pair) int {
	if p.local.Host && p.remote.Host {
		return -150
	}
	a, b := classify(p.local.group).kind, classify(p.remote).kind
	if a > b {
		a, b = b, a
	}
	weight := 70
	switch {
	case a == cone && b == cone:
		// With several physical uplinks, prefer a stable mapping on both
		// ends before spending a round on a destination-dependent one.
		weight = 0
	case a == cone && b == linear:
		weight = 10
	case a == cone && b == randomSymmetric:
		weight = 20
	case a == linear && b == linear:
		weight = 40
	case a == linear && b == randomSymmetric:
		weight = 50
	case a == randomSymmetric && b == randomSymmetric:
		weight = 60
	}
	if p.remote.Family == 6 {
		weight -= 100
	}
	return weight
}
func orderedPairs(local []*localGroup, remote []group, sharer bool) []pair {
	var pairs []pair
	for _, l := range local {
		for _, r := range remote {
			if l.Family == r.Family && len(l.Samples) > 0 && len(r.Samples) > 0 {
				pairs = append(pairs, pair{l, r})
			}
		}
	}
	sort.SliceStable(pairs, func(i, j int) bool {
		a, b := pairs[i], pairs[j]
		if ap, bp := pairPriority(a), pairPriority(b); ap != bp {
			return ap < bp
		}
		if sharer {
			if a.local.ID != b.local.ID {
				return a.local.ID < b.local.ID
			}
			return a.remote.ID < b.remote.ID
		}
		if a.remote.ID != b.remote.ID {
			return a.remote.ID < b.remote.ID
		}
		return a.local.ID < b.local.ID
	})
	return pairs
}

type action struct {
	mode         string
	fan, guesses int
	prediction   bool
	stagger      bool
	pause        time.Duration
}

func selectAction(local, remote mapping, sharer bool, round int, elapsed time.Duration, ipv4, v6Direct bool) action {
	if v6Direct || !ipv4 {
		return action{mode: "observed"}
	}
	// Port-restricted filtering needs overlapping checks from the same two
	// sockets. Don't scatter the first packets across unrelated mappings.
	if local.kind == cone && remote.kind == cone && elapsed < time.Second {
		return action{mode: "observed"}
	}
	if local.kind == unknown || remote.kind == unknown {
		if elapsed >= 3*time.Second {
			// Try changing the local NAT mapping while staying on the peer's observed ports.
			return action{mode: "observed-source-retry", fan: 12}
		}
		return action{mode: "observed"}
	}
	// A changing port on one side does not mean the other side needs
	// guessing. Give the verified endpoints an immediate, coordinated
	// attempt, then vary only the source on the unstable side.
	if elapsed < 3*time.Second &&
		(local.kind == randomSymmetric && remote.kind == cone || local.kind == cone && remote.kind == randomSymmetric) {
		if local.kind == randomSymmetric && elapsed >= time.Second {
			// Open the existing socket budget before the peer's first
			// birthday pass, so early guesses have live mappings to hit.
			return action{mode: "observed-source-retry", fan: 150}
		}
		return action{mode: "observed"}
	}
	if elapsed < 5*time.Second {
		switch {
		case local.kind == cone && remote.kind == linear:
			return action{mode: "cone-predict", guesses: 50, prediction: true}
		case local.kind == linear && remote.kind == cone:
			return action{mode: "linear-to-cone"}
		case local.kind == linear && remote.kind == linear:
			return action{mode: "both-linear", guesses: 12, prediction: true, stagger: sharer}
		}
	}
	switch {
	case local.kind == cone && remote.kind == cone:
		if sharer == (round%2 == 0) {
			return action{mode: "cone-cross-send", guesses: 250}
		}
		return action{mode: "cone-cross-bind", fan: 150}
	case local.kind == cone:
		return action{mode: "cone-birthday-send", guesses: 500}
	case remote.kind == cone:
		return action{mode: "symmetric-birthday-bind", fan: 150, pause: 2 * time.Second}
	case local.kind == linear || remote.kind == linear:
		return action{mode: "mixed-birthday", guesses: 100}
	default:
		return action{mode: "both-random-birthday", guesses: 100}
	}
}

// A busy allocator can skip a port and then resume its stride. Only use
// this as a short prefix of an existing birthday plan. It never changes
// the NAT classification, fan-out, cooldown or number of destinations.
func recentStride(g group, m mapping) int {
	if m.kind == linear {
		return m.step
	}
	if m.kind != randomSymmetric || len(g.Samples) < 4 {
		return 0
	}
	p := g.Samples[len(g.Samples)-4:]
	first, middle, last := p[1].Port-p[0].Port, p[2].Port-p[1].Port, p[3].Port-p[2].Port
	if last != 0 && last >= -16 && last <= 16 {
		if middle == last && first >= -32 && first <= 32 && first*last > 0 {
			return last
		}
		if first == last && middle == 2*last {
			return last
		}
	}
	// A single missing response can leave a double gap at the end too.
	if first != 0 && first >= -16 && first <= 16 && middle == first && last == 2*first {
		return first
	}
	return 0
}

// Some allocators randomize only within a small port block. Reserve a
// minority of the existing guesses for that block when four distinct
// observations agree. Keep the rest uniformly distributed.
func observedBlock(g group, m mapping) uint16 {
	if g.Family != 4 || m.kind != randomSymmetric || m.ports < 4 {
		return 0
	}
	base := m.last &^ 1023
	for _, sample := range g.Samples {
		if sample.Port&^1023 != base {
			return 0
		}
	}
	return uint16(base)
}

func destinations(g group, a action) []uint16 {
	ports := make([]uint16, 0, len(g.Samples)+a.guesses)
	seen := map[uint16]bool{}
	add := func(p uint16) {
		if p >= 1024 && !seen[p] {
			ports = append(ports, p)
			seen[p] = true
		}
	}
	observed := func() {
		for _, s := range g.Samples {
			add(uint16(s.Port))
		}
	}
	m := classify(g)
	block := observedBlock(g, m)
	if !a.prediction && a.guesses > 0 && g.Family == 4 {
		// A destination-dependent mapping may use up the predicted port
		// on our very first packet. Try the strongest hypothesis first.
		if step := recentStride(g, m); step != 0 {
			for i := 1; i <= min(3, a.guesses); i++ {
				if p := m.last + step*i; p >= 1024 && p <= 65535 {
					add(uint16(p))
				}
			}
			a.guesses -= len(ports)
		}
	}
	if a.mode != "both-linear" {
		observed()
	}
	for i := 1; i <= a.guesses; i++ {
		if a.prediction {
			// With destination-dependent mappings, identical schedules stay
			// out of phase forever if either allocator skipped a slot. Keep
			// +1,+2,+3, then let only the sharer try +5,+7,... while the
			// viewer continues +4,+5,... (also works with older viewers).
			offset := i
			if a.stagger && i > 3 {
				offset += i - 3
			}
			if p := m.last + m.step*offset; p >= 1024 && p <= 65535 {
				add(uint16(p))
			}
		} else {
			var v [2]byte
			for {
				if _, e := rand.Read(v[:]); e != nil {
					return ports
				}
				p := binary.BigEndian.Uint16(v[:])
				if block != 0 && i%4 == 0 {
					p = block | (p & 1023)
				}
				if p >= 1024 && !seen[p] {
					add(p)
					break
				}
			}
		}
	}
	if a.mode == "both-linear" {
		observed()
	}
	return ports
}

func validGroups(in []group, stunCount int, allowLocal bool) bool {
	if len(in) == 0 || len(in) > 16 {
		return false
	}
	ids := map[string]bool{}
	for _, g := range in {
		if len(g.ID) == 0 || len(g.ID) > 64 || ids[g.ID] || len(g.Samples) == 0 || len(g.Samples) > 8 {
			return false
		}
		ids[g.ID] = true
		servers := map[int]bool{}
		for _, s := range g.Samples {
			ip, e := netip.ParseAddr(s.IP)
			if e != nil || ip.Zone() != "" || ip.Is4In6() || g.Family != family(ip) || s.IP != g.Samples[0].IP {
				return false
			}
			if g.Host {
				if g.Family != 6 || len(g.Samples) != 1 || s.Server != -1 || !publicPeerIP(ip) {
					return false
				}
			} else if s.Server < 0 || s.Server >= stunCount || servers[s.Server] {
				return false
			}
			if s.Port < 1024 || s.Port > 65535 {
				return false
			}
			if !allowLocal && !publicPeerIP(ip) {
				return false
			}
			servers[s.Server] = true
		}
	}
	return true
}

var excludedNetworks = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"), netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("224.0.0.0/3"), netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
}
var globalIPv6 = netip.MustParsePrefix("2000::/3")

func publicPeerIP(ip netip.Addr) bool {
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Is6() && !globalIPv6.Contains(ip) {
		return false
	}
	for _, network := range excludedNetworks {
		if network.Contains(ip) {
			return false
		}
	}
	return true
}
