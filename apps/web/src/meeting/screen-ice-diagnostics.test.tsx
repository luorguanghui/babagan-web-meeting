import { describe, expect, it } from 'vitest';
import { readScreenIceQuality, type ScreenIceSource } from './screen-ice-diagnostics.js';

const source: ScreenIceSource = {
  requestedPolicy: 'all',
  appliedPolicy: 'all',
  policyReason: 'default',
  attemptReason: 'initial',
  ageMs: 1_000
};

function selectedPair(localAddress: string, remoteAddress: string): RTCStatsReport {
  return new Map([
    ['transport', { type: 'transport', selectedCandidatePairId: 'selected' }],
    ['selected', { type: 'candidate-pair', localCandidateId: 'local', remoteCandidateId: 'remote' }],
    ['local', { type: 'local-candidate', address: localAddress, candidateType: 'host', protocol: 'udp' }],
    ['remote', { type: 'remote-candidate', address: remoteAddress, candidateType: 'srflx', protocol: 'udp' }]
  ]) as unknown as RTCStatsReport;
}

describe('screen ICE quality', () => {
  it('reports the selected address family without sending either address', () => {
    const local = '2001:db8::1';
    const remote = '2001:db8::2';
    const result = readScreenIceQuality(source, selectedPair(local, remote), 'p2p');
    expect(result.evidence?.selectedAddressFamily).toBe('IPv6');
    expect(JSON.stringify(result)).not.toContain(local);
    expect(JSON.stringify(result)).not.toContain(remote);
  });

  it('does not report a family for a conflicting selected pair', () => {
    const result = readScreenIceQuality(source, selectedPair('192.0.2.1', '2001:db8::2'), 'p2p');
    expect(result.evidence?.selectedAddressFamily).toBeUndefined();
  });

  it('keeps the video address family unknown while only audio has a selected pair', () => {
    const report = new Map([
      ['audio', { type: 'transport', id: 'audio', selectedCandidatePairId: 'audio-pair' }],
      ['video', { type: 'transport', id: 'video' }],
      ['video-rtp', { type: 'outbound-rtp', kind: 'video', transportId: 'video' }],
      ['audio-pair', { type: 'candidate-pair', state: 'succeeded', nominated: true, transportId: 'audio',
        localCandidateId: 'audio-local', remoteCandidateId: 'audio-remote' }],
      ['audio-local', { type: 'local-candidate', address: '192.0.2.1', candidateType: 'host' }],
      ['audio-remote', { type: 'remote-candidate', address: '192.0.2.2', candidateType: 'srflx' }]
    ]) as unknown as RTCStatsReport;
    expect(readScreenIceQuality(source, report, 'negotiating')).toMatchObject({ selectedReason: 'unknown' });
    expect(readScreenIceQuality(source, report, 'negotiating').evidence?.selectedAddressFamily).toBeUndefined();
  });

  it('reads the selected pair from an authorized native sender without a browser stats report', () => {
    const selectedPair = { addressFamily: 'IPv6', localCandidateType: 'prflx', remoteCandidateType: 'host' } as const;
    expect(readScreenIceQuality({ ...source, selectedPair }, undefined, 'p2p')).toMatchObject({
      selectedReason: 'direct-pair', localCandidateType: 'prflx', remoteCandidateType: 'host',
      evidence: { selectedAddressFamily: 'IPv6' }
    });
  });
});
