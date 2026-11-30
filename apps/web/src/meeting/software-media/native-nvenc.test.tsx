import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getNativeNvencSource } from '../native-capture.js';
import type { VideoPacket } from './encoder.js';
import { NativeNvencEncoder } from './native-nvenc.js';
import type { NativeVideoCodec } from '@meeting/contracts';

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
function http(codecString?: string) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const response = new Response(new ReadableStream<Uint8Array>({ start(c) { controller = c; }, cancel }),
    { headers: codecString ? { 'X-Native-Video-Codec': codecString } : undefined });
  return { response, push: (value: Uint8Array) => controller.enqueue(value), end: () => controller.close(),
    fail: () => controller.error(new TypeError('Failed to read loopback response')), cancel };
}
function setup(codec: NativeVideoCodec = 'h264', codecString?: string, canUpgradeAtKeyframe?: (encodedBytes: number) => boolean) {
  const first = http(codecString), second = http(codecString), lifetime = new AbortController();
  const open = vi.fn<(bitrate: number, signal: AbortSignal, codec?: NativeVideoCodec) => Promise<Response>>()
    .mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response);
  vi.mocked(getNativeNvencSource).mockReturnValue({ width: 1920, height: 1080, signal: lifetime.signal, codecs: [codec], open });
  const output = vi.fn<(p: VideoPacket) => void>(), error = vi.fn();
  const encoder = new NativeNvencEncoder({ bitrate: 4_000_000, codec, canUpgradeAtKeyframe }, output, error);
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

const hevcKey = [32, 33, 34, 19].flatMap(type => [0, 0, 0, 1, type * 2, 1, 0x80]);
const av1Key = [0x12, 0, 0x0a, 2, 0, 0x40, 0x32, 1, 0x10];
it.each([
  ['av1', 'av01.0.09M.08', av1Key, [0x32, 1, 0x31], 'av1_nvenc'],
  ['h265', 'hev1.1.6.L123.90', hevcKey, [0, 0, 1, 0x00, 1, 0xab], 'hevc_nvenc']
] as const)('opens %s and preserves muxer codec configuration, elementary stream and timestamps', async (codec, declared, idr, inter, implementation) => {
  const h = setup(codec, declared);
  h.first.push(packet(epoch, 1, [...idr])); h.first.push(packet(epoch + 16667, 0, [...inter]));
  await h.start;
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(2));
  expect(h.open.mock.calls[0][2]).toBe(codec);
  expect(h.encoder.stats).toMatchObject({ codec, implementation, encodedFrames: 2 });
  const [key, delta] = h.output.mock.calls.map(([p]) => p);
  expect(key).toMatchObject({ keyframe: true, codec: declared, timestampUs: epoch });
  expect([...new Uint8Array(key.data)]).toEqual(idr);
  expect(delta).toMatchObject({ keyframe: false, codec: declared, timestampUs: epoch + 16667 });
  await h.encoder.close();
});

it.each([
  ['h265', undefined, hevcKey], ['av1', 'hev1.1.6.L123.90', av1Key], ['h265', 'hev1.1.6.L123.90', key],
  ['av1', 'av01.0.09M.08', [0x32, 1, 0x80]], ['av1', 'av01.0.09M.08', [0x0a, 0xff, 0xff, 0xff, 0xff, 0xff]]
] as const)('rejects missing codec metadata or malformed %s initialization', async (codec, declared, data) => {
  const h = setup(codec, declared);
  h.first.push(packet(epoch, 1, [...data]));
  await expect(h.start).rejects.toThrow(); expect(h.output).not.toHaveBeenCalled();
  await h.encoder.close();
});

it('keeps publishing the current reference chain after feedback while waiting for a periodic IDR', async () => {
  const h = setup();
  h.first.push(packet(epoch)); await h.start;
  h.encoder.requestKeyframe(); h.encoder.setBitrate(4_000_000);
  h.first.push(packet(epoch + 1, 0, delta)); h.first.push(packet(epoch + 2));
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(3));
  expect(h.output.mock.calls.map(([frame]) => frame.timestampUs)).toEqual([epoch, epoch + 1, epoch + 2]);
  expect(h.open).toHaveBeenCalledOnce();
  h.encoder.setBitrate(1_000_000);
  h.second.push(packet(epoch + 3));
  const changed = [...key]; changed[4] = 0x42;
  h.second.push(packet(epoch + 4, 1, changed));
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(5));
  expect(h.first.cancel).toHaveBeenCalledOnce();
  expect(h.open.mock.calls[0][1].aborted).toBe(true);
  expect(h.open.mock.calls[1][0]).toBe(1_000_000);
  expect(h.output.mock.calls[3][0].revision).toBe(1); expect(h.output.mock.calls[4][0].revision).toBe(2);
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

it.each(['end', 'fail'] as const)('reopens the same established HEVC stream once after loopback %s, preserving the media generation', async interruption => {
  const h = setup('h265', 'hev1.1.6.L123.90');
  h.first.push(packet(epoch, 1, hevcKey)); await h.start;
  h.first[interruption]();
  await vi.waitFor(() => expect(h.open).toHaveBeenCalledTimes(2));
  h.second.push(packet(epoch + 16667, 1, hevcKey));
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(2));
  expect(h.open.mock.calls.map(([rate, , codec]) => [rate, codec])).toEqual([[4_000_000, 'h265'], [4_000_000, 'h265']]);
  expect(h.output.mock.calls[1][0]).toMatchObject({ codec: 'hev1.1.6.L123.90', timestampUs: epoch + 16667, revision: 1, keyframe: true });
  expect(h.encoder.stats.nativeEncoderReconnects).toBe(1);
  expect(h.error).not.toHaveBeenCalled();
  h.second[interruption]();
  await vi.waitFor(() => expect(h.error).toHaveBeenCalledOnce());
  expect(h.open).toHaveBeenCalledTimes(2);
  await h.encoder.close();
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

it('reseeds the final changed picture if a single keyframe request outlives the last delta', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = setup();
  try {
    h.first.push(packet(epoch)); await h.start;
    h.encoder.requestKeyframe();
    await vi.advanceTimersByTimeAsync(100);
    h.first.push(packet(epoch + 100_000, 0, delta));
    await vi.advanceTimersByTimeAsync(550);
    expect(h.open).toHaveBeenCalledOnce();
    expect(h.first.cancel).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(650);
    expect(h.open).toHaveBeenCalledTimes(2);
    expect(h.first.cancel).toHaveBeenCalledOnce();
    h.second.push(packet(epoch + 100_000));
    await vi.advanceTimersByTimeAsync(1300);
    expect(h.output.mock.calls.map(([frame]) => [frame.timestampUs - epoch, frame.keyframe])).toEqual([
      [0, true], [100_000, false], [100_001, true]
    ]);
    expect(h.open).toHaveBeenCalledTimes(2);
    expect(h.error).not.toHaveBeenCalled();
  } finally { await h.encoder.close(); vi.useRealTimers(); }
});

it('cancels during initialization even if the helper has only sent half a prefix', async () => {
  const h = setup();
  h.first.push(new Uint8Array([0, 0]));
  const rejected = expect(h.start).rejects.toThrow();
  await h.encoder.close(); await rejected;
  expect(h.output).not.toHaveBeenCalled(); expect(h.error).not.toHaveBeenCalled();
  expect(h.first.cancel).toHaveBeenCalledOnce();
});
it('does not abort an already-opening bitrate replacement when viewer recovery requests arrive before its first IDR', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = setup();
  try {
    h.first.push(packet(epoch)); await h.start;
    h.encoder.setBitrate(800_000);
    h.encoder.requestKeyframe();
    await vi.advanceTimersByTimeAsync(1300);
    expect(h.first.cancel).not.toHaveBeenCalled();
    expect(h.open).toHaveBeenCalledTimes(2);
    expect(h.open.mock.calls[1][1].aborted).toBe(false);
    h.second.push(packet(epoch + 20_000));
    await vi.advanceTimersByTimeAsync(1300);
    expect(h.output).toHaveBeenCalledTimes(2);
    expect(h.open).toHaveBeenCalledTimes(2);
    expect(h.error).not.toHaveBeenCalled();
  } finally { await h.encoder.close(); vi.useRealTimers(); }
});

it('can still reseed after both overlapping upgrade attempts expire without a key', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = setup(), retry = http(), reseed = http();
  try {
    h.first.push(packet(epoch)); await h.start;
    h.open.mockResolvedValueOnce(retry.response).mockResolvedValueOnce(reseed.response);
    h.encoder.setBitrate(8_000_000);
    h.encoder.requestKeyframe();
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.open).toHaveBeenCalledTimes(3);
    expect(h.first.cancel).not.toHaveBeenCalled();
    expect(h.second.cancel).toHaveBeenCalledOnce();
    expect(retry.cancel).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(500);
    expect(h.open).toHaveBeenCalledTimes(4);
    expect(h.first.cancel).toHaveBeenCalledOnce();
    reseed.push(packet(epoch));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.output).toHaveBeenCalledTimes(2);
    expect(h.error).not.toHaveBeenCalled();
  } finally { await h.encoder.close(); vi.useRealTimers(); }
});

it('retries an overlapping downshift when the helper briefly has no free slot', async () => {
  const h = setup();
  h.first.push(packet(epoch)); await h.start;
  h.open.mockReset().mockResolvedValueOnce(new Response(null, { status: 429 })).mockResolvedValueOnce(h.second.response);
  h.encoder.setBitrate(800_000); h.second.push(packet(epoch + 10_000));
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(2));
  expect(h.open.mock.calls.map(([bitrate]) => bitrate)).toEqual([800_000, 800_000]);
  expect(h.first.cancel).toHaveBeenCalledOnce();
  expect(h.output.mock.calls[1][0].revision).toBe(1);
  await h.encoder.close();
});

it('keeps sending at the original rate throughout an upgrade and switches only on a current independently decodable key', async () => {
  const h = setup();
  h.first.push(packet(epoch)); await h.start;
  h.encoder.setBitrate(8_000_000);
  await vi.waitFor(() => expect(h.open).toHaveBeenCalledTimes(2));
  expect(h.first.cancel).not.toHaveBeenCalled();
  h.first.push(packet(epoch + 30_000, 0, delta));
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(2));
  // Cold FFmpeg emits its seed after the running encoder has already moved on.
  h.second.push(packet(epoch + 10_000));
  h.second.push(packet(epoch + 40_000, 0, delta));
  h.first.push(packet(epoch + 50_000, 0, delta));
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(3));
  expect(h.encoder.effectiveBitrate).toBe(4_000_000);
  h.second.push(packet(epoch + 60_000)); h.second.push(packet(epoch + 70_000, 0, delta));
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(5));
  expect(h.output.mock.calls.map(([p]) => [p.timestampUs - epoch, p.keyframe, p.revision])).toEqual([
    [0, true, 1], [30_000, false, 1], [50_000, false, 1], [60_000, true, 1], [70_000, false, 1]
  ]);
  expect(h.first.cancel).toHaveBeenCalledOnce(); expect(h.encoder.effectiveBitrate).toBe(8_000_000);
  await h.encoder.close(); expect(h.second.cancel).toHaveBeenCalledOnce();
});

it('keeps the old stream when a fresh upgrade IDR would miss the media deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const canUpgrade = vi.fn<(encodedBytes: number) => boolean>().mockReturnValueOnce(false).mockReturnValueOnce(true);
  const h = setup('h264', undefined, canUpgrade);
  try {
    h.first.push(packet(epoch)); await h.start;
    h.encoder.setBitrate(8_000_000); await vi.advanceTimersByTimeAsync(0);
    h.first.push(packet(epoch + 30_000, 0, delta)); await vi.advanceTimersByTimeAsync(0);
    h.second.push(packet(epoch + 10_000)); await vi.advanceTimersByTimeAsync(0);
    expect(canUpgrade).not.toHaveBeenCalled();

    const oversized = [...key, 0xab];
    h.second.push(packet(epoch + 40_000, 1, oversized));
    h.second.push(packet(epoch + 50_000, 0, delta)); await vi.advanceTimersByTimeAsync(0);
    expect(canUpgrade.mock.calls).toEqual([[oversized.length]]);
    expect(h.first.cancel).not.toHaveBeenCalled();
    expect(h.encoder.effectiveBitrate).toBe(4_000_000);
    h.first.push(packet(epoch + 50_000, 0, delta)); await vi.advanceTimersByTimeAsync(0);

    h.second.push(packet(epoch + 60_000)); h.second.push(packet(epoch + 70_000, 0, delta));
    await vi.advanceTimersByTimeAsync(0);
    expect(canUpgrade.mock.calls).toEqual([[oversized.length], [key.length]]);
    expect(h.output.mock.calls.map(([p]) => [p.timestampUs - epoch, p.keyframe])).toEqual([
      [0, true], [30_000, false], [50_000, false], [60_000, true], [70_000, false]
    ]);
    expect(h.first.cancel).toHaveBeenCalledOnce(); expect(h.encoder.effectiveBitrate).toBe(8_000_000);
  } finally { await h.encoder.close(); vi.useRealTimers(); }
});

it.each([
  ['ready', true, true], ['not yet available', false, true], ['too large', true, false]
] as const)('publishes one IDR at the handoff boundary when the replacement is %s', async (_description, replacementReady, canUpgrade) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = setup('h264', undefined, () => canUpgrade);
  try {
    h.first.push(packet(epoch)); await h.start;
    h.encoder.setBitrate(6_000_000); await vi.advanceTimersByTimeAsync(0);
    const boundary = epoch + 500_000;
    h.first.push(packet(boundary)); h.first.push(packet(boundary + 16_667, 0, delta));
    await vi.advanceTimersByTimeAsync(5);
    expect(h.output).toHaveBeenCalledOnce();
    if (replacementReady) {
      h.second.push(packet(boundary, 1, [...key.slice(0, -1), 0xcc]));
      h.second.push(packet(boundary + 16_667, 0, delta));
    }
    await vi.advanceTimersByTimeAsync(5);
    const published = h.output.mock.calls.map(([p]) => [p.timestampUs, p.keyframe]);
    expect(published).toEqual([[epoch, true], [boundary, true], [boundary + 16_667, false]]);
    expect(new Uint8Array(h.output.mock.calls[1][0].data).at(-1)).toBe(replacementReady && canUpgrade ? 0xcc : 0xbb);
  } finally { await h.encoder.close(); vi.useRealTimers(); }
});

it('supersedes a pending upgrade with a downshift while continuing the current stream', async () => {
  const canUpgrade = vi.fn(() => false);
  const h = setup('h264', undefined, canUpgrade), low = http();
  h.open.mockResolvedValueOnce(low.response);
  h.first.push(packet(epoch)); await h.start;
  h.encoder.setBitrate(6_000_000);
  await vi.waitFor(() => expect(h.open).toHaveBeenCalledTimes(2));
  h.encoder.setBitrate(1_000_000);
  expect(h.open.mock.calls.map(([, sig]) => sig.aborted)).toEqual([false, true]);
  await vi.waitFor(() => expect(h.open).toHaveBeenCalledTimes(3));
  h.first.push(packet(epoch + 20_000, 0, delta));
  await vi.waitFor(() => expect(h.output).toHaveBeenCalledTimes(2));
  expect(h.encoder.effectiveBitrate).toBe(4_000_000);
  low.push(packet(epoch + 30_000));
  await vi.waitFor(() => expect(h.encoder.effectiveBitrate).toBe(1_000_000));
  expect(canUpgrade).not.toHaveBeenCalled();
  expect(h.output.mock.calls.map(([p]) => [p.timestampUs - epoch, p.keyframe])).toEqual([[0, true], [20_000, false], [30_000, true]]);
  await h.encoder.close(); expect(h.error).not.toHaveBeenCalled();
});

it('keeps the active stream after both overlapping upgrade attempts run out of capacity', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = setup();
  try {
    h.first.push(packet(epoch)); await h.start;
    h.open.mockReset().mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    h.encoder.setBitrate(6_000_000); await vi.advanceTimersByTimeAsync(0);
    expect(h.open).toHaveBeenCalledOnce(); expect(h.first.cancel).not.toHaveBeenCalled();
    h.first.push(packet(epoch + 20_000, 0, delta)); await vi.advanceTimersByTimeAsync(0);
    expect(h.output).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    h.first.push(packet(epoch + 40_000, 0, delta)); await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.first.cancel).not.toHaveBeenCalled(); expect(h.open).toHaveBeenCalledTimes(2);
    expect(h.output).toHaveBeenCalledTimes(3);
    expect(h.encoder.effectiveBitrate).toBe(4_000_000); expect(h.error).not.toHaveBeenCalled();
  } finally { await h.encoder.close(); vi.useRealTimers(); }
});

it('releases its slot only when two overlapping downshift attempts hit capacity', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = setup();
  try {
    h.first.push(packet(epoch)); await h.start;
    h.open.mockReset().mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 })).mockResolvedValueOnce(h.second.response);
    h.encoder.setBitrate(1_000_000); await vi.advanceTimersByTimeAsync(0);
    expect(h.open).toHaveBeenCalledOnce(); expect(h.first.cancel).not.toHaveBeenCalled();
    h.first.push(packet(epoch + 20_000, 0, delta)); await vi.advanceTimersByTimeAsync(0);
    expect(h.output).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(h.first.cancel).toHaveBeenCalledOnce(); expect(h.open).toHaveBeenCalledTimes(3);
    h.second.push(packet(epoch + 40_000)); await vi.advanceTimersByTimeAsync(0);
    expect(h.output).toHaveBeenCalledTimes(3);
    expect(h.encoder.effectiveBitrate).toBe(1_000_000); expect(h.error).not.toHaveBeenCalled();
  } finally { await h.encoder.close(); vi.useRealTimers(); }
});

it('continues the old stream through bounded timeouts if a downshift never produces its first IDR', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = setup(), stalledRetry = http(), replacement = http();
  try {
    h.first.push(packet(epoch)); await h.start;
    h.open.mockResolvedValueOnce(stalledRetry.response).mockResolvedValueOnce(replacement.response);
    h.encoder.setBitrate(1_000_000);
    await vi.advanceTimersByTimeAsync(4099);
    expect(h.open).toHaveBeenCalledTimes(3);
    expect(h.second.cancel).toHaveBeenCalledOnce(); expect(h.first.cancel).not.toHaveBeenCalled();
    h.first.push(packet(epoch + 20_000, 0, delta)); await vi.advanceTimersByTimeAsync(1);
    expect(h.first.cancel).toHaveBeenCalledOnce(); expect(stalledRetry.cancel).toHaveBeenCalledOnce();
    expect(h.open).toHaveBeenCalledTimes(4);
    replacement.push(packet(epoch + 40_000)); await vi.advanceTimersByTimeAsync(0);
    expect(h.output.mock.calls.map(([p]) => [p.timestampUs - epoch, p.keyframe])).toEqual([[0, true], [20_000, false], [40_000, true]]);
    expect(h.encoder.effectiveBitrate).toBe(1_000_000); expect(h.error).not.toHaveBeenCalled();
  } finally { await h.encoder.close(); vi.useRealTimers(); }
});

it('keeps sending when keyframe feedback arrives during a slow but live GOP', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = setup();
  try {
    h.first.push(packet(epoch)); await h.start;
    h.encoder.requestKeyframe();
    for (let id = 1; id <= 12; id++) {
      h.first.push(packet(epoch + id * 200_000, 0, delta));
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(h.output).toHaveBeenCalledTimes(13);
    expect(h.open).toHaveBeenCalledOnce(); expect(h.encoder.effectiveBitrate).toBe(4_000_000);
  } finally { await h.encoder.close(); vi.useRealTimers(); }
});

it('times out just the incomplete upgrade and cancels both a later probe and the live stream on source revocation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = setup(), third = http();
  try {
    h.first.push(packet(epoch)); await h.start; h.open.mockResolvedValueOnce(third.response);
    h.encoder.setBitrate(6_000_000); h.second.push(new Uint8Array([0, 0]));
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.second.cancel).toHaveBeenCalledOnce(); expect(h.first.cancel).not.toHaveBeenCalled();
    h.first.push(packet(epoch + 1, 0, delta)); await vi.advanceTimersByTimeAsync(0);
    expect(h.output).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.open).toHaveBeenCalledTimes(3);
    h.lifetime.abort();
    await h.encoder.close();
    expect(h.first.cancel).toHaveBeenCalledOnce(); expect(third.cancel).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(15_000); expect(h.open).toHaveBeenCalledTimes(3);
    expect(h.error).not.toHaveBeenCalled();
  } finally { await h.encoder.close(); vi.useRealTimers(); }
});

it('never publishes an unvalidated replacement and can supersede an upgrade while the original keeps sending', async () => {
  const h = setup(), third = http();
  h.first.push(packet(epoch)); await h.start;
  h.open.mockResolvedValueOnce(third.response);
  h.encoder.setBitrate(6_000_000); h.second.push(packet(epoch + 1, 1, delta));
  await vi.waitFor(() => expect(h.second.cancel).toHaveBeenCalledOnce());
  expect(h.encoder.effectiveBitrate).toBe(4_000_000); expect(h.error).not.toHaveBeenCalled();
  h.encoder.setBitrate(8_000_000); await vi.waitFor(() => expect(h.open).toHaveBeenCalledTimes(3));
  expect(h.first.cancel).not.toHaveBeenCalled(); third.push(packet(epoch + 2));
  await vi.waitFor(() => expect(h.encoder.effectiveBitrate).toBe(8_000_000));
  expect(h.output.mock.calls.map(([p]) => p.timestampUs - epoch)).toEqual([0, 2]);
  await h.encoder.close();
});

it('rejects tracks without a capture-scoped encoder binding', async () => {
  const encoder = new NativeNvencEncoder({ bitrate: 1_000_000 }, vi.fn(), vi.fn());
  await expect(encoder.start({} as MediaStreamTrack)).rejects.toThrow('unavailable');
  expect(() => encoder.setBitrate(NaN)).toThrow();
  await encoder.close();
});
