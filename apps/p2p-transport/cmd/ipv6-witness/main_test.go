package main

import (
	"bytes"
	"encoding/binary"
	"net/netip"
	"testing"
)

func bindingRequest() []byte {
	b := make([]byte, 88)
	copy(b, []byte{0, 1, 0, 68, 0x21, 0x12, 0xa4, 0x42})
	copy(b[8:], []byte("txid-1234567"))
	copy(b[20:], []byte{0, 6, 0, 64})
	copy(b[24:], "6b49d21e000102030405060708090a0b9c4d03ecf141f21aa89410d1b983ef22")
	return b
}

func testServer() *server {
	var key [32]byte
	for i := range key {
		key[i] = byte(i)
	}
	return newServer(key)
}

func TestSignedBinding(t *testing.T) {
	s := testServer()
	src := netip.MustParseAddrPort("[2400::5]:45000")
	b := bindingRequest()
	reply := s.response(b, src, 1800000000)
	if len(reply) != 92 || !bytes.Equal(reply[4:20], b[4:20]) || binary.BigEndian.Uint16(reply[26:28])^0x2112 != 45000 || string(reply[48:91]) != "IL7yUlvDmgc2esLp7SfgoLOk77MbHfbVe9svg9-lMEA" {
		t.Fatalf("wrong STUN or MAC: %x", reply)
	}
	for i, x := range src.Addr().As16() {
		if reply[28+i]^b[4+i] != x {
			t.Fatal("wrong mapped address")
		}
	}
	for i := 1; i < 32; i++ {
		if s.response(b, src, 1800000001) == nil {
			t.Fatal("early limit")
		}
	}
	if s.response(b, src, 1800000001) != nil {
		t.Fatal("reused exhausted ticket")
	}
}

func TestIPv4WitnessBindsAddressAndPort(t *testing.T) {
	s := testServer()
	reply := s.response(bindingRequest(), netip.MustParseAddrPort("11.22.33.44:45000"), 1800000000)
	if len(reply) != 80 || binary.BigEndian.Uint16(reply[2:]) != 60 || reply[25] != 1 ||
		binary.BigEndian.Uint16(reply[26:])^0x2112 != 45000 || binary.BigEndian.Uint32(reply[28:])^0x2112a442 != 0x0b16212c ||
		string(reply[36:79]) != "5UneMJ5T95V0V3vozOXlqcc1_hOP0K1-VLra5rGnE00" {
		t.Fatal("invalid IPv4 address proof")
	}
}

func TestRejectInvalid(t *testing.T) {
	s := testServer()
	b := bindingRequest()
	src := netip.MustParseAddrPort("[2400::5]:45000")
	for _, offset := range []int{0, 2, 5, 20, 23, 24, 62, 87} {
		bad := bytes.Clone(b)
		bad[offset] ^= 1
		if s.response(bad, src, 1800000000) != nil {
			t.Fatal(offset)
		}
	}
	for _, now := range []int64{1799999800, 1800000030, 1800000040} {
		if s.response(b, src, now) != nil {
			t.Fatal("bad time")
		}
	}
	for _, a := range []string{"[::1]:45000", "[fd00::2]:45000", "[fe80::1]:45000", "[2400::5]:80", "127.0.0.1:45000"} {
		if s.response(b, netip.MustParseAddrPort(a), 1800000000) != nil {
			t.Fatal(a)
		}
	}
	if s.response(b[:20], src, 1800000000) != nil || s.response(append(b, 1), src, 1800000000) != nil || len(s.tickets) != 0 {
		t.Fatal("invalid request retained")
	}
}
