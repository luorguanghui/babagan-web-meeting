import { describe, expect, it } from 'vitest';

import { inspectP2pMediaHealth, inspectSenderVideoStats } from './p2p-media-health.js';

function report(
  localCandidateType: RTCIceCandidateType,
  remoteCandidateType: RTCIceCandidateType = 'host',
  bytesReceived = 1_200,
  framesDecoded = 3,
  packetsReceived = 80,
  packetsLost = 12,
  freezeCount = 2
): RTCStatsReport {
  return new Map<string, RTCStats>([
    ['transport', { id: 'transport', type: 'transport', timestamp: 1, selectedCandidatePairId: 'pair' } as RTCStats],
    ['pair', {
      id: 'pair', type: 'candidate-pair', timestamp: 1, state: 'succeeded',
      localCandidateId: 'local', remoteCandidateId: 'remote'
    } as RTCStats],
    ['local', { id: 'local', type: 'local-candidate', timestamp: 1, candidateType: localCandidateType } as RTCStats],
    ['remote', { id: 'remote', type: 'remote-candidate', timestamp: 1, candidateType: remoteCandidateType } as RTCStats],
    ['video', {
      id: 'video', type: 'inbound-rtp', timestamp: 1, kind: 'video',
      bytesReceived, framesDecoded, packetsReceived, packetsLost, freezeCount
    } as RTCStats]
  ]) as unknown as RTCStatsReport;
}

describe('inspectP2pMediaHealth', () => {
  it('returns direct video counters for a non-relay selected pair', () => {
    expect(inspectP2pMediaHealth(report('srflx'))).toEqual({
      path: 'direct', pairId: 'pair',
      bytesReceived: 1_200,
      framesDecoded: 3,
      packetsReceived: 80,
      packetsLost: 12,
      freezeCount: 2
    });
  });

  it.each([
    ['local', 'relay', 'host'],
    ['remote', 'srflx', 'relay']
  ] as const)('classifies a %s relay candidate as TURN relay', (_side, local, remote) => {
    expect(inspectP2pMediaHealth(report(local, remote)).path).toBe('relay');
  });

  it('leaves the path unknown until a selected pair and both candidates exist', () => {
    expect(inspectP2pMediaHealth(new Map() as unknown as RTCStatsReport)).toEqual({
      path: 'unknown',
      bytesReceived: 0,
      framesDecoded: 0,
      packetsReceived: 0,
      packetsLost: 0,
      freezeCount: 0
    });
  });

  it('binds normalized UDP addresses, ICE and RTCP latency, and video identity to the actual video transport', () => {
    const report = new Map([
      ['media-transport', { id: 'media-transport', type: 'transport', selectedCandidatePairId: 'media-pair' }],
      ['other-transport', { id: 'other-transport', type: 'transport', selectedCandidatePairId: 'other-pair' }],
      ['media-pair', { id: 'media-pair', type: 'candidate-pair', transportId: 'media-transport', state: 'succeeded',
        localCandidateId: 'local', remoteCandidateId: 'remote', currentRoundTripTime: .042,
        bytesReceived: 1_800, packetsReceived: 102 }],
      ['local', { id: 'local', type: 'local-candidate', candidateType: 'host', protocol: 'UDP',
        address: '::ffff:c000:0201', port: 1234 }],
      ['remote', { id: 'remote', type: 'remote-candidate', candidateType: 'prflx', protocol: 'udp',
        ip: '192.0.2.2', port: 7890 }],
      ['video', { id: 'video', type: 'inbound-rtp', transportId: 'media-transport', ssrc: 23, kind: 'video',
        jitter: .007, bytesReceived: 1_200, framesDecoded: 3, packetsReceived: 80, packetsLost: 12,
        freezeCount: 1, totalFreezesDuration: .23, trackIdentifier: 'screen', remoteId: 'sender' }],
      ['sender', { id: 'sender', type: 'remote-outbound-rtp', localId: 'video', ssrc: 23, roundTripTime: .060 }]
    ].map(([key, stat]) => [key, { ...(stat as object), timestamp: 1_000 }])) as unknown as RTCStatsReport;

    expect(inspectP2pMediaHealth(report)).toMatchObject({
      path: 'direct', pairId: 'media-pair',
      directPath: { addressFamily: 'IPv4', protocol: 'udp', localAddress: '192.0.2.1',
        localInterfaceAddress: '192.0.2.1', remoteAddress: '192.0.2.2', remotePort: 7890 },
      iceRoundTripTimeMs: 42, remoteRoundTripTimeMs: 60, pairBytesReceived: 1_800, pairPacketsReceived: 102,
      inboundVideo: { id: 'video', ssrc: 23, trackIdentifier: 'screen', timestamp: 1_000, jitterMs: 7,
        bytesReceived: 1_200, framesDecoded: 3, packetsReceived: 80, packetsLost: 12, freezeCount: 1, totalFreezesMs: 230 }
    });
  });

  it.each([false, true])('only identifies a path with several nominations if one is explicitly selected (%s)', selected => {
    const common = { type: 'candidate-pair', state: 'succeeded', nominated: true,
      localCandidateId: 'local', remoteCandidateId: 'remote' };
    const stats = [
      { id: 'pair-1', ...common, selected }, { id: 'pair-2', ...common },
      { id: 'local', type: 'local-candidate', candidateType: 'host', protocol: 'udp', address: '192.0.2.1' },
      { id: 'remote', type: 'remote-candidate', candidateType: 'host', protocol: 'udp', address: '192.0.2.2' }
    ];
    const report = new Map(stats.map(stat => [stat.id, { ...stat, timestamp: 1_000 }])) as unknown as RTCStatsReport;

    const health = inspectP2pMediaHealth(report);
    expect(health.path).toBe(selected ? 'direct' : 'unknown');
    expect(health.pairId).toBe(selected ? 'pair-1' : undefined);
  });
});

describe('inspectSenderVideoStats', () => {
  it('returns relay capacity and outbound counters for adaptive encoding', () => {
    const report = new Map<string, RTCStats>([
      ['transport', { id: 'transport', type: 'transport', timestamp: 2_000, selectedCandidatePairId: 'pair' } as RTCStats],
      ['pair', {
        id: 'pair', type: 'candidate-pair', timestamp: 2_000,
        state: 'succeeded', nominated: true, availableOutgoingBitrate: 12_000_000
      } as RTCStats],
      ['outbound', {
        id: 'outbound', type: 'outbound-rtp', timestamp: 2_000, kind: 'video',
        bytesSent: 2_500_000, frameWidth: 432, frameHeight: 270, framesPerSecond: 30
      } as RTCStats]
    ]) as unknown as RTCStatsReport;

    expect(inspectSenderVideoStats(report)).toEqual({
      availableOutgoingBitrateBps: 12_000_000,
      bytesSent: 2_500_000,
      timestamp: 2_000,
      frameWidth: 432,
      frameHeight: 270,
      framesPerSecond: 30
    });
  });

  it('extracts encoder target, send discards, RTT, remote loss, and relay identity', () => {
    const report = new Map<string, RTCStats>([
      ['transport', { id: 'transport', type: 'transport', timestamp: 3_000, selectedCandidatePairId: 'pair' } as RTCStats],
      ['pair', {
        id: 'pair', type: 'candidate-pair', timestamp: 3_000,
        state: 'succeeded', nominated: true, availableOutgoingBitrate: 12_000_000,
        packetsDiscardedOnSend: 42,
        localCandidateId: 'local', remoteCandidateId: 'remote'
      } as RTCStats],
      ['local', {
        id: 'local', type: 'local-candidate', timestamp: 3_000,
        candidateType: 'relay', url: 'turn:turn.cloudflare.com:3478?transport=udp', relayProtocol: 'udp'
      } as RTCStats],
      ['remote', { id: 'remote', type: 'remote-candidate', timestamp: 3_000, candidateType: 'relay' } as RTCStats],
      ['outbound', {
        id: 'outbound', type: 'outbound-rtp', timestamp: 3_000, kind: 'video',
        bytesSent: 2_500_000, frameWidth: 1920, frameHeight: 1080, framesPerSecond: 30,
        targetBitrate: 6_500_000, remoteId: 'remote-inbound'
      } as RTCStats],
      ['remote-inbound', {
        id: 'remote-inbound', type: 'remote-inbound-rtp', timestamp: 3_000, kind: 'video',
        roundTripTime: 0.087, packetsLost: 7, packetsReceived: 12_345
      } as RTCStats]
    ]) as unknown as RTCStatsReport;

    expect(inspectSenderVideoStats(report)).toEqual({
      availableOutgoingBitrateBps: 12_000_000,
      encoderTargetBitrateBps: 6_500_000,
      packetsDiscardedOnSend: 42,
      roundTripTimeMs: 87,
      remotePacketsLost: 7,
      remotePacketsReceived: 12_345,
      selectedLocalCandidateType: 'relay',
      selectedLocalCandidateUrl: 'turn:turn.cloudflare.com:3478?transport=udp',
      selectedRelayProtocol: 'udp',
      bytesSent: 2_500_000,
      timestamp: 3_000,
      frameWidth: 1920,
      frameHeight: 1080,
      framesPerSecond: 30
    });
  });

  it('leaves pressure fields undefined when the report lacks them', () => {
    const report = new Map<string, RTCStats>([
      ['outbound', {
        id: 'outbound', type: 'outbound-rtp', timestamp: 3_000, kind: 'video', bytesSent: 1_000
      } as RTCStats]
    ]) as unknown as RTCStatsReport;

    const stats = inspectSenderVideoStats(report);
    expect(stats.encoderTargetBitrateBps).toBeUndefined();
    expect(stats.packetsDiscardedOnSend).toBeUndefined();
    expect(stats.roundTripTimeMs).toBeUndefined();
    expect(stats.remotePacketsLost).toBeUndefined();
    expect(stats.remotePacketsReceived).toBeUndefined();
    expect(stats.selectedLocalCandidateType).toBeUndefined();
    expect(stats.selectedLocalCandidateUrl).toBeUndefined();
    expect(stats.selectedRelayProtocol).toBeUndefined();
  });
});
