package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"net"
	"net/netip"

	"strings"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

func groupFor(ports ...int) group {
	g := group{ID: "a", Family: 4}
	for i, p := range ports {
		g.Samples = append(g.Samples, sample{i, "203.0.113.1", p})
	}
	return g
}
func TestBehaviorAndEpochs(t *testing.T) {
	for _, c := range []struct {
		ports []int
		want  natKind
		step  int
	}{
		{nil, unknown, 0}, {[]int{8000}, unknown, 0}, {[]int{8000, 8100}, unknown, 0}, {[]int{8000, 8000, 8100}, unknown, 0}, {[]int{8000, 8000}, cone, 0},
		{[]int{8003, 8002, 8001}, linear, -1}, {[]int{8000, 8010, 8020}, linear, 10}, {[]int{8000, 8017, 8004}, randomSymmetric, 0},
	} {
		got := classify(groupFor(c.ports...))
		if got.kind != c.want || got.step != c.step {
			t.Fatalf("%v -> %+v", c.ports, got)
		}
	}
	for _, c := range []struct {
		l, r  natKind
		owner bool
		round int
		age   time.Duration
		want  string
	}{
		{cone, linear, true, 0, 0, "cone-predict"}, {linear, cone, false, 0, 0, "linear-to-cone"},
		{cone, linear, true, 0, 6 * time.Second, "cone-birthday-send"}, {linear, cone, false, 0, 6 * time.Second, "symmetric-birthday-bind"},
		{linear, linear, true, 0, 0, "both-linear"}, {linear, linear, true, 0, 6 * time.Second, "mixed-birthday"},
		{linear, randomSymmetric, true, 0, 0, "mixed-birthday"}, {randomSymmetric, linear, false, 0, 0, "mixed-birthday"},
		{randomSymmetric, randomSymmetric, true, 0, 0, "both-random-birthday"},
		{cone, cone, true, 0, 0, "observed"}, {cone, cone, true, 1, 0, "observed"},
		{cone, cone, true, 0, time.Second, "cone-cross-send"}, {cone, cone, true, 1, time.Second, "cone-cross-bind"},
		{unknown, randomSymmetric, true, 0, 0, "observed"},
	} {
		if a := selectAction(mapping{kind: c.l}, mapping{kind: c.r}, c.owner, c.round, c.age, true, false); a.mode != c.want {
			t.Errorf("%+v got %s", c, a.mode)
		}
	}
	g := groupFor(12000, 12010, 12020)
	ports := destinations(g, action{mode: "cone-predict", guesses: 50, prediction: true})
	if len(ports) != 53 || ports[3] != 12030 || ports[52] != 12520 {
		t.Fatal(ports)
	}
	ports = destinations(g, action{guesses: 500})
	seen := map[uint16]bool{}
	for _, p := range ports {
		if p < 1024 || seen[p] {
			t.Fatal("invalid port", p)
		}
		seen[p] = true
	}
	if len(seen) != 503 {
		t.Fatal("missing port")
	}
	observed := selectAction(mapping{kind: cone}, mapping{kind: unknown}, true, 0, 3*time.Second, true, false)
	if ports := destinations(g, observed); len(ports) != len(g.Samples) || observed.fan != 12 {
		t.Fatalf("observed retry must keep the peer's sampled ports and cap local sockets: %v, %+v", ports, observed)
	}
	if ipv6 := selectAction(mapping{kind: unknown}, mapping{kind: cone}, true, 0, 3*time.Second, false, false); ipv6.mode != "observed" || ipv6.fan != 0 {
		t.Fatalf("IPv6 should keep probing the observed endpoints with the original socket: %+v", ipv6)
	}
}
func TestInvalidGroupsAndHandshake(t *testing.T) {
	g := groupFor(8888)
	g.Samples[0].IP = "127.0.0.1"
	if validGroups([]group{g}, 1, false) {
		t.Fatal("accepted loopback peer")
	}
	g.Samples[0].IP = "2001:db8::1"
	if validGroups([]group{g}, 1, false) {
		t.Fatal("accepted cross family")
	}
	g = groupFor(5000, 5003)
	g.Samples[1].Server = 0
	if validGroups([]group{g}, 2, true) {
		t.Fatal("duplicate reflector accepted")
	}
	a := exchange{session: &session{key: bytes.Repeat([]byte{9}, 32)}, sharer: true}
	b := exchange{session: &session{key: bytes.Repeat([]byte{9}, 32)}}
	body := a.frame(ask, nonce{})
	if _, ok := a.parse(body); ok {
		t.Fatal("reflected packet accepted")
	}
	if _, ok := b.parse(body); !ok {
		t.Fatal("valid packet refused")
	}
	body[31] ^= 1
	if _, ok := b.parse(body); ok {
		t.Fatal("tampered packet accepted")
	}
}
func reflectorFor(t *testing.T) string {
	t.Helper()
	c, e := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { c.Close() })
	go func() {
		var buf [1400]byte
		for {
			n, from, e := c.ReadFromUDPAddrPort(buf[:])
			if e != nil {
				return
			}
			if _, ok := attrs(buf[:n], 1); !ok {
				continue
			}
			msg := append([]byte(nil), buf[:20]...)
			binary.BigEndian.PutUint16(msg, 0x101)
			attr := []byte{0, 1, 0, 0, 0, 0, 0, 0}
			binary.BigEndian.PutUint16(attr[2:], from.Port()^uint16(cookie>>16))
			raw := from.Addr().As4()
			for i := range raw {
				attr[4+i] = raw[i] ^ buf[4+i]
			}
			msg = appendAttr(msg, 0x20, attr)
			c.WriteToUDPAddrPort(msg, from)
		}
	}()
	return "stun:" + c.LocalAddr().String()
}
func take(t *testing.T, ch chan event, what string) event {
	t.Helper()
	timer := time.NewTimer(10 * time.Second)
	defer timer.Stop()
	for {
		select {
		case e := <-ch:
			if e["event"] == what {
				return e
			}
			if e["event"] == "closed" {
				t.Fatalf("closed awaiting %s: %v", what, e)
			}
		case <-timer.C:
			t.Fatalf("timeout awaiting %s", what)
		}
	}
}
func value(sdp, key string) string {
	_, rest, _ := strings.Cut(sdp, "a="+key+":")
	v, _, _ := strings.Cut(rest, "\r\n")
	return v
}

func TestWebRTCMediaOverAdoptedSockets(t *testing.T) {
	testWebRTCMedia(t, netip.Addr{})
}

func TestWebRTCThroughGlobalIPv6HostSockets(t *testing.T) {
	// Use a locally assigned address on both endpoints. No packet leaves the
	// machine and no external STUN server is needed for this host-only case.
	for _, ip := range interfaces(nil, false, false) {
		if ip.Is6() && publicPeerIP(ip) {
			testWebRTCMedia(t, ip)
			return
		}
	}
	t.Skip("no global IPv6 interface for this local integration test")
}

func testWebRTCMedia(t *testing.T, global netip.Addr) {
	setting := webrtc.SettingEngine{}
	setting.SetIncludeLoopbackCandidate(true)
	if global.IsValid() {
		setting.SetIPFilter(func(ip net.IP) bool { return ip.Equal(net.IP(global.AsSlice())) })
		setting.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP6})
	} else {
		setting.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
		setting.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	}
	api := webrtc.NewAPI(webrtc.WithSettingEngine(setting))
	pcA, e := api.NewPeerConnection(webrtc.Configuration{})
	if e != nil {
		t.Fatal(e)
	}
	defer pcA.Close()
	pcB, e := api.NewPeerConnection(webrtc.Configuration{})
	if e != nil {
		t.Fatal(e)
	}
	defer pcB.Close()
	video, e := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8}, "screen", "conference")
	if e != nil {
		t.Fatal(e)
	}
	if _, e = pcA.AddTrack(video); e != nil {
		t.Fatal(e)
	}
	audio, e := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus}, "desktop-audio", "conference")
	if e != nil {
		t.Fatal(e)
	}
	if _, e = pcA.AddTrack(audio); e != nil {
		t.Fatal(e)
	}
	decoded := make(chan string, 16)
	pcB.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		p, _, e := track.ReadRTP()
		if e == nil && bytes.Equal(p.Payload, []byte{1, 2, 3, 4}) {
			decoded <- track.Kind().String()
		}
	})
	control := make(chan string, 4)
	pcB.OnDataChannel(func(dc *webrtc.DataChannel) {
		dc.OnMessage(func(m webrtc.DataChannelMessage) { control <- string(m.Data) })
	})
	dc, e := pcA.CreateDataChannel("remote-control", nil)
	if e != nil {
		t.Fatal(e)
	}
	dc.OnOpen(func() { dc.SendText("consent-test") })
	offer, e := pcA.CreateOffer(nil)
	if e != nil {
		t.Fatal(e)
	}
	if e = pcA.SetLocalDescription(offer); e != nil {
		t.Fatal(e)
	}
	if e = pcB.SetRemoteDescription(offer); e != nil {
		t.Fatal(e)
	}
	answer, e := pcB.CreateAnswer(nil)
	if e != nil {
		t.Fatal(e)
	}
	if e = pcB.SetLocalDescription(answer); e != nil {
		t.Fatal(e)
	}
	if e = pcA.SetRemoteDescription(answer); e != nil {
		t.Fatal(e)
	}
	stun := []string{"stun:127.0.0.1:9"}
	if !global.IsValid() {
		stun = []string{reflectorFor(t), reflectorFor(t), reflectorFor(t)}
	}
	secret := make([]byte, 32)
	rand.Read(secret)
	events := []chan event{make(chan event, 256), make(chan event, 256)}
	hosts := []*host{}
	for i, role := range []string{"sharer", "viewer"} {
		h := &host{sessions: map[string]*session{}, allowLocal: !global.IsValid(), emit: func(e event) { events[i] <- e }}
		hosts = append(hosts, h)
		defer h.shutdown()
		local, remote := offer.SDP, answer.SDP
		if i == 1 {
			local, remote = remote, local
		}
		h.handle(command{Op: "start", ID: "pair", Role: role, Key: base64.RawURLEncoding.EncodeToString(secret), Stun: stun, LocalUfrag: value(local, "ice-ufrag"), RemoteUfrag: value(remote, "ice-ufrag"), RemotePwd: value(remote, "ice-pwd")})
	}
	g := [][]group{take(t, events[0], "samples")["groups"].([]group), take(t, events[1], "samples")["groups"].([]group)}
	if global.IsValid() {
		for i, groups := range g {
			g[i] = nil
			for _, gg := range groups {
				if gg.Host && gg.Samples[0].IP == global.String() {
					g[i] = []group{gg}
					break
				}
			}
		}
	}
	for i, h := range hosts {
		if len(g[i]) != 1 || classify(g[i][0]).kind != cone {
			t.Fatal(g[i])
		}
		h.handle(command{Op: "peer", ID: "pair", Groups: g[1-i], LocalIDs: []string{g[i][0].ID}})
	}
	for i, pc := range []*webrtc.PeerConnection{pcA, pcB} {
		evt := take(t, events[i], "hit")
		addr := fmt.Sprintf("%s %d", evt["ip"], evt["port"])
		mid := uint16(0)
		if e = pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: "candidate:bp 1 udp 2122260223 " + addr + " typ host", SDPMLineIndex: &mid}); e != nil {
			t.Fatal(e)
		}
	}
	for _, ch := range events {
		take(t, ch, "ice-check")
	}
	select {
	case msg := <-control:
		if msg != "consent-test" {
			t.Fatal(msg)
		}
	case <-time.After(12 * time.Second):
		t.Fatalf("DataChannel failed %s %s", pcA.ICEConnectionState(), pcB.ICEConnectionState())
	}
	kinds := map[string]bool{}
	timeout := time.NewTimer(8 * time.Second)
	defer timeout.Stop()
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	var seq uint16
	for len(kinds) < 2 {
		select {
		case <-tick.C:
			seq++
			p := &rtp.Packet{Header: rtp.Header{Version: 2, SequenceNumber: seq, Timestamp: uint32(seq) * 3000}, Payload: []byte{1, 2, 3, 4}}
			if e = video.WriteRTP(p); e != nil {
				t.Fatal(e)
			}
			if e = audio.WriteRTP(p); e != nil {
				t.Fatal(e)
			}
		case kind := <-decoded:
			kinds[kind] = true
		case <-timeout.C:
			t.Fatalf("Missing screen media: %v", kinds)
		}
	}
	for _, pc := range []*webrtc.PeerConnection{pcA, pcB} {
		p, e := pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
		if e != nil || p == nil || p.Remote.Foundation != "bp" {
			t.Fatalf("ICE did not nominate injected endpoint: %v %v", p, e)
		}
	}
	for _, h := range hosts {
		h.handle(command{Op: "stop", ID: "pair"})
		h.mu.Lock()
		left := h.sockets
		h.mu.Unlock()
		if left != 0 {
			t.Fatalf("%d sockets after cancellation", left)
		}
	}
}

func TestAddressFamilyPairing(t *testing.T) {
	l4 := localGroup{group: groupFor(4000)}
	l6 := l4
	l6.Family = 6
	r4 := groupFor(5010)
	r6 := r4
	r6.Family = 6
	pairs := orderedPairs([]*localGroup{&l4, &l6}, []group{r4, r6}, true)
	if len(pairs) != 2 || pairs[0].local.Family != 6 || pairs[0].remote.Family != 6 || pairs[1].local.Family != 4 {
		t.Fatal(pairs)
	}

}
