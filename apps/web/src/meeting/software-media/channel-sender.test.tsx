import { expect, it } from 'vitest';
import { ChannelSender } from './channel-sender.js';
import { parseFragment } from './protocol.js';
const video = { kind: 'video' as const, id: 1, timestampUs: 1, keyframe: true, data: new Uint8Array(30000) };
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
    sender.send({ ...deltas, id: 2, data: new Uint8Array(30_000) }),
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
