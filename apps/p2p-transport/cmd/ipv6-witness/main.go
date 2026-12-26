// Command ipv6-witness serves only the authenticated Babagan STUN binding
// exchange. It never forwards packets, stores media or accepts client keys.
package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"flag"
	"log"
	"net"
	"net/netip"
	"os"
	"strings"
	"time"
)

type allowance struct {
	expires int64
	used    int
}
type server struct {
	key     [32]byte
	tickets map[[32]byte]allowance
	swept   int64
}

func newServer(key [32]byte) *server {
	return &server{key: key, tickets: make(map[[32]byte]allowance)}
}

func (s *server) mac(purpose string, data []byte) []byte {
	mac := hmac.New(sha256.New, s.key[:])
	mac.Write([]byte(purpose))
	mac.Write(data)
	return mac.Sum(nil)
}

// The API separately requires an active, single-peer ticket and the exact
// host address and port. Only the UDP reader goroutine owns this map.
func (s *server) response(b []byte, src netip.AddrPort, now int64) []byte {
	ip := src.Addr()
	if len(b) != 88 || binary.BigEndian.Uint64(b) != 0x000100442112a442 || binary.BigEndian.Uint32(b[20:]) != 0x00060040 ||
		!ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Is4In6() || ip.Is6() && ip.As16()[0]>>5 != 1 || src.Port() < 1024 {
		return nil
	}
	var ticket [32]byte
	if _, err := hex.Decode(ticket[:], b[24:]); err != nil {
		return nil
	}
	expires := int64(binary.BigEndian.Uint32(ticket[:]))
	if expires <= now || expires > now+35 || !hmac.Equal(ticket[16:], s.mac("babagan/v6-ticket/1\x00", ticket[:16])[:16]) {
		return nil
	}
	if now != s.swept {
		for k, v := range s.tickets {
			if now >= v.expires {
				delete(s.tickets, k)
			}
		}
		s.swept = now
	}
	limit, exists := s.tickets[ticket]
	if limit.used >= 32 || !exists && len(s.tickets) >= 4096 {
		return nil
	}
	s.tickets[ticket] = allowance{expires, limit.used + 1}

	addr := ip.AsSlice()
	offset := 28 + len(addr)
	out := make([]byte, offset+48)
	binary.BigEndian.PutUint16(out, 0x0101)
	binary.BigEndian.PutUint16(out[2:], uint16(len(out)-20))
	copy(out[4:20], b[4:20])
	binary.BigEndian.PutUint16(out[20:], 0x0020)
	binary.BigEndian.PutUint16(out[22:], uint16(len(addr)+4))
	purpose := "babagan/v6-receipt/1\x00"
	out[25] = 2
	if ip.Is4() {
		purpose = "babagan/v4-receipt/1\x00"
		out[25] = 1
	}
	binary.BigEndian.PutUint16(out[26:], src.Port()^0x2112)
	for i, v := range addr {
		out[28+i] = v ^ b[4+i]
	}
	binary.BigEndian.PutUint32(out[offset:], 0xc061002b)
	payload := append(ticket[:], addr...)
	payload = binary.BigEndian.AppendUint16(payload, src.Port())
	base64.RawURLEncoding.Encode(out[offset+4:offset+47], s.mac(purpose, payload))
	return out
}

func main() {
	addr := flag.String("listen", "[::]:3479", "UDP listen address (IP literal and port)")
	path := flag.String("key-file", "", "hex-encoded 32-byte witness key")
	flag.Parse()
	raw, err := os.ReadFile(*path)
	if err != nil {
		log.Fatal("cannot read witness key")
	}
	var key [32]byte
	value := strings.TrimSpace(string(raw))
	if len(value) != 64 {
		log.Fatal("invalid key length")
	}
	if _, err = hex.Decode(key[:], []byte(value)); err != nil {
		log.Fatal("invalid key encoding")
	}
	endpoint, err := netip.ParseAddrPort(*addr)
	if err != nil || endpoint.Addr().Is4In6() {
		log.Fatal("invalid listen address")
	}
	network := "udp6"
	if endpoint.Addr().Is4() {
		network = "udp4"
	}
	conn, err := net.ListenPacket(network, *addr)
	if err != nil {
		log.Fatal(err)
	}
	defer conn.Close()
	udp := conn.(*net.UDPConn)
	s := newServer(key)
	log.Print(network, " witness ready")
	var packet [512]byte
	for {
		n, src, err := udp.ReadFromUDPAddrPort(packet[:])
		if err != nil {
			// Windows reports WSAEMSGSIZE for an oversized datagram.
			if ne, ok := err.(net.Error); ok && ne.Temporary() {
				continue
			}
			log.Fatal("UDP receive failed")
		}
		if reply := s.response(packet[:n], src, time.Now().Unix()); reply != nil {
			_, _ = udp.WriteToUDPAddrPort(reply, src)
		}
	}
}
