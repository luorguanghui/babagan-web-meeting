import { getNativeNvencSource, type NativeNvencSource } from '../native-capture.js';
import type { NativeVideoCodec } from '@meeting/contracts';
import { emptyStats, type ProjectStats, type VideoPacket } from './encoder.js';
import { decoderCodecName, nvencProtocols } from './video-codecs.js';
import { FrameCadence } from './frame-cadence.js';

const maxFrameBytes = 2 * 1024 * 1024; // Project media fragmenter limit.
const restartStream = Symbol('restart NVENC stream');
const probeTimeout = Symbol('NVENC replacement timed out');
const encoderBusy = Symbol('NVENC encoder capacity');
const reconnectCooldownMs = 15_000;
const replacementTimeoutMs = 2000;
const capacityRetryMs = 100;
const keyframeHandoffMs = 10;
class NvencStreamInterrupted extends Error {
  constructor() { super('Native NVENC loopback stream interrupted'); }
}

function checkBitrate(bitrate: number): number {
  if (!Number.isSafeInteger(bitrate) || bitrate < 100_000 || bitrate > 40_000_000) throw new Error('Invalid NVENC bitrate');
  return bitrate;
}

function annexBConfig(data: Uint8Array, codec: 'h264' | 'h265', key: boolean, declared: string): string {
  const hevc = codec === 'h265';
  let first = true, sps = '', pps = false, irap = false, vps = false;
  for (let i = data.indexOf(1, 2); i !== -1; i = data.indexOf(1, i + 1)) {
    if (data[i - 1] || data[i - 2]) continue;
    if (first && !(i === 2 || i === 3 && data[0] === 0)) break;
    first = false;
    const nal = data[i + 1], type = hevc ? (nal >> 1) & 63 : nal & 31;
    if (nal === undefined || nal >= 128 || (hevc ? !(data[i + 2] & 7) : !type)) break;
    if (!key) return declared;
    if (hevc) {
      if (type === 32) vps = true;
      if (type === 33) sps = declared;
      if (type === 34) pps = true;
      if (type >= 16 && type <= 21) irap = true;
    } else {
      if (type === 7 && i + 4 < data.length) {
        sps = 'avc1.' + [...data.subarray(i + 2, i + 5)].map(b => b.toString(16).padStart(2, '0')).join('');
      }
      if (type === 8) pps = true;
      if (type === 5) irap = true;
    }
    if (sps && pps && irap && (!hevc || vps)) return sps;
  }
  throw new Error('Invalid native NVENC Annex B packet or missing keyframe configuration');
}

function checkAv1Unit(data: Uint8Array, keyframe: boolean): void {
  let sequence = false, frame = false, pos = 0;
  while (pos < data.length) {
    const header = data[pos++], type = (header >> 3) & 15;
    if ((header & 0x83) !== 2) throw new Error('Invalid AV1 OBU header');
    if (header & 4) pos++; // Extension header.
    let size = 0;
    for (let shift = 0; ; shift += 7) {
      if (pos >= data.length || shift >= 56) throw new Error('Invalid AV1 OBU size');
      const byte = data[pos++];
      size += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) break;
    }
    if (size > data.length - pos) throw new Error('Truncated AV1 OBU');
    if (type === 1 && size) sequence = true;
    if ((type === 3 || type === 6) && size) frame = true;
    pos += size;
  }
  if (!frame || keyframe && !sequence) throw new Error('Missing AV1 frame or sequence header');
}

/** Fetch chunks need not end on packet, NAL, or even length-prefix boundaries. */
class PacketReader {
  private remaining: Uint8Array = new Uint8Array();
  private lastCaptureUs = 0;
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  async exact(length: number): Promise<Uint8Array<ArrayBuffer>> {
    const bytes = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      if (!this.remaining.length) {
        const chunk = await this.reader.read().catch(() => { throw new NvencStreamInterrupted(); });
        if (chunk.done) throw new NvencStreamInterrupted();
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

  async frame(format: NativeVideoCodec, declared: string) {
    const size = new DataView((await this.exact(4)).buffer).getUint32(0);
    if (size <= 9 || size > maxFrameBytes + 9) throw new Error('Invalid native NVENC packet size');
    const header = new DataView((await this.exact(9)).buffer);
    const captureUs = Number(header.getBigUint64(0)), flag = header.getUint8(8);
    if (flag > 1 || !Number.isSafeInteger(captureUs) || captureUs <= this.lastCaptureUs) throw new Error('Invalid native NVENC packet header');
    const keyframe = flag === 1;
    if (!this.lastCaptureUs && !keyframe) throw new Error('NVENC must start with a keyframe');
    this.lastCaptureUs = captureUs;
    const data = await this.exact(size - 9);
    let codec = declared;
    if (format === 'av1') checkAv1Unit(data, keyframe);
    else codec = annexBConfig(data, format, keyframe, declared);
    return { data, captureUs, keyframe, codec };
  }
}

interface EncodingStream { bitrate: number; controller: AbortController; hasKey: boolean }

export class NativeNvencEncoder {
  readonly stats: ProjectStats;
  private readonly format: NativeVideoCodec;
  private readonly canUpgradeAtKeyframe?: (encodedBytes: number) => boolean;
  private bitrate: number;
  private revision = 0;
  private codec = '';
  private lastTimestamp = 0;
  private lastPublishedCaptureUs = 0;
  private closed = false;
  private source?: NativeNvencSource;
  private ready?: PromiseWithResolvers<void>;
  private active?: EncodingStream;
  private probe?: EncodingStream;
  private readonly runs = new Map<EncodingStream, Promise<void>>();
  private readonly encodedCadence = new FrameCadence();
  private retryCount = 0;
  private lastReconnectAt = -Infinity;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private keyTimer?: ReturnType<typeof setTimeout>;
  private readonly revoked = () => { void this.close(); };

  constructor(options: { bitrate: number; codec?: NativeVideoCodec; canUpgradeAtKeyframe?: (encodedBytes: number) => boolean },
    private readonly onPacket: (packet: VideoPacket) => void,
    private readonly onError: (message: string) => void) {
    this.bitrate = checkBitrate(options.bitrate);
    this.format = options.codec ?? 'h264';
    this.canUpgradeAtKeyframe = options.canUpgradeAtKeyframe;
    this.stats = { ...emptyStats(this.format), implementation: nvencProtocols[this.format] };
  }

  get effectiveBitrate(): number | undefined {
    return this.active?.hasKey && !this.active.controller.signal.aborted ? this.active.bitrate : undefined;
  }

  getCadence(at: number): ProjectStats['nativeCadence'] {
    return { capture: this.source?.captureCadence?.(), encoded: this.encodedCadence.snapshot(at) };
  }

  async start(track: MediaStreamTrack): Promise<void> {
    const source = getNativeNvencSource(track);
    if (!source?.codecs.includes(this.format) || source.signal.aborted || this.closed || this.source) throw new Error('Native NVENC capture is unavailable');
    this.source = source;
    source.signal.addEventListener('abort', this.revoked, { once: true });
    const ready = this.ready = Promise.withResolvers<void>();
    this.reconcile();
    return ready.promise;
  }

  private reconcile(): void {
    if (this.closed || !this.source) return;
    if (!this.active) {
      if (!this.runs.size) this.launch(this.source, false);
    } else if (this.effectiveBitrate !== undefined && this.active.bitrate !== this.bitrate && this.runs.size === 1
      && !this.probe && !this.retryTimer && this.retryCount < 2) {
      this.launch(this.source, true);
    }
  }

  private launch(source: NativeNvencSource, probing: boolean): void {
    const stream: EncodingStream = { controller: new AbortController(), bitrate: this.bitrate, hasKey: false };
    if (probing) this.probe = stream;
    else this.active = stream;
    const work = this.receive(source, stream, probing).catch(error => {
      const reason = stream.controller.signal.reason ?? error;
      if (this.closed || reason === restartStream) return;
      if (this.probe === stream) {
        if (this.bitrate !== stream.bitrate) return;
        const active = this.active;
        const downshift = active && stream.bitrate < active.bitrate;
        this.retryCount++;
        if (this.retryCount === 1) {
          const delay = downshift ? capacityRetryMs : replacementTimeoutMs;
          this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.reconcile(); }, delay);
        } else if (downshift && (reason === encoderBusy || reason === probeTimeout)) {
          // A required downshift may need to free its old helper slot. Keep a working
          // lower-rate stream if a speculative increase cannot start alongside it.
          this.clearKeyTimer();
          active.controller.abort(restartStream);
        }
      } else if (this.active === stream) {
        const now = performance.now();
        if (stream.hasKey && reason instanceof NvencStreamInterrupted && now - this.lastReconnectAt >= reconnectCooldownMs) {
          this.lastReconnectAt = now;
          this.stats.nativeEncoderReconnects = (this.stats.nativeEncoderReconnects ?? 0) + 1;
          this.clearKeyTimer();
          this.probe?.controller.abort(restartStream);
          return;
        }
        const initial = this.ready;
        this.ready = undefined;
        this.shutdown();
        if (initial) initial.reject(reason);
        else this.onError(reason instanceof Error ? reason.message : String(reason));
      }
    }).finally(() => {
      if (this.active === stream) this.active = undefined;
      if (this.probe === stream) this.probe = undefined;
      this.runs.delete(stream);
      this.reconcile();
    });
    this.runs.set(stream, work);
  }

  private async receive(source: NativeNvencSource, stream: EncodingStream, probing: boolean): Promise<void> {
    const { controller, bitrate } = stream, { signal } = controller;
    const timeout = setTimeout(() => controller.abort(probing ? probeTimeout : new Error('Native NVENC initialization timed out')),
      probing || !this.ready ? replacementTimeoutMs : 15_000);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const cancel = () => { void reader?.cancel().catch(() => undefined); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      let response = await source.open(bitrate, signal, this.format);
      for (let retry = 0; !probing && response.status === 429 && retry < 3; retry++) {
        await response.body?.cancel().catch(() => undefined);
        await new Promise(resolve => setTimeout(resolve, capacityRetryMs));
        signal.throwIfAborted();
        response = await source.open(bitrate, signal, this.format);
      }
      if (!response.ok || !response.body || signal.aborted) {
        await response.body?.cancel().catch(() => undefined);
        signal.throwIfAborted();
        if (probing && response.status === 429) throw encoderBusy;
        throw new Error('Native NVENC request failed (HTTP ' + response.status + ')');
      }
      reader = response.body.getReader();
      const declared = response.headers.get('X-Native-Video-Codec') ?? '';
      if (this.format !== 'h264' && decoderCodecName(declared) !== this.format) throw new Error('Invalid NVENC decoder configuration header');
      const packets = new PacketReader(reader);
      while (!signal.aborted) {
        const frame = await packets.frame(this.format, declared);
        signal.throwIfAborted();
        if (this.probe === stream) {
          // The new process may emit an old seed or lag the current encoder. Its dependent
          // frames cannot follow the old encoder's reference chain. Wait for a current IDR.
          if (!frame.keyframe || frame.captureUs < this.lastPublishedCaptureUs) continue;
          const previous = this.active;
          if (previous && bitrate > previous.bitrate && this.canUpgradeAtKeyframe?.(frame.data.byteLength) === false) continue;
          this.active = stream;
          this.probe = undefined;
          this.retryCount = 0;
          previous?.controller.abort(restartStream);
        }
        if (this.active !== stream) return;
        if (frame.keyframe && this.probe) {
          // The same capture can produce an IDR in both processes. Allow the
          // replacement one brief delivery window before spending wire time on the old IDR.
          await new Promise<void>(resolve => {
            const timer = setTimeout(finish, keyframeHandoffMs);
            function finish() {
              clearTimeout(timer);
              signal.removeEventListener('abort', finish);
              resolve();
            }
            signal.addEventListener('abort', finish, { once: true });
          });
          signal.throwIfAborted();
          if (this.active !== stream) return;
        }
        const first = !stream.hasKey;
        if (frame.keyframe) {
          stream.hasKey = true;
          if (frame.codec !== this.codec) { this.codec = frame.codec; this.revision++; }
          this.clearKeyTimer();
          if (first) { clearTimeout(timeout); this.ready?.resolve(); this.ready = undefined; }
        }
        const s = this.stats;
        s.width = source.width; s.height = source.height;
        s.encodedFrames++; s.encodedBytes += frame.data.length;
        this.encodedCadence.note();
        let timestampUs = frame.captureUs;
        if (first && !probing) {
          // A static snapshot can be minutes old. Present it on the live audio clock.
          const nowUs = Math.round((performance.timeOrigin + performance.now()) * 1000);
          if (nowUs - timestampUs > 200_000) timestampUs = nowUs;
        }
        this.lastPublishedCaptureUs = frame.captureUs;
        this.lastTimestamp = Math.max(this.lastTimestamp + 1, timestampUs);
        this.onPacket({ type: 'video', data: frame.data.buffer, timestampUs: this.lastTimestamp, keyframe: frame.keyframe,
          codec: this.codec, width: s.width, height: s.height, revision: this.revision, stats: { encodedFrames: s.encodedFrames,
            encodedBytes: s.encodedBytes, encodeMs: 0, filter: 1, expiredDrops: 0, queueDrops: 0, skipped: 0 } });
      }
    } catch (error) {
      // Preserve validation/HTTP errors across reader cancellation below.
      if (!signal.aborted) controller.abort(error);
      throw error;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      controller.abort();
      await reader?.cancel().catch(() => undefined);
      reader?.releaseLock();
    }
  }

  requestKeyframe(): void {
    const active = this.active;
    if (this.closed || !active || this.effectiveBitrate === undefined) return;
    const encodedFrames = this.stats.encodedFrames;
    this.keyTimer ??= setTimeout(() => {
      this.keyTimer = undefined;
      if (this.active !== active || active.controller.signal.aborted) return;
      // A delta is progress but cannot satisfy a keyframe request. Keep waiting
      // for a periodic key or replacement, and reseed after a full quiet interval.
      if (this.probe || this.retryTimer !== undefined || this.stats.encodedFrames !== encodedFrames) {
        this.requestKeyframe();
        return;
      }
      active.controller.abort(restartStream);
    }, 650);
  }
  private clearKeyTimer(): void { clearTimeout(this.keyTimer); this.keyTimer = undefined; }

  setBitrate(bitrate: number): void {
    if (checkBitrate(bitrate) === this.bitrate) return;
    this.bitrate = bitrate;
    clearTimeout(this.retryTimer); this.retryTimer = undefined; this.retryCount = 0;
    this.probe?.controller.abort(restartStream);
    if (this.active && !this.active.hasKey) {
      this.clearKeyTimer();
      this.active.controller.abort(restartStream);
    }
    this.reconcile();
  }

  private shutdown(): void {
    this.closed = true;
    this.source?.signal.removeEventListener('abort', this.revoked);
    this.source = undefined;
    this.clearKeyTimer(); clearTimeout(this.retryTimer);
    for (const stream of this.runs.keys()) stream.controller.abort();
  }

  async close(): Promise<void> {
    this.shutdown();
    this.ready?.reject(new Error('Native NVENC capture stopped')); this.ready = undefined;
    await Promise.all(this.runs.values());
  }
}
