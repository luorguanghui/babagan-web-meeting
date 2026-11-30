import { afterEach, expect, it, vi } from 'vitest';
import { ProjectPeerReceiver } from './peer-receiver.js';
import { CONTROL_LABEL, MEDIA_LABEL, NATIVE_KEYFRAME_RECOVERY_PROTOCOL, fragmentFrame } from './protocol.js';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

async function setup(modelDecoderBackpressure = false, codec: 'h264' | 'h265' = 'h264', keyframeRecovery = false) {
  vi.useFakeTimers();
  const decoded: number[] = [];
  let decoderCreations = 0;
  let drainDecoder = () => {};
  let outputFrame: (timestamp: number) => void = () => {};
  vi.stubGlobal('EncodedVideoChunk', class { timestamp: number; constructor(init: EncodedVideoChunkInit) { this.timestamp = init.timestamp; } });
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported() { return { supported: true }; }
    state = 'configured'; decodeQueueSize = 0;
    ondequeue?: () => void;
    constructor(init: VideoDecoderInit) {
      decoderCreations++;
      drainDecoder = () => { this.decodeQueueSize = 0; this.ondequeue?.(); };
      outputFrame = timestamp => init.output({ timestamp, displayWidth: 1920, displayHeight: 1080, close() {} } as VideoFrame);
    }
    configure() {} close() { this.state = 'closed'; }
    decode(chunk: EncodedVideoChunk) { decoded.push(chunk.timestamp); if (modelDecoderBackpressure) this.decodeQueueSize++; }
  });
  const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream: vi.fn(), onError: vi.fn() });
  const control = { label: CONTROL_LABEL, protocol: codec === 'h265' ? 'hevc_nvenc' : 'h264_nvenc', readyState: 'open', send: vi.fn(), close: vi.fn(), onmessage: vi.fn() };
  const media = { label: MEDIA_LABEL, protocol: keyframeRecovery ? NATIVE_KEYFRAME_RECOVERY_PROTOCOL : '',
    send: vi.fn(), close: vi.fn(), onmessage: vi.fn() };
  receiver.acceptChannel(control as unknown as RTCDataChannel);
  receiver.acceptChannel(media as unknown as RTCDataChannel);
  control.onmessage({ data: JSON.stringify({ type: 'config', generation: 2, codec: codec === 'h265' ? 'hev1.1.6.L123.90' : 'avc1.42c02a', width: 1920, height: 1080, audio: false }) });
  await vi.advanceTimersByTimeAsync(1);
  const chunks = (id: number, key: boolean, size = 100) => fragmentFrame({ kind: 'video', id, keyframe: key,
    timestampUs: id * 16667, data: new Uint8Array(size) }, 2, 12288, keyframeRecovery);
  const send = (id: number, key: boolean) => chunks(id, key).forEach(data => media.onmessage({ data }));
  const keys = () => control.send.mock.calls.filter(([raw]) => JSON.parse(raw).type === 'keyframe');
  const errors = () => control.send.mock.calls.map(([raw]) => JSON.parse(raw)).filter(message => message.type === 'error');
  const track = { requestFrame() {}, stop() {} };
  const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
  const emitOutput = (id: number) => {
    Object.assign(receiver, { canvas: { width: 1920, height: 1080, getContext: () => ({ drawImage() {} }), captureStream: () => stream } });
    outputFrame(id * 16667);
  };
  return { decoded, send, chunks, media, keys, errors, receiver, emitOutput, decoderCreations: () => decoderCreations, drainDecoder: () => drainDecoder() };
}

it('keeps later deltas when the final fragment of a periodic IDR follows them, and ignores delayed old IDRs', async () => {
  const h = await setup();
  h.send(0, true); h.send(1, false);
  const [head, tail] = h.chunks(2, true, 15_000);
  h.media.onmessage({ data: head }); h.send(3, false); h.send(4, false);
  await vi.advanceTimersByTimeAsync(40); h.media.onmessage({ data: tail }); h.send(5, false);
  // Old reference frames/duplicates can arrive after the current decoder has progressed.
  h.send(1, true); h.send(6, false);
  expect(h.decoded).toEqual([0, 1, 2, 3, 4, 5, 6].map(id => id * 16667));
  expect(h.keys()).toHaveLength(0); await h.receiver.close();
});

it('accepts the missing frame that drains an eight-frame reorder window before the 150ms deadline', async () => {
  const h = await setup(); h.send(0, true);
  for (let id = 2; id <= 9; id++) { await vi.advanceTimersByTimeAsync(15); h.send(id, false); }
  h.send(1, false);
  expect(h.decoded).toEqual(Array.from({ length: 10 }, (_, id) => id * 16667));
  expect(h.keys()).toHaveLength(0); await h.receiver.close();
});

it('does not invalidate a recovered GOP when a superseded partial frame expires', async () => {
  const h = await setup(); h.send(0, true);
  const [first] = h.chunks(1, false, 15_000);
  h.media.onmessage({ data: first }); h.send(2, true); h.send(3, false);
  await vi.advanceTimersByTimeAsync(160); h.send(4, false);
  expect(h.decoded).toEqual([0, 2, 3, 4].map(id => id * 16667));
  expect(h.keys()).toHaveLength(0); await h.receiver.close();
});

it('keeps decoding a valid native prefix when a later delta expires first', async () => {
  const h = await setup(false, 'h265', true);
  try {
    h.send(0, true);
    h.media.onmessage({ data: h.chunks(3, false, 15_000)[0] });
    await vi.advanceTimersByTimeAsync(100);
    const [first1, last1] = h.chunks(1, false, 15_000);
    const [first2, last2] = h.chunks(2, false, 15_000);
    h.media.onmessage({ data: first1 });
    h.media.onmessage({ data: first2 });
    await vi.advanceTimersByTimeAsync(60);
    h.media.onmessage({ data: last2 });
    h.media.onmessage({ data: last1 });
    h.send(4, false);
    expect(h.decoded).toEqual([0, 1, 2].map(id => id * 16667));
    expect(h.keys()).toHaveLength(1);
    h.send(5, true);
    h.send(6, false);
    expect(h.decoded).toEqual([0, 1, 2, 5, 6].map(id => id * 16667));
  } finally { await h.receiver.close(); }
});

it.each([false, true])('keeps the closest native successors at the reorder cap (earlier arrival: %s)', async earlier => {
  const h = await setup(false, 'h265', true);
  try {
    const { pending } = h.receiver as unknown as { pending: Map<number, unknown> };
    h.send(0, true);
    const [first, last] = h.chunks(1, false, 15_000);
    h.media.onmessage({ data: first });
    for (let id = earlier ? 3 : 2; id <= (earlier ? 11 : 10); id++) h.send(id, false);
    h.send(earlier ? 2 : 11, false);
    expect([...pending.keys()].sort((a, b) => a - b)).toEqual(Array.from({ length: 9 }, (_, i) => i + 2));
    expect(h.keys()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    h.media.onmessage({ data: last });
    h.send(12, false);
    expect(h.decoded).toEqual(Array.from({ length: 11 }, (_, id) => id * 16667));
    h.send(13, true); h.send(14, false);
    expect(h.decoded.slice(-2)).toEqual([13, 14].map(id => id * 16667));
  } finally { await h.receiver.close(); }
});

it('discards a stale successor without discarding a newer, still-live native prefix', async () => {
  const h = await setup(false, 'h265', true);
  try {
    h.send(0, true); h.send(3, false);
    const [first, last] = h.chunks(1, false, 15_000);
    await vi.advanceTimersByTimeAsync(100);
    h.media.onmessage({ data: first });
    h.send(2, false);
    await vi.advanceTimersByTimeAsync(65);
    expect(h.keys()).toHaveLength(1);
    h.media.onmessage({ data: last });
    h.send(4, false);
    expect(h.decoded).toEqual([0, 1, 2].map(id => id * 16667));
    h.send(5, true); h.send(6, false);
    expect(h.decoded).toEqual([0, 1, 2, 5, 6].map(id => id * 16667));
  } finally { await h.receiver.close(); }
});

it('abandons the native prefix if its expected assembly expires after overflow', async () => {
  const h = await setup(false, 'h265', true);
  try {
    h.send(0, true);
    const [first, last] = h.chunks(1, false, 15_000);
    h.media.onmessage({ data: first });
    for (let id = 2; id <= 11; id++) h.send(id, false);
    await vi.advanceTimersByTimeAsync(160);
    h.media.onmessage({ data: last });
    h.send(12, false);
    expect(h.decoded).toEqual([0]);
    expect(h.keys()).toHaveLength(1);
    h.send(13, true); h.send(14, false);
    expect(h.decoded).toEqual([0, 13, 14].map(id => id * 16667));
  } finally { await h.receiver.close(); }
});

it('does not submit stale native references when a blocked decoder resumes', async () => {
  const h = await setup(true, 'h265', true);
  try {
    h.send(0, true);
    for (let id = 1; id <= 16; id++) h.send(id, false);
    await vi.advanceTimersByTimeAsync(160);
    h.drainDecoder();
    expect(h.decoded).toEqual(Array.from({ length: 7 }, (_, id) => id * 16667));
    h.send(17, true); h.send(18, false);
    expect(h.decoded.slice(-2)).toEqual([17, 18].map(id => id * 16667));
  } finally { await h.receiver.close(); }
});

it('makes room for the expected native frame without growing the queue of a blocked decoder', async () => {
  const h = await setup(true, 'h265', true);
  try {
    const { pending } = h.receiver as unknown as { pending: Map<number, unknown> };
    h.send(0, true);
    for (let id = 1; id <= 6; id++) h.send(id, false);
    const [first, last] = h.chunks(7, false, 15_000);
    h.media.onmessage({ data: first });
    for (let id = 8; id <= 16; id++) h.send(id, false);
    h.media.onmessage({ data: last });
    expect([...pending.keys()].sort((a, b) => a - b)).toEqual(Array.from({ length: 9 }, (_, i) => i + 7));
    expect(h.decoded).toHaveLength(7);
    h.drainDecoder();
    h.drainDecoder();
    expect(h.decoded).toEqual(Array.from({ length: 16 }, (_, id) => id * 16667));
    expect(h.keys()).toHaveLength(1);
  } finally { await h.receiver.close(); }
});

it('rebuilds a saturated native decoder only at a fully assembled key after 500ms without progress', async () => {
  const h = await setup(true, 'h265', true);
  try {
    h.send(0, true);
    for (let id = 1; id <= 6; id++) h.send(id, false);
    await vi.advanceTimersByTimeAsync(500);
    h.send(7, true);
    expect(h.decoderCreations()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    const [head, tail] = h.chunks(8, true, 15_000);
    h.media.onmessage({ data: head });
    expect(h.decoderCreations()).toBe(1);
    h.media.onmessage({ data: tail });
    h.send(9, false);
    expect(h.decoderCreations()).toBe(2);
    expect(h.decoded.slice(-2)).toEqual([8, 9].map(id => id * 16667));
    h.emitOutput(8);
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.receiver.getStats().decodedFrames).toBe(1);
    expect(h.errors()).toEqual([]);
  } finally { await h.receiver.close(); }
});

it.each(['output', 'dequeue'] as const)('does not rebuild an active native decoder after recent %s progress', async progress => {
  const h = await setup(true, 'h265', true);
  try {
    h.send(0, true);
    for (let id = 1; id <= 6; id++) h.send(id, false);
    await vi.advanceTimersByTimeAsync(400);
    if (progress === 'output') h.emitOutput(0);
    else {
      h.drainDecoder();
      for (let id = 7; id <= 13; id++) h.send(id, false);
    }
    await vi.advanceTimersByTimeAsync(101);
    h.send(14, true);
    expect(h.decoderCreations()).toBe(1);
  } finally { await h.receiver.close(); }
});

it('still reports a native decoder that cannot produce output by its original deadline after a rebuild', async () => {
  const h = await setup(true, 'h265', true);
  try {
    h.send(0, true);
    for (let id = 1; id <= 6; id++) h.send(id, false);
    await vi.advanceTimersByTimeAsync(501);
    h.send(7, true);
    expect(h.decoderCreations()).toBe(2);
    for (let id = 8; id <= 13; id++) h.send(id, false);
    await vi.advanceTimersByTimeAsync(501);
    h.send(14, true);
    expect(h.decoderCreations()).toBe(2);
    await vi.advanceTimersByTimeAsync(2997);
    expect(h.errors()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.errors()).toEqual([{ type: 'error', message: 'Native video decoder produced no output' }]);
  } finally { await h.receiver.close(); }
});

it('plays a keyframe repaired after nine overtaking frames on an 80ms RTT link without overrunning WebCodecs', async () => {
  const h = await setup(true);
  for (let id = 1; id <= 9; id++) { h.send(id, false); await vi.advanceTimersByTimeAsync(16); }
  // The first arriving delta is only 144ms old. The late IDR can still restore the entire reference chain.
  h.send(0, true);
  expect(h.decoded.length).toBeLessThanOrEqual(7);
  h.drainDecoder();
  expect(h.decoded).toEqual(Array.from({ length: 10 }, (_, id) => id * 16667));
  expect(h.keys()).toHaveLength(0);
  await h.receiver.close();
});

it('requests a keyframe when an audio arrival expires the last incomplete video packet of a static scene', async () => {
  const h = await setup(); h.send(0, true);
  h.media.onmessage({ data: h.chunks(1, false, 15_000)[0] });
  await vi.advanceTimersByTimeAsync(151);
  h.media.onmessage({ data: fragmentFrame({ kind: 'audio', id: 0, keyframe: true, timestampUs: 20_000, data: new Uint8Array([1]) }, 2, 12288)[0] });
  await vi.advanceTimersByTimeAsync(9);
  expect(h.keys()).toHaveLength(1); await h.receiver.close();
});
it('requests a new picture if the entire initial keyframe was lost and the source then stays idle', async () => {
  const h = await setup();
  await vi.advanceTimersByTimeAsync(700);
  expect(h.keys()).toHaveLength(1);
  h.send(1, true);
  await vi.advanceTimersByTimeAsync(1300);
  expect(h.keys()).toHaveLength(1);
  expect(h.receiver.getStats().keyframeRequests).toBe(1);
  await h.receiver.close();
});

it('keeps the configured H.265 decoder through the first IDR and recovery from a truncated delta', async () => {
  const h = await setup(false, 'h265');
  try {
    h.send(0, true);
    expect(h.decoderCreations()).toBe(1);
    h.media.onmessage({ data: h.chunks(1, false, 15_000)[0] });
    await vi.advanceTimersByTimeAsync(160);
    expect(h.keys()).toHaveLength(1);
    h.send(2, true); h.send(3, false);
    expect(h.decoded).toEqual([0, 2, 3].map(id => id * 16667));
    expect(h.decoderCreations()).toBe(1);
  } finally { await h.receiver.close(); }
});
