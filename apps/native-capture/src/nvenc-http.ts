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
  bitrate: number; codec: NativeVideoCodec; responses: Set<ServerResponse>;
  awaitingFirst: boolean; currentKey?: NvencFrame;
}

export class CaptureNvencStreams {
  format?: NativeCaptureFormat;
  private latest?: TimedFrame;
  private readonly cadence = new FrameCadence();
  private closed = false;
  private readonly clients = new Map<ServerResponse, Client>();
  // Include terminating processes until close, even when a viewer already reconnected.
  private readonly processes = new Map<Encoder, Viewers>();
  constructor(private readonly ffmpeg: string, private readonly codecs: readonly NativeVideoCodec[],
    private readonly createEncoder = createNvencEncoder) {}

  clearLatest() {
    this.latest = undefined;
    for (const [encoder, viewers] of this.processes) {
      viewers.awaitingFirst = false;
      viewers.currentKey = undefined;
      encoder.clearWaitingFrame();
    }
  }

  push(frame: TimedFrame) {
    if (this.closed) return;
    this.cadence.note(performance.now(), frame.captureUs / 1000);
    this.latest = frame;
    for (const [encoder, viewers] of this.processes) {
      viewers.currentKey = undefined;
      if (viewers.responses.size) encoder.push(frame);
    }
  }

  captureCadence() { return this.cadence.snapshot(); }

  open(response: ServerResponse, bitrate: number, codec: NativeVideoCodec) {
    if (this.closed || !this.format) {
      writeHttpError(response, 404, 'capture_inactive', 'Native capture is no longer available.'); return;
    }
    if (!this.codecs.includes(codec)) {
      writeHttpError(response, 503, 'encoder_unavailable', 'The requested native encoder is unavailable.'); return;
    }
    if (this.clients.size >= 4) {
      writeHttpError(response, 429, 'encoder_busy', 'All native encoder streams are in use.'); return;
    }
    this.clients.set(response, { bitrate, codec });
    const disconnect = () => {
      const client = this.clients.get(response);
      this.clients.delete(response);
      const encoder = client?.encoder;
      const viewers = encoder && this.processes.get(encoder);
      if (viewers && encoder) {
        viewers.responses.delete(response);
        if (!viewers.responses.size) encoder.stop();
      }
    };
    response.once('close', disconnect);
    response.once('error', disconnect);
    this.startWaiting();
  }

  private startWaiting() {
    if (this.closed || !this.format) return;
    for (const [response, client] of this.clients) {
      if (client.encoder || response.destroyed || response.writableEnded) continue;
      // Each joining HTTP stream must start at an independently decodable picture
      // of the current screen. A previous GOP's IDR cannot seed the latest delta.
      const shared = Array.from(this.processes).find(([, viewers]) =>
        viewers.responses.size && viewers.bitrate === client.bitrate && viewers.codec === client.codec
        && (viewers.awaitingFirst || viewers.currentKey));
      if (shared) {
        const [encoder, viewers] = shared;
        client.encoder = encoder;
        viewers.responses.add(response);
        if (viewers.currentKey) this.write(response, viewers.currentKey);
        continue;
      }
      if (this.processes.size >= 4) continue;
      const { width, height, frameRate } = this.format;
      const viewers: Viewers = { codec: client.codec, bitrate: client.bitrate, awaitingFirst: true, responses: new Set([response]) };
      try {
        const encoder = this.createEncoder({ ffmpeg: this.ffmpeg, width, height, frameRate, bitrate: client.bitrate, codec: client.codec,
          onFrame: frame => {
            viewers.awaitingFirst = false;
            viewers.currentKey = frame.keyframe && frame.index === this.latest?.index ? frame : undefined;
            for (const subscriber of viewers.responses) this.write(subscriber, frame);
          },
          onError: () => {
            viewers.awaitingFirst = false;
            viewers.currentKey = undefined;
            for (const subscriber of viewers.responses) writeHttpError(subscriber, 503, 'encoder_unavailable', 'Native video encoding stopped.');
          }
        });
        client.encoder = encoder;
        this.processes.set(encoder, viewers);
        void encoder.done.then(() => {
          this.processes.delete(encoder);
          for (const subscriber of viewers.responses) {
            this.clients.delete(subscriber);
            if (!subscriber.destroyed && !subscriber.writableEnded) subscriber.destroy();
          }
          this.startWaiting();
        });
        // A static desktop might never generate another DXGI frame after the viewer joins.
        if (this.latest) encoder.push(this.latest);
      } catch {
        writeHttpError(response, 503, 'encoder_unavailable', 'Unable to start native video encoding.');
        client.encoder?.stop();
      }
    }
  }

  private write(response: ServerResponse, frame: NvencFrame) {
    if (this.closed || response.destroyed || response.writableEnded) return;
    // A stalled viewer cannot queue an unbounded GOP or delay other viewers.
    if (response.writableLength > 512 * 1024) { response.destroy(); return; }
    if (!response.headersSent) {
      if (frame.codecString) {
        response.setHeader('X-Native-Video-Codec', frame.codecString);
        response.setHeader('Access-Control-Expose-Headers', 'X-Native-Video-Codec');
      } else if (this.clients.get(response)?.codec !== 'h264') {
        writeHttpError(response, 503, 'encoder_unavailable', 'Native video encoder configuration is unavailable.'); return;
      }
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    } else if (frame.codecString && frame.codecString !== response.getHeader('X-Native-Video-Codec')) {
      response.destroy(); return;
    }
    const header = Buffer.allocUnsafe(13);
    header.writeUInt32BE(9 + frame.data.byteLength);
    header.writeBigUInt64BE(BigInt(frame.captureUs), 4);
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
    for (const response of this.clients.keys()) response.destroy();
    this.clients.clear();
    for (const encoder of this.processes.keys()) encoder.stop();
    await done;
  }
}
