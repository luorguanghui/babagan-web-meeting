import { afterEach, expect, it, vi } from 'vitest';
import { ProjectPeerReceiver } from './peer-receiver.js';
import { CONTROL_LABEL, MEDIA_LABEL, fragmentFrame } from './protocol.js';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

async function setup(modelDecoderBackpressure = false) {
  vi.useFakeTimers();
  const decoded: number[] = [];
  let drainDecoder = () => {};
  vi.stubGlobal('EncodedVideoChunk', class { timestamp: number; constructor(init: EncodedVideoChunkInit) { this.timestamp = init.timestamp; } });
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported() { return { supported: true }; }
    state = 'configured'; decodeQueueSize = 0;
    ondequeue?: () => void;
    constructor() { drainDecoder = () => { this.decodeQueueSize = 0; this.ondequeue?.(); }; }
    configure() {} close() { this.state = 'closed'; }
    decode(chunk: EncodedVideoChunk) { decoded.push(chunk.timestamp); if (modelDecoderBackpressure) this.decodeQueueSize++; }
  });
  const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream: vi.fn(), onError: vi.fn() });
  const control = { label: CONTROL_LABEL, protocol: 'h264_nvenc', readyState: 'open', send: vi.fn(), close: vi.fn(), onmessage: vi.fn() };
  const media = { label: MEDIA_LABEL, send: vi.fn(), close: vi.fn(), onmessage: vi.fn() };
  receiver.acceptChannel(control as unknown as RTCDataChannel);
  receiver.acceptChannel(media as unknown as RTCDataChannel);
  control.onmessage({ data: JSON.stringify({ type: 'config', generation: 2, codec: 'avc1.42c02a', width: 1920, height: 1080, audio: false }) });
  await vi.advanceTimersByTimeAsync(1);
  const chunks = (id: number, key: boolean, size = 100) => fragmentFrame({ kind: 'video', id, keyframe: key,
    timestampUs: id * 16667, data: new Uint8Array(size) }, 2, 12288);
  const send = (id: number, key: boolean) => chunks(id, key).forEach(data => media.onmessage({ data }));
  const keys = () => control.send.mock.calls.filter(([raw]) => JSON.parse(raw).type === 'keyframe');
  return { decoded, send, chunks, media, keys, receiver, drainDecoder: () => drainDecoder() };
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

it('reuses the configured VideoDecoder across initial and packet-loss recovery keyframes', async () => {
  vi.useFakeTimers();
  let created = 0;
  vi.stubGlobal('EncodedVideoChunk', class { timestamp: number; constructor(init: EncodedVideoChunkInit) { this.timestamp = init.timestamp; } });
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported() { return { supported: true }; }
    state = 'configured'; decodeQueueSize = 0;
    constructor() { created++; }
    configure() {} close() { this.state = 'closed'; }
    decode() {}
  });
  const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream: vi.fn(), onError: vi.fn() });
  const control = { label: CONTROL_LABEL, protocol: 'h264_nvenc', readyState: 'open', send: vi.fn(), close: vi.fn(), onmessage: vi.fn() };
  const media = { label: MEDIA_LABEL, send: vi.fn(), close: vi.fn(), onmessage: vi.fn() };
  receiver.acceptChannel(control as unknown as RTCDataChannel);
  receiver.acceptChannel(media as unknown as RTCDataChannel);
  control.onmessage({ data: JSON.stringify({ type: 'config', generation: 2, codec: 'avc1.64002a', width: 1920, height: 1080, audio: false }) });
  await vi.advanceTimersByTimeAsync(1);
  const send = (id: number, key: boolean) => fragmentFrame({ kind: 'video', id, keyframe: key, timestampUs: id * 16667, data: new Uint8Array(100) }, 2, 12288)
    .forEach(data => media.onmessage({ data }));
  send(0, true);
  // Trigger packet-loss recovery (waitingKey = true) without a decoder error, then deliver a fresh IDR.
  media.onmessage({ data: fragmentFrame({ kind: 'video', id: 1, keyframe: false, timestampUs: 16667, data: new Uint8Array(15_000) }, 2, 12288)[0] });
  await vi.advanceTimersByTimeAsync(160);
  send(2, true);
  expect(created).toBe(1);
  await receiver.close();
});
