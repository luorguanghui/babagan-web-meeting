package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"encoding/binary"
	"net/netip"
)

const cookie uint32 = 0x2112a442

type txID [12]byte
type attribute struct {
	kind  uint16
	data  []byte
	start int
}

func binding(token string) ([]byte, txID) {
	var id txID
	rand.Read(id[:])
	msg := make([]byte, 20)
	binary.BigEndian.PutUint16(msg, 1)
	binary.BigEndian.PutUint32(msg[4:], cookie)
	copy(msg[8:], id[:])
	if token != "" {
		msg = appendAttr(msg, 6, []byte(token))
	}
	return msg, id
}
func appendAttr(msg []byte, kind uint16, data []byte) []byte {
	i := len(msg)
	n := len(data)
	msg = append(msg, make([]byte, 4+(n+3)&^3)...)
	binary.BigEndian.PutUint16(msg[i:], kind)
	binary.BigEndian.PutUint16(msg[i+2:], uint16(n))
	copy(msg[i+4:], data)
	binary.BigEndian.PutUint16(msg[2:], uint16(len(msg)-20))
	return msg
}
func attrs(b []byte, kind uint16) ([]attribute, bool) {
	if len(b) < 20 || binary.BigEndian.Uint16(b) != kind || binary.BigEndian.Uint32(b[4:8]) != cookie || int(binary.BigEndian.Uint16(b[2:4]))+20 != len(b) {
		return nil, false
	}
	var result []attribute
	for i := 20; i < len(b); {
		if i+4 > len(b) {
			return nil, false
		}
		n := int(binary.BigEndian.Uint16(b[i+2:]))
		end := i + 4 + n
		if end > len(b) || len(result) >= 64 {
			return nil, false
		}
		result = append(result, attribute{binary.BigEndian.Uint16(b[i:]), b[i+4 : end], i})
		i += 4 + (n+3)&^3
		if i > len(b) {
			return nil, false
		}
	}
	return result, true
}

func mapped(b []byte, id txID) (netip.AddrPort, string, bool) {
	list, ok := attrs(b, 0x101)
	if !ok || !bytes.Equal(id[:], b[8:20]) {
		return netip.AddrPort{}, "", false
	}
	var mapped netip.AddrPort
	var proof string
	for _, a := range list {
		if a.kind == 0xc061 && len(a.data) == 43 {
			proof = string(a.data)
		}
		if a.kind != 0x20 {
			continue
		}
		d := a.data
		if len(d) < 4 || d[0] != 0 {
			continue
		}
		if !(len(d) == 8 && d[1] == 1 || len(d) == 20 && d[1] == 2) {
			continue
		}
		raw := make([]byte, len(d)-4)
		for i := range raw {
			raw[i] = d[4+i] ^ b[4+i]
		}
		ip, ok := netip.AddrFromSlice(raw)
		if !ok || ip.Is4In6() {
			continue
		}
		port := binary.BigEndian.Uint16(d[2:4]) ^ uint16(cookie>>16)
		if port != 0 {
			mapped = netip.AddrPortFrom(ip, port)
		}
	}
	return mapped, proof, mapped.IsValid()
}

// A browser's outgoing connectivity check addresses REMOTE:LOCAL. The RFC 8489
// HMAC covers the header (length through MESSAGE-INTEGRITY) and prior attrs.
func iceAuth(b []byte, kind uint16, username, password string) bool {
	list, ok := attrs(b, kind)
	if !ok {
		return false
	}
	// Some libnice versions echo the request's USERNAME in a success reply.
	// It is optional there. When present it still has to match the ICE pair.
	foundUser := kind == 0x101
	for _, a := range list {
		if a.kind == 6 {
			foundUser = string(a.data) == username
		}
		if a.kind != 8 {
			continue
		}
		if len(a.data) != 20 || !foundUser {
			return false
		}
		header := append([]byte(nil), b[:20]...)
		binary.BigEndian.PutUint16(header[2:], uint16(a.start+24-20))
		mac := hmac.New(sha1.New, []byte(password))
		mac.Write(header)
		mac.Write(b[20:a.start])
		return hmac.Equal(mac.Sum(nil), a.data)
	}
	return false
}

func packetKind(b []byte) string {
	if len(b) >= 20 && b[0] < 4 && binary.BigEndian.Uint32(b[4:8]) == cookie && int(binary.BigEndian.Uint16(b[2:4]))+20 == len(b) {
		return "ice"
	}
	// RFC 9147 encrypted DTLS 1.3 records have a unified header (001xxxxx).
	// The encrypted inner type might be a handshake or application data.
	if len(b) >= 3 && b[0]&0xe0 == 0x20 {
		return "dtls"
	}
	if len(b) >= 13 && b[0] >= 20 && b[0] <= 31 && b[1] == 0xfe {
		if b[0] == 23 {
			return "dtls-app"
		}
		return "dtls"
	}
	if len(b) >= 8 && b[0]>>6 == 2 {
		if b[1] >= 192 && b[1] <= 223 {
			return "rtcp"
		}
		if len(b) >= 12 {
			return "rtp"
		}
	}
	return ""
}
