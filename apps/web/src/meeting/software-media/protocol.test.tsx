import { describe, expect, it } from 'vitest';
import { fragmentFrame, parseFragment, FrameAssembler, softwareBudget, stampMediaFragment } from './protocol.js';

const frame = { kind: 'video' as const, id: 4, timestampUs: 123456, keyframe: true, data: new Uint8Array(40000).fill(81) };
describe('project media boundary', () => {
  it('reassembles real payload across reversed fragments and ignores duplicates', () => {
    const fragments = fragmentFrame(frame, 7, 8192);
    expect(fragments.every(fragment => fragment.byteLength <= 8192)).toBe(true);
    const receiver = new FrameAssembler(7);
    expect(receiver.push(fragments[2], 0)).toBeNull();
    expect(receiver.push(fragments[2], 0)).toBeNull();
    let result;
    for (const fragment of fragments.toReversed()) result = receiver.push(fragment, 10) ?? result;
    expect(result?.data).toEqual(frame.data);
    expect(result?.timestampUs).toBe(123456);
    expect(receiver.push(fragments[0], 20)).toBeNull();
    expect(receiver.pendingBytes).toBe(0);
  });
  it('rejects malformed bounds, reserved flags and impossibly small SCTP messages', () => {
    const [data] = fragmentFrame(frame, 7, 12288);
    const broken = data.slice(0);
    new DataView(broken).setUint32(20, 3 * 1024 * 1024, true);
    expect(() => parseFragment(broken)).toThrow();
    new DataView(broken).setUint32(20, 40000, true);
    new DataView(broken).setUint8(28, 255);
    expect(() => parseFragment(broken)).toThrow();
    expect(() => fragmentFrame(frame, 7, 32)).toThrow();
    expect(() => fragmentFrame({ ...frame, data: new Uint8Array(2 * 1024 * 1024 + 1) }, 7, 12288)).toThrow();
  });
  it('discards stale generations and expires incomplete data within 150 ms', () => {
    const receiver = new FrameAssembler(7);
    expect(receiver.push(fragmentFrame(frame, 6, 12288)[0], 0)).toBeNull();
    expect(receiver.pendingBytes).toBe(0);
    receiver.push(fragmentFrame(frame, 7, 12288)[0], 0);
    receiver.expire(151);
    expect(receiver.pendingBytes).toBe(0);
    expect(receiver.droppedFrames).toBe(1);
  });
  it('reassembles a negotiated native keyframe after 150 ms without prolonging ordinary frames', () => {
    const receiver = new FrameAssembler(7, true);
    const fragments = fragmentFrame(frame, 7, 12288);
    expect(receiver.push(fragments[0], 0)).toBeNull();
    let result;
    for (const fragment of fragments.slice(1)) result = receiver.push(fragment, 180);
    expect(result?.data).toEqual(frame.data);
    receiver.push(fragmentFrame({ ...frame, id: 5, keyframe: false }, 7, 12288)[0], 200);
    receiver.expire(351);
    expect(receiver.pendingFrames).toBe(0);
  });
  it('requests an observed keyframe gap once after the reorder grace period', () => {
    const receiver = new FrameAssembler(7, true);
    const fragments = fragmentFrame(frame, 7, 12288);
    receiver.push(fragments[0], 0);
    receiver.push(fragments[2], 25);
    expect(receiver.takeKeyframeRepair(25)).toBeUndefined();
    expect(receiver.takeKeyframeRepair(40)).toBeUndefined();
    expect(receiver.takeKeyframeRepair(55)).toEqual({ id: frame.id, missing: [1] });
    expect(receiver.takeKeyframeRepair(80)).toBeUndefined();
    receiver.push(fragments[1], 90);
    expect(receiver.push(fragments[3], 110)?.data).toEqual(frame.data);
    expect(receiver.completedAfterRepair).toBe(1);
  });
  it('uses each unique dispatch timestamp for complete and expired burst samples, with no late reassembly', () => {
    const bursts: unknown[] = [];
    const receiver = new FrameAssembler(7, true, { onBurst: burst => bursts.push(burst) });
    const fragments = fragmentFrame(frame, 7, 12288, true);
    fragments.forEach((fragment, index) => stampMediaFragment(fragment, 1000 + 10 * index));
    fragments.forEach((fragment, index) => receiver.push(fragment, 40 + 12 * index));
    expect(bursts).toEqual([{ at: 76, delayMs: -957, missing: 0, total: 4 }]);
    const lost = fragmentFrame({ ...frame, id: 5 }, 7, 12288, true);
    lost.forEach(fragment => stampMediaFragment(fragment, 1100));
    receiver.push(lost[0], 140); receiver.push(lost[0], 150); receiver.push(lost[2], 160);
    receiver.expire(340);
    expect(receiver.pendingFrames).toBe(1);
    receiver.expire(341);
    expect(bursts.at(-1)).toEqual({ at: 341, delayMs: -950, missing: 1, total: 3 });
    receiver.push(lost[1], 345); receiver.push(lost[3], 350);
    expect(receiver.pendingFrames).toBe(0);
    const [onlyHead] = fragmentFrame({ ...frame, id: 6 }, 7, 12288, true);
    receiver.push(onlyHead, 400);
    receiver.expire(601);
    expect(bursts).toHaveLength(2);
  });
  it('bounds concurrent advertised allocations at eight frames and eight MiB', () => {
    const receiver = new FrameAssembler(7);
    for (let id = 0; id < 20; id++) {
      receiver.push(fragmentFrame({ ...frame, id, data: new Uint8Array(2 * 1024 * 1024) }, 7, 12288)[0], id);
      expect(receiver.pendingBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
      expect(receiver.pendingFrames).toBeLessThanOrEqual(8);
    }
    expect(receiver.droppedFrames).toBeGreaterThan(0);
  });
  it('rejects conflicting duplicate bytes instead of decoding a damaged frame', () => {
    const receiver = new FrameAssembler(7);
    const [data] = fragmentFrame(frame, 7, 12288);
    receiver.push(data, 0);
    const changed = data.slice(0);
    new Uint8Array(changed)[40] ^= 1;
    expect(() => receiver.push(changed, 1)).toThrow();
    expect(receiver.pendingBytes).toBe(0);
  });
  it('reserves audio and wire overhead and keeps four independent budgets below 40Mbps', () => {
    for (const selected of [5000000, 8000000, 10000000, 15000000, 20000000]) {
      const budget = softwareBudget(selected, 4);
      expect((budget.videoBps + 128000) * 1.12).toBeLessThanOrEqual(budget.wireBps);
      expect(budget.wireBps * 4).toBeLessThanOrEqual(40000000);
      expect(budget.videoBps).toBeLessThan(selected);
    }
  });
});
