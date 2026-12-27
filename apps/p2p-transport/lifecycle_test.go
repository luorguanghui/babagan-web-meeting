package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"net"
	"net/netip"
	"testing"
	"time"
)

func TestPhysicalSessionDoesNotBindAnUnlistedSource(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := &session{ctx: ctx, cancel: cancel, host: &host{}, sockets: map[*net.UDPConn]bool{},
		cmd: command{PhysicalSources: []physicalSource{{IP: netip.MustParseAddr("192.0.2.2"), Index: 17}}}}
	if conn := s.bind(netip.MustParseAddr("127.0.0.1")); conn != nil {
		s.release(conn)
		t.Fatal("physical P2P opened a socket on a source outside its interface list")
	}
}

func TestPhysicalIPv6SamplingCoversBothInterfaces(t *testing.T) {
	ips := []physicalSource{
		{netip.MustParseAddr("fd83::1"), 13}, {netip.MustParseAddr("fd83::2"), 13},
		{netip.MustParseAddr("fd83::3"), 13}, {netip.MustParseAddr("2606:4700::1"), 17},
		{netip.MustParseAddr("192.168.1.7"), 17},
	}
	got := physicalIPs(ips, false)
	if len(got) != 4 || got[0] != ips[0].IP || got[1] != ips[3].IP || got[3] != ips[1].IP {
		t.Fatalf("unexpected source order %v", got)
	}
	if retry := physicalIPs(ips, true); len(retry) != 1 || retry[0] != ips[4].IP {
		t.Fatal("IPv6 leaked into IPv4-only retry")
	}
}

func TestIPv6CollectionStatus(t *testing.T) {
	ips := []netip.Addr{netip.MustParseAddr("fd83::1")}
	bound := []bool{true}
	stun := reflector{server: 0, addr: netip.MustParseAddrPort("[2606:4700::1]:3478")}
	witness := reflector{server: -1, addr: netip.MustParseAddrPort("[2606:4700::1]:3479")}
	sample := &localGroup{group: group{Family: 6, Host: true}}
	for _, tc := range []struct {
		want   string
		refs   []reflector
		groups []*localGroup
	}{
		{"no-server", nil, nil},
		{"no-sample", []reflector{stun}, nil},
		{"no-witness", []reflector{stun}, []*localGroup{sample}},
		{"no-receipt", []reflector{stun, witness}, []*localGroup{sample}},
		{"receipt", []reflector{stun, witness}, []*localGroup{{group: group{Family: 6, Host: true, Proof: "present"}}}},
	} {
		if status := ipv6Status(ips, bound, tc.refs, tc.groups); status != tc.want {
			t.Errorf("got %s, want %s", status, tc.want)
		}
	}
	if ipv6Status(nil, nil, nil, nil) != "no-source" || ipv6Status(ips, []bool{false}, nil, nil) != "bind-failed" {
		t.Fatal("missing source and failed bind must remain distinguishable")
	}
}

func testCommand(url string) command {
	return command{ID: "session", Op: "start", Role: "viewer", Key: base64.RawURLEncoding.EncodeToString(make([]byte, 32)), Stun: []string{url}, LocalUfrag: "local", RemoteUfrag: "remote", RemotePwd: "abcdefghijklmnopqrstuvwxyz"}
}
func TestSTUNTimeoutAndRelease(t *testing.T) {
	c, e := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if e != nil {
		t.Fatal(e)
	}
	defer c.Close()
	ch := make(chan event, 8)
	h := &host{allowLocal: true, sessions: map[string]*session{}, emit: func(v event) { ch <- v }}
	h.handle(testCommand("stun:" + c.LocalAddr().String()))
	if result := take(t, ch, "closed"); result["reason"] != "no-stun-observation" {
		t.Fatal(result)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.sockets != 0 || len(h.sessions) != 0 {
		t.Fatal("failed sampling leaked resources")
	}
}
func TestPeerAuthorizationAndSessionIsolation(t *testing.T) {
	c := testCommand(reflectorFor(t))
	ch := make(chan event, 32)
	h := &host{allowLocal: true, sessions: map[string]*session{}, emit: func(v event) { ch <- v }}
	defer h.shutdown()
	h.handle(c)
	c.ID = "other"
	h.handle(c)
	events := []event{take(t, ch, "samples"), take(t, ch, "samples")}
	if events[0]["id"] == events[1]["id"] {
		t.Fatal(events)
	}
	h.handle(command{Op: "peer", ID: "session", Groups: events[0]["groups"].([]group), LocalIDs: []string{"unproved-interface"}})
	if got := take(t, ch, "closed"); got["id"] != "session" || got["reason"] != "no-same-family" {
		t.Fatal(got)
	}
	h.mu.Lock()
	alive := h.sessions["other"] != nil && len(h.sessions) == 1 && h.sockets == 1
	h.mu.Unlock()
	if !alive {
		t.Fatal("other session was disrupted")
	}
	h.handle(command{Op: "stop", ID: "other"})
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.sockets != 0 || len(h.sessions) != 0 {
		t.Fatal("cancellation leaked sockets")
	}
}
func TestTemporarySocketPromotionRetainsWinningFD(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	ch := make(chan event, 16)
	h := &host{allowLocal: true, sessions: map[string]*session{}, emit: func(e event) { ch <- e }}
	s := &session{ctx: ctx, cancel: cancel, host: h, cmd: testCommand("stun:localhost"), sockets: map[*net.UDPConn]bool{}}
	h.sessions[s.cmd.ID] = s
	defer h.shutdown()
	ip := netip.MustParseAddr("127.0.0.1")
	base := s.bind(ip)
	winning := s.bind(ip)
	loser := s.bind(ip)
	other, e := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if e != nil {
		t.Fatal(e)
	}
	defer other.Close()
	x := &exchange{session: s}
	if !x.adopt(path{winning, other.LocalAddr().(*net.UDPAddr).AddrPort()}, nonce{}) {
		t.Fatal("adoption failed")
	}
	b := x.adopted.Load()
	if b.winner.conn != winning {
		t.Fatal("winner was rebound")
	}
	for _, c := range []*net.UDPConn{base, loser} {
		if _, e = c.WriteToUDPAddrPort([]byte{0}, b.winner.peer); e == nil {
			t.Fatal("unused socket left open")
		}
	}
}

func TestInvalidLocalICERejectedByRunningAdapter(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	h := &host{sessions: map[string]*session{}, emit: func(event) {}}
	s := &session{ctx: ctx, cancel: cancel, cmd: testCommand("stun:localhost"), host: h, sockets: map[*net.UDPConn]bool{}}
	h.sessions[s.cmd.ID] = s
	defer h.shutdown()
	ip := netip.MustParseAddr("127.0.0.1")
	winner, adapter := s.bind(ip), s.bind(ip)
	other, e := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if e != nil {
		t.Fatal(e)
	}
	defer other.Close()
	b := newBridge(s, path{winner, other.LocalAddr().(*net.UDPAddr).AddrPort()}, adapter, nonce{})
	// Exercise the same packet loop that starts only after qualification.
	go b.localLoop()
	local, e := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if e != nil {
		t.Fatal(e)
	}
	defer local.Close()
	payload, _ := binding("remote:local")
	payload = appendAttr(payload, 8, make([]byte, 20))
	local.WriteToUDPAddrPort(payload, b.adapter.LocalAddr().(*net.UDPAddr).AddrPort())
	other.SetReadDeadline(time.Now().Add(time.Millisecond * 100))
	buf := make([]byte, 100)
	if _, _, e = other.ReadFromUDPAddrPort(buf); e == nil {
		t.Fatal("invalid ICE reached peer")
	}
	start := len(payload) - 24
	mac := hmac.New(sha1.New, []byte(s.cmd.RemotePwd))
	mac.Write(payload[:start])
	copy(payload[start+4:], mac.Sum(nil))
	local.WriteToUDPAddrPort(payload, adapter.LocalAddr().(*net.UDPAddr).AddrPort())
	other.SetReadDeadline(time.Now().Add(time.Second))
	n, src, e := other.ReadFromUDPAddrPort(buf)
	if e != nil || !bytes.Equal(buf[:n], payload) || src != winner.LocalAddr().(*net.UDPAddr).AddrPort() {
		t.Fatal("valid ICE did not traverse the original socket", e)
	}
}
func TestWitnessAndTransactionBinding(t *testing.T) {
	_, tx := binding("")
	resp := make([]byte, 20)
	binary.BigEndian.PutUint16(resp, 0x101)
	binary.BigEndian.PutUint32(resp[4:], cookie)
	copy(resp[8:], tx[:])
	ip := netip.MustParseAddr("2001:db8::42").As16()
	encoded := make([]byte, 20)
	encoded[1] = 2
	binary.BigEndian.PutUint16(encoded[2:], 55234^uint16(cookie>>16))
	for i, b := range ip {
		encoded[4+i] = b ^ resp[4+i]
	}
	proof := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{3}, 32))
	resp = appendAttr(resp, 0x20, encoded)
	resp = appendAttr(resp, 0xc061, []byte(proof))
	addr, p, ok := mapped(resp, tx)
	if !ok || addr.String() != "[2001:db8::42]:55234" || p != proof {
		t.Fatalf("%v %q %t", addr, p, ok)
	}
	tx[0] ^= 1
	if _, _, ok = mapped(resp, tx); ok {
		t.Fatal("accepted unrelated transaction")
	}
}
func TestDeviceAndSessionBudgets(t *testing.T) {
	h := &host{}
	s := &session{}
	second := time.Now().Unix()
	h.second = second
	s.second = second
	s.packets = 100
	if h.permit(s, false) {
		t.Fatal("session cap exceeded")
	}
	s.packets = 0
	h.packets = 200
	if h.permit(s, true) {
		t.Fatal("device cap exceeded")
	}
	h.packets = 0
	s.total = 6200
	if h.permit(s, false) {
		t.Fatal("rounds exceeded cumulative cap")
	}
}

func TestProbeEndReasonSeparatesPacingFromExhaustion(t *testing.T) {
	h := &host{packets: 200, minutePackets: hostMinuteLimit, minute: time.Now().Unix()/60 - 1}
	s := &session{host: h, packets: 100}
	if got := s.probeEndReason(); got != "probe-timeout" {
		t.Fatal("per-second pacing or an expired quota was misreported", got)
	}
	h.minute = time.Now().Unix() / 60
	if got := s.probeEndReason(); got != "probe-packet-budget-exhausted" {
		t.Fatal("missed host exhaustion", got)
	}
	h.minutePackets = 0
	s.total = sessionPacketLimit
	if got := s.probeEndReason(); got != "probe-packet-budget-exhausted" {
		t.Fatal("missed session exhaustion", got)
	}
}

func TestDTLS13UnifiedRecord(t *testing.T) {
	for bits := 0; bits < 32; bits++ {
		record := make([]byte, 24)
		record[0] = 0x20 | byte(bits)
		if kind := packetKind(record); kind != "dtls" {
			t.Fatalf("DTLS 1.3 header %x classified %q", record[0], kind)
		}
	}
}

func TestLibniceResponseUsername(t *testing.T) {
	const password = "test-remote-ice-password"
	// The Binding transaction is validated separately by the bridge.
	for _, echo := range []string{"", "remote:local", "wrong-generation"} {
		msg, _ := binding(echo)
		binary.BigEndian.PutUint16(msg, 0x101)
		offset := len(msg)
		msg = appendAttr(msg, 8, make([]byte, 20))
		h := hmac.New(sha1.New, []byte(password))
		h.Write(msg[:offset])
		copy(msg[offset+4:], h.Sum(nil))
		if got := iceAuth(msg, 0x101, "remote:local", password); got != (echo != "wrong-generation") {
			t.Fatalf("echo %q accepted=%v", echo, got)
		}
	}
}

func TestWitnessedIPv6MappingFromULA(t *testing.T) {
	bound := netip.MustParseAddrPort("[fd83:1234::5]:50000")
	mapped := netip.MustParseAddrPort("[2606:4700:4700::1111]:42001")
	proof := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32))
	g := virtualIPv6Group(bound, true, "nic0", mapped, proof)
	if g == nil || !g.Host || g.Proof != proof || !validGroups([]group{*g}, 1, false) ||
		g.Samples[0] != (sample{Server: -1, IP: mapped.Addr().String(), Port: 42001}) {
		t.Fatalf("missing exact witnessed IPv6 mapping: %+v", g)
	}
	if virtualIPv6Group(bound, true, "nic0", mapped, "") != nil {
		t.Fatal("ordinary STUN observation promoted without a receipt")
	}
	for _, addr := range []string{"[fd83::1]:42001", "[fe80::1]:42001", "[2606:4700::1]:80", "8.8.8.8:42001"} {
		if virtualIPv6Group(bound, true, "nic0", netip.MustParseAddrPort(addr), proof) != nil {
			t.Fatalf("invalid witness endpoint accepted: %s", addr)
		}
	}
}

func TestUntranslatedIPv6HostWithoutReflector(t *testing.T) {
	addr := netip.MustParseAddrPort("[2606:4700:4700::1111]:40000")
	host := virtualIPv6Group(addr, false, "nic0", netip.AddrPort{}, "")
	if host == nil || !host.Host || !validGroups([]group{*host}, 1, false) || host.Samples[0].Server != -1 {
		t.Fatalf("missing host group %v", host)
	}
	if virtualIPv6Group(addr, true, "nat66", netip.AddrPort{}, "") != nil {
		t.Fatal("NAT66 misclassified as an untranslated host")
	}
	if virtualIPv6Group(netip.MustParseAddrPort("[fd00::1]:40000"), false, "ula", netip.AddrPort{}, "") != nil {
		t.Fatal("ULA exposed as a global host")
	}
	g := *host
	g.Host = false
	if validGroups([]group{g}, 1, false) {
		t.Fatal("synthetic server id accepted on ordinary STUN group")
	}
	l := &localGroup{group: *host}
	p := pair{local: l, remote: *host}
	if pairPriority(p) >= pairPriority(pair{local: &localGroup{group: groupFor(4000, 4000)}, remote: groupFor(4001, 4001)}) {
		t.Fatal("direct IPv6 did not take precedence")
	}
}
