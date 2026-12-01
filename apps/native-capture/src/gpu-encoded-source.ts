import { spawn } from 'node:child_process';
import type { NvencFrame } from './nvenc.js';

export interface GpuCursorBoundary {
  epoch: number;
  showCursor: boolean;
  captureUs: number;
  shape?: string;
}

export interface GpuEncodedSource {
  readonly done: Promise<void>;
  control(command: Record<string, unknown>): void;
  stop(): void;
}

export function readGpuCursorBoundary(event: Record<string, unknown>): GpuCursorBoundary | undefined {
  const { epoch, showCursor, captureUs, shape } = event;
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch <= 0 || epoch > 0x7fff_ffff
    || typeof showCursor !== 'boolean' || typeof captureUs !== 'number' || !Number.isSafeInteger(captureUs) || captureUs <= 0) return;
  if (showCursor) return { epoch, showCursor, captureUs };
  if (typeof shape === 'string' && shape.length > 0 && shape.length <= 32) return { epoch, showCursor, captureUs, shape };
}

/** The capture process exports only encoded access units and bounded metadata. */
export function startGpuEncodedSource(
  python: string,
  script: string,
  env: NodeJS.ProcessEnv,
  options: Record<string, unknown>,
  maxFrameBytes: number,
  events: {
    frame(frame: NvencFrame): void;
    control(event: Record<string, unknown>): void;
    failed(): void;
  }
): GpuEncodedSource {
  const child = spawn(python, ['-I', '-B', script, '--encoded-desktop'], { env, windowsHide: true });
  const { stdin, stdout, stderr } = child;
  let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let stopped = false;
  let index = 0;
  const maxControlBytes = 64 * 1024;
  const done = new Promise<void>(resolve => child.once('close', () => {
    const unexpected = !stopped;
    stopped = true;
    resolve();
    if (unexpected) events.failed();
  }));
  const stop = () => {
    if (stopped) return;
    stopped = true;
    stdin.destroy();
    child.kill();
  };
  const fail = () => {
    if (stopped) return;
    stop();
    events.failed();
  };
  child.on('error', fail);
  stdin.on('error', fail);
  stdout.on('error', fail);
  stderr.resume();

  const control = (command: Record<string, unknown>) => {
    if (stopped) return;
    const body = Buffer.from(JSON.stringify(command));
    if (body.length > maxControlBytes || stdin.writableLength > maxControlBytes) { queueMicrotask(fail); return; }
    const header = Buffer.alloc(5);
    header.writeUInt32BE(body.length + 1, 0);
    header[4] = 0x4a; // J
    stdin.cork();
    try { stdin.write(header); stdin.write(body); }
    finally { stdin.uncork(); }
  };

  stdout.on('data', (chunk: Buffer) => {
    if (stopped) return;
    const buffer = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let offset = 0;
    try {
      while (!stopped && buffer.length - offset >= 4) {
        const length = buffer.readUInt32BE(offset);
        if (length < 2 || length > maxFrameBytes + 9) throw new Error('Invalid GPU encoder record');
        const end = offset + 4 + length;
        if (end > buffer.length) break;
        const tag = buffer[offset + 4];
        const body = buffer.subarray(offset + 5, end);
        offset = end;
        if (tag === 0x4a && body.length <= maxControlBytes) {
          const event: unknown = JSON.parse(body.toString('utf8'));
          if (typeof event !== 'object' || event === null || Array.isArray(event)) throw new Error('Invalid GPU encoder event');
          events.control(event as Record<string, unknown>);
        } else if ((tag === 0x4b || tag === 0x56) && body.length > 8) {
          const captureUs = Number(body.readBigUInt64BE());
          if (!Number.isSafeInteger(captureUs) || captureUs <= 0) throw new Error('Invalid GPU frame timestamp');
          events.frame({ index: index++, captureUs, keyframe: tag === 0x4b, data: body.subarray(8) });
        } else throw new Error('Invalid GPU encoder message');
      }
      pending = stopped ? Buffer.alloc(0) : buffer.subarray(offset);
    } catch { fail(); }
  });
  control(options);
  return { control, done, stop };
}
