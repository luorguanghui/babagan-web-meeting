//go:build babagan_loopback_fixture

// An ephemeral TURN fixture for two WebRTC agents on the same test machine.
// It can allocate only for local clients and grants permissions only to that machine.
package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"github.com/pion/turn/v4"
	"io"
	"net"
	"os"
)

func main() {
	ipArg := flag.String("ip", "127.0.0.1", "local IPv4 interface used by test clients")
	flag.Parse()
	ip := net.ParseIP(*ipArg)
	if ip == nil || ip.To4() == nil || ip.IsUnspecified() {
		panic("expected a local IPv4 interface")
	}
	addrs, e := net.InterfaceAddrs()
	if e != nil {
		panic(e)
	}
	local := map[string]bool{"127.0.0.1": true}
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok {
			local[n.IP.String()] = true
		}
	}
	if !local[ip.String()] {
		panic("not a local interface")
	}
	conn, e := net.ListenUDP("udp4", &net.UDPAddr{IP: ip})
	if e != nil {
		panic(e)
	}
	realm := "babagan-test"
	username := "local-test"
	b := make([]byte, 32)
	rand.Read(b)
	credential := base64.RawURLEncoding.EncodeToString(b)
	isLocal := func(addr net.Addr) bool {
		host, _, e := net.SplitHostPort(addr.String())
		return e == nil && local[host]
	}
	srv, e := turn.NewServer(turn.ServerConfig{Realm: realm,
		AuthHandler: func(u, r string, source net.Addr) ([]byte, bool) {
			if u != username || r != realm || !isLocal(source) {
				return nil, false
			}
			return turn.GenerateAuthKey(u, r, credential), true
		},
		PacketConnConfigs: []turn.PacketConnConfig{{PacketConn: conn,
			RelayAddressGenerator: &turn.RelayAddressGeneratorStatic{RelayAddress: ip, Address: ip.String()},
			PermissionHandler:     func(client net.Addr, peer net.IP) bool { return isLocal(client) && local[peer.String()] },
		}},
	})
	if e != nil {
		panic(e)
	}
	defer srv.Close()
	if e = json.NewEncoder(os.Stdout).Encode(map[string]string{"url": fmt.Sprintf("turn:%s?transport=udp", conn.LocalAddr()), "username": username, "credential": credential}); e != nil {
		panic(e)
	}
	io.Copy(io.Discard, os.Stdin)
}
