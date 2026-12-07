package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/binary"
	"net"
	"net/netip"
	"testing"
	"time"
)

func TestQualifiedBridgeAcceptsAuthenticatedInboundICEBeforeLocalChecks(t *testing.T) {
	listen := func() *net.UDPConn {
		conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = conn.Close() })
		return conn
	}
	agent, adapter, wire, peer := listen(), listen(), listen(), listen()
	address := func(conn *net.UDPConn) netip.AddrPort { return conn.LocalAddr().(*net.UDPAddr).AddrPort() }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	const password = "local-password-for-ice-testing"
	const username = "local:remote"
	s := &session{ctx: ctx, cmd: command{Role: "sharer", LocalUfrag: "local", RemoteUfrag: "remote", LocalPwd: password,
		LocalICE: []netip.AddrPort{address(agent)}}, host: &host{emit: func(event) {}}}
	b := newBridge(s, path{conn: wire, peer: address(peer)}, adapter, nonce{})
	go b.localLoop()
	withIntegrity := func(msg []byte, key string) []byte {
		start := len(msg)
		msg = appendAttr(msg, 8, make([]byte, 20))
		mac := hmac.New(sha1.New, []byte(key))
		_, _ = mac.Write(msg[:start])
		copy(msg[start+4:], mac.Sum(nil))
		return msg
	}
	read := func(conn *net.UDPConn, deadline time.Duration) ([]byte, netip.AddrPort, error) {
		_ = conn.SetReadDeadline(time.Now().Add(deadline))
		buf := make([]byte, 512)
		n, source, err := conn.ReadFromUDPAddrPort(buf)
		return buf[:n], source, err
	}
	request, tx := binding(username)
	b.fromNetwork(withIntegrity(request, "not-this-generation"))
	if _, _, err := read(agent, 35*time.Millisecond); err == nil {
		t.Fatal("forwarded an unverified check to the local ICE agent")
	}
	b.fromNetwork(withIntegrity(request, password))
	packet, source, err := read(agent, time.Second)
	if err != nil || source != address(adapter) || !iceAuth(packet, 1, username, password) {
		t.Fatalf("initial authenticated check did not reach local ICE agent: %v", err)
	}
	response, _ := binding("")
	copy(response[8:20], tx[:])
	binary.BigEndian.PutUint16(response, 0x101)
	if _, err := agent.WriteToUDPAddrPort(withIntegrity(response, password), address(adapter)); err != nil {
		t.Fatal(err)
	}
	packet, source, err = read(peer, time.Second)
	if err != nil || source != address(wire) || !iceAuth(packet, 0x101, username, password) {
		t.Fatalf("local ICE reply was not forwarded over the qualified socket: %v", err)
	}
}
