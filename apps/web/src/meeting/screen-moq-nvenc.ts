import { Time, type Track } from '@moq/net';
import { Hang, type Broadcast } from '@moq/publish';
import { Signal } from '@moq/signals';
import type { NativeNvencSource } from './native-capture.js';
import type { ScreenSharePublishOptions } from './screen-share.js';

interface Picture {
  captureUs: number;
  key: boolean;
  data: Uint8Array;
}

const maxPicture = 2 * 1024 * 1024; // apps/native-capture/src/nvenc.ts
const firstPictureDeadline = 3_500;

// /nvenc emits a 4-byte big-endian length, 8-byte capture time, key flag
// and one complete Annex B access unit. Fetch can split any field.
export async function* readNvencFrames(response: Response, signal: AbortSignal): AsyncGenerator<Picture, void> {
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error('NVENC stream unavailable');
  }
  const reader = response.body.getReader();
  let chunk: Uint8Array = new Uint8Array();
  let offset = 0;
  const fill = async (bytes: Uint8Array) => {
    let pos = 0;
    while (pos < bytes.length) {
      signal.throwIfAborted();
      if (offset === chunk.length) {
        const next = await reader.read();
        if (next.done) throw new Error('NVENC stream ended');
        chunk = next.value;
        offset = 0;
      }
      const count = Math.min(bytes.length - pos, chunk.length - offset);
      bytes.set(chunk.subarray(offset, offset + count), pos);
      offset += count;
      pos += count;
    }
  };
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const header = new Uint8Array(13);
    const view = new DataView(header.buffer);
    for (;;) {
      await fill(header.subarray(0, 4));
      const size = view.getUint32(0) - 9;
      if (size <= 0 || size > maxPicture) throw new Error('Invalid NVENC access unit size');
      await fill(header.subarray(4));
      const captureUs = Number(view.getBigUint64(4));
      if (!Number.isSafeInteger(captureUs) || captureUs <= 0 || header[12] > 1) throw new Error('Invalid NVENC header');
      const data = new Uint8Array(size);
      await fill(data);
      signal.throwIfAborted();
      yield { captureUs, key: header[12] === 1, data };
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

// The local helper prepends SPS and PPS to each H.264 IDR. Advertise the
// actual profile and level, including level 4.2 for a typical 1080p60 stream.
function avcCodec({ key, data }: Picture): string {
  if (key && data.length >= 8 && data[0] === 0 && data[1] === 0 && data[2] === 0 && data[3] === 1 && (data[4] & 31) === 7) {
    let pps = false;
    for (let i = 8; i + 4 < data.length; i++) {
      if (data[i] || data[i + 1] || data[i + 2] || data[i + 3] !== 1) continue;
      const type = data[i + 4] & 31;
      if (type === 8) pps = true;
      if (type === 5 && pps) return 'avc1.' + Array.from(data.subarray(5, 8), b => b.toString(16).padStart(2, '0')).join('');
    }
  }
  throw new Error('Missing native H.264 configuration');
}

interface NativeRendition {
  out: {
    catalog: ReturnType<Broadcast['video']>['config'];
    active: Signal<boolean>;
    stats: Signal<{ frames: number; bytes: number }>;
  };
  close(): void;
}

export async function openMoqNvenc(source: NativeNvencSource, broadcast: Broadcast, name: string,
  options: Pick<ScreenSharePublishOptions, 'frameRate' | 'maxBitrate'>, signal: AbortSignal, fail: (reason: 'encoder' | 'transport') => void): Promise<NativeRendition> {
  const lifetime = new AbortController();
  const stopped = AbortSignal.any([signal, source.signal, lifetime.signal]);
  const open = async (abort: AbortSignal) => {
    abort.throwIfAborted();
    return readNvencFrames(await source.open(options.maxBitrate, abort, 'h264'), abort);
  };
  // Probe and release before announcing. No idle stream, old IDR or
  // pre-subscription GOP can leak into a viewer's first group.
  const probe = await open(AbortSignal.any([stopped, AbortSignal.timeout(firstPictureDeadline)]));
  let codec: string;
  try {
    const first = await probe.next();
    if (first.done) throw new Error('No NVENC keyframe');
    codec = avcCodec(first.value);
  } finally {
    await probe.return();
  }
  stopped.throwIfAborted();
  const rendition = broadcast.video(name);
  const active = new Signal(false);
  const stats = new Signal({ frames: 0, bytes: 0 });
  const { Catalog, Container } = Hang;
  const { Legacy } = Container;
  rendition.config.set({
    codec, container: { kind: 'legacy' }, optimizeForLatency: true,
    codedWidth: Catalog.u53(source.width), codedHeight: Catalog.u53(source.height),
    framerate: options.frameRate, bitrate: Catalog.u53(options.maxBitrate)
  });
  let demand: { controller: AbortController; cut: () => void } | undefined;
  let previous = -1;
  const serve = async (producer: InstanceType<typeof Legacy.Producer>, current: AbortController) => {
    const abort = AbortSignal.any([stopped, current.signal]);
    const timer = setTimeout(() => current.abort(new DOMException('NVENC start timed out', 'TimeoutError')), firstPictureDeadline);
    let offset: number | undefined;
    try {
      for await (const frame of await open(abort)) {
        abort.throwIfAborted();
        if (offset === undefined) {
          clearTimeout(timer);
          if (avcCodec(frame) !== codec) throw new Error('Native H.264 format changed');
        }
        // NVENC uses wall-clock microseconds. Hang audio uses performance.now().
        // Keep the capture spacing, rebasing an old static first frame or a clock jump.
        const now = Math.round(performance.now() * 1_000);
        const captured = frame.captureUs - Math.round(performance.timeOrigin * 1_000);
        if (offset === undefined || Math.abs(frame.captureUs + offset - now) > 500_000) {
          offset = (Math.abs(captured - now) < 250_000 ? captured : now) - frame.captureUs;
        }
        const timestamp = Math.max(previous + 1, frame.captureUs + offset);
        // A closed MoQ stream is a network failure, not a reason to disable NVENC.
        try { producer.encode(frame.data, Time.Micro(timestamp), frame.key); }
        catch {
          if (!stopped.aborted && demand?.controller === current) fail('transport');
          return;
        }
        previous = timestamp;
        stats.update(prior => ({ frames: prior.frames + 1, bytes: prior.bytes + frame.data.byteLength }));
      }
    } catch {
      if (!stopped.aborted && demand?.controller === current) fail('encoder');
    } finally {
      clearTimeout(timer);
    }
  };
  const observe = (track?: Track.Producer) => {
    const prior = demand;
    demand = undefined;
    prior?.controller.abort();
    if (prior && !stopped.aborted) {
      try { prior.cut(); } catch { fail('transport'); return; }
    }
    active.set(!!track);
    if (!track || stopped.aborted) return;
    const controller = new AbortController();
    const producer = new Legacy.Producer(track, new Legacy.Format('video'));
    demand = { controller, cut: () => { if (track.closed.peek() === undefined) producer.cut(); } };
    void serve(producer, controller);
  };
  const unsubscribe = rendition.track.subscribe(observe);
  observe(rendition.track.peek());
  return {
    out: { catalog: rendition.config, stats, active },
    close() {
      lifetime.abort();
      unsubscribe();
      demand?.controller.abort();
      rendition.close();
    }
  };
}
