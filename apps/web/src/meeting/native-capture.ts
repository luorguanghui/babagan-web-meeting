import { NATIVE_CAPTURE_HEADER_BYTES, NATIVE_CAPTURE_MAX_PIXELS, NATIVE_CAPTURE_PACKET_MAGIC,
  NATIVE_CAPTURE_PROTOCOL, NATIVE_CAPTURE_RAW_PREVIEW_LEASE_MS, NATIVE_RTP_PROTOCOL, NATIVE_VIDEO_CODECS, type NativeVideoCodec, type NativeCaptureCounters, type NativeCaptureFormat, type NativeCaptureSourceProof,
  type NativeCaptureGpuFormat, type NativeCaptureRawFrameRate, type NativeCaptureSourcePolicy, type NativeCaptureStart,
  type NativeCaptureVideoHeight, type VerifyPersonalHost } from '@meeting/contracts';
import { ClientHostError, type ClientHost } from '../client/host-bridge.js';
import { abortableCapture, captureAborted, stopCaptureStream } from './capture-abort.js';
import { NativeWorkerPacer, localNativePacer, type NativePacer } from './worker-pacer.js';
import type { NativeRtpSocket, NativeRtpSource } from './native-rtp-peer.js';

const storageKey = 'babagan.native-capture';
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
function packetLength(value: unknown): number {
  try { return arrayBufferLength.call(value) as number; } catch { return -1; }
}
const nativeTracks = new WeakSet<MediaStreamTrack>();
const nativePacing = new WeakMap<MediaStreamTrack, { pacer: NativePacer; channel?: NativeHttpChannel }>();
const nativeSources = new WeakMap<MediaStreamTrack, NativeCaptureSourceProof>();
const nativeRtpSources = new WeakMap<MediaStreamTrack, NativeRtpSource>();
const nativeVideoHeights = new WeakMap<MediaStreamTrack, NativeCaptureVideoHeight>();
export function getNativeCaptureVideoHeight(track: MediaStreamTrack): NativeCaptureVideoHeight | undefined {
  return track.readyState === 'ended' ? undefined : nativeVideoHeights.get(track);
}
export function getNativeRtpSource(track: MediaStreamTrack): NativeRtpSource | undefined {
  return track.readyState === 'ended' ? undefined : nativeRtpSources.get(track);
}
export interface NativeNvencSource {
  width: number; height: number; signal: AbortSignal;
  codecs: readonly NativeVideoCodec[];
  captureCadence?(): NativeCaptureCounters['captureCadence'];
  setRawFrameRate?(rate: NativeCaptureRawFrameRate): Promise<void>;
  open(bitrate: number, signal: AbortSignal, codec?: NativeVideoCodec): Promise<Response>;
}
const nativeEncoders = new WeakMap<MediaStreamTrack, NativeNvencSource>();
export function getNativeNvencSource(track: MediaStreamTrack): NativeNvencSource | undefined {
  return track.readyState === 'ended' ? undefined : nativeEncoders.get(track);
}
export function canUseNativeNvenc(track: MediaStreamTrack): boolean { return !!getNativeNvencSource(track); }
export function isNativeCaptureTrack(track: MediaStreamTrack): boolean { return nativeTracks.has(track); }
export function registerNativeCaptureTrack(track: MediaStreamTrack): void { nativeTracks.add(track); }
export function getNativePacingStats(track: MediaStreamTrack) {
  const state = nativePacing.get(track);
  if (!state) return undefined;
  const pipeline = state.channel?.getDiagnostics();
  return { ...state.pacer.stats(), ...(pipeline ? { pipeline } : {}) };
}
/** A new helper observation, aligned with the channel's current submitted-frame count. */
export function readNativeDeliveryCounters(track: MediaStreamTrack) {
  return nativePacing.get(track)?.channel?.freshDiagnostics();
}
export interface NativeCaptureConnection { port: number; token: string; }
function validConnection(value: unknown): value is NativeCaptureConnection {
  if (!value || typeof value !== 'object') return false;
  const config = value as Partial<NativeCaptureConnection>;
  return Number.isInteger(config.port) && config.port! >= 1024 && config.port! <= 65535
    && typeof config.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(config.token);
}
export function readNativeCaptureConnection(storage?: Pick<Storage, 'getItem'>): NativeCaptureConnection | undefined {
  try { const value: unknown = JSON.parse((storage ?? sessionStorage).getItem(storageKey) ?? 'null'); return validConnection(value) ? value : undefined; }
  catch { return undefined; }
}
export function initializeNativeCaptureConnection(environment?: {
  href: string; storage: Storage; replace: (url: string) => void;
}): NativeCaptureConnection | undefined {
  const url = new URL(environment?.href ?? location.href);
  let storage: Storage | undefined;
  try { storage = environment?.storage ?? sessionStorage; } catch { /* Still scrub the capability below. */ }
  const hash = new URLSearchParams(url.hash.slice(1));
  if (hash.has('nativeCapture')) {
    const match = /^1\.(\d{4,5})\.([A-Za-z0-9_-]{43})$/.exec(hash.get('nativeCapture') ?? '');
    const config = match ? { port: Number(match[1]), token: match[2] } : undefined;
    try { if (validConnection(config)) storage?.setItem(storageKey, JSON.stringify(config)); else storage?.removeItem(storageKey); }
    catch { /* Restricted storage must not prevent the ordinary meeting from loading. */ }
    hash.delete('nativeCapture'); url.hash = hash.toString();
    (environment?.replace ?? (value => history.replaceState(history.state, '', value)))(url.pathname + url.search + url.hash);
  }
  return storage ? readNativeCaptureConnection(storage) : undefined;
}

export class NativeCaptureError extends Error {
  constructor(readonly code: 'unavailable' | 'unsupported-source' | 'protocol', message: string) { super(message); this.name = 'NativeCaptureError'; }
}
interface FrameWriter { write(frame: VideoFrame): Promise<unknown>; close(): Promise<unknown>; }
interface NativeFrameChannel extends EventTarget { binaryType: string; readyState: number; send(message: string): void; close(): void; }
interface NativeVideoDependencies {
  createSocket?: (url: string, protocols: string[]) => NativeFrameChannel;
  createRtpSocket?: (url: string, protocols: string[]) => NativeRtpSocket;
  fetch?: typeof fetch;
  createFrame?: (bytes: Uint8Array<ArrayBuffer>, init: VideoFrameBufferInit) => VideoFrame;
  createTrackWriter?: () => { track: MediaStreamTrack; writer: FrameWriter };
  timeOrigin?: number;
  signal?: AbortSignal;
  sourcePolicy?: NativeCaptureSourcePolicy;
  previewId?: string;
  captureHeight?: NativeCaptureVideoHeight;
}
function createNativeGenerator(): MediaStreamTrack & { writable: WritableStream<VideoFrame> } {
  const Generator = (globalThis as unknown as {
    MediaStreamTrackGenerator?: new (options: { kind: 'video' }) => MediaStreamTrack & { writable: WritableStream<VideoFrame> };
  }).MediaStreamTrackGenerator;
  if (!Generator) throw new NativeCaptureError('unavailable', 'This browser cannot receive native screen frames. Use current Edge.');
  return new Generator({ kind: 'video' });
}
function parseFormat(message: Record<string, unknown>, frameRate: number): NativeCaptureFormat;
function parseFormat(message: Record<string, unknown>, frameRate: number, expected: 'D3D11'): NativeCaptureGpuFormat;
function parseFormat(message: Record<string, unknown>, frameRate: number,
  expected: 'I420' | 'D3D11' = 'I420'): NativeCaptureFormat | NativeCaptureGpuFormat {
  const width = Number(message.width), height = Number(message.height);
  if (message.type !== 'format' || message.format !== expected || message.frameRate !== frameRate || !Number.isInteger(width) || !Number.isInteger(height)
    || width < 2 || height < 2 || width % 2 || height % 2 || width * height > NATIVE_CAPTURE_MAX_PIXELS) {
    throw new NativeCaptureError('protocol', 'Native capture returned an invalid video format.');
  }
  let source: NativeCaptureSourceProof | undefined;
  if (message.source !== undefined) {
    const value = message.source as Partial<NativeCaptureSourceProof> | null;
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3
      || value.kind !== 'sole-active-monitor' || value.activeDisplayCount !== 1 || value.outputIndex !== 0) {
      throw new NativeCaptureError('protocol', 'Native capture returned invalid source provenance.');
    }
    source = { kind: 'sole-active-monitor', activeDisplayCount: 1, outputIndex: 0 };
  }
  const statsId = typeof message.statsId === 'string' && /^[a-f0-9]{32}$/.test(message.statsId) ? message.statsId : undefined;
  const advertised = message.nativeCodecs;
  const nativeCodecs = statsId && Array.isArray(advertised) ? NATIVE_VIDEO_CODECS.filter(codec => advertised.includes(codec)) : undefined;
  const advertisedRtp = message.nativeRtpCodecs;
  const nativeRtpCodecs = statsId && Array.isArray(advertisedRtp) ? NATIVE_VIDEO_CODECS.filter(codec => advertisedRtp.includes(codec)) : undefined;
  const maxVideoHeight = message.maxVideoHeight;
  if (maxVideoHeight !== undefined && (maxVideoHeight !== 1080 && maxVideoHeight !== 2160
    || !source || Math.min(width, height) > maxVideoHeight)) {
    throw new NativeCaptureError('protocol', 'Native capture returned an invalid video height limit.');
  }
  return { type: 'format', format: expected, width, height, frameRate: frameRate as 30 | 60,
    ...(source ? { source } : {}), ...(statsId ? { statsId } : {}),
    ...(maxVideoHeight ? { maxVideoHeight } : {}),
    ...(statsId && message.rawFrameRateControl === true ? { rawFrameRateControl: true as const } : {}),
    ...(nativeCodecs ? { nativeCodecs } : {}),
    ...(nativeRtpCodecs?.length ? { nativeRtpCodecs } : {}),
    ...(expected === 'D3D11' && message.nvencPreview === true ? { nvencPreview: true as const } : {}),
    ...(statsId && message.nativeEncoder === 'h264_nvenc' ? { nativeEncoder: 'h264_nvenc' as const } : {}) };
}

function readCaptureDiagnostics(value: unknown): { at: number; counters: NativeCaptureCounters } | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  const count = (key: string) => {
    const number = row[key];
    return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0 ? number : undefined;
  };
  const { at } = row;
  const capturedFrames = count('capturedFrames'), sentFrames = count('sentFrames'), droppedFrames = count('droppedFrames');
  if (row.type !== 'stats' || typeof at !== 'number' || !Number.isFinite(at) || at < 0
    || capturedFrames === undefined || sentFrames === undefined || droppedFrames === undefined) return undefined;
  const cadence = row.captureCadence as Partial<NonNullable<NativeCaptureCounters['captureCadence']>> | undefined;
  const maxGapMs = cadence?.maxGapMs, gapsOver50Ms = cadence?.gapsOver50Ms;
  const captureCadence = typeof maxGapMs === 'number' && Number.isFinite(maxGapMs) && maxGapMs >= 0 &&
    typeof gapsOver50Ms === 'number' && Number.isSafeInteger(gapsOver50Ms) && gapsOver50Ms >= 0 ? { maxGapMs, gapsOver50Ms } : undefined;
  return { at, counters: { type: 'stats', capturedFrames, sentFrames, droppedFrames,
    dxgiFrames: count('dxgiFrames'), filteredFrames: count('filteredFrames'), contentChangedFrames: count('contentChangedFrames'),
    throttledFrames: count('throttledFrames'),
    ...(captureCadence ? { captureCadence } : {}) } };
}

/** Streaming HTTP avoids the large-message WebSocket receive bottleneck in Edge. */
class NativeHttpChannel extends EventTarget implements NativeFrameChannel {
  binaryType = 'arraybuffer';
  readyState = 0;
  private started = false;
  private readonly abort = new AbortController();
  private reader?: ReadableStreamBYOBReader;
  private statsId?: string;
  private rawFrameRate: NativeCaptureRawFrameRate | undefined = 'full';
  private requestedRawFrameRate: NativeCaptureRawFrameRate = 'full';
  private rawRatePending?: Promise<void>;
  private rawRateRenewal?: ReturnType<typeof setTimeout>;
  private statsPending?: Promise<ReturnType<typeof readCaptureDiagnostics>>;
  private statsRequestedAt = -Infinity;
  private freshAt = -Infinity;
  private diagnostics?: { at: number; counters: NativeCaptureCounters };
  constructor(private readonly connection: NativeCaptureConnection, private readonly request: typeof fetch,
    private readonly previewId?: string) {
    super();
    queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.dispatchEvent(new Event('open')); } });
  }
  send(message: string): void {
    if (this.readyState !== 1) return;
    const command = JSON.parse(message) as NativeCaptureStart & { type: string };
    if (command.type === 'stop') { this.close(); return; }
    if (command.type !== 'start' || this.started) return;
    this.started = true;
    void this.receive(command).catch(error => {
      if (this.readyState === 3) return;
      this.dispatchEvent(new CustomEvent('error', { detail: error })); this.close();
    });
  }
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3; this.abort.abort();
    clearTimeout(this.rawRateRenewal);
    void this.reader?.cancel().catch(() => undefined);
    this.dispatchEvent(new Event('close'));
  }
  setRawFrameRate(rate: NativeCaptureRawFrameRate): Promise<void> {
    this.requestedRawFrameRate = rate;
    if (rate === 'full') clearTimeout(this.rawRateRenewal);
    if (this.rawRatePending) return this.rawRatePending;
    if (this.rawFrameRate === rate) return Promise.resolve();
    const run = Promise.resolve().then(async () => {
      try {
        while (this.statsId && this.readyState === 1 && this.rawFrameRate !== this.requestedRawFrameRate) {
          const target = this.requestedRawFrameRate;
          // A failed acknowledgement can mean the helper applied the command anyway.
          this.rawFrameRate = undefined;
          let applied = await this.writeRawFrameRate(this.statsId, target);
          if (!applied && target === 'full' && this.requestedRawFrameRate === 'full' && this.readyState === 1) {
            applied = await this.writeRawFrameRate(this.statsId, target);
          }
          if (applied) this.rawFrameRate = target;
          if (this.requestedRawFrameRate !== target) continue;
          if (applied && target === 15 && this.readyState === 1) {
            clearTimeout(this.rawRateRenewal);
            this.rawRateRenewal = setTimeout(() => {
              if (this.requestedRawFrameRate !== 15 || this.readyState !== 1) return;
              this.rawFrameRate = undefined;
              void this.setRawFrameRate(15);
            }, NATIVE_CAPTURE_RAW_PREVIEW_LEASE_MS / 2);
          }
          break;
        }
      } finally {
        this.rawRatePending = undefined;
      }
    });
    this.rawRatePending = run;
    return run;
  }
  private async writeRawFrameRate(id: string, rate: NativeCaptureRawFrameRate): Promise<boolean> {
    try {
      const response = await this.request(`http://127.0.0.1:${this.connection.port}/capture-raw-rate/${id}?fps=${rate}`, {
        method: 'PUT', mode: 'cors', cache: 'no-store', credentials: 'omit', redirect: 'error',
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(750)]),
        headers: { Authorization: `Bearer ${this.connection.token}` }
      });
      if (response.status === 204) return true;
      void response.body?.cancel().catch(() => undefined);
    } catch { /* A local preview adjustment must not interrupt the capture. */ }
    return false;
  }
  getDiagnostics() {
    const now = performance.now();
    if (now - this.statsRequestedAt >= 800) void this.freshDiagnostics();
    return this.diagnostics;
  }

  getCaptureCadence() {
    const sample = this.getDiagnostics();
    if (performance.now() - this.freshAt <= 2000) return sample?.counters.captureCadence;
  }

  freshDiagnostics(): Promise<ReturnType<typeof readCaptureDiagnostics>> {
    if (!this.statsId || this.readyState !== 1) return Promise.resolve(undefined);
    if (this.statsPending) return this.statsPending;
    const start = performance.now();
    if (this.diagnostics && start - this.freshAt < 50) return Promise.resolve(this.diagnostics);
    this.statsRequestedAt = start;
    // UI and per-viewer health polls share the request. A late reply may still be displayed,
    // but is too far from the sender observation to drive a transport change.
    this.statsPending = this.readDiagnostics(this.statsId)
      .then(sample => {
        if (sample && performance.now() - start <= 200) { this.freshAt = start; return sample; }
      })
      .finally(() => { this.statsPending = undefined; });
    return this.statsPending;
  }
  private async readDiagnostics(id: string): Promise<ReturnType<typeof readCaptureDiagnostics>> {
    try {
      const response = await this.request(`http://127.0.0.1:${this.connection.port}/capture-stats/${id}`, {
        method: 'GET', mode: 'cors', credentials: 'omit', cache: 'no-store',
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(750)]),
        headers: { Authorization: `Bearer ${this.connection.token}` }
      });
      if (!response.ok) { void response.body?.cancel().catch(() => undefined); return; }
      const diagnostics = readCaptureDiagnostics(await response.json());
      if (diagnostics && this.readyState === 1) { this.diagnostics = diagnostics; return diagnostics; }
    } catch { /* A diagnostics error must not interrupt capture. */ }
  }

  private async readExact(length: number): Promise<ArrayBuffer> {
    let buffer = new ArrayBuffer(length), offset = 0;
    while (offset < length) {
      const chunk = await this.reader!.read(new Uint8Array(buffer, offset));
      if (chunk.done || !chunk.value?.byteLength) throw new NativeCaptureError('unavailable', 'Native capture stream ended.');
      // BYOB returns ownership of the same backing store, including previous bytes.
      buffer = chunk.value.buffer as ArrayBuffer; offset += chunk.value.byteLength;
    }
    return buffer;
  }
  private async receive({ frameRate, sourcePolicy, gpuRtp, captureHeight, nvencPreview }: NativeCaptureStart): Promise<void> {
    const path = this.previewId ? `/capture-preview/${this.previewId}` : '/frames-http';
    const response = await this.request(`http://127.0.0.1:${this.connection.port}${path}`, {
      method: 'POST', mode: 'cors', credentials: 'omit', cache: 'no-store', signal: this.abort.signal,
      headers: { Authorization: `Bearer ${this.connection.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ frameRate, ...(sourcePolicy ? { sourcePolicy } : {}), ...(gpuRtp ? { gpuRtp } : {}),
        ...(nvencPreview ? { nvencPreview } : {}),
        ...(captureHeight ? { captureHeight } : {}) })
    });
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => undefined);
      throw new NativeCaptureError(response.status === 422 || (sourcePolicy && response.status === 400) ? 'unsupported-source' : 'unavailable',
        sourcePolicy && response.status === 400 ? 'Update the native sharing component to verify this screen selection.' : 'Native capture request failed.');
    }
    this.reader = response.body.getReader({ mode: 'byob' });
    const prefix = new DataView(await this.readExact(4)).getUint32(0);
    if (prefix < 1 || prefix > 4096) throw new NativeCaptureError('protocol', 'Native capture metadata is invalid.');
    const message = JSON.parse(new TextDecoder().decode(await this.readExact(prefix))) as Record<string, unknown>;
    if (gpuRtp) {
      const format = parseFormat(message, frameRate, 'D3D11');
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(format) }));
      await this.readExact(1);
      throw new NativeCaptureError('protocol', 'D3D11 capture lease contains unexpected video data.');
    }
    const format = parseFormat(message, frameRate);
    if (nvencPreview) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(format) }));
      await this.readExact(1);
      throw new NativeCaptureError('protocol', 'NVENC preview unexpectedly contained raw video.');
    }
    this.statsId = format.statsId;
    this.getDiagnostics();
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(format) }));
    const packetLength = NATIVE_CAPTURE_HEADER_BYTES + format.width * format.height * 3 / 2;
    while (this.readyState === 1) {
      const packet = await this.readExact(packetLength);
      if (this.readyState === 1) this.dispatchEvent(new MessageEvent('message', { data: packet }));
    }
  }
}

function bindNvencSource(format: NativeCaptureFormat, connection: NativeCaptureConnection, signal: AbortSignal,
  request: typeof fetch, extra?: Pick<NativeNvencSource, 'captureCadence' | 'setRawFrameRate'>): NativeNvencSource | undefined {
  const { width, height, statsId, nativeCodecs } = format;
  const codecs = nativeCodecs ?? (format.nativeEncoder === 'h264_nvenc' ? ['h264'] as const : []);
  if (!statsId || !codecs.length || width < 16 || width > 3840 || height < 16 || height > 2160) return undefined;
  const supported: readonly NativeVideoCodec[] = Object.freeze(codecs);
  return { width, height, codecs: supported, signal, ...extra,
    async open(bitrate, abort, codec = 'h264') {
      if (!supported.includes(codec)) throw new Error('The capture does not advertise the requested native encoder.');
      if (!Number.isSafeInteger(bitrate) || bitrate < 100_000 || bitrate > 40_000_000) throw new Error('Invalid native encoder bitrate.');
      const query = `bitrate=${bitrate}` + (nativeCodecs ? `&codec=${codec}` : '');
      return request(`http://127.0.0.1:${connection.port}/nvenc/${statsId}?${query}`, {
        method: 'GET', mode: 'cors', cache: 'no-store', credentials: 'omit', redirect: 'error',
        signal: AbortSignal.any([abort, signal]), headers: { Authorization: `Bearer ${connection.token}` }
      });
    } };
}

/** Bind native RTP to the already-consented browser screen, with no raw frame delivery. */
function openGpuRtpTrack(connection: NativeCaptureConnection, frameRate: 30 | 60,
  track: MediaStreamTrack, signal: AbortSignal,
  preview: { constraints: MediaTrackConstraints } | { onDemand: true; captureHeight?: NativeCaptureVideoHeight;
    hevcDataChannel?: true }): Promise<MediaStreamTrack> {
  return new Promise((resolve, reject) => {
    const channel = new NativeHttpChannel(connection, globalThis.fetch.bind(globalThis));
    const lifetime = new AbortController();
    const originalStop = track.stop.bind(track);
    let ready = false;
    let appliedRate: NativeCaptureRawFrameRate | undefined;
    let requestedRate: NativeCaptureRawFrameRate | undefined;
    let ratePending: Promise<void> | undefined;
    let stopNvencPreview: (() => void) | undefined;
    const constraints = 'constraints' in preview ? preview.constraints : undefined;
    const captureHeight = 'onDemand' in preview ? preview.captureHeight : undefined;
    const setRawFrameRate = (rate: NativeCaptureRawFrameRate): Promise<void> => {
      requestedRate = rate;
      if (ratePending) return ratePending;
      if (appliedRate === rate) return Promise.resolve();
      ratePending = (async () => {
        while (!lifetime.signal.aborted && requestedRate !== appliedRate) {
          const next: NativeCaptureRawFrameRate = requestedRate!;
          try {
            await track.applyConstraints(next === 'full' ? constraints
              : { ...constraints, frameRate: { ideal: next, max: next } });
            appliedRate = next;
          } catch { if (next === requestedRate) return; }
        }
      })().finally(() => { ratePending = undefined; });
      return ratePending;
    };
    const close = (error?: unknown, notify = false) => {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      stopNvencPreview?.();
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      track.removeEventListener('ended', ended);
      channel.close();
      if (ready) {
        nativeRtpSources.delete(track);
        nativeVideoHeights.delete(track);
        nativeSources.delete(track);
        nativeTracks.delete(track);
        originalStop();
        if (notify) track.dispatchEvent(new Event('ended'));
      } else reject(error ?? new NativeCaptureError('unavailable', 'D3D11 capture lease ended.'));
    };
    const abort = () => close(captureAborted(), true);
    const ended = () => close(captureAborted());
    const timer = setTimeout(() => close(new NativeCaptureError('unavailable', 'D3D11 capture lease timed out.')), 15_000);
    if (signal.aborted || track.readyState === 'ended') { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    track.addEventListener('ended', ended, { once: true });
    channel.addEventListener('open', () => channel.send(JSON.stringify({
      type: 'start', frameRate, sourcePolicy: 'single-active-monitor', gpuRtp: true, ...(captureHeight ? { captureHeight } : {})
    })));
    channel.addEventListener('error', event => {
      const error = (event as CustomEvent).detail;
      close(error instanceof NativeCaptureError ? error : new NativeCaptureError('unavailable', 'D3D11 capture lease interrupted.'), true);
    });
    channel.addEventListener('close', () => close(undefined, true));
    channel.addEventListener('message', async event => {
      try {
        const format = parseFormat(JSON.parse((event as MessageEvent).data), frameRate, 'D3D11');
        if (!format.source || !format.statsId || !format.nativeRtpCodecs?.length) {
          throw new NativeCaptureError('protocol', 'D3D11 capture lease is missing its authorized source or codec.');
        }
        if (constraints) await setRawFrameRate('full');
        if (lifetime.signal.aborted) return;
        const statsId = format.statsId;
        const endpoint = `ws://127.0.0.1:${connection.port}/rtp/${statsId}`;
        const maxVideoHeight = captureHeight && format.maxVideoHeight && format.maxVideoHeight <= captureHeight
          ? format.maxVideoHeight : undefined;
        let rawVideo: Promise<MediaStreamTrack> | undefined;
        const openBrowserVideo = () => rawVideo ??= openNativeVideoTrack(connection, frameRate, {
          signal: lifetime.signal, sourcePolicy: 'single-active-monitor', previewId: statsId, captureHeight: maxVideoHeight
        }).then(raw => {
          if (raw.readyState === 'ended') throw new NativeCaptureError('unavailable', 'Browser fallback video ended.');
          const settings = raw.getSettings.bind(raw);
          raw.getSettings = () => ({ ...settings(), displaySurface: 'monitor' });
          raw.contentHint = track.contentHint;
          // The optional raw preview may stop while the authorized D3D11
          // capture is still usable. Let the next video attempt reopen it.
          raw.addEventListener('ended', () => { rawVideo = undefined; }, { once: true });
          return raw;
        }).catch(error => {
          rawVideo = undefined;
          throw error;
        });
        nativeSources.set(track, format.source);
        if (maxVideoHeight) nativeVideoHeights.set(track, maxVideoHeight);
        const prepareHevcDataChannel = 'onDemand' in preview && preview.hevcDataChannel && format.nvencPreview
          ? () => new Promise<void>(resolve => {
            const request = globalThis.fetch.bind(globalThis);
            const channel = new NativeHttpChannel(connection, request, statsId);
            const lifetime = new AbortController();
            const stop = () => {
              clearTimeout(deadline);
              lifetime.abort();
              nativeEncoders.delete(track);
              stopNvencPreview = undefined;
              channel.close();
              resolve();
            };
            const deadline = setTimeout(stop, 9500);
            stopNvencPreview = stop;
            channel.addEventListener('open', () => channel.send(JSON.stringify({ type: 'start', frameRate,
              sourcePolicy: 'single-active-monitor', nvencPreview: true })), { once: true });
            channel.addEventListener('error', stop, { once: true });
            channel.addEventListener('close', stop, { once: true });
            channel.addEventListener('message', event => {
              try {
                const preview = parseFormat(JSON.parse((event as MessageEvent).data), frameRate);
                const source = preview.statsId === statsId && preview.source
                  ? bindNvencSource(preview, connection, lifetime.signal, request) : undefined;
                if (!source?.codecs.includes('h265')) { stop(); return; }
                clearTimeout(deadline);
                nativeEncoders.set(track, source);
                resolve();
              } catch { stop(); }
            }, { once: true });
          }) : undefined;
        nativeRtpSources.set(track, { codecs: format.nativeRtpCodecs, signal: lifetime.signal,
          maxVideoHeight,
          ...(prepareHevcDataChannel && { prepareHevcDataChannel, releaseHevcDataChannel: () => stopNvencPreview?.() }),
          ...(constraints ? { setRawFrameRate } : { openBrowserVideo }),
          open: () => new WebSocket(endpoint, [NATIVE_RTP_PROTOCOL, `auth.${connection.token}`]) });
        if (!constraints) {
          const settings = track.getSettings.bind(track);
          track.getSettings = () => ({ ...settings(), width: format.width, height: format.height, frameRate });
        }
        nativeTracks.add(track);
        track.stop = () => close();
        ready = true;
        clearTimeout(timer);
        resolve(track);
      } catch (error) { close(error); }
    }, { once: true });
  });
}

export function openNativeVideoTrack(connection: NativeCaptureConnection, frameRate: 30 | 60,
  deps: NativeVideoDependencies = {}): Promise<MediaStreamTrack> {
  return new Promise((resolve, reject) => {
    if (!validConnection(connection)) { reject(new NativeCaptureError('unavailable', 'Invalid native capture connection.')); return; }
    let track: MediaStreamTrack, originalStop: (() => void) | undefined, pacer: NativePacer | undefined;
    let socket: NativeFrameChannel | undefined, closed = false, ready = false;
    let format: NativeCaptureFormat | undefined;
    const lifetime = new AbortController();
    let sequence = -1, timestamp = -Infinity;
    const unavailable = () => new NativeCaptureError('unavailable', 'Reopen the native meeting launcher and allow local network access.');
    const cleanup = (error?: Error, signalEnded = false) => {
      if (closed) return;
      closed = true; clearTimeout(timer); void pacer?.close(); deps.signal?.removeEventListener('abort', abort);
      if (track) { nativeSources.delete(track); nativeEncoders.delete(track); nativeRtpSources.delete(track); }
      lifetime.abort();
      if (socket?.readyState === 1) { try { socket.send(JSON.stringify({ type: 'stop' })); } catch { /* Already closed. */ } }
      socket?.close(); originalStop?.();
      if (!ready) reject(error ?? unavailable());
      if (signalEnded && ready) track.dispatchEvent(new Event('ended'));
    };
    const abort = () => cleanup(new DOMException('Native screen selection ended.', 'AbortError'), true);
    const timer = setTimeout(() => cleanup(unavailable()), 15_000);
    const delivery = { frameRate,
      delivered: () => { if (!closed && !ready) { ready = true; clearTimeout(timer); resolve(track); } },
      fail: (error: unknown) => cleanup(new NativeCaptureError('unavailable',
        `Native frame delivery failed: ${error instanceof Error ? error.message : String(error)}`), true) };
    if (deps.signal?.aborted) { abort(); return; }
    deps.signal?.addEventListener('abort', abort, { once: true });
    const connect = () => {
      if (closed) return;
      nativeTracks.add(track);
      track.stop = () => cleanup();
      try {
        socket = deps.createSocket
          ? deps.createSocket(`ws://127.0.0.1:${connection.port}/frames`, [NATIVE_CAPTURE_PROTOCOL, `auth.${connection.token}`])
          : new NativeHttpChannel(connection, deps.fetch ?? ((input, init) => globalThis.fetch(input, init)), deps.previewId);
        nativePacing.set(track, { pacer: pacer!, channel: socket instanceof NativeHttpChannel ? socket : undefined });
        socket.binaryType = 'arraybuffer';
        socket.addEventListener('open', () => { if (!closed) socket!.send(JSON.stringify({ type: 'start', frameRate,
          ...(deps.sourcePolicy ? { sourcePolicy: deps.sourcePolicy } : {}),
          ...(deps.captureHeight ? { captureHeight: deps.captureHeight } : {}) })); });
        socket.addEventListener('error', event => cleanup(event instanceof CustomEvent && event.detail instanceof NativeCaptureError
          ? event.detail : unavailable(), true));
        socket.addEventListener('close', () => cleanup(unavailable(), true));
        socket.addEventListener('message', rawEvent => {
          const event = rawEvent as MessageEvent;
          if (closed) return;
          try {
            if (typeof event.data === 'string') {
              if (event.data.length > 4096) throw new NativeCaptureError('protocol', 'Native capture control message is too large.');
              const message = JSON.parse(event.data) as Record<string, unknown>;
              if (message.type === 'error' || message.type === 'stopped') {
                cleanup(message.code === 'UNSUPPORTED_SOURCE'
                  ? new NativeCaptureError('unsupported-source', 'Native capture currently requires one active primary display.')
                  : deps.sourcePolicy && message.code === 'invalid_control'
                    ? new NativeCaptureError('unsupported-source', 'Update the native sharing component to verify this screen selection.') : unavailable(), true);
                return;
              }
              if (message.type === 'format') {
                if (format) throw new NativeCaptureError('protocol', 'Native capture unexpectedly changed video format.');
                format = parseFormat(message, frameRate);
                if (deps.sourcePolicy && !format.source) throw new NativeCaptureError('unsupported-source', 'Native capture did not verify the selected monitor.');
                if (format.source) nativeSources.set(track, format.source);
                if (format.nativeRtpCodecs?.length && format.statsId) {
                  const rtpChannel = format.rawFrameRateControl && socket instanceof NativeHttpChannel ? socket : undefined;
                  const endpoint = `ws://127.0.0.1:${connection.port}/rtp/${format.statsId}`;
                  nativeRtpSources.set(track, { codecs: format.nativeRtpCodecs, signal: lifetime.signal,
                    ...(rtpChannel ? { setRawFrameRate: (rate: NativeCaptureRawFrameRate) => rtpChannel.setRawFrameRate(rate) } : {}),
                    open: () => (deps.createRtpSocket ?? ((url, protocols) => new WebSocket(url, protocols)))(
                      endpoint, [NATIVE_RTP_PROTOCOL, `auth.${connection.token}`]) });
                }
                const rawRateChannel = format.rawFrameRateControl && socket instanceof NativeHttpChannel ? socket : undefined;
                const encoder = bindNvencSource(format, connection, lifetime.signal, deps.fetch ?? globalThis.fetch.bind(globalThis), {
                  captureCadence: () => socket instanceof NativeHttpChannel ? socket.getCaptureCadence() : undefined,
                  ...(rawRateChannel ? { setRawFrameRate: (rate: NativeCaptureRawFrameRate) => rawRateChannel.setRawFrameRate(rate) } : {})
                });
                if (encoder) nativeEncoders.set(track, encoder);
                const getSettings = track.getSettings?.bind(track);
                track.getSettings = () => ({ ...getSettings?.(), width: format!.width, height: format!.height,
                  aspectRatio: format!.width / format!.height, frameRate });
              }
              return;
            }
            const buffer = event.data as ArrayBuffer;
            // Brand-check the internal buffer slot, including BYOB buffers from other realms.
            if (!format || packetLength(buffer) !== NATIVE_CAPTURE_HEADER_BYTES + format.width * format.height * 3 / 2) {
              throw new NativeCaptureError('protocol', 'Native capture frame has an invalid size.');
            }
            const header = new DataView(buffer), nextSequence = header.getUint32(4), nextTimestamp = header.getFloat64(8);
            if (header.getUint32(0) !== NATIVE_CAPTURE_PACKET_MAGIC || !Number.isSafeInteger(nextTimestamp) || nextTimestamp <= 0) {
              throw new NativeCaptureError('protocol', 'Native capture frame has an invalid timestamp or signature.');
            }
            if (nextSequence <= sequence || nextTimestamp <= timestamp) return;
            sequence = nextSequence; timestamp = nextTimestamp;
            const frame = (deps.createFrame ?? ((bytes, init) => new VideoFrame(bytes, init)))(new Uint8Array(buffer, NATIVE_CAPTURE_HEADER_BYTES), {
              format: 'I420', codedWidth: format.width, codedHeight: format.height,
              timestamp: Math.round(nextTimestamp - (deps.timeOrigin ?? performance.timeOrigin) * 1000),
              colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false }
            });
            pacer!.push(frame);
          } catch (error) { cleanup(error instanceof Error ? error : unavailable(), true); }
        });
      } catch (error) { cleanup(error instanceof Error ? error : unavailable()); }
    };
    const local = (fallbackReason: string, replacement = false) => {
      if (replacement) {
        originalStop?.();
        track = createNativeGenerator(); originalStop = track.stop.bind(track);
      }
      pacer = localNativePacer((track as MediaStreamTrack & { writable: WritableStream<VideoFrame> }).writable.getWriter(), delivery, fallbackReason);
      connect();
    };
    try {
      if (deps.createTrackWriter) {
        const created = deps.createTrackWriter(); track = created.track; originalStop = track.stop.bind(track);
        pacer = localNativePacer(created.writer, delivery, 'Injected track writer'); connect();
        return;
      }
      track = createNativeGenerator(); originalStop = track.stop.bind(track);
      if (typeof Worker === 'undefined' || typeof SharedArrayBuffer === 'undefined' || !globalThis.crossOriginIsolated) {
        local('Worker or isolated shared memory is unavailable'); return;
      }
      let workerPacer: NativeWorkerPacer;
      try {
        const worker = new Worker(new URL('./native-frame-worker.ts', import.meta.url), { type: 'module', name: 'native-frame-pacer' });
        workerPacer = new NativeWorkerPacer(worker,
          (track as MediaStreamTrack & { writable: WritableStream<VideoFrame> }).writable,
          { ...delivery, control: new Int32Array(new SharedArrayBuffer(4)) });
        pacer = workerPacer;
      } catch (error) { local(`Worker startup failed: ${String(error)}`, true); return; }
      void workerPacer.ready.then(() => connect(), error => {
        if (closed) return;
        // A transferred stream cannot be reclaimed. Stop its generator and use
        // a fresh one; no source frame has been received or published yet.
        void workerPacer.close();
        try { local(`Worker initialization failed: ${String(error)}`, true); }
        catch (failure) { cleanup(failure instanceof Error ? failure : unavailable()); }
      });
    } catch (error) { cleanup(error instanceof Error ? error : unavailable()); }
  });
}

function nativeFrameRate(constraints: DisplayMediaStreamOptions): 30 | 60 {
  const requested = typeof constraints.video === 'object' ? constraints.video.frameRate : undefined;
  const rate = typeof requested === 'number' ? requested : requested?.ideal ?? 30;
  return rate >= 60 ? 60 : 30;
}

/** The desktop process owns consent, the one-use capture token, and local Stop. */
export async function captureWindowsScreen(host: ClientHost, constraints: DisplayMediaStreamOptions, deps: {
  signal?: AbortSignal;
  open?: typeof openNativeVideoTrack;
  createStream?: (track: MediaStreamTrack) => MediaStream;
} = {}): Promise<MediaStream | undefined> {
  const track = await openWindowsTrack(host, crypto.randomUUID(), nativeFrameRate(constraints), 45_000, deps);
  if (!track) return undefined;
  try { return (deps.createStream ?? (video => new MediaStream([video])))(track); }
  catch (error) { track.stop(); throw error; }
}

/** The Windows helper verifies the account session ticket and its local enrollment before granting capture. */
export async function capturePersonalWindowsScreen(host: ClientHost, grant: VerifyPersonalHost,
  constraints: DisplayMediaStreamOptions, signal: AbortSignal, hevcDataChannel?: true): Promise<MediaStream> {
  const track = await openWindowsTrack(host, grant.sessionId, nativeFrameRate(constraints), 12_000,
    { signal, personalGrant: grant, hevcDataChannel });
  if (!track) throw new NativeCaptureError('unavailable', 'The personal device could not start capture.');
  try { return new MediaStream([track]); }
  catch (error) { track.stop(); throw error; }
}

async function openWindowsTrack(host: ClientHost, sessionId: string, frameRate: 30 | 60,
  consentTimeoutMs: number, deps: { signal?: AbortSignal; open?: typeof openNativeVideoTrack;
    browserVideo?: { track: MediaStreamTrack; constraints: MediaTrackConstraints }; personalGrant?: VerifyPersonalHost;
    hevcDataChannel?: true }): Promise<MediaStreamTrack | undefined> {
  if (deps.signal?.aborted) throw captureAborted();
  const abort = new AbortController();
  const stop = () => abort.abort();
  const unsubscribe = host.subscribe(event => {
    if (event.sessionId === sessionId && event.event === 'capture.ended') stop();
  });
  deps.signal?.addEventListener('abort', stop, { once: true });
  window.addEventListener('pagehide', stop, { once: true });
  let released = false;
  const release = (notifyHost = true) => {
    if (released) return;
    released = true;
    unsubscribe();
    deps.signal?.removeEventListener('abort', stop);
    window.removeEventListener('pagehide', stop);
    if (notifyHost) void host.request(deps.personalGrant ? 'personal.stop' : 'capture.stop', { sessionId }, { timeoutMs: 3_000 }).catch(() => undefined);
  };
  let native: MediaStreamTrack | undefined;
  try {
    const selection = await abortableCapture(() => host.request<{
      sessionId: string; mode: string; personalGpuPreview?: boolean; personalVideoResolution?: boolean
    }>(
      deps.personalGrant ? 'personal.capture' : 'capture.start', deps.personalGrant ? { ...deps.personalGrant } : { sessionId }, {
      signal: abort.signal, timeoutMs: consentTimeoutMs
    }), abort.signal);
    if (abort.signal.aborted) throw captureAborted();
    if (selection?.sessionId !== sessionId) throw new NativeCaptureError('protocol', 'Invalid native screen consent response.');
    if (selection.mode === 'browser' || selection.mode === 'cancel') {
      release(false);
      if (selection.mode === 'cancel') throw captureAborted();
      return undefined;
    }
    if (selection.mode !== 'native' || !validConnection(selection)) {
      throw new NativeCaptureError('protocol', 'Invalid native screen capture connection.');
    }
    const { port, token } = selection;
    if (deps.browserVideo && !deps.open) {
      const { track, constraints } = deps.browserVideo;
      try { native = await openGpuRtpTrack({ port, token }, frameRate, track, abort.signal, { constraints }); }
      catch (error) {
        if (abort.signal.aborted || !(error instanceof NativeCaptureError) || error.code === 'protocol') throw error;
      }
    } else if (deps.personalGrant && selection.personalGpuPreview === true) {
      let carrier: MediaStreamTrack | undefined;
      try {
        // Native RTP produces desktop frames. A browser track is opened only if
        // the sender needs fallback; this carrier never supplies a visible frame.
        carrier = createNativeGenerator();
        native = await openGpuRtpTrack({ port, token }, frameRate, carrier, abort.signal, {
          onDemand: true, captureHeight: selection.personalVideoResolution === true ? 2160 : undefined,
          hevcDataChannel: deps.hevcDataChannel
        });
        await getNativeRtpSource(native)?.prepareHevcDataChannel?.();
      } catch (error) {
        carrier?.stop();
        if (abort.signal.aborted || !(error instanceof NativeCaptureError) || error.code === 'protocol') throw error;
      }
    }
    native ??= await abortableCapture(() => (deps.open ?? openNativeVideoTrack)({ port, token }, frameRate, {
      signal: abort.signal, sourcePolicy: 'single-active-monitor'
    }), abort.signal, track => track.stop());
    if (abort.signal.aborted || native.readyState === 'ended') throw captureAborted();
    if (!nativeSources.has(native)) throw new NativeCaptureError('unsupported-source', 'Native capture did not verify the selected monitor.');
    const track = native;
    const getSettings = track.getSettings.bind(track);
    const originalStop = track.stop.bind(track);
    const onEnded = () => release();
    track.getSettings = () => ({ ...getSettings(), displaySurface: 'monitor' });
    track.addEventListener('ended', onEnded, { once: true });
    track.stop = () => {
      track.removeEventListener('ended', onEnded);
      release();
      originalStop();
    };
    return track;
  } catch (error) {
    native?.stop();
    release();
    throw error;
  }
}

type WindowsDisplayPicker = (options: DisplayMediaStreamOptions, sessionId: string) => Promise<MediaStream>;

function browserPicker(options: DisplayMediaStreamOptions): Promise<MediaStream> {
  return navigator.mediaDevices.getDisplayMedia(options);
}

/** Keep the chooser's source and audio. Upgrade only a consented full monitor to native frames. */
export async function captureWindowsPickerScreen(host: ClientHost, constraints: DisplayMediaStreamOptions, deps: {
  signal?: AbortSignal;
  open?: typeof openNativeVideoTrack;
  pick?: WindowsDisplayPicker;
} = {}): Promise<MediaStream> {
  const sessionId = crypto.randomUUID();
  const picker = deps.pick ?? (window as Window & { __babaganPickDisplay?: WindowsDisplayPicker }).__babaganPickDisplay;
  const stream = await abortableCapture(() => typeof picker === 'function' ? picker(constraints, sessionId) : browserPicker(constraints),
    deps.signal, stopCaptureStream);
  if (deps.signal?.aborted) { stopCaptureStream(stream); throw captureAborted(); }
  const track = stream.getVideoTracks()[0];
  if (typeof picker !== 'function' || track?.getSettings().displaySurface !== 'monitor') return stream;
  return replaceBrowserCapture(stream, {
    signal: deps.signal,
    requireSourceProof: true,
    open: (signal, _, browserConstraints) => openWindowsTrack(host, sessionId, nativeFrameRate(constraints), 7_000, {
      signal, open: deps.open, browserVideo: { track, constraints: browserConstraints }
    }),
    canFallback: error => (error instanceof NativeCaptureError && error.code !== 'protocol')
      || (error instanceof ClientHostError && ['unavailable', 'timeout', 'unsupported_request'].includes(error.code))
  });
}

export async function captureNativeScreen(connection: NativeCaptureConnection, constraints: DisplayMediaStreamOptions, deps: {
  capture?: (options: DisplayMediaStreamOptions) => Promise<MediaStream>;
  open?: typeof openNativeVideoTrack;
  signal?: AbortSignal;
  onBrowserFallback?: () => void;
} = {}): Promise<MediaStream> {
  // The standard picker preserves deliberate screen/audio selection and permission.
  const stream = await abortableCapture(() => (deps.capture ?? browserPicker)(constraints),
    deps.signal, stopCaptureStream);
  return replaceBrowserCapture(stream, {
    signal: deps.signal,
    open: (signal, requireSourceProof) => (deps.open ?? openNativeVideoTrack)(connection, nativeFrameRate(constraints), {
      signal, ...(requireSourceProof ? { sourcePolicy: 'single-active-monitor' } : {})
    }),
    canFallback: deps.onBrowserFallback ? error => error instanceof NativeCaptureError && error.code === 'unavailable' : undefined,
    onBrowserFallback: deps.onBrowserFallback
  });
}

async function replaceBrowserCapture(stream: MediaStream, deps: {
  signal?: AbortSignal;
  requireSourceProof?: boolean;
  open: (signal: AbortSignal, requireSourceProof: boolean, browserConstraints: MediaTrackConstraints) => Promise<MediaStreamTrack | undefined>;
  canFallback?: (error: unknown) => boolean;
  onBrowserFallback?: () => void;
}): Promise<MediaStream> {
  const video = stream.getVideoTracks()[0];
  const abort = new AbortController();
  const ended = () => abort.abort();
  const selectionEnded = () => video?.readyState === 'ended';
  let sentinelReleased = false;
  const detachSentinel = () => {
    video?.removeEventListener('ended', ended);
    deps.signal?.removeEventListener('abort', ended);
  };
  const releaseSentinel = () => {
    if (sentinelReleased) return;
    sentinelReleased = true;
    detachSentinel();
    video?.stop();
  };
  try {
    if (deps.signal?.aborted || selectionEnded()) throw captureAborted();
    deps.signal?.addEventListener('abort', ended, { once: true });
    const settings = video?.getSettings();
    // Device identifiers can vary by document/browser. Only the legacy known
    // identifier can use an old helper; other monitor selections require the
    // helper's checked single-display capability, never a screen:* wildcard.
    if (settings?.displaySurface !== 'monitor') {
      throw new NativeCaptureError('unsupported-source', 'Native capture requires an entire monitor selected in the browser picker.');
    }
    const requireSourceProof = deps.requireSourceProof === true || settings.deviceId !== 'screen:0:0';
    video.addEventListener('ended', ended, { once: true });
    const browserConstraints = video.getConstraints?.() ?? {};
    // Keep browser permission and its Stop sharing action alive without running
    // a second high-cadence capture beside DXGI. This track is never published.
    await abortableCapture(() => video.applyConstraints?.({ frameRate: { ideal: 1, max: 1 } }).catch(() => undefined), abort.signal);
    const native = await abortableCapture(() => deps.open(abort.signal, requireSourceProof, browserConstraints), abort.signal, track => track?.stop())
      .catch((error: unknown) => {
        if (abort.signal.aborted || !deps.canFallback?.(error)) throw error;
        return undefined;
      });
    if (!native) {
      await abortableCapture(() => video.applyConstraints?.(browserConstraints).catch(() => undefined), abort.signal);
      if (abort.signal.aborted || selectionEnded()) throw captureAborted();
      detachSentinel();
      abort.abort();
      deps.onBrowserFallback?.();
      return stream;
    }
    if (abort.signal.aborted) { native.stop(); throw new DOMException('Screen selection ended.', 'AbortError'); }
    if (requireSourceProof && !nativeSources.has(native)) {
      native.stop(); throw new NativeCaptureError('unsupported-source', 'Native capture did not verify the selected monitor.');
    }
    if (native === video) { detachSentinel(); return stream; }
    const nativeSettings = native.getSettings?.bind(native);
    // Preserve selection provenance for the existing system-audio isolation check.
    // Dimensions remain those of the actual native frames, not the original monitor.
    native.getSettings = () => ({ ...settings, ...nativeSettings?.(), displaySurface: settings.displaySurface, deviceId: settings.deviceId });
    const nativeStop = native.stop.bind(native);
    let nativeStopped = false;
    const nativeEnded = () => { nativeStopped = true; releaseSentinel(); native.removeEventListener('ended', nativeEnded); };
    native.addEventListener('ended', nativeEnded, { once: true });
    native.stop = () => {
      releaseSentinel(); native.removeEventListener('ended', nativeEnded);
      if (nativeStopped) return;
      nativeStopped = true; nativeStop();
    };
    stream.removeTrack(video); stream.addTrack(native);
    return stream;
  } catch (error) {
    abort.abort();
    releaseSentinel();
    for (const track of stream.getTracks()) if (track !== video) track.stop();
    throw error;
  }
}
