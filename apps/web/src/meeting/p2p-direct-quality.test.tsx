import { describe, expect, it } from 'vitest';
import { DirectMediaQualityComparison, type DirectMediaObservation } from './p2p-direct-quality.js';
import { inspectP2pMediaHealth } from './p2p-media-health.js';

function observation(path: 'baseline' | 'candidate', step: number, options: {
  address?: string; remoteAddress?: string; port?: number; remotePort?: number; pair?: string;
  localType?: RTCIceCandidateType; relatedAddress?: string; ssrc?: number; packets?: number; lost?: number;
  frames?: number; freezes?: number; jitter?: number; rtt?: number; timestamp?: number; reportTimestamp?: number;
  responses?: number; nacks?: number; bytes?: number; bufferMs?: number;
  relay?: boolean; project?: DirectMediaObservation['project'];
} = {}): DirectMediaObservation {
  const at = options.timestamp ?? step * 1_000;
  const pair = options.pair ?? path;
  const candidate = path === 'candidate';
  const stats = [
    { id: 'transport', type: 'transport', selectedCandidatePairId: pair },
    { id: pair, type: 'candidate-pair', state: 'succeeded', localCandidateId: 'local', remoteCandidateId: 'remote',
      bytesReceived: 10_000 * step, packetsReceived: 200 * step, currentRoundTripTime: options.rtt ?? .050,
      responsesReceived: options.responses },
    { id: 'local', type: 'local-candidate', candidateType: options.relay ? 'relay' : options.localType ?? 'host', protocol: 'udp',
      address: options.address ?? (candidate ? '2001:db8::20' : '2001:db8::10'), port: options.port ?? 12345,
      relatedAddress: options.relatedAddress },
    { id: 'remote', type: 'remote-candidate', candidateType: 'prflx', protocol: 'udp',
      address: options.remoteAddress ?? '2001:db8::30', port: options.remotePort ?? 23456 },
    ...(options.project ? [] : [{ id: 'video', type: 'inbound-rtp', kind: 'video', transportId: 'transport',
      ssrc: options.ssrc ?? 314, trackIdentifier: 'screen', bytesReceived: (options.bytes ?? 9_000) * step, nackCount: options.nacks === undefined ? undefined : options.nacks * step,
      packetsReceived: (options.packets ?? (candidate ? 95 : 90)) * step,
      packetsLost: (options.lost ?? (candidate ? 5 : 10)) * step, framesDecoded: (options.frames ?? 25) * step,
      jitterBufferDelay: options.bufferMs === undefined ? undefined : step * 25 * options.bufferMs / 1000,
      jitterBufferEmittedCount: options.bufferMs === undefined ? undefined : step * 25,
      freezeCount: options.freezes ?? 0, jitter: options.jitter ?? .004 }])
  ];
  const report = new Map(stats.map(item => [item.id, { ...item, timestamp: options.reportTimestamp ?? at }])) as unknown as RTCStatsReport;
  return { sampledAt: at, health: inspectP2pMediaHealth(report), project: options.project };
}

describe('DirectMediaQualityComparison', () => {
  it('identifies why a lower-loss route was rejected when playback delay rose', () => {
    const comparison = new DirectMediaQualityComparison();
    const compare = (step: number) => comparison.observe(observation('baseline', step, { bufferMs: 60 }),
      observation('candidate', step, { bufferMs: 80 }), 'control');
    compare(0);
    expect(compare(1)).toMatchObject({ decision: 'keep', reason: 'worse', regression: 'buffer',
      baseline: { lossRatio: .1 }, candidate: { lossRatio: .05 } });
  });

  it.each([
    ['meeting', 90, 90, 'switch', undefined],
    ['meeting', 180, 180, 'switch', undefined],
    ['meeting', 181, 60, 'keep', 'ICE RTT'],
    ['meeting', 60, 181, 'keep', 'buffer'],
    ['control', 90, 60, 'keep', 'ICE RTT'],
    ['control', 56, 66, 'keep', 'delay'],
    ['control', 55, 65, 'switch', undefined],
  ] as const)('compares 10%% → 5%% loss in %s with RTT %i and buffer %i', (mode, rtt, bufferMs, decision, regression) => {
    const comparison = new DirectMediaQualityComparison();
    const compare = (step: number) => comparison.observe(observation('baseline', step, { rtt: .05, bufferMs: 60 }),
      observation('candidate', step, { rtt: rtt / 1000, bufferMs }), mode);
    compare(0); compare(1); compare(2);
    const result = compare(3);
    expect(result.decision).toBe(decision);
    expect(result.regression).toBe(regression);
  });

  it.each([
    ['meeting', .120, .050, 0, 'tie'],
    ['meeting', .220, .140, 0, 'improved'],
    ['control', .120, .115, 0, 'tie'],
    ['control', .120, .115, 1, 'worse'],
    ['control', .120, .050, 1, 'worse'],
    ['control', .120, .050, 0, 'improved'],
  ] as const)('evaluates RTT in %s from %f to %f with %i more lost packets', (mode, initial, next, lost, expected) => {
    const comparison = new DirectMediaQualityComparison();
    const compare = (step: number) => comparison.observe(
      observation('baseline', step, { rtt: initial, responses: step, packets: 1_000, lost: 0 }),
      observation('candidate', step, { rtt: next, responses: step, packets: 1_000 - lost, lost }), mode);
    compare(0);
    expect(compare(1).reason).toBe(expected);
  });

  it('restarts evidence on a control grant and requires comparable RTT during control', () => {
    const comparison = new DirectMediaQualityComparison();
    const compare = (step: number, missing = false) => {
      const candidate = observation('candidate', step);
      if (missing) candidate.health.iceRoundTripTimeMs = undefined;
      return comparison.observe(observation('baseline', step), candidate, step < 3 ? 'meeting' : 'control');
    };
    compare(0); compare(1);
    expect(compare(2).consecutiveWins).toBe(2);
    expect(compare(3)).toMatchObject({ reason: 'collecting', consecutiveWins: 0 });
    expect(compare(4)).toMatchObject({ decision: 'waiting', consecutiveWins: 1 });
    expect(compare(5, true)).toMatchObject({ reason: 'insufficient-media', consecutiveWins: 0 });
  });

  it('rejects a control path when RTCP delay increases even though ICE RTT is unchanged', () => {
    const comparison = new DirectMediaQualityComparison();
    const compare = (step: number) => {
      const baseline = observation('baseline', step), candidate = observation('candidate', step);
      baseline.health.remoteRoundTripTimeMs = 50;
      candidate.health.remoteRoundTripTimeMs = 80;
      return comparison.observe(baseline, candidate, 'control');
    };
    compare(0);
    expect(compare(1)).toMatchObject({ reason: 'worse', regression: 'RTCP RTT' });
  });

  it.each([{bytes: 3_000}, {nacks: 15}, {nacks: undefined}])('vetoes a misleading loss win with worse or missing evidence %o', changes => {
    const comparison = new DirectMediaQualityComparison();
    for (let step = 0; step < 6; step++) {
      const result = comparison.observe(observation('baseline',step,{nacks:8}),
        observation('candidate',step,{nacks:0,...changes}));
      expect(result.decision).not.toBe('switch');
    }
  });

  it('requires sustained fresh evidence for a 10% to 5% RTP loss improvement on another IPv6 interface', () => {
    const comparison = new DirectMediaQualityComparison(1_000);
    const compare = (step: number) => comparison.observe(observation('baseline', step), observation('candidate', step));
    expect(compare(0).decision).toBe('waiting');
    expect(compare(1)).toMatchObject({ decision: 'waiting', reason: 'improved', consecutiveWins: 1 });
    expect(compare(2).decision).toBe('waiting');
    const result = compare(3);
    expect(result).toMatchObject({ decision: 'switch', reason: 'improved', consecutiveWins: 3,
      baseline: { lossRatio: .1 }, candidate: { lossRatio: .05 } });
    expect(JSON.stringify(result)).not.toContain('2001:db8');
  });

  it.each([
    ['same-path', { address: '2001:0DB8:0:0:0:0:0:10', port: 9999, remotePort: 4444 }],
    ['unverified-path', { address: 'redacted.local' }],
    ['unverified-path', { address: '::' }],
    ['non-direct', { relay: true }],
    ['insufficient-media', { packets: 5, lost: 1 }],
    ['frozen', { frames: 0 }],
    ['worse', { packets: 80, lost: 20 }],
    ['worse', { jitter: .040 }],
    ['tie', { packets: 90, lost: 10 }]
  ] as const)('keeps the active connection when the candidate is %s', (reason, changes) => {
    const comparison = new DirectMediaQualityComparison(1_000);
    comparison.observe(observation('baseline', 0), observation('candidate', 0, changes));
    const result = comparison.observe(observation('baseline', 1), observation('candidate', 1, changes));
    expect(result).toMatchObject({ decision: 'keep', reason, consecutiveWins: 0 });
  });

  it('compares known IPv4 and IPv6 direct paths when a browser redacts one endpoint on each', () => {
    const comparison = new DirectMediaQualityComparison(1_000);
    const compare = (step: number) => comparison.observe(
      observation('baseline', step, { address: 'redacted.local' }),
      observation('candidate', step, { address: '192.0.2.10', remoteAddress: 'redacted.local' }));
    compare(0);
    compare(1);
    compare(2);
    expect(compare(3).decision).toBe('switch');
  });

  it('uses the LAN interface for comparison when one path exposes a mapped local endpoint', () => {
    const comparison = new DirectMediaQualityComparison(1_000);
    const compare = (step: number, interfaceAddress: string, relatedAddress?: string) => {
      const baseline = observation('baseline', step, { localType: 'srflx', relatedAddress });
      const candidate = observation('candidate', step);
      candidate.health.directPath = { ...candidate.health.directPath!, localAddress: undefined,
        localInterfaceAddress: interfaceAddress };
      return comparison.observe(baseline, candidate);
    };
    expect(compare(0, '2001:db8::50').reason).toBe('unverified-path');
    expect(compare(1, '2001:db8::50', '2001:0DB8:0:0:0:0:0:50').reason).toBe('same-path');
    expect(compare(2, '2001:db8::51', '2001:db8::50').reason).toBe('collecting');
    expect(compare(3, '2001:db8::51', '2001:db8::50').consecutiveWins).toBe(1);
  });

  it('clears consecutive wins when the RTP timestamp stalls or the candidate reports a freeze', () => {
    const comparison = new DirectMediaQualityComparison(1_000);
    const compare = (step: number, options?: Parameters<typeof observation>[2]) =>
      comparison.observe(observation('baseline', step), observation('candidate', step, options));
    compare(0);
    expect(compare(1).consecutiveWins).toBe(1);
    expect(compare(2, { reportTimestamp: 1_000 })).toMatchObject({ reason: 'reset', consecutiveWins: 0 });
    expect(compare(3, { freezes: 1 })).toMatchObject({ reason: 'frozen', consecutiveWins: 0 });
    expect(compare(4, { freezes: 1 })).toMatchObject({ reason: 'improved', consecutiveWins: 1 });
  });

  it('requires measured RTT progress for latency alone to improve a tie', () => {
    const comparison = new DirectMediaQualityComparison(1_000);
    const compare = (step: number, responses: number) => comparison.observe(
      observation('baseline', step, { rtt: .120, responses }),
      observation('candidate', step, { rtt: .040, responses, packets: 90, lost: 10 }), 'control');
    compare(0, 1);
    expect(compare(1, 1).reason).toBe('tie');
    expect(compare(2, 2)).toMatchObject({ reason: 'improved', consecutiveWins: 1,
      baseline: { iceRoundTripTimeMs: 120 }, candidate: { iceRoundTripTimeMs: 40 } });
    expect(compare(3, 2).reason).toBe('tie');
  });

  it('discards out-of-time samples and restarts when the selected pair or media counter changes', () => {
    const comparison = new DirectMediaQualityComparison(1_000);
    const compare = (step: number, tuning?: Parameters<typeof observation>[2]) =>
      comparison.observe(observation('baseline', step), observation('candidate', step, tuning));
    compare(0);
    expect(compare(1).consecutiveWins).toBe(1);
    expect(compare(2, { timestamp: 1_000 })).toMatchObject({ reason: 'stale', consecutiveWins: 0 });
    expect(compare(3, { pair: 'replacement' })).toMatchObject({ reason: 'reset', consecutiveWins: 0 });
    expect(compare(4, { pair: 'replacement', ssrc: 315 })).toMatchObject({ reason: 'reset', consecutiveWins: 0 });
    expect(compare(5, { pair: 'replacement', ssrc: 315, frames: 10 })).toMatchObject({ reason: 'reset', consecutiveWins: 0 });
    expect(compare(6, { pair: 'replacement', ssrc: 315, frames: 10 }).consecutiveWins).toBe(0);
  });

  it('uses actual DataChannel video delivery and wire progress without reporting RTP loss', () => {
    const comparison = new DirectMediaQualityComparison(1_000);
    const compare = (step: number) => {
      const baseline = { receivedBytes: 8_000 * step, decodedFrames: 20 * step,
        renderedFrames: 18 * step, droppedFrames: 2 * step };
      const candidate = { receivedBytes: 8_100 * step, decodedFrames: 20 * step,
        renderedFrames: 19 * step, droppedFrames: step };
      return comparison.observe(observation('baseline', step, { project: baseline }),
        observation('candidate', step, { project: candidate }));
    };
    compare(0);
    compare(1);
    compare(2);
    const result = compare(3);
    expect(result).toMatchObject({ decision: 'switch', reason: 'improved',
      baseline: { dropRatio: .1 }, candidate: { dropRatio: .05, renderedFps: 19 } });
    expect(result.candidate?.lossRatio).toBeUndefined();
  });

  it('keeps the active connection if DataChannel wire bytes increase but playback freezes', () => {
    const comparison = new DirectMediaQualityComparison(1_000);
    const compare = (step: number) => {
      const baseline = { receivedBytes: 8_000 * step, decodedFrames: 20 * step, renderedFrames: 20 * step, droppedFrames: 0 };
      const candidate = { receivedBytes: 10_000 * step, decodedFrames: 9, renderedFrames: 9, droppedFrames: 0 };
      return comparison.observe(observation('baseline', step, { project: baseline }),
        observation('candidate', step, { project: candidate, rtt: .001 }));
    };
    compare(0);
    expect(compare(1)).toMatchObject({ decision: 'keep', reason: 'frozen' });
  });

  it('restarts comparison after a DataChannel decoder reconfigures even if its counters keep increasing', () => {
    const comparison = new DirectMediaQualityComparison(1_000);
    const compare = (step: number, receiveGeneration: number) => {
      const baseline = { receivedBytes: 8_000 * step, decodedFrames: 20 * step,
        renderedFrames: 18 * step, droppedFrames: 2 * step, receiveGeneration: 1 };
      const candidate = { receivedBytes: 8_100 * step, decodedFrames: 20 * step,
        renderedFrames: 19 * step, droppedFrames: step, receiveGeneration };
      return comparison.observe(observation('baseline', step, { project: baseline }),
        observation('candidate', step, { project: candidate }));
    };
    compare(0, 1);
    expect(compare(1, 1).consecutiveWins).toBe(1);
    expect(compare(2, 2)).toMatchObject({ decision: 'keep', reason: 'reset', consecutiveWins: 0 });
    expect(compare(3, 2).consecutiveWins).toBe(1);
  });
});
