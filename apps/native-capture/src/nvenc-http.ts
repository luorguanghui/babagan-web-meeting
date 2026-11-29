import { execFile } from 'node:child_process';
import type { ServerResponse } from 'node:http';
import type { NativeCaptureFormat } from '@meeting/contracts';
import { writeHttpError } from './http-stream.js';
import { buildNvencArguments, createNvencEncoder, type NvencFrame } from './nvenc.js';
import type { TimedFrame } from './timestamps.js';

/** Opening an actual encoder also checks the installed driver and available GPU. */
export function probeNvenc(ffmpeg: string, signal: AbortSignal): Promise<boolean> {
  const width = 1920, height = 1080;
  const args = buildNvencArguments({ width, height, frameRate: 60, bitrate: 10_000_000 });
  return new Promise(resolve => {
    const child = execFile(ffmpeg, ['-abort_on', 'empty_output', ...args], {
      windowsHide: true, shell: false, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, encoding: 'buffer', signal
    }, (error, output) => resolve(!error && output.subarray(0, 3).toString() === 'FLV'));
    // An unavailable encoder may exit without consuming the synthetic frame.
    child.stdin?.on('error', () => {});
    child.stdin?.end(Buffer.alloc(width * height * 3 / 2));
  });
}

type Encoder = ReturnType<typeof createNvencEncoder>;
interface Client { bitrate: number; encoder?: Encoder }

export class CaptureNvencStreams {
  format?: NativeCaptureFormat;
  private latest?: TimedFrame;
  private closed = false;
  private readonly clients = new Map<ServerResponse, Client>();
  // Include terminating processes until close, even when a viewer already reconnected.
  private readonly processes = new Set<Encoder>();
  constructor(private readonly ffmpeg: string, private readonly createEncoder = createNvencEncoder) {}

  clearLatest() { this.latest = undefined; }

  push(frame: TimedFrame) {
    if (this.closed) return;
    this.latest = frame;
    for (const client of this.clients.values()) client.encoder?.push(frame);
  }

  open(response: ServerResponse, bitrate: number) {
    if (this.closed || !this.format) {
      writeHttpError(response, 404, 'capture_inactive', 'Native capture is no longer available.'); return;
    }
    if (this.clients.size >= 4) {
      writeHttpError(response, 429, 'encoder_busy', 'All native encoder streams are in use.'); return;
    }
    this.clients.set(response, { bitrate });
    const disconnect = () => {
      const client = this.clients.get(response);
      this.clients.delete(response);
      client?.encoder?.stop();
    };
    response.once('close', disconnect);
    response.once('error', disconnect);
    this.startWaiting();
  }

  private startWaiting() {
    if (this.closed || !this.format) return;
    for (const [response, client] of this.clients) {
      if (this.processes.size >= 4) break;
      if (client.encoder || response.destroyed || response.writableEnded) continue;
      const { width, height, frameRate } = this.format;
      try {
        const encoder = this.createEncoder({ ffmpeg: this.ffmpeg, width, height, frameRate, bitrate: client.bitrate,
          onFrame: frame => this.write(response, frame),
          onError: () => writeHttpError(response, 503, 'encoder_unavailable', 'Native H.264 encoding stopped.')
        });
        client.encoder = encoder;
        this.processes.add(encoder);
        void encoder.done.then(() => {
          this.processes.delete(encoder);
          this.clients.delete(response);
          if (!response.destroyed && !response.writableEnded) response.destroy();
          this.startWaiting();
        });
        // A static desktop might never generate another DXGI frame after the viewer joins.
        if (this.latest) encoder.push(this.latest);
      } catch {
        writeHttpError(response, 503, 'encoder_unavailable', 'Unable to start native H.264 encoding.');
        client.encoder?.stop();
      }
    }
  }

  private write(response: ServerResponse, frame: NvencFrame) {
    if (this.closed || response.destroyed || response.writableEnded) return;
    // A stalled viewer cannot queue an unbounded GOP or delay other viewers.
    if (response.writableLength > 512 * 1024) { response.destroy(); return; }
    if (!response.headersSent) response.writeHead(200, { 'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    const header = Buffer.allocUnsafe(13);
    header.writeUInt32BE(9 + frame.data.byteLength);
    header.writeBigUInt64BE(BigInt(frame.captureUs), 4);
    header[12] = Number(frame.keyframe);
    response.cork();
    try { response.write(header); response.write(frame.data); }
    finally { response.uncork(); }
  }

  async stop() {
    const done = Promise.all(Array.from(this.processes, encoder => encoder.done));
    if (this.closed) { await done; return; }
    this.closed = true;
    this.clearLatest();
    for (const response of this.clients.keys()) response.destroy();
    this.clients.clear();
    for (const encoder of this.processes) encoder.stop();
    await done;
  }
}
