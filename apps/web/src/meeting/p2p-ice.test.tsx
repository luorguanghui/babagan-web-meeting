import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  allowsIpv4DirectTrickle,
  directIceServers,
  ipv4DirectSdp,
  iceCandidateMediaIndex,
  iceConfigurationExpiresSoon,
  hasIpv6FirstSdp,
  Ipv6FirstTrickle,
  markIpv6FirstSdp,
  normalizeP2pIceServerConfiguration
} from './p2p-ice.js';

describe('IPv4 direct negotiation', () => {
  it('keeps IPv4 direct candidates and ICE completion markers in SDP and trickle', () => {
    const direct = 'candidate:1 1 tcp 900 192.0.2.1 51000 typ host tcptype passive';
    const rejected = [
      'candidate:2 1 udp 800 2001:db8::1 51000 typ host',
      'candidate:3 1 udp 700 192.0.2.4 51000 typ relay',
      'candidate:4 1 udp 600 unresolved.local 51000 typ host'
    ];
    for (const candidate of rejected) expect(allowsIpv4DirectTrickle(JSON.stringify({candidate}))).toBe(false);
    for (const candidate of [null, JSON.stringify({candidate: ''}), direct]) expect(allowsIpv4DirectTrickle(candidate)).toBe(true);
    const preamble = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    const sdp = preamble + [...rejected, direct, 'end-of-candidates'].map(line => 'a=' + line + '\r\n').join('');
    expect(ipv4DirectSdp(sdp)).toBe(preamble + 'a=' + direct + '\r\na=end-of-candidates\r\n');
    expect(directIceServers([{urls: 'turns:relay.test'}, {urls: ['stun:stun.test', 'turn:relay.test']}]))
      .toEqual([{urls: ['stun:stun.test']}]);
  });
});

describe('IPv6-first trickle', () => {
  const ipv4 = 'candidate:1 1 udp 2130706431 192.0.2.1 51000 typ host';
  const ipv6 = 'candidate:2 1 UDP 2130706430 2001:db8::1 51001 typ host';
  const relay = 'candidate:3 1 udp 1 2001:db8::2 51002 typ relay';
  const linkLocal = 'candidate:4 1 udp 2130706430 fe80::1 51003 typ host';

  afterEach(() => vi.useRealTimers());

  it('marks IPv6-first support at SDP session scope', () => {
    const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    const marked = markIpv6FirstSdp(sdp);
    expect(marked).toBe('v=0\r\na=x-babagan-ipv6-first:1\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n');
    expect(hasIpv6FirstSdp(marked)).toBe(true);
    expect(hasIpv6FirstSdp(sdp + 'a=x-babagan-ipv6-first:1\r\n')).toBe(false);
  });

  it('delivers a direct IPv6 candidate before IPv4, relay, and the end marker', async () => {
    vi.useFakeTimers();
    const sent = vi.fn();
    const queue = new Ipv6FirstTrickle(sent);
    queue.push(ipv4);
    queue.push(relay);
    queue.push(linkLocal);
    const serialized = JSON.stringify({ candidate: ipv6, sdpMid: '0' });
    queue.push(serialized);
    queue.push(null);
    expect(sent.mock.calls).toEqual([[serialized]]);

    await vi.advanceTimersByTimeAsync(750);
    expect(sent.mock.calls).toEqual([[serialized], [ipv4], [relay], [linkLocal], [null]]);
  });

  it('releases IPv4 immediately when gathering ends without a usable IPv6 candidate', () => {
    vi.useFakeTimers();
    const sent = vi.fn();
    const queue = new Ipv6FirstTrickle(sent);
    queue.push(ipv4);
    queue.push(relay);
    queue.push(null);
    expect(sent.mock.calls).toEqual([[ipv4], [relay], [null]]);
  });

  it('discards pending candidates on close and never delays IPv4 beyond the deadline', async () => {
    vi.useFakeTimers();
    const sent = vi.fn();
    const stopped = new Ipv6FirstTrickle(sent);
    stopped.push(ipv4);
    stopped.close();
    await vi.advanceTimersByTimeAsync(750);
    expect(sent).not.toHaveBeenCalled();

    const current = new Ipv6FirstTrickle(sent);
    current.push(ipv4);
    await vi.advanceTimersByTimeAsync(750);
    current.push(ipv6);
    expect(sent.mock.calls).toEqual([[ipv4], [ipv6]]);
  });
});

it('uses a bare ICE candidate only if the SDP has one identifiable transport', () => {
  const init = { candidate: 'candidate:1 1 udp 2130706431 2001:db8::1 51000 typ host' };
  const video = 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:video\r\n';
  const audio = 'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:audio\r\n';
  expect(iceCandidateMediaIndex(init, 'v=0\r\n' + video)).toBe(0);
  expect(iceCandidateMediaIndex(init, 'v=0\r\n' + video + audio)).toBeUndefined();
  expect(iceCandidateMediaIndex(init, 'v=0\r\na=group:BUNDLE absent video audio\r\n' + video + audio))
    .toBeUndefined();
});

describe('P2P ICE server configuration', () => {
  it('keeps legacy ICE responses on the coturn provider', () => {
    expect(normalizeP2pIceServerConfiguration([
      { urls: ['turn:turn.example.test:3478'], username: 'expiry:ada', credential: 'secret' }
    ])).toEqual({
      iceServers: [{ urls: ['turn:turn.example.test:3478'], username: 'expiry:ada', credential: 'secret' }],
      turnProvider: 'coturn',
      availableTurnProviders: ['coturn']
    });
  });

  it('uses the server-provided expiry for coturn credentials', () => {
    const configuration = normalizeP2pIceServerConfiguration({
      iceServers: [{ urls: ['turn:turn.example.test:3478'], username: 'opaque', credential: 'secret' }],
      turnProvider: 'coturn',
      availableTurnProviders: ['coturn'],
      turnCredentialsExpiresAt: 1_000 + 600
    });

    expect(configuration.availableTurnProviders).toEqual(['coturn']);
    expect(iceConfigurationExpiresSoon(configuration, 1_000)).toBe(false);
    expect(iceConfigurationExpiresSoon(configuration, 1_540)).toBe(true);
  });

  it('defaults available providers for legacy responses', () => {
    expect(normalizeP2pIceServerConfiguration({
      iceServers: [{ urls: ['turn:turn.example.test:3478'], username: 'expiry:ada', credential: 'secret' }],
      turnProvider: 'coturn',
      availableTurnProviders: ['coturn']
    })).toEqual({
      iceServers: [{ urls: ['turn:turn.example.test:3478'], username: 'expiry:ada', credential: 'secret' }],
      turnProvider: 'coturn',
      availableTurnProviders: ['coturn']
    });
  });
});
