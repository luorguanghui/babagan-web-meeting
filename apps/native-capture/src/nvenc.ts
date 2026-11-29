import { spawn } from 'node:child_process';
import { NATIVE_CAPTURE_MAX_PIXELS } from '@meeting/contracts';
import type { CaptureSpawner } from './capture.js';
import type { TimedFrame } from './timestamps.js';

interface NvencSettings { width: number; height: number; frameRate: 30 | 60; bitrate: number }
export interface NvencFrame { index: number; captureUs: number; keyframe: boolean; data: Buffer }
export interface NvencOptions extends NvencSettings {
  ffmpeg: string;
  spawnProcess?: CaptureSpawner;
  onFrame(frame: NvencFrame): void;
  onError(code: string, message: string): void;
}
export interface NvencEncoder {
  /** An admitted frame waiting on FFmpeg expires after one capture period. */
  push(frame: TimedFrame): boolean;
  stop(): void;
  done: Promise<void>;
}

const maxAccessUnit = 2 * 1024 * 1024;
const startCode = Buffer.from([0, 0, 0, 1]);

export function buildNvencArguments({ width, height, frameRate, bitrate }: NvencSettings): string[] {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 2 || height < 2 || width % 2 || height % 2
    || width * height > NATIVE_CAPTURE_MAX_PIXELS || (frameRate !== 30 && frameRate !== 60)
    || !Number.isSafeInteger(bitrate) || bitrate < 100_000 || bitrate > 40_000_000) throw new Error('Invalid NVENC settings');
  return [
    '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'error', '-probesize', '32', '-fpsprobesize', '0',
    '-f', 'rawvideo', '-pixel_format', 'yuv420p', '-video_size', width + 'x' + height, '-framerate', String(frameRate),
    '-i', 'pipe:0', '-an', '-c:v', 'h264_nvenc', '-profile:v', 'baseline', '-preset', 'p3', '-tune', 'ull',
    '-g', String(frameRate / 2), '-bf', '0', '-rc-lookahead', '0', '-zerolatency', '1', '-delay', '0',
    '-rc', 'cbr', '-b:v', String(bitrate), '-maxrate', String(bitrate), '-bufsize', String(Math.ceil(2 * bitrate / frameRate)),
    '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-fps_mode', 'passthrough', '-flush_packets', '1', '-flvflags', 'no_metadata+no_duration_filesize', '-f', 'flv', 'pipe:1'
  ];
}

// FLV tags delimit whole access units even when a pipe read splits a NAL or combines multiple pictures.
class AvcStream {
  private part: 'file' | 'header' | 'tag' = 'file';
  private target: Buffer = Buffer.allocUnsafe(13);
  private filled = 0;
  private tagType = 0;
  private parameters?: Buffer;

  constructor(private readonly output: (data: Buffer, keyframe: boolean) => void) {}

  push(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const count = Math.min(chunk.length - offset, this.target.length - this.filled);
      chunk.copy(this.target, this.filled, offset, offset + count);
      this.filled += count;
      offset += count;
      if (this.filled < this.target.length) continue;
      this.filled = 0;
      const part = this.target;
      if (this.part === 'file') {
        if (!part.subarray(0, 5).equals(Buffer.from('464c560101', 'hex')) || part.readUInt32BE(5) !== 9 || part.readUInt32BE(9) !== 0) {
          throw new Error('Invalid FLV header');
        }
      } else if (this.part === 'header') {
        this.tagType = part[0];
        const length = part.readUIntBE(1, 3);
        if ((this.tagType !== 9 && this.tagType !== 18) || part.readUIntBE(8, 3) || length > maxAccessUnit + 5) {
          throw new Error('Invalid FLV tag');
        }
        this.part = 'tag';
        this.target = Buffer.allocUnsafe(length + 4);
        continue;
      } else {
        if (part.readUInt32BE(part.length - 4) !== part.length + 7) throw new Error('Invalid FLV tag size');
        if (this.tagType === 9) this.video(part.subarray(0, -4));
      }
      this.part = 'header';
      this.target = Buffer.allocUnsafe(11);
    }
  }

  private video(tag: Buffer): void {
    if (tag.length < 5 || (tag[0] & 15) !== 7 || tag.readUIntBE(2, 3) !== 0) throw new Error('Invalid FLV AVC header');
    const payload = tag.subarray(5);
    if (tag[1] === 0) {
      this.parameters = avcParameters(payload);
      return;
    }
    if (tag[1] === 2 && !payload.length) return;
    if (tag[1] !== 1 || !this.parameters) throw new Error('Missing AVC configuration');
    let idr = false, picture = false;
    for (let offset = 0; offset < payload.length;) {
      const length = payload.readUInt32BE(offset);
      if (!length || length > payload.length - offset - 4) throw new Error('Invalid NAL length');
      const type = payload[offset + 4] & 31;
      idr ||= type === 5;
      picture ||= type === 1 || type === 5;
      startCode.copy(payload, offset);
      offset += 4 + length;
    }
    if (!picture || idr !== (tag[0] >>> 4 === 1) || payload.length + (idr ? this.parameters.length : 0) > maxAccessUnit) {
      throw new Error('Invalid AVC picture');
    }
    this.output(idr ? Buffer.concat([this.parameters, payload]) : payload, idr);
  }
}

function avcParameters(config: Buffer): Buffer {
  if (config.length < 7 || config[0] !== 1 || (config[4] & 3) !== 3) throw new Error('Invalid AVC configuration');
  const parameters: Buffer[] = [];
  let offset = 6;
  for (const type of [7, 8]) {
    const count = type === 7 ? config[5] & 31 : config[offset++];
    if (!count) throw new Error('Missing AVC parameter sets');
    for (let i = 0; i < count; i++) {
      const length = config.readUInt16BE(offset);
      offset += 2;
      if (!length || length > config.length - offset || (config[offset] & 31) !== type) throw new Error('Invalid AVC parameter set');
      parameters.push(startCode, config.subarray(offset, offset + length));
      offset += length;
    }
  }
  return Buffer.concat(parameters);
}

export function createNvencEncoder(options: NvencOptions): NvencEncoder {
  const args = buildNvencArguments(options);
  const spawnProcess: CaptureSpawner = options.spawnProcess ?? ((file, argv) => spawn(file, argv, { windowsHide: true, shell: false }));
  const child = spawnProcess(options.ffmpeg, args);
  // Only frames written to FFmpeg participate in the output timestamp FIFO.
  const pending: Array<Pick<TimedFrame, 'index' | 'captureUs'>> = [];
  let waiting: TimedFrame | undefined;
  let waitingUntil = 0;
  const framePeriodMs = 1000 / options.frameRate;
  let stopped = false, blocked = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let closed!: () => void;
  const done = new Promise<void>(resolve => { closed = resolve; });
  const stop = () => {
    if (stopped) return;
    stopped = true;
    waiting = undefined;
    clearTimeout(deadline);
    pending.length = 0;
    child.stdin.destroy();
    child.kill('SIGKILL');
  };
  const fail = () => {
    if (stopped) return;
    stop();
    options.onError('nvenc_encode', 'The native NVIDIA H.264 encoder stopped producing valid frames.');
  };
  const watch = () => {
    clearTimeout(deadline);
    if (pending.length) deadline = setTimeout(fail, 5000).unref();
  };
  const write = ({ frame, index, captureUs }: TimedFrame) => {
    pending.push({ index, captureUs });
    if (pending.length === 1) watch();
    try { blocked = !child.stdin.write(frame); }
    catch { fail(); return false; }
    return true;
  };
  const flushWaiting = () => {
    if (!waiting) return;
    if (performance.now() > waitingUntil) { waiting = undefined; return; }
    if (blocked || pending.length >= 4) return;
    const frame = waiting;
    waiting = undefined;
    write(frame);
  };
  const parser = new AvcStream((data, keyframe) => {
    if (stopped) return;
    const timing = pending.shift();
    if (!timing) throw new Error('Unexpected NVENC picture');
    watch();
    flushWaiting();
    if (stopped) return;
    options.onFrame({ ...timing, keyframe, data });
  });
  child.stdin.on('error', fail);
  child.stdin.on('drain', () => { blocked = false; flushWaiting(); });
  child.stdout.on('error', fail);
  child.stderr.on('error', fail);
  child.stderr.resume();
  child.stdout.on('data', (chunk: Buffer) => {
    if (!stopped) {
      try { parser.push(chunk); } catch { fail(); }
    }
  });
  child.once('error', fail);
  child.once('close', () => { fail(); closed(); });
  const frameBytes = options.width * options.height * 3 / 2;
  return { stop, done, push(frame) {
    if (stopped) return false;
    if (frame.frame.length !== frameBytes) { fail(); return false; }
    if (!blocked && pending.length < 4) return write(frame);
    // Absorb a brief drain delay without retaining screen pixels in a growing queue.
    const now = performance.now();
    if (waiting && now <= waitingUntil) return false;
    waiting = frame;
    waitingUntil = now + framePeriodMs;
    return true;
  } };
}
