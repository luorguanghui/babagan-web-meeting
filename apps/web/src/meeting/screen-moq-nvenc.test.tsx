import { afterEach, describe, expect, it, vi } from 'vitest';
import { Origin, Path } from '@moq/net';
import * as Publish from '@moq/publish';
import type { NativeNvencSource } from './native-capture.js';
import { openMoqNvenc, readNvencFrames } from './screen-moq-nvenc.js';

const picture = Uint8Array.of(0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x2a, 0x99,
  0, 0, 0, 1, 0x68, 0xe0, 0, 0, 0, 1, 0x65, 0x88);
const delta = Uint8Array.of(0, 0, 0, 1, 0x41, 0x12);

function record(key: boolean, time: number, data = key ? picture : delta) {
  const b = new Uint8Array(13 + data.length);
  const header = new DataView(b.buffer);
  header.setUint32(0, data.length + 9);
  header.setBigUint64(4, BigInt(time));
  header.setUint8(12, Number(key));
  b.set(data, 13);
  return b;
}
const time = 1_800_000_000_000_000;
const delay = 16667;

function response(data: Uint8Array[], finish = true, cancel = vi.fn()) {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const b of data) controller.enqueue(b);
      if (finish) controller.close();
    }, cancel
  }), { headers: { 'Content-Type': 'application/octet-stream' } });
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.useRealTimers();
});

function prepare() {
  const abort = new AbortController();
  const origin = new Origin.Producer();
  const broadcast = new Publish.Broadcast({ origin, enabled: true, name: Path.from('screen.hang') });
  const cancel = vi.fn();
  const failure = vi.fn();
  const open = vi.fn<NativeNvencSource['open']>().mockImplementation(async () =>
    response([record(true, time), record(false, time + delay)], false, cancel));
  const source = { width: 1920, height: 1080, signal: abort.signal, codecs: ['h264'] as const, open };
  const options = { frameRate: 60, maxBitrate: 10_000_000 };
  cleanup.push(() => origin.close(), () => broadcast.close(), () => abort.abort());
  return { abort, broadcast, open, source, cancel, failure,
    async start() {
      const encoder = await openMoqNvenc(source, broadcast, 'video/screen', options, abort.signal, failure);
      // The SDK installs static tracks on its next reactive turn, before a
      // real viewer can receive the catalog and issue the video request.
      await new Promise(resolve => setTimeout(resolve, 0));
      return encoder;
    } };
}

describe('NVENC elementary video on MoQ', () => {
  it('parses split and coalesced access units and keeps capture timestamps, ignoring HTTP chunk boundaries', async () => {
    const bytes = Uint8Array.from([...record(true, time), ...record(false, time + delay)]);
    for (const data of [[bytes], Array.from(bytes, value => Uint8Array.of(value))]) {
      const frames = readNvencFrames(response(data), new AbortController().signal);
      expect((await frames.next()).value).toEqual({ key: true, data: picture, captureUs: time });
      expect((await frames.next()).value).toEqual({ key: false, data: delta, captureUs: time + delay });
      await expect(frames.next()).rejects.toThrow();
    }
  });
  it.each([Uint8Array.of(0, 0, 0, 9), Uint8Array.of(255, 255, 255, 255), record(true, time).slice(0, 15)])(
    'rejects malformed or truncated frame lengths', async bytes => {
      await expect(readNvencFrames(response([bytes]), new AbortController().signal).next()).rejects.toThrow();
    }
  );
  it('publishes actual SPS profile, dimensions, selected cap and 60 fps only after a real keyframe', async () => {
    const f = prepare();
    const encoder = await f.start();
    cleanup.push(() => encoder.close());
    expect(f.open).toHaveBeenCalledExactlyOnceWith(10_000_000, expect.any(AbortSignal), 'h264');
    expect(encoder.out.catalog.peek()).toMatchObject({ codec: 'avc1.42c02a', codedWidth: 1920, codedHeight: 1080, framerate: 60 });
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(encoder.out.stats.peek().frames).toBe(0);
    const consumer = f.broadcast.net.peek()!.track('video/screen').subscribe().ordered();
    await vi.waitFor(() => expect(f.open).toHaveBeenCalledTimes(2));
    const format = new Publish.Hang.Container.Legacy.Format('video');
    const first = format.decode((await consumer.readFrame())!.payload)[0];
    const second = format.decode((await consumer.readFrame())!.payload)[0];
    expect(second.timestamp - first.timestamp).toBe(delay);
    expect(encoder.out.stats.peek()).toMatchObject({ frames: 2, bytes: picture.length + delta.length });
    consumer.close();
    await vi.waitFor(() => expect(f.cancel).toHaveBeenCalledTimes(2));
    expect(encoder.out.active.peek()).toBe(false);
    expect(f.failure).not.toHaveBeenCalled();
  });
  it('rejects a delta or malformed IDR during the probe and releases the local connection', async () => {
    const f = prepare();
    for (const key of [false, true]) {
      f.open.mockResolvedValueOnce(response([record(key, time, delta)], false, f.cancel));
      await expect(f.start()).rejects.toThrow();
    }
    expect(f.cancel).toHaveBeenCalledTimes(2);
  });
  it('cancels a pending frame read when the publisher stops without starting fallback', async () => {
    const f = prepare();
    f.open.mockResolvedValueOnce(response([], false, f.cancel));
    const pending = f.start();
    await vi.waitFor(() => expect(f.open).toHaveBeenCalledOnce());
    await Promise.resolve();
    f.abort.abort();
    await expect(pending).rejects.toThrow();
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.failure).not.toHaveBeenCalled();
  });
  it('signals native failure once after a previously working endpoint fails on demand', async () => {
    const f = prepare();
    const encoder = await f.start();
    cleanup.push(() => encoder.close());
    f.open.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const consumer = f.broadcast.net.peek()!.track('video/screen').subscribe();
    await vi.waitFor(() => expect(f.failure).toHaveBeenCalledExactlyOnceWith('encoder'));
    consumer.close();
  });
});
