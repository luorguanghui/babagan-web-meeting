package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"net"
	"sync/atomic"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/srtp/v3"
)

// These disposable keys and records never enter a PeerConnection. Confirming
// their delivery on the winner precedes exposing any additional ICE candidate.
const qualificationSize = 1200
const (
	srtpSeen byte = 1
	dtlsSeen byte = 2
	allSeen       = srtpSeen | dtlsSeen
)

type proofKeys struct {
	srtp        *srtp.Context
	ssrc, stamp uint32
	dtls        cipher.AEAD
	salt        []byte
	recordBase  uint64
	content     []byte
}
type qualification struct {
	tx, rx *proofKeys
	input  chan []byte
	ready  atomic.Bool
	done   chan struct{}
}

func derive(secret []byte, label string) []byte {
	h := hmac.New(sha256.New, secret)
	h.Write([]byte(label))
	return h.Sum(nil)
}
func proofKeySet(secret []byte, role string) (*proofKeys, error) {
	master := derive(secret, role+"/srtp")
	ctx, e := srtp.CreateContext(master[:16], master[16:30], srtp.ProtectionProfileAes128CmHmacSha1_80, srtp.SRTPReplayProtection(64))
	if e != nil {
		return nil, e
	}
	material := derive(secret, role+"/dtls")
	block, e := aes.NewCipher(material[:16])
	if e != nil {
		return nil, e
	}
	aead, e := cipher.NewGCM(block)
	if e != nil {
		return nil, e
	}
	id := derive(secret, role+"/headers")
	// Epoch 1, a path-specific 32-bit sequence prefix, and a bounded counter.
	base := uint64(1)<<48 | uint64(binary.BigEndian.Uint32(id[8:12]))<<16
	payload := bytes.Repeat(derive(secret, role+"/payload"), qualificationSize/32+1)
	return &proofKeys{srtp: ctx, ssrc: binary.BigEndian.Uint32(id), stamp: binary.BigEndian.Uint32(id[4:8]), dtls: aead, salt: material[16:20], recordBase: base, content: payload}, nil
}
func newQualification(key []byte, sharer bool, local, peer nonce) (*qualification, error) {
	mine, theirs := "sharer", "viewer"
	sn, vn := local, peer
	if !sharer {
		mine, theirs = "viewer", "sharer"
		sn, vn = peer, local
	}
	h := hmac.New(sha256.New, key)
	h.Write([]byte("Babagan media path preflight v1"))
	h.Write(sn[:])
	h.Write(vn[:])
	salt := h.Sum(nil)
	tx, e := proofKeySet(salt, mine)
	if e != nil {
		return nil, e
	}
	rx, e := proofKeySet(salt, theirs)
	if e != nil {
		return nil, e
	}
	return &qualification{tx: tx, rx: rx, input: make(chan []byte, 16), done: make(chan struct{})}, nil
}
func (k *proofKeys) payload(n int, mask byte) []byte {
	p := append([]byte(nil), k.content[:n]...)
	p[0] = mask
	return p
}
func (k *proofKeys) protectRTP(seq uint16, mask byte) ([]byte, error) {
	p := rtp.Packet{Header: rtp.Header{Version: 2, PayloadType: 118, SequenceNumber: seq, Timestamp: k.stamp, SSRC: k.ssrc}, Payload: k.payload(qualificationSize-12-10, mask)}
	raw, e := p.Marshal()
	if e != nil {
		return nil, e
	}
	return k.srtp.EncryptRTP(nil, raw, nil)
}
func (k *proofKeys) matchesRTP(b []byte) bool {
	return len(b) == qualificationSize && b[0] == 0x80 && b[1] == 118 && binary.BigEndian.Uint32(b[4:8]) == k.stamp && binary.BigEndian.Uint32(b[8:12]) == k.ssrc
}

// A DTLS 1.2 AES-GCM application record with RFC 5288 explicit nonce and
// RFC 6347 epoch/sequence-number AAD. This checks the encrypted-datagram
// class used by SCTP without touching the application's DTLS association.
func dtlsAAD(header []byte, n int) []byte {
	aad := make([]byte, 13)
	copy(aad[:8], header[3:11])
	copy(aad[8:11], header[:3])
	binary.BigEndian.PutUint16(aad[11:], uint16(n))
	return aad
}
func (k *proofKeys) iv(explicit []byte) []byte {
	iv := make([]byte, 12)
	copy(iv, k.salt)
	copy(iv[4:], explicit)
	return iv
}
func (k *proofKeys) protectDTLS(seq uint16, mask byte) []byte {
	header := make([]byte, 21, qualificationSize)
	header[0] = 23
	header[1] = 0xfe
	header[2] = 0xfd
	binary.BigEndian.PutUint64(header[3:11], k.recordBase|uint64(seq))
	binary.BigEndian.PutUint16(header[11:13], qualificationSize-13)
	copy(header[13:21], header[3:11])
	plain := k.payload(qualificationSize-21-k.dtls.Overhead(), mask)
	return k.dtls.Seal(header, k.iv(header[13:21]), plain, dtlsAAD(header, len(plain)))
}
func (k *proofKeys) matchesDTLS(b []byte) bool {
	return len(b) == qualificationSize && b[0] == 23 && b[1] == 0xfe && b[2] == 0xfd &&
		binary.BigEndian.Uint64(b[3:11])&^uint64(0xffff) == k.recordBase && bytes.Equal(b[3:11], b[13:21]) && binary.BigEndian.Uint16(b[11:13]) == qualificationSize-13
}
func (q *qualification) consume(b []byte, dropSRTP bool) bool {
	rtp := q.rx.matchesRTP(b)
	if !rtp && !q.rx.matchesDTLS(b) {
		return false
	}
	if rtp && dropSRTP {
		return true
	}
	select {
	case <-q.done:
		return true
	default:
	}
	select {
	case q.input <- append([]byte(nil), b...):
	default:
	}
	return true
}
func (k *proofKeys) open(b []byte) (kind, mask byte) {
	var plain []byte
	var e error
	if k.matchesRTP(b) {
		decoded, err := k.srtp.DecryptRTP(nil, b, nil)
		if err != nil || len(decoded) < 13 {
			return 0, 0
		}
		plain = decoded[12:]
		kind = srtpSeen
	} else if k.matchesDTLS(b) {
		ciphertext := b[21:]
		plain, e = k.dtls.Open(nil, k.iv(b[13:21]), ciphertext, dtlsAAD(b, len(ciphertext)-k.dtls.Overhead()))
		if e != nil {
			return 0, 0
		}
		kind = dtlsSeen
	} else {
		return 0, 0
	}
	if len(plain) == 0 || plain[0] > allSeen || !hmac.Equal(plain[1:], k.content[1:len(plain)]) {
		return 0, 0
	}
	return kind, plain[0]
}

func (b *bridge) qualify() {
	tick := time.NewTicker(160 * time.Millisecond)
	defer tick.Stop()
	b.qualifyWithTicks(tick.C)
}

func (b *bridge) qualifyWithTicks(ticks <-chan time.Time) {
	q := b.proof
	defer close(q.done)
	timeout := time.NewTimer(3500 * time.Millisecond)
	defer timeout.Stop()
	var seq uint16
	var localMask, peerMask byte
	var published time.Time
	for {
		send := false
		select {
		case <-b.ctx.Done():
			return
		case <-timeout.C:
			if !q.ready.Load() {
				b.end("media-preflight-timeout")
			}
			return
		case packet := <-q.input:
			kind, mask := q.rx.open(packet)
			localMask |= kind
			peerMask |= mask
			send = kind != 0 && localMask == allSeen && peerMask == allSeen && !q.ready.Load()
		case <-ticks:
			send = true
		}
		if send {
			seq++
			p, e := q.tx.protectRTP(seq, localMask)
			if e != nil {
				b.end("media-preflight-error")
				return
			}
			for _, msg := range [][]byte{p, q.tx.protectDTLS(seq, localMask)} {
				if b.host.permit(b.session, true) {
					b.winner.conn.WriteToUDPAddrPort(msg, b.winner.peer)
				}
			}
			if localMask == allSeen && peerMask == allSeen && !q.ready.Load() {
				q.ready.Store(true)
				local := b.adapter.LocalAddr().(*net.UDPAddr).AddrPort()
				b.event("hit", event{"ip": local.Addr().String(), "port": int(local.Port()), "peerIp": b.winner.peer.Addr().String(), "peerPort": b.winner.peer.Port()})
				go b.localLoop()
				published = time.Now()
			}
		}
		// Repeat receipt masks briefly so a lost confirmation does not
		// strand the other side. Delayed test records never reach ICE.
		if !published.IsZero() && time.Since(published) > 800*time.Millisecond {
			return
		}
	}
}
