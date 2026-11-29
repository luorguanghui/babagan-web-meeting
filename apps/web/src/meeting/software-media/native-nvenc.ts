import { getNativeNvencSource, type NativeNvencSource } from '../native-capture.js';
import { emptyStats, type VideoPacket } from './encoder.js';

const maxFrameBytes = 2 * 1024 * 1024; // Project media fragmenter limit.
const restartStream = Symbol('restart NVENC stream');

function checkBitrate(bitrate: number): number {
  if (!Number.isSafeInteger(bitrate) || bitrate < 100_000 || bitrate > 40_000_000) throw new Error('Invalid NVENC bitrate');
  return bitrate;
}

function keyframeCodec(data: Uint8Array): string {
  let codec: string | undefined, hasPps = false, hasIdr = false;
  for (let i = data.indexOf(1, 2); i !== -1; i = data.indexOf(1, i + 1)) {
    if (data[i - 1] !== 0 || data[i - 2] !== 0) continue;
    const type = data[i + 1] & 31;
    if (type === 7 && i + 4 < data.length) {
      codec = 'avc1.' + [...data.subarray(i + 2, i + 5)].map(b => b.toString(16).padStart(2, '0')).join('');
    } else if (type === 8) hasPps = true;
    else if (type === 5) hasIdr = true;
    if (codec && hasPps && hasIdr) return codec;
  }
  throw new Error('NVENC keyframe is missing SPS, PPS or IDR');
}

/** Fetch chunks need not end on packet, NAL, or even length-prefix boundaries. */
class PacketReader {
  private remaining: Uint8Array = new Uint8Array();
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  async exact(length: number): Promise<Uint8Array<ArrayBuffer>> {
    const bytes = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      if (!this.remaining.length) {
        const chunk = await this.reader.read();
        if (chunk.done) throw new Error('Native NVENC stream ended');
        this.remaining = chunk.value;
        continue;
      }
      const take = Math.min(length - offset, this.remaining.length);
      bytes.set(this.remaining.subarray(0, take), offset);
      this.remaining = this.remaining.subarray(take);
      offset += take;
    }
    return bytes;
  }
}

export class NativeNvencEncoder {
  readonly stats = emptyStats('h264');
  private bitrate: number;
  private revision = 0;
  private codec = '';
  private lastTimestamp = 0;
  private waitingKey = true;
  private closed = false;
  private controller?: AbortController;
  private keyTimer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;

  constructor(options: { bitrate: number }, private readonly onPacket: (packet: VideoPacket) => void,
    private readonly onError: (message: string) => void) {
    this.bitrate = checkBitrate(options.bitrate);
  }

  async start(track: MediaStreamTrack): Promise<void> {
    const source = getNativeNvencSource(track);
    if (!source || this.closed || this.running) throw new Error('Native NVENC capture is unavailable');
    const ready = Promise.withResolvers<void>();
    let started = false;
    const stop = () => { void this.close(); };
    source.signal.addEventListener('abort', stop, { once: true });
    this.running = this.receive(source, () => { started = true; ready.resolve(); }).catch(error => {
      if (!started) ready.reject(error);
      else if (!this.closed) this.onError(error instanceof Error ? error.message : String(error));
    }).finally(() => {
      this.clearKeyTimer();
      source.signal.removeEventListener('abort', stop);
      if (!started) ready.reject(new Error('Native NVENC capture stopped'));
    });
    return ready.promise;
  }

  private async receive(source: NativeNvencSource, ready: () => void): Promise<void> {
    while (!this.closed) {
      const controller = new AbortController();
      this.controller = controller;
      const timeout = setTimeout(() => controller.abort(new Error('Native NVENC initialization timed out')), 15_000);
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const cancel = () => { void reader?.cancel().catch(() => undefined); };
      controller.signal.addEventListener('abort', cancel, { once: true });
      try {
        let response = await source.open(this.bitrate, controller.signal);
        // At the four-viewer limit the previous GET's disconnect can reach the helper after its replacement.
        for (let retry = 0; response.status === 429 && retry < 3; retry++) {
          await response.body?.cancel().catch(() => undefined);
          await new Promise(resolve => setTimeout(resolve, 100));
          controller.signal.throwIfAborted();
          response = await source.open(this.bitrate, controller.signal);
        }
        if (!response.ok || !response.body || controller.signal.aborted) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`Native NVENC request failed (HTTP ${response.status})`);
        }
        reader = response.body.getReader();
        const packets = new PacketReader(reader);
        let configured = false;
        let lastCaptureUs = 0;
        while (!controller.signal.aborted) {
          const size = new DataView((await packets.exact(4)).buffer).getUint32(0);
          if (size <= 9 || size > maxFrameBytes + 9) throw new Error('Invalid native NVENC packet size');
          const header = new DataView((await packets.exact(9)).buffer);
          // Both the helper's FrameClock and project audio use Unix epoch microseconds.
          const captureUs = Number(header.getBigUint64(0)), flag = header.getUint8(8);
          if (flag > 1 || !Number.isSafeInteger(captureUs) || captureUs <= lastCaptureUs) {
            throw new Error('Invalid native NVENC packet header');
          }
          lastCaptureUs = captureUs;
          const data = await packets.exact(size - 9);
          controller.signal.throwIfAborted();
          const nal = data[2] === 1 ? 3 : 4;
          if (data[0] !== 0 || data[1] !== 0 || (nal === 4 && (data[2] !== 0 || data[3] !== 1))
            || data.length <= nal || data[nal] >= 128 || !(data[nal] & 31)) {
            throw new Error('Invalid native NVENC Annex B packet');
          }
          const keyframe = flag === 1;
          if (!configured && !keyframe) throw new Error('NVENC must start with a keyframe');
          // A new encoder is seeded with the current desktop, even if its last pixel change was minutes ago.
          // Present that snapshot on the live audio clock. Subsequent captures retain their original spacing.
          let timestampUs = captureUs;
          if (!configured) {
            const nowUs = Math.round((performance.timeOrigin + performance.now()) * 1000);
            if (nowUs - captureUs > 200_000) timestampUs = nowUs;
          }
          timestampUs = Math.max(this.lastTimestamp + 1, timestampUs);
          if (keyframe) {
            const codec = keyframeCodec(data);
            if (codec !== this.codec) { this.codec = codec; this.revision++; }
            this.waitingKey = false;
            this.clearKeyTimer();
            if (!configured) { configured = true; clearTimeout(timeout); ready(); }
          }
          this.lastTimestamp = timestampUs;
          const s = this.stats;
          s.width = source.width; s.height = source.height;
          s.encodedFrames++; s.encodedBytes += data.length;
          if (!this.waitingKey) this.onPacket({ type: 'video', data: data.buffer, timestampUs, keyframe, codec: this.codec,
            width: s.width, height: s.height, revision: this.revision, stats: { encodedFrames: s.encodedFrames,
              encodedBytes: s.encodedBytes, encodeMs: 0, filter: 1, expiredDrops: 0, queueDrops: 0, skipped: 0 } });
        }
      } catch (error) {
        if (!this.closed && controller.signal.reason !== restartStream) throw controller.signal.reason ?? error;
      } finally {
        clearTimeout(timeout);
        controller.signal.removeEventListener('abort', cancel);
        controller.abort();
        await reader?.cancel().catch(() => undefined);
        reader?.releaseLock();
        this.controller = undefined;
      }
    }
  }

  requestKeyframe(): void {
    if (this.closed || !this.controller) return;
    this.waitingKey = true;
    // A moving desktop supplies an IDR every half second. A static desktop may never produce the next GOP.
    this.keyTimer ??= setTimeout(() => {
      this.keyTimer = undefined;
      this.controller?.abort(restartStream);
    }, 650);
  }
  private clearKeyTimer(): void {
    clearTimeout(this.keyTimer);
    this.keyTimer = undefined;
  }
  setBitrate(bitrate: number): void {
    if (checkBitrate(bitrate) === this.bitrate) return;
    this.bitrate = bitrate;
    this.clearKeyTimer();
    this.controller?.abort(restartStream);
  }
  async close(): Promise<void> {
    this.closed = true;
    this.clearKeyTimer();
    this.controller?.abort();
    await this.running;
  }
}
