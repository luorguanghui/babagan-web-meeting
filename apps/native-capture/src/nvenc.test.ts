import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CaptureSpawner } from './capture.js';
import { buildNvencArguments, createNvencEncoder, type NvencFrame } from './nvenc.js';

const settings = { width: 1920, height: 1080, frameRate: 60 as const, bitrate: 10_000_000 };
const flvHeader = Buffer.from('464c5601010000000900000000', 'hex');
const configuration = Buffer.from('17000000000142c02affe100046742c02a01000268ce', 'hex');
const idr = Buffer.from('17010000000000000265ab', 'hex');
const delta = Buffer.from('27010000000000000241cd', 'hex');

function tag(payload: Buffer) {
  const bytes = Buffer.alloc(15 + payload.length);
  bytes[0] = 9;
  bytes.writeUIntBE(payload.length, 1, 3);
  payload.copy(bytes, 11);
  bytes.writeUInt32BE(payload.length + 11, bytes.length - 4);
  return bytes;
}
function setup(codec: 'av1' | 'h264' | 'h265' = 'h264') {
  const child = Object.assign(new EventEmitter(), {
    stdin: new Writable({ write(_data, _encoding, cb) { cb(); } }), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: vi.fn(() => { queueMicrotask(() => child.emit('close', null)); return true; })
  });
  const onFrame = vi.fn(), onError = vi.fn();
  const encoder = createNvencEncoder({ ...settings, codec, width: 4, height: 4, ffmpeg: 'test',
    spawnProcess: (() => child) as unknown as CaptureSpawner, onFrame, onError });
  const push = (index: number) => encoder.push({ frame: Buffer.alloc(24, index), captureUs: 40_000 + index * 17_000, index });
  return { child, encoder, push, onFrame, onError };
}

describe('NVENC access units', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it('reassembles arbitrary pipe boundaries and timestamps key/delta units in capture order', async () => {
    const { child, encoder, push, onFrame, onError } = setup();
    expect([push(0), push(4), push(7)]).toEqual([true, true, true]);
    const wire = Buffer.concat([flvHeader, tag(configuration), tag(idr), tag(delta), tag(idr)]);
    for (const byte of wire) child.stdout.write(Buffer.from([byte]));
    expect(onError).not.toHaveBeenCalled();
    const key = Buffer.from('000000016742c02a0000000168ce0000000165ab', 'hex');
    expect(onFrame.mock.calls.flat()).toEqual([
      { index: 0, captureUs: 40000, keyframe: true, data: key },
      { index: 4, captureUs: 108000, keyframe: false, data: Buffer.from('0000000141cd', 'hex') },
      { index: 7, captureUs: 159000, keyframe: true, data: key }
    ]);
    encoder.stop(); await encoder.done;
  });
  it('bounds work awaiting output, admits fresh input after an output, and releases the child on stop', async () => {
    const { child, encoder, push, onFrame } = setup();
    const write = vi.spyOn(child.stdin, 'write');
    const admitted = Array.from({ length: 6 }, (_, i) => push(i));
    expect(admitted).toEqual([true, true, true, true, true, true]);
    expect(write).toHaveBeenCalledTimes(4);
    child.stdout.write(Buffer.concat([flvHeader, tag(configuration), tag(idr)]));
    expect(write).toHaveBeenNthCalledWith(5, Buffer.alloc(24, 5));
    expect(push(100)).toBe(true);
    encoder.stop(); encoder.stop(); await encoder.done;
    expect(push(101)).toBe(false); expect(child.kill).toHaveBeenCalledTimes(1);
    child.stdin.emit('drain'); child.stdout.write(tag(delta));
    expect(onFrame).toHaveBeenCalledTimes(1); expect(write).toHaveBeenCalledTimes(5);
  });
  it('closes invalid output and reports encoder failure once', async () => {
    const { child, encoder, push, onError, onFrame } = setup();
    push(3);
    child.stdout.write(Buffer.concat([flvHeader, tag(configuration), tag(Buffer.from('1701000000ffffffffff', 'hex'))]));
    child.stdin.emit('error', new Error('pipe closed')); await encoder.done;
    expect(onError).toHaveBeenCalledTimes(1); expect(onFrame).not.toHaveBeenCalled();
  });
  it('queues a single input on raw pipe backpressure and preserves its timestamp on drain', async () => {
    const { child, encoder, push, onFrame } = setup();
    const write = vi.spyOn(child.stdin, 'write').mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect(push(0)).toBe(true);
    expect(push(1)).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    child.stdin.emit('drain');
    expect(write).toHaveBeenCalledTimes(2);
    child.stdout.write(Buffer.concat([flvHeader, tag(configuration), tag(idr), tag(delta)]));
    expect(onFrame.mock.calls.map(([f]) => [f.index, f.captureUs])).toEqual([[0, 40000], [1, 57000]]);
    encoder.stop(); await encoder.done;
  });
  it.each([false, true])('delivers the most recent changed desktop after idle and a slow drain (newer capture: %s)', async newer => {
    const { child, encoder, push, onFrame } = setup();
    const write = vi.spyOn(child.stdin, 'write').mockReturnValue(true);
    const clock = vi.spyOn(performance, 'now');
    push(0);
    child.stdout.write(Buffer.concat([flvHeader, tag(configuration), tag(idr)]));
    // A one-second static interval has no duplicate capture samples. The first
    // changed picture occupies the FFmpeg pipe until just after two more display ticks.
    clock.mockReturnValue(1000); write.mockReturnValueOnce(false); push(1);
    clock.mockReturnValue(1017); push(2);
    if (newer) { clock.mockReturnValue(1033); push(3); }
    clock.mockReturnValue(1035); child.stdin.emit('drain');
    expect(write.mock.calls.map(([pixels]) => (pixels as Buffer)[0])).toEqual([0, 1, newer ? 3 : 2]);
    child.stdout.write(Buffer.concat([tag(delta), tag(delta)]));
    expect(onFrame.mock.calls.map(([frame]) => frame.index)).toEqual([0, 1, newer ? 3 : 2]);
    if (!newer) {
      clock.mockReturnValue(1050); push(3); child.stdout.write(tag(delta));
      expect(onFrame.mock.calls.map(([frame]) => frame.index)).toEqual([0, 1, 2, 3]);
    }
    encoder.stop(); await encoder.done;
  });
  it('discards unsent desktop pixels on interruption while allowing fresh input after recovery', async () => {
    const { child, encoder, push } = setup();
    const write = vi.spyOn(child.stdin, 'write').mockReturnValueOnce(false).mockReturnValue(true);
    push(0); push(1); encoder.clearWaitingFrame();
    child.stdin.emit('drain'); push(2);
    expect(write.mock.calls.map(([pixels]) => (pixels as Buffer)[0])).toEqual([0, 2]);
    encoder.stop(); await encoder.done;
  });
  it('rejects an oversized tag before buffering its body', async () => {
    const { child, encoder, onError } = setup();
    const header = Buffer.alloc(11);
    header[0] = 9;
    header.writeUIntBE(2 * 1024 * 1024 + 6, 1, 3);
    child.stdout.write(Buffer.concat([flvHeader, header]));
    await encoder.done;
    expect(onError).toHaveBeenCalledTimes(1);
  });
  it('restores the sequence header after the AV1 temporal delimiter on subsequent keyframes', async () => {
    const { child, encoder, push, onFrame, onError } = setup('av1');
    const emit = (hex: string) => child.stdout.write(tag(Buffer.from(hex, 'hex')));
    const sequence = '0a0e0000004aabbfc370086640808041';
    push(4); push(6); push(9);
    child.stdout.write(flvHeader);
    emit('906176303181090c00' + sequence);
    emit('d4617630310000');
    emit('91617630311200' + sequence + '32021000');
    emit('a161763031120032023000');
    emit('9161763031120032021000');
    expect(onError).not.toHaveBeenCalled();
    const pictures = onFrame.mock.calls.map(([f]) => f);
    expect(pictures.map(f => [f.index, f.keyframe, f.codecString])).toEqual([
      [4, true, 'av01.0.09M.08'], [6, false, 'av01.0.09M.08'], [9, true, 'av01.0.09M.08']
    ]);
    expect(pictures[2].data.toString('hex')).toBe(pictures[0].data.toString('hex'));
    encoder.stop(); await encoder.done;
  });
  it('converts HEVC configuration arrays and in-band NAL units to Annex B with RFC 6381 profile', async () => {
    const { child, encoder, push, onFrame, onError } = setup('h265');
    const config = '0101600000009000000000007bf000fcfdf8f800000f03' + '200001000340010c210001000342010122000100034401c0';
    push(3); push(8);
    const records = ['9068766331' + config, '9368766331000000032601af', 'a368766331000000030201cf'];
    for (const byte of Buffer.concat([flvHeader, ...records.map(hex => tag(Buffer.from(hex, 'hex')))])) child.stdout.write(Buffer.from([byte]));
    expect(onError).not.toHaveBeenCalled();
    const frames = onFrame.mock.calls.map(([f]) => f);
    expect(frames.map(f => [f.index, f.keyframe, f.codecString])).toEqual([[3, true, 'hev1.1.6.L123.90'], [8, false, 'hev1.1.6.L123.90']]);
    expect(frames[0].data.toString('hex')).toBe('0000000140010c00000001420101000000014401c0000000012601af');
    expect(frames[1].data.toString('hex')).toBe('000000010201cf');
    encoder.stop(); await encoder.done;
  });
  it.each([
    ['h265', '90687663310101600000009000000000007bf000fcfdf8f800000f03200001ffff'],
    ['av1', '906176303181090c000a8080808080808080'],
    ['av1', '906876633181090c00']
  ] as const)('closes a malformed %s configuration without consuming a timestamp', async (codec, hex) => {
    const { child, encoder, push, onError, onFrame } = setup(codec);
    push(0);
    child.stdout.write(Buffer.concat([flvHeader, tag(Buffer.from(hex, 'hex'))]));
    await encoder.done;
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onFrame).not.toHaveBeenCalled();
  });
  it('rejects invalid geometry or bitrate before launch', () => {
    for (const invalid of [{ width: 1919 }, { height: -2 }, { bitrate: 99_999 }, { bitrate: 40_000_001 }]) {
      expect(() => buildNvencArguments({ ...settings, ...invalid })).toThrow();
    }
  });
  it('keeps 100 ms of AV1 VBV with quarter-resolution rate allocation', () => {
    const av1 = buildNvencArguments({ ...settings, codec: 'av1' });
    expect(av1[av1.indexOf('-bufsize') + 1]).toBe('1000000');
    expect(av1[av1.indexOf('-maxrate') + 1]).toBe('10000000');
    expect(av1[av1.indexOf('-multipass') + 1]).toBe('qres');
  });
  it.each([30, 60] as const)('allows larger MoQ IDRs at %i fps without changing the capture clock or RTP budget', frameRate => {
    const args = buildNvencArguments({ ...settings, frameRate, codec: 'h264', moq: true });
    const value = (name: string) => args[args.indexOf(name) + 1];
    expect(value('-framerate')).toBe(String(frameRate));
    expect(value('-fps_mode')).toBe('passthrough');
    expect(value('-profile:v')).toBe('baseline');
    expect(value('-g')).toBe(String(frameRate));
    expect(value('-b:v')).toBe('10000000');
    expect(value('-maxrate')).toBe('10000000');
    expect(value('-bufsize')).toBe('3600000');
    expect(value('-bf')).toBe('0');
    expect(value('-rc-lookahead')).toBe('0');
    const rtp = buildNvencArguments({ ...settings, frameRate, codec: 'h264' });
    expect(rtp[rtp.indexOf('-g') + 1]).toBe(String(frameRate / 2));
    expect(rtp[rtp.indexOf('-bufsize') + 1]).toBe(frameRate === 60 ? '333334' : '666667');
    const high = buildNvencArguments({ ...settings, frameRate, bitrate: 20_000_000, moq: true });
    expect(Number(high[high.indexOf('-bufsize') + 1])).toBeLessThan(512 * 1024 * 8);
  });
  it.each([30, 60] as const)('uses 90 ms of HEVC rate-control buffer at %i fps and keeps the configured maximum rate', frameRate => {
    const hevc = buildNvencArguments({ ...settings, frameRate, codec: 'h265' });
    expect(hevc[hevc.indexOf('-bufsize') + 1]).toBe('900000');
    expect(hevc[hevc.indexOf('-maxrate') + 1]).toBe('10000000');
  });
});

const hardwareFfmpeg = process.env.BABAGAN_NVENC_TEST_FFMPEG;
it.skipIf(!hardwareFfmpeg).each(['h264', 'av1', 'h265', 'moq'] as const)('decodes live 1080p60 %s NVENC output from the first and second keyframes', async mode => {
  const codec = mode === 'moq' ? 'h264' : mode;
  const frames: NvencFrame[] = [];
  const now = () => new Promise(resolve => setTimeout(resolve, 2));
  const encoder = createNvencEncoder({ ...settings, codec, moq: mode === 'moq', ffmpeg: hardwareFfmpeg!,
    onFrame: frame => frames.push(frame), onError: (_code, message) => { error = new Error(message); } });
  let error: Error | undefined;
  const source = Buffer.alloc(1920 * 1080 * 3 / 2, 128);
  for (let i = 0; i < 1920 * 1080; i++) source[i] = 16 + (i % 211);
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 6000;
    while (!condition()) {
      if (error) throw error;
      if (Date.now() > deadline) throw new Error('Timed out awaiting live encoded output');
      await now();
    }
  };
  try {
    for (let i = 0; i < 65; i++) {
      const pixels = Buffer.from(source);
      pixels.fill(32 + i * 2, i * 8000, (i + 1) * 8000);
      await until(() => encoder.push({ index: i, captureUs: Math.round(1000 + i * 1e6 / 60), frame: pixels }));
      // This lossless decode fixture waits for each output. The live path can
      // coalesce waiting inputs while the GPU or pipe is backpressured.
      await until(() => frames.length === i + 1);
    }
  } finally { encoder.stop(); await encoder.done; }
  expect(frames.map(f => f.index)).toEqual(Array.from({ length: 65 }, (_, i) => i));
  expect(frames.filter(f => f.keyframe).map(f => f.index)).toEqual(mode === 'moq' ? [0, 60] : [0, 30, 60]);
  if (mode === 'moq') expect(frames.map(f => f.captureUs)).toEqual(frames.map((_, i) => Math.round(1000 + i * 1e6 / 60)));
  let firstDecode: string[] = [];
  for (const start of [0, mode === 'moq' ? 60 : 30]) {
    const demuxer = { h264: 'h264', h265: 'hevc', av1: 'obu' }[codec];
    const checksum = execFileSync(hardwareFfmpeg!, ['-hide_banner', '-v', 'error', '-xerror', '-f', demuxer, '-i', 'pipe:0',
      '-fps_mode', 'passthrough', '-f', 'framemd5', 'pipe:1'], {
      input: Buffer.concat(frames.slice(start).map(f => f.data)), windowsHide: true, timeout: 10_000
    }).toString();
    expect(checksum).toMatch(/^#dimensions 0: 1920x1080/m);
    const hashes = checksum.split(/\r?\n/).filter(s => /^\d+,/.test(s)).map(s => s.split(',').at(-1)!.trim());
    expect(hashes).toHaveLength(65 - start);
    expect(new Set(hashes).size).toBe(65 - start);
    if (start === 0) firstDecode = hashes;
    else expect(hashes).toEqual(firstDecode.slice(start));
  }
}, 30_000);
