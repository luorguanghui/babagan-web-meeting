import { expect, it } from 'vitest';
import { NativeDeliveryRate, type DeliverySample } from './native-delivery-rate.js';
import { softwareBudget } from './protocol.js';

function harness() {
  const limit = softwareBudget(10_000_000, 1), rate = new NativeDeliveryRate(limit);
  const sample: DeliverySample = { at: 0, encodedFrames: 0, decodedFrames: 0, sentBytes: 0, receivedBytes: 0, droppedFrames: 0 };
  rate.observe({ ...sample });
  const advance = (received: number, decoded: number, sent = received, frames = 60) => {
    sample.at += 1000; sample.encodedFrames += frames; sample.decodedFrames += decoded;
    sample.sentBytes += sent; sample.receivedBytes += received;
    rate.observe({ ...sample });
  };
  return { rate, advance, limit };
}
it('leaves healthy, static and fully delivered but decoder-limited viewers at their selected ceiling', () => {
  const { rate, advance, limit } = harness();
  for (let i = 0; i < 4; i++) advance(1_000_000, 59);
  for (let i = 0; i < 4; i++) advance(1_000_000, 28);
  for (let i = 0; i < 4; i++) advance(100, 0, 32000, 2);
  expect(rate.budget).toEqual(limit); expect(rate.recoveryUntil).toBeUndefined();
});
it('gives one bounded grace period, restores the ceiling in stages after verified recovery, and honors later lower user caps', () => {
  const { rate, advance, limit } = harness();
  advance(82_583, 1, 650_370); // 0.1.13 cold TURN observed counters.
  expect(rate.budget.wireBps).toBe(2_500_000);
  const grace = rate.recoveryUntil!;
  advance(90_000, 6, 280_000); advance(90_000, 6, 280_000);
  expect(rate.budget.wireBps).toBeLessThan(2_500_000);
  expect(rate.recoveryUntil).toBe(grace); expect(grace).toBe(4000);
  let changes = 0;
  for (let i = 0; i < 24; i++) {
    const previous = rate.budget.wireBps;
    advance(previous / 9, 60); if (previous !== rate.budget.wireBps) changes++;
  }
  expect(changes).toBeLessThanOrEqual(6);
  expect(rate.budget).toEqual(limit);
  rate.setCeiling(softwareBudget(3_000_000, 2));
  expect(rate.budget.wireBps).toBe(3_000_000);
});
it('does not immediately retry a growth probe after the same path congests again', () => {
  const { rate, advance } = harness();
  advance(82_583, 1, 650_370);
  for (let i = 0; i < 3; i++) advance(260_000, 60);
  expect(rate.budget.wireBps).toBeGreaterThan(2_500_000);
  advance(250_000, 14, 480_000);
  const backoff = rate.budget;
  for (let i = 0; i < 5; i++) advance(backoff.videoBps / 8, 59);
  expect(rate.budget).toBe(backoff);
});
it('keeps wire headroom when the first IDR cannot fit, and can restore encoder quality after sustained successful delivery', () => {
  const { rate, advance, limit } = harness();
  rate.oversizedKey(250_000, 0);
  expect(rate.budget.wireBps).toBe(limit.wireBps);
  expect(rate.budget.videoBps).toBeLessThan(limit.videoBps);
  for (let i = 0; i < 10; i++) advance(rate.budget.videoBps / 8, 59);
  expect(rate.budget).toEqual(limit);
});
it('reaches the selected two-viewer ceiling in two successful probes without a 5% final encoder restart', () => {
  const { rate, advance, limit } = harness();
  rate.startProbe(2);
  expect(rate.budget).toEqual(softwareBudget(2_000_000, 1));
  const encoderTargets = new Set([rate.budget.videoBps]);
  for (let i = 0; i < 7; i++) {
    advance(rate.budget.videoBps / 8, 60);
    encoderTargets.add(rate.budget.videoBps);
  }
  expect(rate.budget).toEqual(limit); expect(encoderTargets.size).toBe(3);
});
it('backs off a legacy peer only on a real transmit queue stall, and never reports local drain as receiver telemetry', () => {
  const { rate, limit } = harness();
  const push = (at: number, sentFrames: number, sentBytes: number, bufferedBytes: number, droppedFrames: number) =>
    rate.observeLocal({ at, encodedFrames: at * 60 / 1000, sentFrames, sentBytes, bufferedBytes, droppedFrames });
  push(0, 0, 0, 0, 0);
  push(1000, 35, 650_000, 0, 3); // Codec/keyframe loss alone is not evidence of a slow channel.
  expect(rate.budget).toEqual(limit);
  push(2000, 64, 1_030_000, 245_000, 7);
  expect(rate.budget.wireBps).toBeLessThan(limit.wireBps);
  expect(rate.viewerRates(2000)).toBeUndefined();
});
it('shares an unconfirmed startup probe across late-arriving viewers and obeys the four-viewer wire ceiling after ramp-up', () => {
  const rates: NativeDeliveryRate[] = [];
  for (let viewers = 1; viewers <= 4; viewers++) {
    const ceiling = softwareBudget(40_000_000, viewers);
    for (const existing of rates) { existing.setCeiling(ceiling); existing.shareUnconfirmedProbe(viewers); }
    const newcomer = new NativeDeliveryRate(ceiling); newcomer.startProbe(viewers); rates.push(newcomer);
    expect(rates.reduce((sum, r) => sum + r.budget.wireBps, 0)).toBeLessThanOrEqual(4_000_000);
  }
  for (const rate of rates) {
    let bytes = 0;
    for (let second = 0; second <= 18; second++) {
      bytes += rate.budget.videoBps / 8;
      rate.observe({ at: second * 1000, decodedFrames: second * 60, encodedFrames: second * 60,
        receivedBytes: bytes, sentBytes: bytes, droppedFrames: 0 });
    }
  }
  expect(rates.reduce((sum, r) => sum + r.budget.wireBps, 0)).toBe(40_000_000);
});
it('continues reporting viewer rates during an encoder handoff without scheduling yet another upgrade', () => {
  const { rate } = harness(); rate.startProbe(2);
  const initial = rate.budget.videoBps;
  for (let second = 1; second <= 8; second++) {
    rate.observe({ at: second * 1000, encodedFrames: second * 60, decodedFrames: second * 59,
      sentBytes: second * 200_000, receivedBytes: second * 200_000, droppedFrames: 0, effectiveVideoBps: initial });
  }
  expect(rate.budget.wireBps).toBe(4_500_000);
  expect(rate.viewerRates(8000)).toEqual({ viewerDecodedFps: 59, viewerReceivedBps: 1_600_000 });
});
