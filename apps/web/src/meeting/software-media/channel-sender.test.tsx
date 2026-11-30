import { expect, it, vi } from 'vitest';
import { ChannelSender } from './channel-sender.js';
import { parseFragment } from './protocol.js';
const video = { kind: 'video' as const, id: 1, timestampUs: 1, keyframe: true, data: new Uint8Array(30000) };
it('defers a bigger encoder keyframe while the old reference chain occupies its send window', async () => {
  const link = connection();
  const sender = new ChannelSender(link.channel, 7, () => 12288, 10_000_000, link.clock);
  sender.enableKeyframeRecovery();
  const pending = [sender.send({ ...video, keyframe: false, data: new Uint8Array(151_609) }),
    sender.send({ ...video, id: 2, data: new Uint8Array(13_876) }),
    sender.send({ ...video, id: 3, keyframe: false, data: new Uint8Array(6_040) })];
  expect(sender.canUpgradeAtKeyframe(143_534, 1000 / 60)).toBe(false);
  expect(await Promise.all(pending)).toEqual([true, true, true]);
  expect(sender.canUpgradeAtKeyframe(143_534, 1000 / 60)).toBe(true);
});
it('defers an encoder upgrade while already submitted SCTP bytes still occupy its window', () => {
  const link = connection(120_000);
  const sender = new ChannelSender(link.channel, 7, () => 12288, 10_000_000, link.clock);
  sender.enableKeyframeRecovery();
  expect(sender.canUpgradeAtKeyframe(143_534, 1000 / 60)).toBe(false);
  link.channel.bufferedAmount = 0;
  expect(sender.canUpgradeAtKeyframe(143_534, 1000 / 60)).toBe(true);
});

it('bounds native SCTP backlog while an open path is temporarily not draining', async () => {
  let now = 0, peakBytes = 0;
  const channel = { bufferedAmount: 0, readyState: 'open' as const, send(data: ArrayBuffer) {
    this.bufferedAmount += data.byteLength;
    peakBytes = Math.max(peakBytes, this.bufferedAmount);
  } };
  const clock = { now: () => now, async sleep(ms: number) {
    now += ms;
    if (now >= 160) channel.bufferedAmount = 0;
  } };
  const sender = new ChannelSender(channel, 7, () => 12288, 10_000_000, clock);
  sender.enableKeyframeRecovery();
  expect(await sender.send({ ...video, data: new Uint8Array(192_000) })).toBe(true);
  expect(peakBytes).toBeLessThanOrEqual(125_000 + 12_288);
  expect(now).toBeLessThan(200);
});
it('uses observed drain for the SCTP queue without cutting the useful keyframe pace', async () => {
  let now = 0, peakBytes = 0;
  const channel = { bufferedAmount: 0, readyState: 'open' as const, send(data: ArrayBuffer) {
    this.bufferedAmount += data.byteLength;
    peakBytes = Math.max(peakBytes, this.bufferedAmount);
  } };
  const sender = new ChannelSender(channel, 7, () => 12288, 10_000_000, {
    now: () => now, async sleep(ms: number) {
      now += ms; channel.bufferedAmount = Math.max(0, channel.bufferedAmount - ms * 450);
    }
  });
  sender.enableKeyframeRecovery();
  sender.setQueueWireBps(3_200_000);
  expect(await sender.send({ ...video, data: new Uint8Array(110_000) })).toBe(true);
  expect(peakBytes).toBeLessThanOrEqual(40_000 + 12_288);
  expect(now).toBeLessThan(150);
  channel.bufferedAmount = 48_000;
  expect(sender.canUpgradeAtKeyframe(110_000, 1000 / 60)).toBe(false);
});
function connection(bufferedAmount = 0) {
  let now = 0;
  const sent: Array<{ at: number; bytes: number }> = [];
  const channel = { bufferedAmount, readyState: 'open' as RTCDataChannelState, send(data: ArrayBuffer) { sent.push({ at: now, bytes: data.byteLength }); } };
  const clock = { now: () => now, async sleep(ms: number) { now += ms; } };
  return { channel, clock, sent, now: () => now };
}
it('paces actual fragment bytes and framing overhead rather than trusting encoder target', async () => {
  const link = connection();
  const sender = new ChannelSender(link.channel, 7, () => 12288, 2000000, link.clock);
  expect(await sender.send(video)).toBe(true);
  expect(link.sent.length).toBe(3);
  const last = link.sent.at(-1)!;
  expect(last.at).toBeGreaterThan(90);
  expect(link.sent.reduce((sum, item) => sum + item.bytes, 0)).toBe(30096);
});
it('refuses oversized frame budget before sending any partial reference frame', async () => {
  const link = connection();
  const sender = new ChannelSender(link.channel, 7, () => 12288, 1000000, link.clock);
  expect(await sender.send(video)).toBe(false);
  expect(link.sent.length).toBe(0);
});
it('uses the 200 ms allowance for an agreed native keyframe while leaving delta-frame deadlines at 150 ms', async () => {
  const link = connection();
  const sender = new ChannelSender(link.channel, 7, () => 12288, 10_000_000, link.clock);
  const large = { ...video, data: new Uint8Array(180_000) };
  expect(await sender.send(large)).toBe(false);
  sender.enableKeyframeRecovery();
  expect(await sender.send({ ...large, keyframe: false })).toBe(false);
  expect(await sender.send(large)).toBe(true);
  expect(link.sent.length).toBe(15);
  expect(link.now()).toBeLessThan(200);
});
it('paces a bounded repair from cached fragments and suppresses it when the link is congested', async () => {
  const link = connection();
  const sender = new ChannelSender(link.channel, 7, () => 12288, 10_000_000, link.clock);
  sender.enableKeyframeRecovery();
  expect(await sender.send(video)).toBe(true);
  expect(await sender.repairKeyframe(video.id, [1], () => false)).toBe(false);
  expect(link.sent).toHaveLength(3);
  expect(await sender.repairKeyframe(video.id, [1], () => true)).toBe(true);
  expect(link.sent).toHaveLength(4);
  expect(link.sent.at(-1)!.bytes).toBe(link.sent[1].bytes);
  expect(await sender.repairKeyframe(video.id, [1], () => true)).toBe(false);
});
it('releases queued deltas from the older GOP when they would crowd out the next keyframe’s successor', async () => {
  const link = connection();
  const submittedIds: number[] = [];
  const send = link.channel.send;
  link.channel.send = data => { submittedIds.push(parseFragment(data).id); send(data); };
  const sender = new ChannelSender(link.channel, 7, () => 12288, 10_000_000, link.clock);
  sender.enableKeyframeRecovery();
  const deltas = { ...video, keyframe: false };
  const results = await Promise.all([
    sender.send({ ...deltas, id: 1, data: new Uint8Array(8_000) }),
    sender.send({ ...deltas, id: 2, data: new Uint8Array(76_000) }),
    sender.send({ ...video, id: 3, data: new Uint8Array(135_000) }),
    sender.send({ ...deltas, id: 4, data: new Uint8Array(20_000) })
  ]);
  expect(results).toEqual([true, false, true, true]);
  expect(new Set(submittedIds)).toEqual(new Set([1, 3, 4]));
  expect(sender.droppedFrames).toBe(1);
  expect(link.now()).toBeLessThan(150);
});
it('charges already submitted bytes at the updated pace so an in-budget recovery frame is not rejected', async () => {
  const link = connection();
  const sender = new ChannelSender(link.channel, 7, () => 12288, 2_000_000, link.clock);
  expect(await sender.send({ ...video, data: new Uint8Array(12_000) })).toBe(true);
  sender.setBitrate(4_200_000);
  expect(await sender.send({ ...video, id: 2, data: new Uint8Array(56_000) })).toBe(true);
  expect(link.now()).toBeLessThan(150);
});
it('isolates a stalled viewer from a healthy independent connection and bounds waiting', async () => {
  const blocked = connection(256 * 1024), healthy = connection();
  const slow = new ChannelSender(blocked.channel, 7, () => 12288, 8000000, blocked.clock);
  const fast = new ChannelSender(healthy.channel, 7, () => 12288, 8000000, healthy.clock);
  const outcomes = await Promise.all([slow.send(video), fast.send(video)]);
  expect(outcomes).toEqual([false, true]);
  expect(blocked.now()).toBeLessThanOrEqual(155);
  expect(blocked.sent.length).toBe(0);
  expect(healthy.sent.length).toBeGreaterThan(0);
});
it('stops queued traffic and reports failure after channel closure', async () => {
  const link = connection();
  const sender = new ChannelSender(link.channel, 7, () => 12288, 8000000, link.clock);
  sender.close();
  expect(await sender.send(video)).toBe(false);
  expect(link.sent.length).toBe(0);
});
it('paces a seven-frame animation burst that fits the 150ms byte budget without dropping a reference', async () => {
  const link = connection();
  const sender = new ChannelSender(link.channel, 7, () => 12288, 8_000_000, link.clock);
  // A delayed fetch/encoder callback releases 100ms of 60fps frames together, including a larger intra frame.
  const sizes = [36_000, 8_000, 7_000, 8_000, 9_000, 6_000, 8_000];
  const sent = await Promise.all(sizes.map((size, id) => sender.send({ ...video, id, keyframe: id === 0, data: new Uint8Array(size) })));
  expect(sent).toEqual(sizes.map(() => true));
  expect(sender.droppedFrames).toBe(0);
  expect(link.now()).toBeLessThan(150);
  expect((sender.sentBytes - link.sent.at(-1)!.bytes) * 8 * 1.12).toBeLessThanOrEqual(8_000_000 * link.now() / 1000 + 1);
});
it.each([8, 16])('sustains below-budget 60fps traffic with %ims minimum browser wakeups', async wakeupMs => {
  let now = 0;
  const sent: Array<{ at: number; bytes: number }> = [];
  const sender = new ChannelSender({ bufferedAmount: 0, readyState: 'open', send(data) { sent.push({ at: now, bytes: data.byteLength }); } },
    7, () => 12288, 8000000, { now: () => now, async sleep(ms) { now += Math.max(wakeupMs, ms); } });
  let dropped = 0;
  // 7.426 Mbps including framing and 12% transport allowance, below 8 Mbps.
  for (let index = 0; index < 600; index++) {
    now = Math.max(now, index * 1000 / 60);
    if (!await sender.send({ ...video, id: index, data: new Uint8Array(13750) })) dropped++;
  }
  expect(dropped).toBe(0);
  expect(now).toBeLessThan(10150);
  expect(sent.length).toBe(1200);
  const wireBytes = sent.reduce((sum, fragment) => sum + fragment.bytes, 0) * 1.12;
  expect(wireBytes * 8).toBeLessThan(8000000 * (now / 1000) + 2 * 12288 * 1.12 * 8);
});
it('keeps paced native output within its budget across repeated 20 ms scheduling stalls', async () => {
  let now = 0;
  const sent: Array<{ at: number; bytes: number }> = [];
  const wireBps = 8_000_000;
  const sender = new ChannelSender({ bufferedAmount: 0, readyState: 'open', send(data) { sent.push({ at: now, bytes: data.byteLength }); } },
    7, () => 12288, wireBps, { now: () => now, async sleep(ms) { now += Math.max(20, ms); } });
  sender.enableKeyframeRecovery();
  let dropped = 0;
  for (let id = 0; id < 300; id++) {
    now = Math.max(now, id * 1000 / 60);
    if (!(await sender.send({ ...video, keyframe: false, id, data: new Uint8Array(13750) }))) dropped++;
  }
  expect(dropped).toBe(0);
  expect(now).toBeLessThan(5100);
  expect(sender.sentBytes * 8 * 1.12).toBeLessThanOrEqual(wireBps * now / 1000 + 3 * 12288 * 1.12 * 8);
  const byWakeup = Map.groupBy(sent, event => event.at);
  expect(Math.max(...[...byWakeup.values()].map(group => group.reduce((size, event) => size + event.bytes, 0)))).toBeLessThanOrEqual(3 * 12288);
});
it('bounds catch-up after a long idle interval instead of releasing an unlimited burst', async () => {
  const link = connection();
  const sender = new ChannelSender(link.channel, 7, () => 12288, 8000000, link.clock);
  await sender.send({ ...video, data: new Uint8Array(1000) });
  await link.clock.sleep(10000);
  const start = link.now();
  expect(await sender.send({ ...video, id: 2, data: new Uint8Array(100000) })).toBe(true);
  const burst = link.sent.filter(fragment => fragment.at === start);
  expect(burst.reduce((sum, fragment) => sum + fragment.bytes, 0)).toBeLessThanOrEqual(2 * 12288);
  expect(link.now() - start).toBeGreaterThan(80);
});

it('keeps deltas behind a large native keyframe when the paced queue fits their bounded deadlines', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout'] });
  try {
    const finalFragmentAt = new Map<number, number>();
    const sender = new ChannelSender({ bufferedAmount: 0, readyState: 'open', send(data) {
      finalFragmentAt.set(parseFragment(data).id, performance.now());
    } }, 7, () => 12288, 10_000_000);
    sender.enableKeyframeRecovery();
    // Frames 664–675 in the direct AV1 trace. The old deltas queue behind a
    // large inter frame, and the key and its first successor add a second burst.
    const arrivals = [
      [0, 122719], [33, 13401], [35, 1631], [46, 19314], [81, 24159], [82, 12846],
      [111, 2053], [112, 16254], [148, 14229], [150, 6488], [175, 178564], [192, 32798]
    ];
    await vi.advanceTimersByTimeAsync(1000);
    const attempts: Promise<boolean>[] = [];
    let previous = 0;
    for (const [id, [at, bytes]] of arrivals.entries()) {
      await vi.advanceTimersByTimeAsync(at - previous);
      previous = at;
      attempts.push(sender.send({ ...video, id, keyframe: id === 10, data: new Uint8Array(bytes) }));
    }
    await vi.runAllTimersAsync();
    const results = await Promise.all(attempts);
    expect(results.slice(-2)).toEqual([true, true]);
    expect(finalFragmentAt.get(11)).toBeLessThan(1000 + 192 + 200);
  } finally { vi.useRealTimers(); }
});
it('rejects a delta that cannot follow a native keyframe inside the maximum media deadline', async () => {
  const link = connection();
  const sender = new ChannelSender(link.channel, 7, () => 12288, 10_000_000, link.clock);
  sender.enableKeyframeRecovery();
  const key = sender.send({ ...video, id: 1, data: new Uint8Array(178_564) });
  const successor = sender.send({ ...video, id: 2, keyframe: false, data: new Uint8Array(85_000) });
  expect(await Promise.all([key, successor])).toEqual([true, false]);
  expect(link.sent.length).toBe(15);
});

it.each([[40_873, true], [85_000, false]] as const)('only replaces a large old delta when the new key and %i-byte successor can fit', async (size, replace) => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout'] });
  try {
    const fragments: Array<{ id: number; kind: string; count: number; at: number }> = [];
    const sender = new ChannelSender({ bufferedAmount: 0, readyState: 'open', send(data) {
      const frame = parseFragment(data);
      fragments.push({ id: frame.id, kind: frame.kind, count: frame.count, at: performance.now() });
    } }, 7, () => 12288, 10_000_000);
    sender.enableKeyframeRecovery(true);
    await vi.advanceTimersByTimeAsync(1000);
    const delta = { ...video, keyframe: false };
    // The large old delta, new keyframe and successor from the AV1 recovery trace.
    const old = sender.send({ ...delta, data: new Uint8Array(132_137) });
    await vi.advanceTimersByTimeAsync(49);
    const oldQueued = sender.send({ ...delta, id: 2, data: new Uint8Array(1_686) });
    await vi.advanceTimersByTimeAsync(2);
    const key = sender.send({ ...video, id: 3, data: new Uint8Array(167_464) });
    await vi.advanceTimersByTimeAsync(1);
    const next = sender.send({ ...delta, id: 4, data: new Uint8Array(size) });
    const audio = sender.send({ kind: 'audio', id: 1, timestampUs: 20_000, keyframe: true, data: new Uint8Array(320) });
    await vi.runAllTimersAsync();
    expect(await Promise.all([old, oldQueued, key, next, audio])).toEqual([!replace, !replace, true, replace, true]);
    const submittedOld = fragments.filter(frame => frame.kind === 'video' && frame.id === 1);
    expect(submittedOld.length).toBeGreaterThan(0);
    expect(submittedOld.length === submittedOld[0].count).toBe(!replace);
    for (const id of replace ? [3, 4] : [3]) {
      const sent = fragments.filter(frame => frame.kind === 'video' && frame.id === id);
      expect(sent).toHaveLength(sent[0].count);
      expect(sent.at(-1)!.at).toBeLessThan(1251 + (id === 4 ? 1 : 0));
    }
    expect(fragments.filter(frame => frame.kind === 'audio')).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});

it('preserves a native delta when a pending keyframe takes longer to drain than predicted', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout'] });
  try {
    const dispatched: Array<{ id: number; at: number }> = [];
    let drainingKey = false;
    const channel = {
      readyState: 'open' as const,
      get bufferedAmount() { return drainingKey && performance.now() < 155 ? 256 * 1024 : 0; },
      send(data: ArrayBuffer) {
        const fragment = parseFragment(data);
        dispatched.push({ id: fragment.id, at: performance.now() });
        if (fragment.keyframe && fragment.index === fragment.count - 2) drainingKey = true;
      }
    };
    const sender = new ChannelSender(channel, 7, () => 12288, 10_000_000);
    sender.enableKeyframeRecovery();
    const key = sender.send({ ...video, data: new Uint8Array(123_416) });
    const successor = sender.send({ ...video, id: 2, keyframe: false, data: new Uint8Array(25_314) });
    await vi.runAllTimersAsync();
    expect(await Promise.all([key, successor])).toEqual([true, true]);
    const received = dispatched.filter(fragment => fragment.id === 2);
    expect(received).toHaveLength(3);
    expect(received[0].at).toBeGreaterThanOrEqual(150);
    expect(received.at(-1)!.at).toBeLessThan(200);
  } finally { vi.useRealTimers(); }
});

it('stops sending queued native dependencies after a partial video frame expires', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout'] });
  try {
    const dispatched: Array<{ at: number; fragment: ReturnType<typeof parseFragment> }> = [];
    let videoStarted = false;
    const sender = new ChannelSender({
      readyState: 'open',
      get bufferedAmount() { return videoStarted && performance.now() < 160 ? 137_288 : 0; },
      send(data) {
        const fragment = parseFragment(data);
        if (fragment.kind === 'video') videoStarted = true;
        dispatched.push({ at: performance.now(), fragment });
      }
    }, 7, () => 12288, 10_000_000);
    sender.enableKeyframeRecovery(true);
    const lost = sender.send({ ...video, keyframe: false, data: new Uint8Array(70_000) });
    await vi.advanceTimersByTimeAsync(40);
    const dependent = sender.send({ ...video, id: 2, keyframe: false, data: new Uint8Array(8_000) });
    await vi.advanceTimersByTimeAsync(10);
    const audio = sender.send({ ...video, id: 0, kind: 'audio', data: new Uint8Array(320) });
    await vi.advanceTimersByTimeAsync(20);
    const recovery = sender.send({ ...video, id: 3, data: new Uint8Array(60_000) });
    await vi.advanceTimersByTimeAsync(10);
    const recovered = sender.send({ ...video, id: 4, keyframe: false, data: new Uint8Array(5_000) });
    await vi.runAllTimersAsync();

    expect(await Promise.all([lost, dependent, audio, recovery, recovered])).toEqual([false, false, true, true, true]);
    expect(dispatched.filter(({ fragment }) => fragment.id === 1)).toHaveLength(1);
    expect(dispatched.some(({ fragment }) => fragment.id === 2)).toBe(false);
    expect(dispatched.find(({ fragment }) => fragment.kind === 'audio')!.at).toBeLessThan(100);
    expect(dispatched.filter(({ fragment }) => fragment.id === 3)).toHaveLength(5);
    expect(dispatched.at(-1)?.fragment.id).toBe(4);
  } finally { vi.useRealTimers(); }
});

it('uses already available pacing credit to submit the last fragment of a large native delta by 150 ms', async () => {
  const link = connection();
  const sender = new ChannelSender(link.channel, 7, () => 12288, 10_000_000, link.clock);
  sender.enableKeyframeRecovery();
  await link.clock.sleep(1000);
  expect(await sender.send({ ...video, keyframe: false, data: new Uint8Array(189_460) })).toBe(true);
  expect(link.sent.length).toBe(16);
  expect(link.sent.at(-1)!.at - 1000).toBeLessThan(150);
});

it('keeps old queued deltas when the new chain still fits its native media window', async () => {
  const link = connection();
  const sender = new ChannelSender(link.channel, 7, () => 12288, 10_000_000, link.clock);
  sender.enableKeyframeRecovery();
  const delta = { ...video, keyframe: false };
  expect(await Promise.all([
    sender.send({ ...delta, id: 1, data: new Uint8Array(8_000) }),
    sender.send({ ...delta, id: 2 }),
    sender.send({ ...video, id: 3, data: new Uint8Array(135_000) }),
    sender.send({ ...delta, id: 4, data: new Uint8Array(20_000) })
  ])).toEqual([true, true, true, true]);
  expect(link.now()).toBeGreaterThan(150);
  expect(link.now()).toBeLessThan(200);
});
it('bounds the queue behind a native keyframe to its 200 ms frame capacity', async () => {
  const link = connection();
  const sender = new ChannelSender(link.channel, 7, () => 12288, 10_000_000, link.clock);
  sender.enableKeyframeRecovery();
  const results = await Promise.all([
    sender.send({ ...video, data: new Uint8Array(178_564) }),
    ...Array.from({ length: 13 }, (_, index) =>
      sender.send({ ...video, id: index + 2, keyframe: false, data: new Uint8Array(1_000) }))
  ]);
  expect(results.slice(0, 13)).toEqual(Array(13).fill(true));
  expect(results[13]).toBe(false);
  expect(link.now()).toBeLessThan(200);
});
it('expires an admitted key-blocked delta when the channel stops draining', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout'] });
  try {
    const submitted: number[] = [];
    const channel = { bufferedAmount: 0, readyState: 'open' as const, send(data: ArrayBuffer) {
      const frame = parseFragment(data);
      submitted.push(frame.id);
      if (frame.keyframe && frame.index === frame.count - 1) channel.bufferedAmount = 256 * 1024;
    } };
    const sender = new ChannelSender(channel, 7, () => 12288, 10_000_000);
    sender.enableKeyframeRecovery();
    const key = sender.send({ ...video, data: new Uint8Array(178_564) });
    await vi.advanceTimersByTimeAsync(17);
    let failedAt: number | undefined;
    const tail = sender.send({ ...video, id: 2, keyframe: false, data: new Uint8Array(32_798) })
      .then(sent => { failedAt = performance.now(); return sent; });
    await vi.advanceTimersByTimeAsync(201);
    expect(await Promise.all([key, tail])).toEqual([true, false]);
    expect(failedAt).toBeGreaterThanOrEqual(217);
    expect(failedAt).toBeLessThanOrEqual(218);
    expect(submitted).not.toContain(2);
  } finally { vi.useRealTimers(); }
});

it('keeps native Opus packets flowing through the recorded AV1 recovery burst', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout'] });
  try {
    const sent: Array<{ at: number; fragment: ReturnType<typeof parseFragment>; bytes: number }> = [];
    const sender = new ChannelSender({ bufferedAmount: 0, readyState: 'open', send(data) {
      sent.push({ at: performance.now(), fragment: parseFragment(data), bytes: data.byteLength });
    } }, 7, () => 12288, 10_000_000, {
      now: () => performance.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, Math.max(16, ms)))
    });
    sender.enableKeyframeRecovery(true);
    const burst = [
      [0, 122719], [33, 13401], [35, 1631], [46, 19314], [81, 24159], [82, 12846],
      [111, 2053], [112, 16254], [148, 14229], [150, 6488], [175, 178564], [192, 32798]
    ];
    const events = burst.map(([at, bytes], id) => ({ at, frame: { ...video, id, keyframe: id === 10, data: new Uint8Array(bytes) } }));
    const audio = Array.from({ length: 22 }, (_, id) => ({ at: 5 + id * 20,
      frame: { kind: 'audio' as const, id, keyframe: true, data: new Uint8Array(320), timestampUs: id * 20_000 } }));
    await vi.advanceTimersByTimeAsync(1000);
    const arrivals = [...events, ...audio].sort((left, right) => left.at - right.at);
    const attempts = arrivals.map(({ at, frame }) =>
      new Promise<boolean>(resolve => setTimeout(() => { void sender.send(frame).then(resolve); }, at)));
    await vi.runAllTimersAsync();
    const results = await Promise.all(attempts);
    expect(results.filter((_, index) => arrivals[index].frame.kind === 'audio')).toEqual(audio.map(() => true));
    expect(results.filter((_, index) => arrivals[index].frame.kind === 'video').slice(-2)).toEqual([true, true]);
    const sentAudio = sent.filter(item => item.fragment.kind === 'audio');
    expect(sentAudio.map(item => item.fragment.id)).toEqual(audio.map(item => item.frame.id));
    expect(Math.max(...sentAudio.map((item, index) => item.at - 1000 - audio[index].at))).toBeLessThanOrEqual(20);
    const key = sent.filter(item => item.fragment.kind === 'video' && item.fragment.id === 10);
    expect(key.map(item => item.fragment.index)).toEqual(Array.from({ length: 15 }, (_, index) => index));
    expect(sentAudio.some(item => key[0].at < item.at && item.at < key.at(-1)!.at)).toBe(true);
    for (const group of Map.groupBy(sent, item => item.at).values()) {
      expect(group.reduce((total, item) => total + item.bytes, 0)).toBeLessThanOrEqual(3 * 12288);
    }
  } finally { vi.useRealTimers(); }
});

it('expires priority audio at 150 ms under backpressure while a keyframe is still active', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout'] });
  try {
    const submitted: string[] = [];
    const channel = { bufferedAmount: 256 * 1024, readyState: 'open' as const, send(data: ArrayBuffer) {
      const { kind, id } = parseFragment(data);
      submitted.push(`${kind}:${id}`);
    } };
    const sender = new ChannelSender(channel, 7, () => 12288, 10_000_000);
    sender.enableKeyframeRecovery(true);
    const key = sender.send({ ...video, data: new Uint8Array(20_000) });
    await vi.advanceTimersByTimeAsync(10);
    const audio = { kind: 'audio' as const, id: 1, keyframe: true, data: new Uint8Array(320), timestampUs: 10_000 };
    let result: boolean | undefined;
    void sender.send(audio).then(sent => { result = sent; });
    await vi.advanceTimersByTimeAsync(149);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBe(false);
    expect(submitted).toEqual([]);
    channel.bufferedAmount = 0;
    const fresh = sender.send({ ...audio, id: 2, timestampUs: 160_000 });
    await vi.runAllTimersAsync();
    expect(await Promise.all([key, fresh])).toEqual([true, true]);
    expect(submitted).toEqual(['audio:2', 'video:1', 'video:1']);
  } finally { vi.useRealTimers(); }
});

it('uses available data channel space for audio while a larger repair fragment waits', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout'] });
  try {
    const submitted: string[] = [];
    const channel = { bufferedAmount: 0, readyState: 'open' as const, send(data: ArrayBuffer) {
      const { kind } = parseFragment(data);
      submitted.push(kind);
    } };
    const sender = new ChannelSender(channel, 7, () => 12288, 10_000_000);
    sender.enableKeyframeRecovery(true);
    const key = sender.send(video);
    await vi.runAllTimersAsync();
    expect(await key).toBe(true);
    channel.bufferedAmount = 256 * 1024 - 400;
    let repaired: boolean | undefined;
    const repair = sender.repairKeyframe(video.id, [1], () => true).then(sent => { repaired = sent; });
    const audio = sender.send({ kind: 'audio', id: 1, keyframe: true, data: new Uint8Array(320), timestampUs: 20_000 });
    await vi.advanceTimersByTimeAsync(20);
    expect(submitted).toEqual(['video', 'video', 'video', 'audio']);
    expect(repaired).toBeUndefined();
    channel.bufferedAmount = 0;
    await vi.runAllTimersAsync();
    expect(await audio).toBe(true);
    await repair;
    expect(repaired).toBe(true);
    expect(sender.resentFragments).toBe(1);
  } finally { vi.useRealTimers(); }
});
