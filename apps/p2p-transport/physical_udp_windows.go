package main

import (
	"math/bits"

	"golang.org/x/sys/windows"
)

func bindOutgoingInterface(fd uintptr, ipv4 bool, index uint32) error {
	const unicastInterface = 31
	level := windows.IPPROTO_IPV6
	if ipv4 {
		level = windows.IPPROTO_IP
		index = bits.ReverseBytes32(index) // Winsock expects IPv4 interface indexes in network byte order.
	}
	return windows.SetsockoptInt(windows.Handle(fd), level, unicastInterface, int(index))
}
