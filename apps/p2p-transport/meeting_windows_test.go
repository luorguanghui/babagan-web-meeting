package main

import (
	"github.com/pion/turn/v4"
	"net"
	"net/netip"
	"testing"
	"time"
)

func TestPhysicalScreenSfuDestination(t *testing.T) {
	r := rtcRoute{Peer: screenSfuPeer.Addr(), screen: true}
	for a, want := range map[string]bool{"141.101.90.0:1473": true, "141.101.90.0:1474": false,
		"141.101.90.0:50000": false, "141.101.90.1:1473": false, "127.0.0.1:1473": false} {
		if r.allows(net.UDPAddrFromAddrPort(netip.MustParseAddrPort(a))) != want {
			t.Fatal(a)
		}
	}
}

func TestMeetingMediaDestination(t *testing.T) {
	r := rtcRoute{Peer: netip.MustParseAddr("47.110.43.33")}
	for a, want := range map[string]bool{"47.110.43.33:50000": true, "47.110.43.33:60000": true, "47.110.43.33:443": false, "47.110.43.33:60001": false, "10.0.0.5:54000": false, "47.110.43.34:54001": false} {
		if r.allows(net.UDPAddrFromAddrPort(netip.MustParseAddrPort(a))) != want {
			t.Fatal(a)
		}
	}
	if _, _, err := r.AllocatePacketConn("udp4", 0); err == nil {
		t.Fatal("accepted a missing physical interface")
	}
}

func TestMeetingMediaBoundRoundTrip(t *testing.T) {
	loop := netip.MustParseAddr("127.0.0.1")
	var err error
	var idx uint32
	ifaces, _ := net.Interfaces()
	for _, i := range ifaces {
		if i.Flags&net.FlagLoopback != 0 {
			idx = uint32(i.Index)
			break
		}
	}
	r := rtcRoute{Source: physicalSource{IP: loop, Index: idx}, Peer: loop}
	var peer *net.UDPConn
	for port := 50000; port <= 50100; port++ {
		peer, err = net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: port})
		if err == nil {
			break
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	cfg, stop, err := serveMeeting(r)
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	tcp, err := net.DialTimeout("tcp4", cfg.Address, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer tcp.Close()
	c, err := turn.NewClient(&turn.ClientConfig{TURNServerAddr: cfg.Address, Conn: turn.NewSTUNConn(tcp), Username: cfg.Username, Password: cfg.Credential})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if err = c.Listen(); err != nil {
		t.Fatal(err)
	}
	conn, err := c.Allocate()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	b := make([]byte, 128)
	for i := 0; i < 2; i++ {
		peer.SetDeadline(time.Now().Add(2 * time.Second))
		conn.SetDeadline(time.Now().Add(2 * time.Second))
		if _, err = conn.WriteTo([]byte("sample"), peer.LocalAddr()); err != nil {
			t.Fatal(err)
		}
		n, addr, err := peer.ReadFrom(b)
		if err != nil || string(b[:n]) != "sample" || addr.String() != conn.LocalAddr().String() {
			t.Fatalf("incorrect uplink %v %v", addr, err)
		}
		if _, err = peer.WriteTo([]byte("media"), addr); err != nil {
			t.Fatal(err)
		}
		n, _, err = conn.ReadFrom(b)
		if err != nil || string(b[:n]) != "media" {
			t.Fatalf("incorrect downlink %v", err)
		}
	}
}
