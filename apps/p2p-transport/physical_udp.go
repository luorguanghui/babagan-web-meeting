package main

import (
	"context"
	"net"
	"net/netip"
	"syscall"
)

type physicalSource struct {
	IP    netip.Addr `json:"ip"`
	Index uint32     `json:"index"`
}

func listenPhysicalUDP(ctx context.Context, ip netip.Addr, index uint32) (*net.UDPConn, error) {
	address := netip.AddrPortFrom(ip, 0)
	if index == 0 {
		// Browser-facing adapters exchange packets locally, including with the TUN address.
		return net.ListenUDP(network(ip), net.UDPAddrFromAddrPort(address))
	}
	config := net.ListenConfig{Control: func(_, _ string, socket syscall.RawConn) error {
		var bindErr error
		if err := socket.Control(func(fd uintptr) { bindErr = bindOutgoingInterface(fd, ip.Is4(), index) }); err != nil {
			return err
		}
		return bindErr
	}}
	conn, err := config.ListenPacket(ctx, network(ip), address.String())
	if err != nil {
		return nil, err
	}
	return conn.(*net.UDPConn), nil
}
