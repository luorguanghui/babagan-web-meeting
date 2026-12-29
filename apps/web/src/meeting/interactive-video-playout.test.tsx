import { expect, it, vi } from 'vitest';
import type { P2pMediaHealth } from './p2p-media-health.js';
import { InteractiveVideoPlayout } from './interactive-video-playout.js';

function stats(at: number, overrides: Partial<P2pMediaHealth> = {}): P2pMediaHealth {
  const frames = at / 20;
  return {
    path: 'direct', pairId: 'pair', bytesReceived: at * 1000, packetsReceived: at,
    packetsLost: 0, framesDecoded: frames, freezeCount: 0,
    inboundVideo: { id: 'track', timestamp: at, ssrc: 7, jitterMs: 2 }, ...overrides
  };
}

it('requests minimum video buffering only after stable direct media during input', () => {
  const receiver = { jitterBufferTarget: null as number | null };
  const policy = new InteractiveVideoPlayout(receiver);
  policy.observe(false, stats(0));
  policy.observe(true, stats(1000));
  policy.observe(true, stats(2000));
  policy.observe(true, stats(3000));
  expect(receiver.jitterBufferTarget).toBeNull();
  policy.observe(true, stats(4000));
  expect(receiver.jitterBufferTarget).toBe(0);
  policy.observe(true, stats(5000, { packetsLost: 30 }));
  expect(receiver.jitterBufferTarget).toBeNull();
});

it('restores the original preference on route changes and control stop', () => {
  const receiver = { playoutDelayHint: 0.025 as number | null };
  const policy = new InteractiveVideoPlayout(receiver);
  for (let at = 0; at <= 3000; at += 1000) policy.observe(true, stats(at));
  expect(receiver.playoutDelayHint).toBe(0);
  policy.observe(true, stats(4000, { pairId: 'replacement' }));
  expect(receiver.playoutDelayHint).toBe(0.025);
  for (let at = 5000; at <= 8000; at += 1000) policy.observe(true, stats(at, { pairId: 'replacement' }));
  expect(receiver.playoutDelayHint).toBe(0);
  policy.observe(false, stats(9000));
  expect(receiver.playoutDelayHint).toBe(0.025);
});

it('leaves relay and stale observations on the browser default', () => {
  const receiver = { jitterBufferTarget: null as number | null };
  const policy = new InteractiveVideoPlayout(receiver);
  for (let at = 0; at <= 3000; at += 1000) policy.observe(true, stats(at, { path: 'relay' }));
  for (let at = 4000; at <= 15_000; at += 3000) policy.observe(true, stats(at));
  expect(receiver.jitterBufferTarget).toBeNull();
});

it('requires a fresh stable route for authorized native TURN control and backs off on jitter', () => {
  const setInteractivePlayout = vi.fn();
  const policy = new InteractiveVideoPlayout({ setInteractivePlayout }, false, true);
  const relay = (at: number) => stats(at, { path: 'relay' });
  for (let at = 0; at <= 3000; at += 1000) policy.observe(true, stats(at));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(true, true);
  // Native reports can reuse a pair ID when the selected route changes.
  for (let at = 4000; at <= 6000; at += 1000) policy.observe(true, relay(at));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(false, true);
  policy.observe(true, relay(7000));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(true, true);
  const noisy = relay(8000);
  noisy.inboundVideo!.jitterMs = 25;
  policy.observe(true, noisy);
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(false, true);
  for (let at = 9000; at <= 12000; at += 1000) policy.observe(true, stats(at, { path: 'unknown' }));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(false, true);
  policy.observe(false, relay(13000));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(false, false);
});

it('keeps native relay on protected playback without the personal device opt-in', () => {
  const setInteractivePlayout = vi.fn();
  const policy = new InteractiveVideoPlayout({ setInteractivePlayout });
  for (let at = 0; at <= 3000; at += 1000) policy.observe(true, stats(at, { path: 'relay' }));
  expect(setInteractivePlayout.mock.calls).toEqual([[false, true]]);
});

it('keeps clocked control on a native receiver when audio drifts or telemetry disappears', () => {
  const setInteractivePlayout = vi.fn();
  const policy = new InteractiveVideoPlayout({ setInteractivePlayout }, true);
  for (let at = 0; at <= 3000; at += 1000) policy.observe(true, stats(at, { videoLeadMs: 0 }));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(true, true);
  policy.observe(true, stats(3000, { videoLeadMs: 0 }));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(false, true);
  for (let at = 4000; at <= 8000; at += 1000) policy.observe(true, stats(at, { videoLeadMs: 0 }));
  policy.observe(true, stats(9000, { videoLeadMs: 32 }));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(true, true);
  policy.observe(true, stats(10000, { videoLeadMs: -45 }));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(false, true);
});

it('allows a short native audio reserve without bouncing between immediate display and repair', () => {
  const setInteractivePlayout = vi.fn();
  const policy = new InteractiveVideoPlayout({ setInteractivePlayout }, true);
  for (let at = 0; at <= 3000; at += 1000) policy.observe(true, stats(at, { videoLeadMs: 62 }));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(true, true);
  policy.observe(true, stats(4000, { videoLeadMs: 80 }));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(true, true);
  policy.observe(true, stats(5000, { videoLeadMs: 95 }));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(false, true);
  policy.observe(false, stats(6000));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(false, false);
});

it.each(['concealedMs', 'latePackets', 'queueOverruns'] as const)(
  'stays interactive on recovered Opus packets but protects playback on new %s', field => {
    const setInteractivePlayout = vi.fn();
    const policy = new InteractiveVideoPlayout({ setInteractivePlayout }, true);
    const sound = { id: 'audio', ssrc: 8, packetsLost: 0, recoveredPackets: 0, concealedMs: 0, latePackets: 0, queueOverruns: 0 };
    for (let i = 0; i <= 4; i++) {
      policy.observe(true, stats(1000 * i, { videoLeadMs: 50, inboundAudio: { ...sound, packetsLost: i, recoveredPackets: i } }));
    }
    expect(setInteractivePlayout).toHaveBeenLastCalledWith(true, true);
    policy.observe(true, stats(5000, { videoLeadMs: 50, inboundAudio: { ...sound, packetsLost: 4, recoveredPackets: 4, [field]: 1 } }));
    expect(setInteractivePlayout).toHaveBeenLastCalledWith(false, true);
  });

it('does not slow down control for late originals already recovered by RED', () => {
  const setInteractivePlayout = vi.fn();
  const policy = new InteractiveVideoPlayout({ setInteractivePlayout }, true);
  for (let i = 0; i <= 4; i++) {
    const audio = { id: 'audio', ssrc: 8, packetsLost: 0, recoveredPackets: i * 2,
      latePackets: i * 2, concealedMs: 0, unrecoveredPackets: 0 };
    policy.observe(true, stats(1000 * i, { videoLeadMs: 50, inboundAudio: audio }));
  }
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(true, true);
  const missing = { id: 'audio', ssrc: 8, packetsLost: 1, recoveredPackets: 9,
    latePackets: 9, concealedMs: 0, unrecoveredPackets: 1 };
  policy.observe(true, stats(5000, { videoLeadMs: 50, inboundAudio: missing }));
  expect(setInteractivePlayout).toHaveBeenLastCalledWith(false, true);
});

it('keeps native repair active when loss puts remote playback back on the shared clock', () => {
  const setInteractivePlayout = vi.fn();
  const policy = new InteractiveVideoPlayout({ setInteractivePlayout });
  for (let at = 0; at <= 3000; at += 1000) policy.observe(true, stats(at));
  expect(setInteractivePlayout.mock.calls).toEqual([[false, true], [true, true]]);
  policy.observe(true, stats(4000, { packetsReceived: 3010 }));
  expect(setInteractivePlayout.mock.calls).toEqual([[false, true], [true, true]]);
  policy.observe(true, stats(5000, { packetsLost: 20 }));
  expect(setInteractivePlayout.mock.calls).toEqual([[false, true], [true, true], [false, true]]);
  policy.observe(false, stats(6000));
  expect(setInteractivePlayout.mock.calls.at(-1)).toEqual([false, false]);
});
