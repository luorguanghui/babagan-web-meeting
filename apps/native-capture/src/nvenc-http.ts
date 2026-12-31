import { execFile } from 'node:child_process';
import type { ServerResponse } from 'node:http';
import { FrameCadence, NATIVE_VIDEO_CODECS, type NativeCaptureFormat, type NativeVideoCodec } from '@meeting/contracts';
import { writeHttpError } from './http-stream.js';
import { buildNvencArguments, createNvencEncoder, type NvencFrame } from './nvenc.js';
import type { TimedFrame } from './timestamps.js';

/** Opening an actual encoder also checks the installed driver and available GPU. */
export function probeNvenc(ffmpeg: string, signal: AbortSignal, codec: NativeVideoCodec = 'h264'): Promise<boolean> {
  const width = 1920, height = 1080;
  const args = buildNvencArguments({ codec, width, height, frameRate: 60, bitrate: 10_000_000 });
  return new Promise(resolve => {
    const child = execFile(ffmpeg, ['-abort_on', 'empty_output', ...args], {
      windowsHide: true, shell: false, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, encoding: 'buffer', signal
    }, (error, output) => resolve(!error && output.subarray(0, 3).toString() === 'FLV'));
    // An unavailable encoder may exit without consuming the synthetic frame.
    child.stdin?.on('error', () => {});
    child.stdin?.end(Buffer.alloc(width * height * 3 / 2));
  });
}

export async function probeNvencCodecs(ffmpeg: string, shutdown: AbortSignal, probe = probeNvenc): Promise<NativeVideoCodec[]> {
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(6000)]);
  const verified = new Set<NativeVideoCodec>();
  // Probe the legacy default first. Drivers with a low session limit can
  // otherwise reject a working encoder when multiple probes run together.
  for (const codec of ['h264', 'av1', 'h265'] as const) {
    if (signal.aborted) break;
    try { if (await probe(ffmpeg, signal, codec)) verified.add(codec); }
    catch { /* Other codecs and the raw capture remain independently available. */ }
  }
  return NATIVE_VIDEO_CODECS.filter(codec => verified.has(codec));
}

type Encoder = ReturnType<typeof createNvencEncoder>;
interface Client { bitrate: number; codec: NativeVideoCodec; encoder?: Encoder }
interface Viewers {
  moq: boolean;
  bitrate: number; codec: NativeVideoCodec; outputs: Set<NvencOutput>;
  awaitingFirst: boolean; currentKey?: NvencFrame;
  lastFrame?: Pick<NvencFrame, 'index' | 'captureUs'>;
  refreshPending?: boolean;
}
interface NvencOutput {
  moq?: boolean;
  isOpen(): boolean;
  onFrame(frame: NvencFrame): void;
  onError(message: string): void;
  onClose(): void;
}
export interface NativeNvencSubscription {
  stop(): void;
  currentKey(): NvencFrame | undefined;
  refreshStillFrame(): void;
}
class NvencSubscriptionError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export class CaptureNvencStreams {
  format?: NativeCaptureFormat;
  private latest?: TimedFrame;
  private captureEpoch = 0;
  private readonly cadence = new FrameCadence();
  private closed = false;
  private readonly clients = new Map<NvencOutput, Client>();
  // Include terminating processes until close, even when a viewer already reconnected.
  private readonly processes = new Map<Encoder, Viewers>();
  constructor(private readonly ffmpeg: string, private readonly codecs: readonly NativeVideoCodec[],
    private readonly createEncoder = createNvencEncoder) {}

  clearLatest() {
    this.latest = undefined;
    this.captureEpoch++;
    for (const [encoder, viewers] of this.processes) {
      viewers.awaitingFirst = false;
      viewers.currentKey = undefined;
      viewers.lastFrame = undefined;
      viewers.refreshPending = false;
      encoder.clearWaitingFrame();
    }
  }

  push(frame: TimedFrame) {
    if (this.closed) return;
    this.cadence.note(performance.now(), frame.captureUs / 1000);
    this.latest = frame;
    for (const [encoder, viewers] of this.processes) {
      viewers.currentKey = undefined;
      if (viewers.outputs.size) encoder.push(frame);
    }
  }

  captureCadence() { return this.cadence.snapshot(); }

  open(response: ServerResponse, bitrate: number, requestedCodec?: NativeVideoCodec) {
    const codec = requestedCodec ?? 'h264';
    try {
      const subscription = this.subscribe(bitrate, codec, {
        // screen-moq-nvenc explicitly requests H.264. Codec-less legacy
        // HTTP viewers retain the original low-delay RTP settings.
        moq: requestedCodec === 'h264',
        isOpen: () => !response.destroyed && !response.writableEnded,
        onFrame: frame => this.write(response, frame, codec),
        onError: message => writeHttpError(response, 503, 'encoder_unavailable', message),
        onClose: () => { if (!response.destroyed && !response.writableEnded) response.destroy(); }
      });
      response.once('close', subscription.stop);
      response.once('error', subscription.stop);
    } catch (error) {
      if (error instanceof NvencSubscriptionError) writeHttpError(response, error.status, error.code, error.message);
      else writeHttpError(response, 503, 'encoder_unavailable', 'Unable to start native video encoding.');
    }
  }

  subscribe(bitrate: number, codec: NativeVideoCodec, output: NvencOutput): NativeNvencSubscription {
    if (this.closed || !this.format) {
      throw new NvencSubscriptionError(404, 'capture_inactive', 'Native capture is no longer available.');
    }
    if (!this.codecs.includes(codec)) {
      throw new NvencSubscriptionError(503, 'encoder_unavailable', 'The requested native encoder is unavailable.');
    }
    if (this.clients.size >= 4) {
      throw new NvencSubscriptionError(429, 'encoder_busy', 'All native encoder streams are in use.');
    }
    const active = { bitrate, codec, encoder: undefined as Encoder | undefined };
    this.clients.set(output, active);
    const subscription: NativeNvencSubscription = {
      stop: () => {
        if (!this.clients.delete(output)) return;
        const encoder = active.encoder;
        const viewers = encoder && this.processes.get(encoder);
        if (viewers && encoder) {
          viewers.outputs.delete(output);
          if (!viewers.outputs.size) encoder.stop();
        }
      },
      currentKey: () => {
        return active.encoder && this.clients.has(output) ? this.processes.get(active.encoder)?.currentKey : undefined;
      },
      refreshStillFrame: () => {
        const encoder = active.encoder;
        const latest = this.latest;
        const viewers = encoder && this.processes.get(encoder);
        if (!encoder || !latest || !viewers || !this.clients.has(output) || viewers.refreshPending
          || viewers.lastFrame?.index !== latest.index || viewers.lastFrame.captureUs !== latest.captureUs) return;
        // The encoder has finished the newest captured picture. Feed those same pixels
        // at idle cadence, keeping the live reference chain and avoiding a new IDR.
        viewers.refreshPending = true;
        if (!encoder.push({ ...latest, refreshEpoch: this.captureEpoch })) viewers.refreshPending = false;
      }
    };
    this.startWaiting();
    return subscription;
  }

  private startWaiting() {
    if (this.closed || !this.format) return;
    for (const [output, client] of this.clients) {
      if (client.encoder || !output.isOpen()) continue;
      const moq = output.moq === true;
      // Each joining HTTP stream must start at an independently decodable picture
      // of the current screen. A previous GOP's IDR cannot seed the latest delta.
      const shared = Array.from(this.processes).find(([, viewers]) =>
        viewers.outputs.size && viewers.moq === moq && viewers.bitrate === client.bitrate && viewers.codec === client.codec
        && (viewers.awaitingFirst || viewers.currentKey));
      if (shared) {
        const [encoder, viewers] = shared;
        client.encoder = encoder;
        viewers.outputs.add(output);
        if (viewers.currentKey) output.onFrame(viewers.currentKey);
        continue;
      }
      if (this.processes.size >= 4) continue;
      const { width, height, frameRate } = this.format;
      const viewers: Viewers = { moq, codec: client.codec, bitrate: client.bitrate, awaitingFirst: true, outputs: new Set([output]) };
      try {
        const encoder = this.createEncoder({ ffmpeg: this.ffmpeg, moq, width, height, frameRate, bitrate: client.bitrate, codec: client.codec,
          onFrame: frame => {
            if (frame.refreshEpoch !== undefined && frame.refreshEpoch !== this.captureEpoch) return;
            // New input may also have replaced a repeat waiting for FFmpeg's stdin.
            viewers.refreshPending = false;
            viewers.awaitingFirst = false;
            viewers.lastFrame = { index: frame.index, captureUs: frame.captureUs };
            viewers.currentKey = frame.keyframe && frame.index === this.latest?.index && frame.captureUs === this.latest.captureUs
              ? frame : undefined;
            for (const subscriber of viewers.outputs) subscriber.onFrame(frame);
          },
          onError: () => {
            viewers.awaitingFirst = false;
            viewers.currentKey = undefined;
            for (const subscriber of viewers.outputs) subscriber.onError('Native video encoding stopped.');
          }
        });
        client.encoder = encoder;
        this.processes.set(encoder, viewers);
        void encoder.done.then(() => {
          this.processes.delete(encoder);
          for (const subscriber of viewers.outputs) {
            this.clients.delete(subscriber);
            subscriber.onClose();
          }
          this.startWaiting();
        });
        // A static desktop might never generate another DXGI frame after the viewer joins.
        if (this.latest) encoder.push(this.latest);
      } catch {
        this.clients.delete(output);
        output.onError('Unable to start native video encoding.');
        client.encoder?.stop();
      }
    }
  }

  private write(response: ServerResponse, frame: NvencFrame, codec: NativeVideoCodec) {
    if (this.closed || response.destroyed || response.writableEnded) return;
    // A stalled viewer cannot queue an unbounded GOP or delay other viewers.
    if (response.writableLength > 512 * 1024) { response.destroy(); return; }
    if (!response.headersSent) {
      if (frame.codecString) {
        response.setHeader('X-Native-Video-Codec', frame.codecString);
        response.setHeader('Access-Control-Expose-Headers', 'X-Native-Video-Codec');
      } else if (codec !== 'h264') {
        writeHttpError(response, 503, 'encoder_unavailable', 'Native video encoder configuration is unavailable.'); return;
      }
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    } else if (frame.codecString && frame.codecString !== response.getHeader('X-Native-Video-Codec')) {
      response.destroy(); return;
    }
    const header = Buffer.allocUnsafe(13);
    header.writeUInt32BE(9 + frame.data.byteLength);
    header.writeBigUInt64BE(BigInt(frame.refreshEpoch === undefined ? frame.captureUs : Date.now() * 1000), 4);
    header[12] = Number(frame.keyframe);
    response.cork();
    try { response.write(header); response.write(frame.data); }
    finally { response.uncork(); }
  }

  async stop() {
    const done = Promise.all(Array.from(this.processes.keys(), encoder => encoder.done));
    if (this.closed) { await done; return; }
    this.closed = true;
    this.clearLatest();
    for (const output of this.clients.keys()) output.onClose();
    this.clients.clear();
    for (const encoder of this.processes.keys()) encoder.stop();
    await done;
  }
}
