import { expect, it } from 'vitest';
import { NativeDeliveryRate, type DeliverySample } from './native-delivery-rate.js';
import { softwareBudget } from './protocol.js';

function harness() {
  const limit = softwareBudget(10_000_000, 1), rate = new NativeDeliveryRate(limit);
  const sample: DeliverySample = { at: 0, encodedFrames: 0, decodedFrames: 0, sentBytes: 0, receivedBytes: 0, droppedFrames: 0 };
  rate.observe({ ...sample });
  const advance = (received: number, decoded: number, sent = received, frames = 60, pressure?: DeliverySample['pressure']) => {
    sample.at += 1000; sample.encodedFrames += frames; sample.decodedFrames += decoded;
    sample.sentBytes += sent; sample.receivedBytes += received;
    rate.observe({ ...sample, pressure });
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
  advance(82_583, 1, 650_370, 60, 'congested'); // Cold TURN counters with explicit path pressure.
  expect(rate.budget.wireBps).toBe(2_500_000);
  const grace = rate.recoveryUntil!;
  advance(90_000, 6, 280_000, 60, 'congested'); advance(90_000, 6, 280_000, 60, 'congested');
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
  advance(82_583, 1, 650_370, 60, 'congested');
  for (let i = 0; i < 3; i++) advance(260_000, 60);
  expect(rate.budget.wireBps).toBeGreaterThan(2_500_000);
  advance(250_000, 14, 480_000, 60, 'congested');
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
  rate.startProbe();
  // 0.1.14 HEVC sample: 59 encoded, 31 submitted, about 1.3 Mbps submitted and received.
  rate.observe({ at: 1000, encodedFrames: 59, decodedFrames: 31, sentBytes: 165_250,
    receivedBytes: 165_000, droppedFrames: 1, bufferedBytes: 0 });
  expect(rate.budget.wireBps).toBeGreaterThan(8_000_000);
  expect(rate.budget.videoBps).toBe(7_014_857);
  expect(rate.recoveryUntil).toBeUndefined();
});
it('recovers a keyframe that fits the user cap after real congestion leaves a smaller pacing budget', () => {
  const { rate, advance } = harness();
  rate.setCeiling(softwareBudget(2_000_000, 1));
  advance(10_000, 0, 135_000, 60, 'congested');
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
it('limits SCTP backlog on slow reference delivery even when every frame was locally submitted', () => {
  const limit = { wireBps: 10_000_000, videoBps: 3_650_177 };
  const rate = new NativeDeliveryRate(limit);
  const sample: DeliverySample = { at: 0, encodedFrames: 0, decodedFrames: 0, sentBytes: 0, receivedBytes: 0,
    droppedFrames: 189, bufferedBytes: 0, effectiveVideoBps: limit.videoBps, pressure: 'unknown' };
  rate.observe({ ...sample });
  const advance = (bufferedBytes: number, decoded: number, receivedBytes = 400_000) => {
    sample.at += 1000; sample.encodedFrames += 60; sample.decodedFrames += decoded;
    sample.sentBytes += receivedBytes + 30_000; sample.receivedBytes += receivedBytes; sample.bufferedBytes = bufferedBytes;
    rate.observe({ ...sample });
  };
  advance(105_000, 52);
  expect(rate.queueWireBps).toBe(limit.wireBps);
  advance(126_000, 2);
  expect(rate.queueWireBps).toBe(3_200_000);
  expect(rate.budget).toEqual(limit);
  advance(99_000, 14);
  expect(rate.queueWireBps).toBe(3_200_000);
  for (let i = 0; i < 4; i++) advance(0, 60);
  // Smooth decoding at the lower offered load doesn't prove a 10 Mbps drain.
  expect(rate.queueWireBps).toBe(3_200_000);
  for (let i = 0; i < 3; i++) advance(0, 60, 800_000);
  expect(rate.queueWireBps).toBe(6_400_000);
  for (let i = 0; i < 3; i++) advance(0, 60, 1_250_000);
  expect(rate.queueWireBps).toBe(limit.wireBps);
});
it('responds to a newly congested path while a lower encoder survives a failed upgrade', () => {
  const rate = new NativeDeliveryRate(softwareBudget(10_000_000, 1));
  const oldRate = 7_014_857;
  rate.observe({ at: 0, encodedFrames: 0, decodedFrames: 0, sentBytes: 0, receivedBytes: 0,
    droppedFrames: 0, effectiveVideoBps: oldRate });
  rate.observe({ at: 1000, encodedFrames: 60, decodedFrames: 10, sentBytes: 850_000, receivedBytes: 200_000,
    droppedFrames: 0, effectiveVideoBps: oldRate, pressure: 'congested' });
  expect(rate.budget.wireBps).toBe(2_500_000);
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
function measuredDeliveryHarness(startup = false) {
  const rate = new NativeDeliveryRate(softwareBudget(10_000_000, 1));
  if (startup) rate.startProbe();
  const sample: DeliverySample = { at: 0, encodedFrames: 0, encodedBytes: 0, decodedFrames: 0,
    sentBytes: 0, receivedBytes: 0, droppedFrames: 0, bufferedBytes: 0, effectiveVideoBps: rate.budget.videoBps };
  rate.observe({ ...sample });
  const advance = (encodedBps: number, submittedBps: number, decoded: number, drops = 0, effectiveVideoBps = rate.budget.videoBps) => {
    sample.at += 1000;
    sample.encodedFrames += 60;
    sample.encodedBytes! += encodedBps / 8;
    sample.decodedFrames += decoded;
    sample.sentBytes += submittedBps / 8;
    sample.receivedBytes += submittedBps / 8;
    sample.droppedFrames += drops;
    sample.effectiveVideoBps = effectiveVideoBps;
    rate.observe({ ...sample });
  };
  return { rate, advance };
}

it.each([0, 128_000])('reduces repeated local video starvation without raising wire pacing (%i bps submitted)', submittedBps => {
  const { rate, advance } = measuredDeliveryHarness(true);
  const initial = rate.budget;
  expect(initial.wireBps).toBe(8_000_000);
  advance(8_000_000, submittedBps, 0, 27);
  expect(rate.budget).toEqual(initial);
  advance(8_000_000, submittedBps, 0, 27);
  const reduced = rate.budget;
  expect(reduced.wireBps).toBe(initial.wireBps);
  expect(reduced.videoBps).toBe(Math.floor(initial.videoBps * 0.8));
  for (let i = 0; i < 4; i++) advance(8_000_000, submittedBps, 0, 27, initial.videoBps);
  expect(rate.budget).toEqual(reduced);
  for (let i = 0; i < 4; i++) advance(reduced.videoBps, reduced.videoBps, 60);
  expect(rate.budget.videoBps).toBeGreaterThan(reduced.videoBps);
  expect(rate.budget.wireBps).toBeLessThanOrEqual(10_000_000);
});

it('does not reduce encoder load after one isolated, delayed feedback sample', () => {
  const rate = new NativeDeliveryRate(softwareBudget(10_000_000, 1));
  rate.startProbe();
  const initial = rate.budget;
  const sample: DeliverySample = { at: 0, encodedFrames: 0, decodedFrames: 0,
    sentBytes: 0, receivedBytes: 0, droppedFrames: 0, bufferedBytes: 0 };
  rate.observe(sample);
  rate.observe({ ...sample, at: 2000, encodedFrames: 118, droppedFrames: 27 });
  expect(rate.budget).toEqual(initial);
  rate.observe({ ...sample, at: 3000, encodedFrames: 177, decodedFrames: 59,
    sentBytes: 720_000, receivedBytes: 720_000, droppedFrames: 27 });
  expect(rate.budget).toEqual(initial);
});

it.each([16_000, 200_000])('reduces encoder load without changing a learned queue cap (%i bytes submitted)', bytes => {
  const rate = new NativeDeliveryRate(softwareBudget(10_000_000, 1));
  rate.startProbe();
  const initial = rate.budget;
  const sample: DeliverySample = { at: 0, encodedFrames: 0, decodedFrames: 0, sentBytes: 0, receivedBytes: 0,
    droppedFrames: 0, bufferedBytes: 96_000, pressure: 'unknown' };
  const advance = (bytes: number, decoded: number, dropped: number, buffered: number) => {
    sample.at += 1000; sample.encodedFrames += 59; sample.decodedFrames += decoded;
    sample.sentBytes += bytes; sample.receivedBytes += bytes; sample.droppedFrames += dropped; sample.bufferedBytes = buffered;
    rate.observe({ ...sample });
  };
  rate.observe({ ...sample });
  advance(500_000, 0, 0, 75_000);
  expect(rate.queueWireBps).toBe(4_000_000);
  const backlog = bytes === 16_000 ? 32_000 : 0;
  advance(bytes, 0, 27, backlog);
  expect(rate.queueWireBps).toBe(4_000_000);
  expect(rate.budget).toEqual(initial);
  advance(bytes, 0, 27, backlog);
  expect(rate.budget).toEqual({ wireBps: initial.wireBps, videoBps: Math.floor(initial.videoBps * 0.8) });
  expect(rate.queueWireBps).toBe(4_000_000);
  for (let i = 0; i < 4; i++) advance(650_000, 59, 0, 0);
  expect(rate.queueWireBps).toBe(5_200_000);
});

function replayCeilingPressure() {
  const { rate, advance } = measuredDeliveryHarness();
  // The path delivered every submitted byte, but the AV1 encoder exceeded the local pacing budget.
  advance(10_280_000, 5_800_000, 33, 2);
  advance(10_120_000, 5_700_000, 35, 1);
  return { rate, advance };
}
it('keeps a sustainable encoder rate when delivered frames recover but the encoder still fills the pacer', () => {
  const { rate, advance } = replayCeilingPressure();
  expect(rate.budget.videoBps).toBe(7_040_456);
  for (let second = 0; second < 12; second++) advance(8_300_000, 8_310_000, 59);
  expect(rate.budget).toEqual({ wireBps: 10_000_000, videoBps: 7_040_456 });
});
it('backs off sustained encoder overshoot at full wire speed when frames are lost intermittently', () => {
  const { rate, advance } = measuredDeliveryHarness();
  expect(rate.budget.wireBps).toBe(10_000_000);
  advance(9_750_000, 8_890_000, 55, 1);
  advance(9_550_000, 8_880_000, 54);
  expect(rate.budget).toEqual({ wireBps: 10_000_000, videoBps: 7_040_456 });
  for (let second = 0; second < 6; second++) advance(8_250_000, 8_265_000, 59);
  expect(rate.budget.videoBps).toBe(7_040_456);
});
it('can grow the encoder again in modest steps when its actual output leaves pacing headroom', () => {
  const { rate, advance } = replayCeilingPressure();
  for (let second = 0; second < 5; second++) advance(6_200_000, 6_215_000, 60);
  expect(rate.budget.wireBps).toBe(10_000_000);
  expect(rate.budget.videoBps).toBeGreaterThan(7_600_000);
  expect(rate.budget.videoBps).toBeLessThan(8_300_000);
});

it('backs off when a delayed encoder upgrade overshoots after becoming effective', () => {
  const { rate, advance } = replayCeilingPressure();
  const previousTarget = rate.budget.videoBps;
  for (let second = 0; second < 4; second++) advance(7_000_000, 7_000_000, 60);
  const attemptedTarget = rate.budget.videoBps;
  expect(attemptedTarget).toBeGreaterThan(previousTarget);
  for (let second = 0; second < 2; second++) advance(7_000_000, 7_000_000, 60, 0, previousTarget);
  for (let second = 0; second < 3; second++) advance(9_550_000, 8_880_000, 54);
  const reduced = rate.budget;
  expect(reduced.videoBps).toBeLessThan(attemptedTarget);
  for (let second = 0; second < 4; second++) advance(7_000_000, 7_000_000, 60);
  expect(rate.budget).toBe(reduced);
  for (let second = 0; second < 3; second++) advance(7_000_000, 7_000_000, 60);
  expect(rate.budget.videoBps).toBeGreaterThan(reduced.videoBps);
});

it('reaches the selected ceiling with one startup encoder handoff when measured output fits', () => {
  const { rate, advance } = measuredDeliveryHarness(true);
  advance(6_400_000, 6_415_000, 59);
  advance(6_500_000, 6_515_000, 59);
  expect(rate.budget).toEqual(softwareBudget(10_000_000, 1));
});
it('avoids a last encoder-only startup step when actual output already uses the full pacing allocation', () => {
  const { rate, advance } = measuredDeliveryHarness(true);
  advance(7_200_000, 5_800_000, 34, 1);
  expect(rate.budget.wireBps).toBe(10_000_000);
  for (let second = 0; second < 6; second++) advance(8_500_000, 8_510_000, 59);
  expect(rate.budget.videoBps).toBe(7_014_857);
});
it('gives pacing its full allocation without overshooting the encoder on the step that reaches the cap', () => {
  const { rate, advance } = measuredDeliveryHarness(true);
  expect(rate.budget.wireBps).toBe(8_000_000);
  for (let second = 0; second < 2; second++) advance(8_100_000, 7_000_000, 54);
  expect(rate.budget).toEqual({ wireBps: 10_000_000, videoBps: 7_014_857 });
});
it('accounts for SCTP fragment headers before deciding an IDR fits the selected cap', () => {
  const { rate } = harness();
  rate.oversizedKey(167_000, 0);
  expect(rate.budget.wireBps).toBe(10_000_000);
  expect(rate.budget.videoBps).toBeLessThan(8_800_571);
});
it('accepts a native keyframe that fits 200 ms without lowering the encoder target', () => {
  const { rate, limit } = harness();
  rate.oversizedKey(180_000, 0, { keyframeRecovery: true });
  expect(rate.budget).toEqual(limit);
});
it('allows repair only on recent sparse-loss feedback with a drained local queue', () => {
  const { rate } = harness();
  const observe = (at: number, sentBytes: number, receivedBytes: number, pressure: 'congested' | 'random-loss') =>
    rate.observe({ at, sentBytes, receivedBytes, pressure, droppedFrames: 0, encodedFrames: 0, decodedFrames: 0 });
  observe(0, 0, 0, 'random-loss');
  expect(rate.canRepair(0, 0)).toBe(false);
  observe(1000, 500_000, 485_000, 'random-loss');
  expect(rate.canRepair(1000, 0)).toBe(true);
  expect(rate.canRepair(1000, 100_000)).toBe(false);
  expect(rate.canRepair(2501, 0)).toBe(false);
  observe(1500, 600_000, 510_000, 'congested');
  expect(rate.canRepair(1500, 0)).toBe(false);
  observe(2000, 1_000_000, 780_000, 'random-loss');
  expect(rate.canRepair(2000, 0)).toBe(false);
  observe(3000, 1_500_000, 1_265_000, 'random-loss');
  expect(rate.canRepair(3000, 0)).toBe(true);
  rate.resetGeneration();
  expect(rate.canRepair(3000, 0)).toBe(false);
});
it('never increases the encoder target in response to congestion after a pacing-only probe', () => {
  const { rate, advance } = harness();
  advance(82_583, 1, 650_370, 60, 'congested');
  const initial = rate.budget.videoBps;
  rate.oversizedKey(70_000, 1200);
  advance(400_000, 10, 800_000, 60, 'congested');
  expect(rate.budget.wireBps).toBe(3_200_000);
  expect(rate.budget.videoBps).toBeLessThanOrEqual(initial);
  rate.oversizedKey(70_000, 2300);
  expect(rate.budget.wireBps).toBe(3_200_000);
});
it('starts each viewer at up to 8 Mbps and honors a lower selected cap', () => {
  const first = new NativeDeliveryRate(softwareBudget(10_000_000, 2));
  const second = new NativeDeliveryRate(softwareBudget(10_000_000, 2));
  const constrained = new NativeDeliveryRate(softwareBudget(5_000_000, 2));
  for (const rate of [first, second, constrained]) rate.startProbe();
  expect(first.budget.wireBps).toBe(8_000_000);
  expect(second.budget.wireBps).toBe(8_000_000);
  expect(constrained.budget.wireBps).toBe(5_000_000);
});
it('reaches the selected ceiling without a small final encoder restart', () => {
  const { rate, advance, limit } = harness();
  rate.startProbe();
  expect(rate.budget).toEqual(softwareBudget(8_000_000, 1));
  const encoderTargets = new Set([rate.budget.videoBps]);
  for (let i = 0; i < 7; i++) {
    advance(rate.budget.videoBps / 8, 60);
    encoderTargets.add(rate.budget.videoBps);
  }
  expect(rate.budget).toEqual(limit); expect(encoderTargets.size).toBe(2);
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
it('starts four viewers independently and obeys their shared wire ceiling after ramp-up', () => {
  const rates: NativeDeliveryRate[] = [];
  for (let viewers = 1; viewers <= 4; viewers++) {
    const ceiling = softwareBudget(40_000_000, viewers);
    for (const existing of rates) existing.setCeiling(ceiling);
    const newcomer = new NativeDeliveryRate(ceiling); newcomer.startProbe(); rates.push(newcomer);
    expect(newcomer.budget.wireBps).toBe(8_000_000);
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
  const { rate } = harness(); rate.startProbe();
  const initial = rate.budget.videoBps;
  for (let second = 1; second <= 8; second++) {
    rate.observe({ at: second * 1000, encodedFrames: second * 60, decodedFrames: second * 59,
      sentBytes: second * 600_000, receivedBytes: second * 600_000, droppedFrames: 0, effectiveVideoBps: initial });
  }
  expect(rate.budget).toEqual({ wireBps: 10_000_000, videoBps: 8_800_571 });
  expect(rate.viewerRates(8000)).toEqual({ viewerDecodedFps: 59, viewerReceivedBps: 4_800_000 });
});

it('does not treat an unpaired TURN startup burst as loss when late receiver feedback catches up', () => {
  const rate = new NativeDeliveryRate(softwareBudget(10_000_000, 1));
  rate.startProbe();
  const initial = rate.budget;
  const sample = (at: number, sentBytes: number, receivedBytes: number, decodedFrames: number) =>
    rate.observe({ at, sentBytes, receivedBytes, decodedFrames, encodedFrames: at * 60 / 1000,
      effectiveVideoBps: initial.videoBps, bufferedBytes: 0, droppedFrames: 0 });
  sample(0, 0, 0, 0);
  // The sender just submitted a burst that is newer than the receiver snapshot.
  sample(1000, 475_000, 65_000, 0);
  expect(rate.budget).toEqual(initial);
  // The following snapshot catches up. WebCodecs still does not output a frame.
  sample(2000, 690_000, 620_000, 0);
  expect(rate.budget).toEqual(initial);
  expect(rate.recoveryUntil).toBeUndefined();
});

it('reduces on a verified deficit when earlier submitted bytes still do not arrive', () => {
  const rate = new NativeDeliveryRate(softwareBudget(10_000_000, 1));
  rate.startProbe();
  const initial = rate.budget;
  const sample = (at: number, sentBytes: number, receivedBytes: number, decodedFrames: number) =>
    rate.observe({ at, sentBytes, receivedBytes, decodedFrames, encodedFrames: at * 60 / 1000,
      effectiveVideoBps: initial.videoBps, bufferedBytes: 16_000, droppedFrames: 0 });
  sample(0, 0, 0, 0);
  sample(1000, 475_000, 65_000, 0);
  expect(rate.budget).toEqual(initial);
  sample(2000, 700_000, 115_000, 3);
  expect(rate.budget.wireBps).toBe(2_000_000);
  expect(rate.budget.videoBps).toBeLessThan(initial.videoBps);
});

it('responds promptly when a delivery deficit coincides with sustained SCTP backlog and sender drops', () => {
  const rate = new NativeDeliveryRate(softwareBudget(10_000_000, 1));
  rate.startProbe();
  const effectiveVideoBps = rate.budget.videoBps;
  // Captured H.265 cold TURN, with an independently imposed 4 Mbps bottleneck.
  rate.observe({ at: 4326, encodedFrames: 14, decodedFrames: 0, sentBytes: 24_576,
    receivedBytes: 0, droppedFrames: 0, bufferedBytes: 24_576, effectiveVideoBps });
  rate.observe({ at: 5348, encodedFrames: 75, decodedFrames: 0, sentBytes: 375_768,
    receivedBytes: 168_941, droppedFrames: 6, bufferedBytes: 23_138, effectiveVideoBps });
  expect(rate.budget).toEqual(softwareBudget(2_000_000, 1));
});

it('does not reduce the new encoder rate using a feedback window that also contains the old rate', () => {
  const rate = new NativeDeliveryRate(softwareBudget(10_000_000, 1));
  rate.startProbe();
  const old = rate.budget.videoBps;
  rate.observe({ at: 5207, encodedFrames: 75, decodedFrames: 0, sentBytes: 362_049, receivedBytes: 183_197,
    droppedFrames: 5, bufferedBytes: 9_470, effectiveVideoBps: old, pressure: 'unknown' });
  rate.observe({ at: 6250, encodedFrames: 134, decodedFrames: 0, sentBytes: 723_694, receivedBytes: 327_886,
    droppedFrames: 13, bufferedBytes: 114_039, effectiveVideoBps: old, pressure: 'congested' });
  const downshift = rate.budget.videoBps;
  expect(downshift).toBe(1_657_714);
  rate.oversizedKey(60_194, 6526, { maxMessageSize: 262_144, keyframeRecovery: true });
  expect(rate.budget.wireBps).toBeGreaterThan(2_000_000);

  rate.observe({ at: 7238, encodedFrames: 195, decodedFrames: 0, sentBytes: 878_868, receivedBytes: 441_819,
    droppedFrames: 22, bufferedBytes: 17_567, effectiveVideoBps: downshift, pressure: 'congested' });
  expect(rate.budget.videoBps).toBe(downshift);
  rate.observe({ at: 8250, encodedFrames: 254, decodedFrames: 0, sentBytes: 1_050_000, receivedBytes: 470_000,
    droppedFrames: 29, bufferedBytes: 60_000, effectiveVideoBps: downshift, pressure: 'congested' });
  expect(rate.budget.videoBps).toBeLessThan(downshift);
});

it('can raise a healthy encoder again without a growth backoff from a keyframe pacing allowance', () => {
  const { rate, advance } = harness();
  advance(82_583, 1, 650_370, 60, 'congested');
  rate.oversizedKey(70_000, 1200);
  advance(400_000, 10, 800_000, 60, 'congested');
  const reduced = rate.budget;
  for (let i = 0; i < 3; i++) advance(reduced.videoBps / 8, 59);
  expect(rate.budget.videoBps).toBeGreaterThan(reduced.videoBps);
});

it('reduces offered video load when the local queue is full but most submitted data reaches the viewer', () => {
  const ceiling = { wireBps: 5_442_965, videoBps: 2_818_114 };
  const rate = new NativeDeliveryRate(ceiling);
  // After a shaped TURN path opened up, a backed-up pacer dropped frames locally.
  rate.observe({ at: 13_130, encodedFrames: 554, decodedFrames: 299, sentBytes: 2_287_878,
    receivedBytes: 1_868_456, droppedFrames: 27, bufferedBytes: 80_276, effectiveVideoBps: ceiling.videoBps });
  rate.observe({ at: 14_153, encodedFrames: 612, decodedFrames: 328, sentBytes: 2_547_254,
    receivedBytes: 2_089_556, droppedFrames: 31, bufferedBytes: 78_099, effectiveVideoBps: ceiling.videoBps });
  expect(rate.budget).toEqual({ wireBps: ceiling.wireBps, videoBps: 1_415_778 });
});
