import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { CaptureGstreamerRtpSessions, createGstreamerRtpRuntime, createNativeRtpRuntime, type NativeRtpRuntime } from './gstreamer-rtp.js';
import { CaptureNvencStreams } from './nvenc-http.js';
import type { NvencOptions } from './nvenc.js';
import type { TimedFrame } from './timestamps.js';

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: vi.fn(), execFile: vi.fn()
}));

it('forwards both GStreamer ICE completion notifications without stopping the sender', async () => {
  const child = new EventEmitter();
  const stdout = new PassThrough();
  const kill = vi.fn(() => { queueMicrotask(() => child.emit('close')); return true; });
  vi.mocked(spawn).mockReturnValueOnce(Object.assign(child, { stdin: new PassThrough(), stdout, stderr: new PassThrough(), kill }) as unknown as ChildProcess);
  const onEvent = vi.fn();
  const runtime = createGstreamerRtpRuntime({ BABAGAN_GSTREAMER_PYTHON: 'isolated-python' })!;
  const peer = runtime.start({ type: 'format', format: 'I420', width: 1920, height: 1080, frameRate: 60 }, {
    type: 'start', codec: 'av1', maxBitrate: 5_000_000, audio: false, remoteControl: false, iceServers: [], iceTransportPolicy: 'all'
  }, onEvent);
  try {
    const endOfMedia = { type: 'candidate', candidate: { candidate: '', sdpMLineIndex: 0 } };
    const endOfGathering = { type: 'candidate', candidate: null };
    const complete = { type: 'state', connectionState: 'new', iceConnectionState: 'new', iceGatheringState: 'complete', direct: false };
    for (const event of [endOfMedia, endOfGathering, complete]) stdout.write(JSON.stringify(event) + '\n');
    expect(onEvent.mock.calls).toEqual([[endOfMedia], [endOfGathering], [complete]]);
    expect(kill).not.toHaveBeenCalled();
  } finally {
    peer.stop();
    await peer.done;
  }
});

it('makes every native video dispatch advance by at least one 90 kHz RTP tick', async () => {
  const child = new EventEmitter();
  const stdin = new PassThrough();
  const chunks: Buffer[] = [];
  stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
  const kill = vi.fn(() => { queueMicrotask(() => child.emit('close')); return true; });
  vi.mocked(spawn).mockReturnValueOnce(Object.assign(child, { stdin, stdout: new PassThrough(),
    stderr: new PassThrough(), kill }) as unknown as ChildProcess);
  vi.mocked(execFile).mockImplementationOnce((...args) => {
    const callback = args.at(-1) as (error: null, stdout: string, stderr: string) => void;
    callback(null, '{"codecs":["av1"],"gpuCodecs":[]}', '');
    return child as ChildProcess;
  });
  const runtime = createNativeRtpRuntime({ BABAGAN_LIBWEBRTC_RTP: 'isolated-native-rtp' })!;
  await runtime.probe(new AbortController().signal);
  const peer = runtime.start({ type: 'format', format: 'I420', width: 16, height: 16, frameRate: 60 }, {
    type: 'start', codec: 'av1', maxBitrate: 5_000_000, audio: false, remoteControl: false, iceServers: [], iceTransportPolicy: 'all'
  }, vi.fn());
  try {
    peer.video({ index: 0, captureUs: 1_000_000, keyframe: true, data: Buffer.from([1]) });
    peer.video({ index: 1, captureUs: 1_000_001, keyframe: false, data: Buffer.from([2]) });
    const packets = Buffer.concat(chunks);
    const firstFrame = 4 + packets.readUInt32BE(0);
    const secondFrame = firstFrame + 4 + packets.readUInt32BE(firstFrame);
    const at90k = (offset: number) => packets.readBigUInt64BE(offset + 5) * 90_000n / 1_000_000n;
    expect(at90k(secondFrame)).toBeGreaterThan(at90k(firstFrame));
  } finally {
    peer.stop();
    await peer.done;
  }
});

function childPipe() {
  const child = new EventEmitter();
  const chunks: Buffer[] = [];
  const stdin = new PassThrough(), stdout = new PassThrough();
  stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
  const kill = vi.fn(() => { queueMicrotask(() => child.emit('close')); return true; });
  return Object.assign(child, { stdin, stdout, stderr: new PassThrough(), kill, chunks });
}

function framed(tag: 'J' | 'K' | 'V', body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length + 1);
  header.write(tag, 4);
  return Buffer.concat([header, body]);
}

function controlsAndMedia(chunks: Buffer[]): Array<{ tag: string; body: Buffer }> {
  const packets = Buffer.concat(chunks);
  const records: Array<{ tag: string; body: Buffer }> = [];
  for (let offset = 0; offset < packets.length;) {
    const end = offset + 4 + packets.readUInt32BE(offset);
    records.push({ tag: String.fromCharCode(packets[offset + 4]), body: packets.subarray(offset + 5, end) });
    offset = end;
  }
  return records;
}

async function gpuRtpRuntime() {
  vi.mocked(execFile).mockImplementation((...args) => {
    const callback = args.at(-1) as (error: null, stdout: string, stderr: string) => void;
    callback(null, JSON.stringify({ codecs: ['av1'], gpuCodecs: args[0] === 'isolated-python' ? ['av1'] : [] }), '');
    return new EventEmitter() as ChildProcess;
  });
  const runtime = createNativeRtpRuntime({ BABAGAN_GSTREAMER_PYTHON: 'isolated-python', BABAGAN_LIBWEBRTC_RTP: 'isolated-webrtc' })!;
  await runtime.probe(new AbortController().signal);
  return runtime;
}

const gpuFormat = { type: 'format', format: 'D3D11', width: 1920, height: 1080, frameRate: 60 } as const;
const gpuOptions = { monitorHandle: '65537', cursorSeparationVerified: true };
const gpuStart = { type: 'start', codec: 'av1', maxBitrate: 8_000_000, audio: true, remoteControl: true,
  iceServers: [], iceTransportPolicy: 'all' } as const;

it('bridges D3D11 encoded video and its verified cursor boundary to the libwebrtc transport', async () => {
  const runtime = await gpuRtpRuntime();
  const encoder = childPipe(), sender = childPipe();
  vi.mocked(spawn).mockReturnValueOnce(encoder as unknown as ChildProcess).mockReturnValueOnce(sender as unknown as ChildProcess);
  const event = vi.fn();
  const peer = runtime.start(gpuFormat, { ...gpuStart, iceServers: [] }, event, gpuOptions);
  try {
    expect(controlsAndMedia(encoder.chunks).map(record => JSON.parse(record.body.toString()))).toEqual([
      expect.objectContaining({ type: 'start', gpu: gpuOptions })
    ]);
    const control = (value: object) => framed('J', Buffer.from(JSON.stringify(value)));
    const ready = control({ type: 'ready', cursorSeparation: true });
    encoder.stdout.write(ready.subarray(0, 3));
    expect(sender.chunks).toHaveLength(0);
    encoder.stdout.write(ready.subarray(3));
    expect(JSON.parse(controlsAndMedia(sender.chunks)[0].body.toString())).toMatchObject({ cursorSeparation: true });

    sender.stdout.write(JSON.stringify({ type: 'offer', sdp: 'v=0\r\na=x-babagan-native-libwebrtc:1\r\n' }) + '\n');
    sender.stdout.write(JSON.stringify({ type: 'state', connectionState: 'connected', iceConnectionState: 'connected',
      iceGatheringState: 'complete', direct: true }) + '\n');
    peer.control({ type: 'cursor-mode', epoch: 1, showCursor: false });
    const captureUs = 2_000_000;
    const boundary = { type: 'cursor-boundary', epoch: 1, showCursor: false, shape: 'arrow', captureUs };
    const video = Buffer.alloc(9);
    video.writeBigUInt64BE(BigInt(captureUs));
    video[8] = 12;
    encoder.stdout.write(Buffer.concat([control(boundary), framed('K', video)]));
    peer.audio(Buffer.from([13]), captureUs);
    expect(controlsAndMedia(sender.chunks).map(({ tag, body }) => tag === 'J' ? JSON.parse(body.toString()) : [tag, body[8]])).toEqual([
      expect.objectContaining({ type: 'start', cursorSeparation: true }), boundary, ['K', 12], ['A', 13]
    ]);
    expect(controlsAndMedia(encoder.chunks).map(record => JSON.parse(record.body.toString()))).toContainEqual({
      type: 'cursor-mode', epoch: 1, showCursor: false
    });
    expect(event.mock.calls.map(([message]) => message.type)).toEqual(['offer', 'state']);
  } finally {
    peer.stop();
    await peer.done;
  }
});

it('admits the old D3D11 sender within the same grant if the GPU bridge fails before an offer', async () => {
  const runtime = await gpuRtpRuntime();
  const encoder = childPipe(), fallback = childPipe();
  vi.mocked(spawn).mockReturnValueOnce(encoder as unknown as ChildProcess).mockReturnValueOnce(fallback as unknown as ChildProcess);
  const event = vi.fn();
  const peer = runtime.start(gpuFormat, { ...gpuStart, iceServers: [] }, event, gpuOptions);
  try {
    encoder.emit('close');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(controlsAndMedia(fallback.chunks).map(record => JSON.parse(record.body.toString()))).toEqual([
      expect.objectContaining({ type: 'start', gpu: gpuOptions })
    ]);
    const offer = { type: 'offer', sdp: 'v=0\r\n' };
    fallback.stdout.write(JSON.stringify(offer) + '\n');
    expect(event.mock.calls).toEqual([[offer]]);
  } finally {
    peer.stop();
    await peer.done;
  }
});

it('leaves GPU congestion updates in the sender process and forwards explicit caps', async () => {
  vi.useFakeTimers();
  try {
    const control = vi.fn();
    let emitEvent!: (event: Record<string, unknown>) => void;
    const runtime: NativeRtpRuntime = {
      probe: async () => ({ codecs: ['h265'], gpuCodecs: ['h265'] }),
      start: (_format, _command, onEvent) => {
        emitEvent = onEvent;
        const { promise: done, resolve } = Promise.withResolvers<void>();
        return { done, stop: () => resolve(), control, video: vi.fn(), audio: vi.fn() };
      }
    };
    const sessions = new CaptureGstreamerRtpSessions(
      runtime,
      { type: 'format', format: 'D3D11', width: 1920, height: 1080, frameRate: 60 },
      ['h265'],
      { monitorHandle: '65537' }
    );
    const socket = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn()
    }) as unknown as WebSocket;
    sessions.accept(socket);
    socket.emit('message', Buffer.from(JSON.stringify({
      type: 'start', codec: 'h265', maxBitrate: 15_000_000, audio: false, remoteControl: false,
      iceServers: [], iceTransportPolicy: 'all'
    })), false);
    emitEvent({ type: 'offer', sdp: 'v=0\r\n' });
    emitEvent({ type: 'estimated-bitrate', bitsPerSecond: 1_500_000 });
    emitEvent({ type: 'estimated-bitrate', bitsPerSecond: 4_000_000 });
    emitEvent({ type: 'estimated-bitrate', bitsPerSecond: 900_000 });
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'bitrate', maxBitrate: 2_000_000 })), false);
    await vi.advanceTimersByTimeAsync(500);
    expect(control.mock.calls).toEqual([[{ type: 'bitrate', maxBitrate: 2_000_000 }]]);
    await sessions.stop();
  } finally {
    vi.useRealTimers();
  }
});

it('admits a codec replacement while the old sender is still retiring', async () => {
  const processes: { finish: () => void; stop: () => void }[] = [];
  const start = vi.fn<NativeRtpRuntime['start']>((_format, _options, onEvent) => {
    const { promise: done, resolve: finish } = Promise.withResolvers<void>();
    const stop = vi.fn();
    processes.push({ finish, stop });
    onEvent({ type: 'offer', sdp: 'v=0\r\n' });
    return { done, stop, control: vi.fn(), video: vi.fn(), audio: vi.fn() };
  });
  const sessions = new CaptureGstreamerRtpSessions(
    { probe: async () => ({ codecs: ['h265', 'av1'], gpuCodecs: ['h265', 'av1'] }), start },
    { type: 'format', format: 'D3D11', width: 1920, height: 1080, frameRate: 60 },
    ['h265', 'av1'], { monitorHandle: '65537' }
  );
  const connect = (codec: 'h265' | 'av1') => {
    const socket = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN, bufferedAmount: 0, send: vi.fn(), close: vi.fn(), terminate: vi.fn()
    });
    sessions.accept(socket as unknown as WebSocket);
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'start', codec, audio: true,
      maxBitrate: 8_000_000, remoteControl: false, iceServers: [], iceTransportPolicy: 'all' })), false);
    return socket;
  };
  try {
    const sockets = Array.from({ length: 4 }, () => connect('h265'));
    expect(start).toHaveBeenCalledTimes(4);
    expect(sessions.hasRoom).toBe(false);
    sockets[0].emit('close');
    expect(processes[0].stop).toHaveBeenCalledOnce();
    expect(sessions.hasRoom).toBe(true);
    const replacement = connect('av1');
    expect(start).toHaveBeenCalledTimes(4);
    expect(replacement.close).not.toHaveBeenCalled();
    expect(sessions.hasRoom).toBe(false);
    replacement.emit('message', Buffer.from(JSON.stringify({ type: 'bitrate', maxBitrate: 5_000_000 })), false);
    const audio = Buffer.alloc(9);
    audio.writeBigUInt64BE(1n);
    replacement.emit('message', audio, true);
    expect(replacement.close).not.toHaveBeenCalled();

    processes[0].finish();
    await Promise.resolve();
    expect(start).toHaveBeenCalledTimes(5);
    expect(start).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ codec: 'av1', maxBitrate: 5_000_000 }),
      expect.any(Function), { monitorHandle: '65537' });
    expect(replacement.send).toHaveBeenCalledWith(JSON.stringify({ type: 'offer', sdp: 'v=0\r\n' }));
  } finally {
    const stopping = sessions.stop();
    for (const { finish } of processes) finish();
    await stopping;
  }
});

it('paces libwebrtc encoder increases while allowing congestion decreases immediately', async () => {
  vi.useFakeTimers();
  const format = { type: 'format', format: 'I420', width: 16, height: 16, frameRate: 60 } as const;
  const encodersStarted: NvencOptions[] = [];
  const encoders = new CaptureNvencStreams('ffmpeg', ['av1'], options => {
    encodersStarted.push(options);
    const { promise: done, resolve: stop } = Promise.withResolvers<void>();
    return { done, stop, clearWaitingFrame() {}, push: () => true };
  });
  encoders.format = format;
  let emitEvent!: (event: Record<string, unknown>) => void;
  const video = vi.fn();
  const sessions = new CaptureGstreamerRtpSessions({
    probe: async () => ({ codecs: ['av1'], gpuCodecs: [] }),
    start: (_format, _options, onEvent) => {
      emitEvent = onEvent;
      onEvent({ type: 'offer', sdp: 'v=0\r\na=x-babagan-native-libwebrtc:1\r\n' });
      const { promise: done, resolve: stop } = Promise.withResolvers<void>();
      return { done, stop, control: vi.fn(), video, audio: vi.fn() };
    }
  }, format, ['av1'], { encoders });
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN, bufferedAmount: 0, send: vi.fn(), close: vi.fn(), terminate: vi.fn()
  });
  let frame = 0;
  const publishKeyframe = (captureUs = Date.now() * 1000, options = encodersStarted.at(-1)!) => options.onFrame({
    index: frame++, captureUs, keyframe: true, data: Buffer.from([1])
  });
  const estimate = (bitsPerSecond: number) => emitEvent({ type: 'estimated-bitrate', bitsPerSecond });
  try {
    sessions.accept(socket as unknown as WebSocket);
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'start', codec: 'av1', audio: false,
      maxBitrate: 10_000_000, remoteControl: false, iceServers: [], iceTransportPolicy: 'all' })), false);
    publishKeyframe();
    estimate(3_000_000);
    await vi.advanceTimersByTimeAsync(500);
    expect(encodersStarted).toHaveLength(2);
    const handoffTime = Date.now() * 1000 - 50_000;
    publishKeyframe(handoffTime, encodersStarted[0]);
    publishKeyframe(handoffTime);
    expect(video).toHaveBeenLastCalledWith(expect.objectContaining({ captureUs: handoffTime, keyframe: true }));

    estimate(5_000_000);
    await vi.advanceTimersByTimeAsync(500);
    expect(encodersStarted).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1500);
    expect(encodersStarted).toHaveLength(3);
    publishKeyframe();

    estimate(2_000_000);
    await vi.advanceTimersByTimeAsync(500);
    expect(encodersStarted).toHaveLength(4);
  } finally {
    await sessions.stop();
    await encoders.stop();
    vi.useRealTimers();
  }
});

it('refreshes a connected legacy still frame after a delta without replaying an interrupted capture', async () => {
  vi.useFakeTimers();
  let output!: NvencOptions['onFrame'];
  const encodedInputs: TimedFrame[] = [];
  const format = { type: 'format', format: 'I420', width: 16, height: 16, frameRate: 60 } as const;
  const encoders = new CaptureNvencStreams('ffmpeg', ['h265'], options => {
    output = options.onFrame;
    const { promise: done, resolve: stop } = Promise.withResolvers<void>();
    return { done, stop, clearWaitingFrame() {}, push: frame => { encodedInputs.push(frame); return true; } };
  });
  encoders.format = format;
  let emitEvent!: (event: Record<string, unknown>) => void;
  const video = vi.fn();
  const sessions = new CaptureGstreamerRtpSessions({
    probe: async () => ({ codecs: ['h265'], gpuCodecs: [] }),
    start: (_format, _options, onEvent) => {
      emitEvent = onEvent;
      const { promise: done, resolve: stop } = Promise.withResolvers<void>();
      return { done, stop, control: vi.fn(), video, audio: vi.fn() };
    }
  }, format, ['h265'], { encoders });
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN, bufferedAmount: 0, send: vi.fn(), close: vi.fn(), terminate: vi.fn()
  });
  const capture = (index: number) => encoders.push({ index, frame: Buffer.alloc(384, index), captureUs: Date.now() * 1000 });
  const encode = ({ index, captureUs, refreshEpoch }: TimedFrame, keyframe: boolean) =>
    output({ index, captureUs, refreshEpoch, keyframe, data: Buffer.from([index]) });
  try {
    capture(0);
    sessions.accept(socket as unknown as WebSocket);
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'start', codec: 'h265', audio: false,
      maxBitrate: 8_000_000, remoteControl: false, iceServers: [], iceTransportPolicy: 'all' })), false);
    emitEvent({ type: 'offer', sdp: 'v=0\r\n' });
    encode(encodedInputs[0], true);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(encodedInputs).toHaveLength(1);
    emitEvent({ type: 'state', connectionState: 'connected', iceConnectionState: 'completed', direct: true });
    capture(1);
    encode(encodedInputs[1], false);
    await vi.advanceTimersByTimeAsync(1_800);
    expect(encodedInputs).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(encodedInputs).toHaveLength(3);
    expect(encodedInputs[2].frame).toBe(encodedInputs[1].frame);
    expect(video).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(encodedInputs).toHaveLength(3);
    encode(encodedInputs[2], false);
    expect(video).toHaveBeenCalledTimes(3);
    expect(video.mock.lastCall?.[0]).toMatchObject({ index: 1, keyframe: false, captureUs: Date.now() * 1000 });

    await vi.advanceTimersByTimeAsync(3_000);
    expect(encodedInputs).toHaveLength(4);
    encoders.clearLatest();
    encode(encodedInputs[3], false);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(encodedInputs).toHaveLength(4);
    expect(video).toHaveBeenCalledTimes(3);
  } finally {
    await sessions.stop();
    await encoders.stop();
    vi.useRealTimers();
  }
});
