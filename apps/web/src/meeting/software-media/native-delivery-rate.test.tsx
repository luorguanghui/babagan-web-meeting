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
it('keeps the encoder target and gives the pacer room when submitted bytes arrive but local pacing drops video', () => {
  const { rate } = harness();
  rate.startProbe(2);
  // 0.1.14 HEVC sample: 59 encoded, 31 submitted, about 1.3 Mbps submitted and received.
  rate.observe({ at: 1000, encodedFrames: 59, decodedFrames: 31, sentBytes: 165_250,
    receivedBytes: 165_000, droppedFrames: 1, bufferedBytes: 0 });
  expect(rate.budget.wireBps).toBeGreaterThan(2_000_000);
  expect(rate.budget.videoBps).toBe(1_657_714);
  expect(rate.recoveryUntil).toBeUndefined();
});
it('recovers a keyframe that fits the user cap after real congestion leaves a smaller pacing budget', () => {
  const { rate, advance } = harness();
  rate.setCeiling(softwareBudget(2_000_000, 1));
  advance(10_000, 0, 135_000);
  expect(rate.budget.wireBps).toBe(500_000);
  const constrainedTarget = rate.budget.videoBps;
  // A 24 KiB key cannot fit 500 Kbps in 150 ms. It can fit a 2 Mbps wire cap.
  rate.oversizedKey(24 * 1024, 1200);
  expect(rate.budget.wireBps).toBeGreaterThan(1_468_006);
  expect(rate.budget.wireBps).toBeLessThanOrEqual(2_000_000);
  expect(rate.budget.videoBps).toBe(constrainedTarget);
});
it('paces lower after two feedback samples with a full SCTP buffer and no drain', () => {
  const { rate } = harness();
  for (let second = 1; second <= 2; second++) {
    rate.observe({ at: second * 1000, encodedFrames: second * 60, decodedFrames: 0, sentBytes: 0,
      receivedBytes: 0, droppedFrames: second, bufferedBytes: 250 * 1024 });
  }
  expect(rate.budget.wireBps).toBeLessThan(10_000_000);
});
it('keeps pacing at the cap and reduces encoder pressure when local deadline losses persist at the cap', () => {
  const { rate } = harness();
  for (let second = 1; second <= 2; second++) {
    rate.observe({ at: second * 1000, encodedFrames: second * 60, decodedFrames: second * 33,
      sentBytes: second * 720_000, receivedBytes: second * 715_000, droppedFrames: second * 2, bufferedBytes: 0 });
  }
  expect(rate.budget.wireBps).toBe(10_000_000);
  expect(rate.budget.videoBps).toBeLessThan(8_000_000);
});
it('accounts for SCTP fragment headers before deciding an IDR fits the selected cap', () => {
  const { rate } = harness();
  rate.oversizedKey(167_000, 0);
  expect(rate.budget.wireBps).toBe(10_000_000);
  expect(rate.budget.videoBps).toBeLessThan(8_800_571);
});
it('never increases the encoder target in response to congestion after a pacing-only probe', () => {
  const { rate, advance } = harness();
  rate.startProbe(2);
  const initial = rate.budget.videoBps;
  rate.oversizedKey(70_000, 100);
  advance(300_000, 10, 600_000);
  expect(rate.budget.wireBps).toBe(2_400_000);
  expect(rate.budget.videoBps).toBeLessThanOrEqual(initial);
  rate.oversizedKey(70_000, 1300);
  expect(rate.budget.wireBps).toBe(2_400_000);
});
it('repartitions the unconfirmed cold start when a new viewer arrives after a keyframe-only pacing allowance', () => {
  const { rate } = harness();
  rate.startProbe(1);
  rate.oversizedKey(80_000, 0);
  expect(rate.budget.wireBps).toBeGreaterThan(4_000_000);
  rate.shareUnconfirmedProbe(2);
  expect(rate.budget).toEqual({ videoBps: 1_657_714, wireBps: 2_000_000 });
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
