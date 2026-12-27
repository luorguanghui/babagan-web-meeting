// Babagan's transport worker owns session-scoped UDP sockets. Only its parent
// client can issue commands on inherited stdin/stdout. It has no control listener.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/netip"
	"os"
	"sync"
	"time"
)

type command struct {
	LocalIDs        []string         `json:"localIds"`
	Op              string           `json:"op"`
	ID              string           `json:"id"`
	Role            string           `json:"role"`
	Key             string           `json:"key"`
	Stun            []string         `json:"stun"`
	Witness         *witness         `json:"witness,omitempty"`
	Resolved        []resolved       `json:"resolvedStun,omitempty"`
	PhysicalSources []physicalSource `json:"physicalSources,omitempty"`
	LocalUfrag      string           `json:"localUfrag"`
	LocalPwd        string           `json:"localPwd,omitempty"`
	LocalICE        []netip.AddrPort `json:"localIce,omitempty"`
	RemoteUfrag     string           `json:"remoteUfrag"`
	RemotePwd       string           `json:"remotePwd"`
	IPv4Only        bool             `json:"ipv4Only,omitempty"`
	RetryRound      int              `json:"retryRound,omitempty"`
	DelayMs         int              `json:"delayMs,omitempty"`
	Groups          []group          `json:"groups"`
}
type event map[string]any

const (
	sessionPacketLimit = 6200
	hostMinuteLimit    = 9000
)

type host struct {
	mu                     sync.Mutex
	sessions               map[string]*session
	sockets                int
	second, minute         int64
	packets, minutePackets int
	allowLocal             bool // enabled only in controlled tests
	dropPreflightSRTP      bool
	emit                   func(event)
}
type session struct {
	cmd            command
	key            []byte
	host           *host
	ctx            context.Context
	cancel         context.CancelFunc
	peer           chan command
	mu             sync.Mutex
	sockets        map[*net.UDPConn]bool
	closed         bool
	second         int64
	packets, total int // under host.mu
}

func (h *host) permit(s *session, handshake bool) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	t := time.Now().Unix()
	if h.second != t {
		h.second = t
		h.packets = 0
	}
	if h.minute != t/60 {
		h.minute = t / 60
		h.minutePackets = 0
	}
	if s.second != t {
		s.second = t
		s.packets = 0
	}
	limit := 100
	if handshake {
		limit += 8
	} // leave a bounded reserve for replies to authenticated peers
	if h.packets >= 200 || h.minutePackets >= hostMinuteLimit || s.packets >= limit || s.total >= sessionPacketLimit {
		return false
	}
	h.packets++
	h.minutePackets++
	s.packets++
	s.total++
	return true
}

// Per-second pacing is transient. Only report exhaustion if a cumulative
// limit still prevents sending when the final probe window ends.
func (s *session) probeEndReason() string {
	h := s.host
	h.mu.Lock()
	defer h.mu.Unlock()
	if s.total >= sessionPacketLimit || (h.minute == time.Now().Unix()/60 && h.minutePackets >= hostMinuteLimit) {
		return "probe-packet-budget-exhausted"
	}
	return "probe-timeout"
}

func (s *session) bind(ip netip.Addr) *net.UDPConn {
	return s.bindUDP(ip, false)
}
func (s *session) bindUDP(ip netip.Addr, adapter bool) *net.UDPConn {
	var index uint32
	if !adapter && s.cmd.PhysicalSources != nil {
		for _, source := range s.cmd.PhysicalSources {
			if source.IP == ip {
				index = source.Index
				break
			}
		}
		if index == 0 {
			return nil
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || len(s.sockets) >= 164 {
		return nil
	}
	s.host.mu.Lock()
	// Reserve one adapter per admitted session so a successful fan-out can
	// be adopted even when other sessions occupy the whole probe budget.
	if s.host.sockets >= 320 || (!adapter && s.host.sockets >= 308) {
		s.host.mu.Unlock()
		return nil
	}
	s.host.sockets++
	s.host.mu.Unlock()
	conn, e := listenPhysicalUDP(s.ctx, ip, index)
	if e != nil {
		s.host.mu.Lock()
		s.host.sockets--
		s.host.mu.Unlock()
		return nil
	}
	s.sockets[conn] = true
	return conn
}
func (s *session) release(conn *net.UDPConn) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sockets[conn] {
		conn.Close()
		delete(s.sockets, conn)
		s.host.mu.Lock()
		s.host.sockets--
		s.host.mu.Unlock()
	}
}
func (s *session) keepOnly(a, b *net.UDPConn) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for c := range s.sockets {
		if c != a && c != b {
			c.Close()
			delete(s.sockets, c)
			s.host.mu.Lock()
			s.host.sockets--
			s.host.mu.Unlock()
		}
	}
}
func (s *session) event(what string, data event) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	data["event"] = what
	data["id"] = s.cmd.ID
	s.host.emit(data)
}
func (s *session) end(reason string) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.cancel()
	for c := range s.sockets {
		c.Close()
	}
	h := s.host
	h.mu.Lock()
	h.sockets -= len(s.sockets)
	delete(h.sessions, s.cmd.ID)
	h.mu.Unlock()
	s.sockets = nil
	h.emit(event{"event": "closed", "id": s.cmd.ID, "reason": reason})
	s.mu.Unlock()
}
func validStart(c command) bool {
	if c.Role != "sharer" && c.Role != "viewer" || len(c.Stun) == 0 || len(c.Stun) > 8 || len(c.Resolved) > 64 || len(c.PhysicalSources) > 24 {
		return false
	}
	for _, source := range c.PhysicalSources {
		if source.Index == 0 || !source.IP.IsGlobalUnicast() || source.IP.Is4In6() || source.IP.Zone() != "" {
			return false
		}
	}
	if c.RetryRound != 0 && (!c.IPv4Only || c.RetryRound < 2 || c.RetryRound > 3) {
		return false
	}
	if len(c.LocalUfrag) < 1 || len(c.LocalUfrag) > 256 || len(c.RemoteUfrag) < 1 || len(c.RemoteUfrag) > 256 || len(c.RemotePwd) < 22 || len(c.RemotePwd) > 256 {
		return false
	}
	if len(c.LocalICE) > 8 || (len(c.LocalICE) > 0 && (c.Role != "sharer" || len(c.LocalPwd) < 22 || len(c.LocalPwd) > 256)) {
		return false
	}
	for _, v := range c.Stun {
		if _, _, ok := splitSTUN(v); !ok {
			return false
		}
	}
	if c.Witness != nil {
		if _, _, ok := splitSTUN(c.Witness.URL); !ok || len(c.Witness.Token) > 128 || len(c.Witness.Token) < 16 {
			return false
		}
	}
	return true
}
func (h *host) handle(c command) {
	if len(c.ID) == 0 || len(c.ID) > 512 {
		return
	}
	h.mu.Lock()
	s := h.sessions[c.ID]
	h.mu.Unlock()
	switch c.Op {
	case "start":
		if s != nil {
			return
		}
		key, e := base64.RawURLEncoding.DecodeString(c.Key)
		if e != nil || len(key) != 32 || !validStart(c) {
			h.emit(event{"event": "closed", "id": c.ID, "reason": "invalid-start"})
			return
		}
		h.mu.Lock()
		if len(h.sessions) >= 12 {
			h.mu.Unlock()
			h.emit(event{"event": "closed", "id": c.ID, "reason": "session-budget"})
			return
		}
		ctx, cancel := context.WithCancel(context.Background())
		s = &session{cmd: c, key: key, host: h, ctx: ctx, cancel: cancel, peer: make(chan command, 1), sockets: map[*net.UDPConn]bool{}}
		h.sessions[c.ID] = s
		h.mu.Unlock()
		go s.run()
	case "peer":
		if s == nil {
			return
		}
		if !validGroups(c.Groups, len(s.cmd.Stun), h.allowLocal) {
			s.end("invalid-peer-groups")
			return
		}
		select {
		case s.peer <- c:
		default:
		}
	case "stop":
		if s != nil {
			s.end("cancelled")
		}
	}
}
func (h *host) shutdown() {
	h.mu.Lock()
	var active []*session
	for _, s := range h.sessions {
		active = append(active, s)
	}
	h.mu.Unlock()
	for _, s := range active {
		s.end("parent-closed")
	}
}
func main() {
	encoder := json.NewEncoder(os.Stdout)
	var output sync.Mutex
	h := &host{
		sessions:          map[string]*session{},
		allowLocal:        fixtureLoopback,
		dropPreflightSRTP: fixtureDropsSRTP(),
		emit: func(e event) {
			output.Lock()
			defer output.Unlock()
			encoder.Encode(e)
		},
	}
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 8192), 65536)
	for scanner.Scan() {
		var c command
		if json.NewDecoder(bytes.NewReader(scanner.Bytes())).Decode(&c) == nil {
			h.handle(c)
		}
	}
	h.shutdown()
}
