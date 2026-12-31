import { spawn } from 'node:child_process';
import { NATIVE_CAPTURE_MAX_PIXELS, type NativeVideoCodec } from '@meeting/contracts';
import type { CaptureSpawner } from './capture.js';
import type { TimedFrame } from './timestamps.js';

interface NvencSettings { width: number; height: number; frameRate: 30 | 60; bitrate: number; codec?: NativeVideoCodec; moq?: boolean }
export interface NvencFrame { index: number; captureUs: number; keyframe: boolean; data: Buffer; codecString?: string; refreshEpoch?: number }
export interface NvencOptions extends NvencSettings {
  ffmpeg: string;
  spawnProcess?: CaptureSpawner;
  onFrame(frame: NvencFrame): void;
  onError(code: string, message: string): void;
}
export interface NvencEncoder {
  /** During backpressure the newest input replaces the single waiting frame. */
  push(frame: TimedFrame): boolean;
  /** Forget unsent pixels when the previously authorized desktop becomes unavailable. */
  clearWaitingFrame(): void;
  stop(): void;
  done: Promise<void>;
}

const maxAccessUnit = 2 * 1024 * 1024;
const startCode = Buffer.from([0, 0, 0, 1]);

export function buildNvencArguments({ width, height, frameRate, bitrate, codec = 'h264', moq }: NvencSettings): string[] {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 2 || height < 2 || width % 2 || height % 2
    || width * height > NATIVE_CAPTURE_MAX_PIXELS || (frameRate !== 30 && frameRate !== 60)
    || !Number.isSafeInteger(bitrate) || bitrate < 100_000 || bitrate > 40_000_000
    || !['h264', 'h265', 'av1'].includes(codec)) throw new Error('Invalid NVENC settings');
  const encoder = { h264: 'h264_nvenc', h265: 'hevc_nvenc', av1: 'av1_nvenc' }[codec];
  const profile = codec === 'av1' ? [] : ['-profile:v', codec === 'h265' ? 'main' : 'baseline'];
  // The two-picture RTP buffer starves periodic MoQ IDRs on scrolling text.
  // Give them room within the same CBR target, capped below the local HTTP
  // queue guard. One GOP per nominal second matches the browser publisher.
  const moqAvc = moq && codec === 'h264';
  const vbvSeconds = { h264: 2 / frameRate, h265: 0.09, av1: 0.1 }[codec];
  const bufferBits = moqAvc ? Math.min(4_000_000, Math.ceil(0.36 * bitrate)) : Math.ceil(vbvSeconds * bitrate);
  return [
    '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'error', '-probesize', '32', '-fpsprobesize', '0',
    '-f', 'rawvideo', '-pixel_format', 'yuv420p', '-video_size', width + 'x' + height, '-framerate', String(frameRate),
    '-i', 'pipe:0', '-an', '-c:v', encoder, ...profile, '-preset', 'p3', '-tune', 'ull',
    '-g', String(moqAvc ? frameRate : frameRate / 2), '-bf', '0', '-rc-lookahead', '0', '-zerolatency', '1', '-delay', '0',
    '-rc', 'cbr', '-b:v', String(bitrate), '-maxrate', String(bitrate), '-bufsize', String(bufferBits),
    ...(codec === 'av1' || moqAvc ? ['-multipass', 'qres'] : []),
    ...(moqAvc ? ['-strict_gop', '1'] : []),
    '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-fps_mode', 'passthrough', '-flush_packets', '1', '-flvflags', 'no_metadata+no_duration_filesize', '-f', 'flv', 'pipe:1'
  ];
}

// FLV tags delimit whole access units even when a pipe read splits a NAL or combines multiple pictures.
class FlvVideoStream {
  private part: 'file' | 'header' | 'tag' = 'file';
  private target: Buffer = Buffer.allocUnsafe(13);
  private filled = 0;
  private tagType = 0;
  private config?: { parameters: Buffer; codecString?: string };

  constructor(private readonly codec: NativeVideoCodec,
    private readonly output: (data: Buffer, keyframe: boolean, codecString?: string) => void) {}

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
    if (tag.length < 5) throw new Error('Truncated FLV video tag');
    const keyframe = ((tag[0] >>> 4) & 7) === 1;
    let payload = tag.subarray(5);
    let kind: number;
    if (this.codec === 'h264') {
      if ((tag[0] & 0x8f) !== 7 || tag.readUIntBE(2, 3) !== 0) throw new Error('Invalid FLV AVC header');
      kind = tag[1];
    } else {
      const fourcc = this.codec === 'av1' ? 'av01' : 'hvc1';
      if (!(tag[0] & 0x80) || tag.toString('ascii', 1, 5) !== fourcc) throw new Error('Unexpected FLV FourCC');
      kind = tag[0] & 15;
      if (kind === 4) return; // Enhanced FLV metadata carries color information, not a picture.
      if (this.codec === 'h265' && kind === 1) {
        if (payload.readUIntBE(0, 3) !== 0) throw new Error('Reordered HEVC output');
        payload = payload.subarray(3);
      }
    }
    if (kind === 0) {
      if (this.codec === 'av1') this.config = av1Configuration(payload);
      else if (this.codec === 'h265') this.config = hevcConfiguration(payload);
      else this.config = { parameters: avcParameters(payload) };
      return;
    }
    if (kind === 2 && !payload.length) return;
    if ((kind !== 1 && !(kind === 3 && this.codec === 'h265')) || !this.config) throw new Error('Invalid FLV picture');
    const data = this.codec === 'av1' ? av1Picture(payload, keyframe, this.config.parameters)
      : annexBPicture(payload, this.codec === 'h265', keyframe, this.config.parameters);
    this.output(data, keyframe, this.config.codecString);
  }
}

function annexBPicture(payload: Buffer, hevc: boolean, keyframe: boolean, parameters: Buffer): Buffer {
  let idr = false, picture = false;
  for (let offset = 0; offset < payload.length;) {
    const length = payload.readUInt32BE(offset);
    if (length < (hevc ? 2 : 1) || length > payload.length - offset - 4) throw new Error('Invalid NAL length');
    const type = hevc ? (payload[offset + 4] >>> 1) & 63 : payload[offset + 4] & 31;
    idr ||= hevc ? type === 19 || type === 20 : type === 5;
    picture ||= hevc ? type <= 31 : type === 1 || type === 5;
    startCode.copy(payload, offset);
    offset += 4 + length;
  }
  if (!picture || idr !== keyframe || payload.length + (idr ? parameters.length : 0) > maxAccessUnit) throw new Error('Invalid NAL picture');
  return idr ? Buffer.concat([parameters, payload]) : payload;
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

function hevcConfiguration(config: Buffer) {
  if (config.length < 23 || config[0] !== 1 || (config[21] & 3) !== 3) throw new Error('Invalid HEVC configuration');
  const sets = new Map<number, Buffer[]>();
  let offset = 23;
  for (let i = 0; i < config[22]; i++) {
    const type = config[offset++] & 63, count = config.readUInt16BE(offset);
    offset += 2;
    for (let j = 0; j < count; j++) {
      const length = config.readUInt16BE(offset);
      offset += 2;
      if (length < 2 || length > config.length - offset || ((config[offset] >>> 1) & 63) !== type) throw new Error('Invalid HEVC parameter set');
      if (type >= 32 && type <= 34) {
        const parts = sets.get(type) ?? [];
        parts.push(startCode, config.subarray(offset, offset + length));
        sets.set(type, parts);
      }
      offset += length;
    }
  }
  if (offset !== config.length || sets.size !== 3) throw new Error('Missing HEVC VPS, SPS or PPS');
  // The RFC 6381 compatibility field numbers its bits in reverse order to hvcC.
  const flags = config.readUInt32BE(2);
  let compatibility = 0;
  for (let i = 0; i < 32; i++) compatibility = compatibility * 2 + ((flags >>> i) & 1);
  const profile = ['', 'A', 'B', 'C'][config[1] >>> 6] + (config[1] & 31);
  const constraint = [...config.subarray(6, 12)];
  while (constraint.at(-1) === 0) constraint.pop();
  const codecString = ['hev1', profile, compatibility.toString(16).toUpperCase(), ((config[1] & 32) ? 'H' : 'L') + config[12],
    ...constraint.map(b => b.toString(16).padStart(2, '0').toUpperCase())].join('.');
  return { codecString, parameters: Buffer.concat([32, 33, 34].flatMap(type => sets.get(type)!)) };
}

function inspectAv1Obus(bytes: Buffer) {
  let delimiterEnd = 0, picture = false;
  let sequence: Buffer | undefined;
  for (let offset = 0; offset < bytes.length;) {
    const start = offset, header = bytes[offset++], type = (header >>> 3) & 15;
    if ((header & 0x83) !== 2) throw new Error('Expected sized AV1 low-overhead OBU');
    if (header & 4) offset++; // OBU extension header.
    let length = 0;
    for (let shift = 0;; shift += 7) {
      if (shift >= 56 || offset >= bytes.length) throw new Error('Invalid AV1 OBU size');
      const byte = bytes[offset++];
      length += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) break;
    }
    if (length > bytes.length - offset) throw new Error('Truncated AV1 OBU');
    offset += length;
    if (type === 2 && start === 0) delimiterEnd = offset;
    if (type === 1 && length) sequence = bytes.subarray(start, offset);
    if ((type === 3 || type === 6) && length) picture = true;
  }
  return { delimiterEnd, picture, sequence };
}

function av1Configuration(config: Buffer) {
  if (config.length < 4 || config[0] !== 0x81) throw new Error('Invalid AV1 configuration');
  const profile = config[1] >>> 5, level = String(config[1] & 31).padStart(2, '0');
  const tier = (config[2] & 128) ? 'H' : 'M', depth = (config[2] & 64) ? ((config[2] & 32) ? '12' : '10') : '08';
  const { sequence } = inspectAv1Obus(config.subarray(4));
  return { parameters: sequence ?? Buffer.alloc(0), codecString: `av01.${profile}.${level}${tier}.${depth}` };
}

function av1Picture(payload: Buffer, keyframe: boolean, configSequence: Buffer): Buffer {
  const { delimiterEnd, picture, sequence } = inspectAv1Obus(payload);
  if (!picture || (keyframe && !sequence && !configSequence.length)) throw new Error('Incomplete AV1 picture');
  const addSequence = keyframe && !sequence;
  const size = payload.length + (delimiterEnd ? 0 : 2) + (addSequence ? configSequence.length : 0);
  if (size > maxAccessUnit) throw new Error('Oversized AV1 picture');
  if (delimiterEnd && !addSequence) return payload;
  const delimiter = delimiterEnd ? payload.subarray(0, delimiterEnd) : Buffer.from([0x12, 0]);
  return Buffer.concat(addSequence ? [delimiter, configSequence, payload.subarray(delimiterEnd)]
    : [delimiter, payload.subarray(delimiterEnd)]);
}

export function createNvencEncoder(options: NvencOptions): NvencEncoder {
  const args = buildNvencArguments(options);
  const spawnProcess: CaptureSpawner = options.spawnProcess ?? ((file, argv) => spawn(file, argv, { windowsHide: true, shell: false }));
  const child = spawnProcess(options.ffmpeg, args);
  // Only frames written to FFmpeg participate in the output timestamp FIFO.
  const pending: Array<Pick<TimedFrame, 'index' | 'captureUs' | 'refreshEpoch'>> = [];
  let waiting: TimedFrame | undefined;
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
    options.onError('nvenc_encode', 'The native NVIDIA encoder stopped producing valid frames.');
  };
  const watch = () => {
    clearTimeout(deadline);
    if (pending.length) deadline = setTimeout(fail, 5000).unref();
  };
  const write = ({ frame, index, captureUs, refreshEpoch }: TimedFrame) => {
    pending.push({ index, captureUs, ...(refreshEpoch === undefined ? {} : { refreshEpoch }) });
    if (pending.length === 1) watch();
    try { blocked = !child.stdin.write(frame); }
    catch { fail(); return false; }
    return true;
  };
  const flushWaiting = () => {
    if (!waiting || blocked || pending.length >= 4) return;
    const frame = waiting;
    waiting = undefined;
    write(frame);
  };
  const parser = new FlvVideoStream(options.codec ?? 'h264', (data, keyframe, codecString) => {
    if (stopped) return;
    const timing = pending.shift();
    if (!timing) throw new Error('Unexpected NVENC picture');
    watch();
    flushWaiting();
    if (stopped) return;
    options.onFrame({ ...timing, keyframe, data, ...(codecString ? { codecString } : {}) });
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
  return { stop, done, clearWaitingFrame() { waiting = undefined; }, push(frame) {
    if (stopped) return false;
    if (frame.frame.length !== frameBytes) { fail(); return false; }
    if (!blocked && pending.length < 4) return write(frame);
    // With dup_frames=0 the last changed image may also be the last input for minutes.
    // Supersede it only with newer pixels; a slow pipe cannot make that image obsolete.
    waiting = frame;
    return true;
  } };
}
