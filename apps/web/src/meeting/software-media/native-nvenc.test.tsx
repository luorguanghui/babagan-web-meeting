import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getNativeNvencSource } from '../native-capture.js';
import type { VideoPacket } from './encoder.js';
import { NativeNvencEncoder } from './native-nvenc.js';

vi.mock('../native-capture.js', () => ({ getNativeNvencSource: vi.fn() }));
beforeEach(() => {
  vi.mocked(getNativeNvencSource).mockReset();
  vi.spyOn(performance, 'now').mockReturnValue(epoch / 1000 - performance.timeOrigin);
});
afterEach(() => vi.restoreAllMocks());

const epoch = 1_765_000_123_456_000;
const key = [0, 0, 1, 0x67, 0x64, 0x00, 0x2a, 0, 0, 0, 1, 0x68, 0xaa, 0, 0, 1, 0x65, 0xbb];
const delta = [0, 0, 0, 1, 0x41, 0xab];
function packet(timestamp: number, flag = 1, bytes = key) {
  const result = new Uint8Array(13 + bytes.length);
  const view = new DataView(result.buffer);
  view.setUint32(0, result.length - 4); view.setBigUint64(4, BigInt(timestamp)); view.setUint8(12, flag);
  result.set(bytes, 13); return result;
}
function http() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const response = new Response(new ReadableStream<Uint8Array>({ start(c) { controller = c; }, cancel }));
  return { response, push: (value: Uint8Array) => controller.enqueue(value), cancel };
}
function setup() {
  const first = http(), second = http(), lifetime = new AbortController();
  const open = vi.fn<(bitrate: number, signal: AbortSignal) => Promise<Response>>()
    .mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response);
  vi.mocked(getNativeNvencSource).mockReturnValue({ width: 1920, height: 1080, signal: lifetime.signal, open });
  const output = vi.fn<(p: VideoPacket) => void>(), error = vi.fn();
  const encoder = new NativeNvencEncoder({ bitrate: 4_000_000 }, output, error);
  const start = encoder.start({} as MediaStreamTrack);
  return { first, second, lifetime, open, output, error, encoder, start };
}

it('parses split length fields and coalesced packets on the capture/audio epoch clock', async () => {
  const h = setup(), a = packet(epoch), b = packet(epoch + 16_667, 0, delta);
  const combined = new Uint8Array(a.length + b.length);
  combined.set(a); combined.set(b, a.length);
  for (const [start, end] of [[0, 2], [2, 6], [6, 8], [8, 18], [18, combined.length]]) h.first.push(combined.slice(start, end));
  await h.start;
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(2));
  const [idr, next] = h.output.mock.calls.map(([p]) => p);
  expect(idr).toMatchObject({ keyframe: true, codec: 'avc1.64002a', width: 1920, height: 1080, timestampUs: epoch, revision: 1 });
  expect(Array.from(new Uint8Array(idr.data))).toEqual(key);
  expect(next).toMatchObject({ timestampUs: epoch + 16_667, revision: 1, keyframe: false });
  expect(h.encoder.stats).toMatchObject({ encodedFrames: 2, encodedBytes: key.length + delta.length });
  await h.encoder.close();
  expect(h.first.cancel).toHaveBeenCalledOnce(); expect(h.error).not.toHaveBeenCalled();
});

it('waits for a periodic IDR after feedback, restarts only for a changed budget and preserves revision', async () => {
  const h = setup();
  h.first.push(packet(epoch)); await h.start;
  h.encoder.requestKeyframe(); h.encoder.setBitrate(4_000_000);
  h.first.push(packet(epoch + 1, 0, delta)); h.first.push(packet(epoch + 2));
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(2));
  expect(h.output.mock.calls[1][0].timestampUs).toBe(epoch + 2);
  expect(h.open).toHaveBeenCalledOnce();
  h.encoder.setBitrate(1_000_000);
  h.second.push(packet(epoch + 3));
  const changed = [...key]; changed[4] = 0x42;
  h.second.push(packet(epoch + 4, 1, changed));
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(4));
  expect(h.first.cancel).toHaveBeenCalledOnce();
  expect(h.open.mock.calls[0][1].aborted).toBe(true);
  expect(h.open.mock.calls[1][0]).toBe(1_000_000);
  expect(h.output.mock.calls[2][0].revision).toBe(1); expect(h.output.mock.calls[3][0].revision).toBe(2);
  expect(h.encoder.stats.encodedFrames).toBe(5);
  h.lifetime.abort(); await h.encoder.close(); expect(h.second.cancel).toHaveBeenCalledOnce();
});

it.each([
  new Uint8Array([255, 255, 255, 255]), packet(epoch, 2), packet(0), packet(epoch, 1, [0, 0, 1, 0x65]),
  packet(epoch, 0, delta), packet(epoch, 1, [1, 2, 3])
])('rejects malformed framing or undecodable initial configuration before publication', async input => {
  const h = setup(); h.first.push(input);
  await expect(h.start).rejects.toThrow();
  await h.encoder.close(); expect(h.output).not.toHaveBeenCalled(); expect(h.first.cancel).toHaveBeenCalledOnce();
});

it('reports a regressing timestamp after initialization and releases the reader', async () => {
  const h = setup(); h.first.push(packet(epoch)); await h.start;
  h.first.push(packet(epoch - 1, 0, delta));
  await vi.waitFor(() => expect(h.error).toHaveBeenCalledWith(expect.stringContaining('header')));
  await h.encoder.close(); expect(h.output).toHaveBeenCalledOnce(); expect(h.first.cancel).toHaveBeenCalledOnce();
});

it('recovers a lost keyframe even on a completely static desktop and keeps its snapshot on the live audio timeline', async () => {
  const h = setup(), held = epoch - 60_000_000;
  h.first.push(packet(held)); await h.start;
  expect(h.output.mock.calls[0][0].timestampUs).toBe(epoch);
  h.encoder.requestKeyframe(); h.encoder.requestKeyframe();
  h.second.push(packet(held));
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(2), { timeout: 1500 });
  expect(h.output.mock.calls[1][0]).toMatchObject({ keyframe: true, timestampUs: epoch + 1, revision: 1 });
  h.second.push(packet(epoch + 50_000, 0, delta));
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(3));
  expect(h.output.mock.calls[2][0].timestampUs).toBe(epoch + 50_000);
  expect(h.open).toHaveBeenCalledTimes(2); await h.encoder.close();
});

it('cancels during initialization even if the helper has only sent half a prefix', async () => {
  const h = setup();
  h.first.push(new Uint8Array([0, 0]));
  const rejected = expect(h.start).rejects.toThrow();
  await h.encoder.close(); await rejected;
  expect(h.output).not.toHaveBeenCalled(); expect(h.error).not.toHaveBeenCalled();
  expect(h.first.cancel).toHaveBeenCalledOnce();
});

it('retries a bitrate replacement when the previous GET still occupies the last helper slot', async () => {
  const h = setup();
  h.first.push(packet(epoch)); await h.start;
  h.open.mockReset().mockResolvedValueOnce(new Response(null, { status: 429 })).mockResolvedValueOnce(h.second.response);
  h.encoder.setBitrate(800_000); h.second.push(packet(epoch + 10_000));
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(2));
  expect(h.open.mock.calls.map(([bitrate]) => bitrate)).toEqual([800_000, 800_000]);
  expect(h.output.mock.calls[1][0].revision).toBe(1);
  await h.encoder.close();
});

it('rejects tracks without a capture-scoped encoder binding', async () => {
  const encoder = new NativeNvencEncoder({ bitrate: 1_000_000 }, vi.fn(), vi.fn());
  await expect(encoder.start({} as MediaStreamTrack)).rejects.toThrow('unavailable');
  expect(() => encoder.setBitrate(NaN)).toThrow();
  await encoder.close();
});
