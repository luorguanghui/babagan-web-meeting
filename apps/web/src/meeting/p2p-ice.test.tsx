import { describe, expect, it } from 'vitest';

import {
  allowsIpv4DirectTrickle,
  allowsDirectRouteTrickle,
  advertiseRouteHandover,
  directRouteFamily,
  directRouteSdp,
  directIceServers,
  IPv6RouteCandidates,
  ipv4DirectSdp,
  iceCandidateMediaIndex,
  iceConfigurationExpiresSoon,
  normalizeP2pIceServerConfiguration,
  supportsQualityHandover
} from './p2p-ice.js';

it('does not count a NAT66 base address or a second port as an alternate IPv6 path', () => {
  const routes = new IPv6RouteCandidates();
  const path = { addressFamily: 'IPv6', protocol: 'udp', localInterfaceAddress: 'fd12::2', localAddress: '2400::5' } as const;
  routes.allowCandidate('local', 'candidate:1 1 udp 10 2400:0::5 5510 typ srflx raddr fd12::2 rport 5011');
  routes.allowCandidate('local', 'candidate:2 1 udp 10 2400::5 5520 typ host');
  expect(routes.alternative(path)).toBeUndefined();
  expect(routes.alternative({ ...path, localAddress: undefined })).toBeUndefined();
  routes.allowAddress('local', '2400::9');
  expect(routes.alternative(path)).toEqual({ side: 'local', address: '2400::5' });
});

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
    expect(directIceServers([{urls: 'turns:relay.test'}, {urls: ['stun:stun.test', 'stun:[2001:db8::1]:3478', 'turn:relay.test']}]))
      .toEqual([{urls: ['stun:stun.test']}]);
  });
});

it('offers an optional quality capability with a literal, global IPv6 route', () => {
  const direct = 'candidate:1 1 udp 2130706431 240e:390:901:832a::1 51000 typ host';
  const rejected = [
    'candidate:2 1 udp 800 ::ffff:192.0.2.1 51000 typ host',
    'candidate:3 1 udp 700 192.0.2.4 51000 typ srflx',
    'candidate:4 1 udp 600 unresolved.local 51000 typ host',
    'candidate:5 1 udp 500 240e::2 51000 typ relay',
    'candidate:6 1 udp 400 fe80::1 51000 typ host',
    'candidate:7 1 udp 300 240e:12345::2 51000 typ host'
  ];
  const offer = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
  const sdp = offer + [...rejected, direct, 'end-of-candidates'].map(line => 'a=' + line + '\r\n').join('');
  expect(directRouteFamily('ipv6-direct')).toBe('IPv6');
  expect(directRouteFamily('turn')).toBeUndefined();
  expect(supportsQualityHandover(advertiseRouteHandover(offer, true))).toBe(true);
  expect(supportsQualityHandover(advertiseRouteHandover(offer))).toBe(false);
  expect(directRouteSdp(sdp, 'ipv6-direct')).toBe(offer + 'a=' + direct + '\r\na=end-of-candidates\r\n');
  for (const candidate of rejected) {
    expect(allowsDirectRouteTrickle(JSON.stringify({ candidate }), 'ipv6-direct')).toBe(false);
  }
  for (const candidate of [null, JSON.stringify({ candidate: '' }), direct]) {
    expect(allowsDirectRouteTrickle(candidate, 'ipv6-direct')).toBe(true);
  }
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
