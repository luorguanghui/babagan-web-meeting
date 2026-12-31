import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { CaptureGstreamerRtpSessions, createGstreamerRtpRuntime, type NativeRtpRuntime } from './gstreamer-rtp.js';
import { CaptureNvencStreams } from './nvenc-http.js';
import type { NvencOptions } from './nvenc.js';
import type { TimedFrame } from './timestamps.js';

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: vi.fn()
}));

it('forwards GStreamer ICE completion, cursor and motion events without stopping the sender', async () => {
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
    const hidden = { type: 'cursor-mode-applied', epoch: 1, showCursor: false, rtpTimestamp: 0xffff_ff00, shape: 'arrow' };
    const changed = { type: 'cursor-shape', epoch: 1, shape: 'text' };
    const unavailable = { type: 'cursor-unavailable', epoch: 1 };
    const restored = { type: 'cursor-mode-applied', epoch: 2, showCursor: true, rtpTimestamp: 0x10 };
    const available = { type: 'cursor-available', epoch: 2 };
    const motion = { type: 'control-motion', message: '{"type":"motion","sequence":1,"after":0,"x":300,"y":200}' };
    const progress = { type: 'video-progress', runningTimeUs: 500_010 };
    const offer = { type: 'offer', sdp: 'v=0\r\n', sfuKeyframeRefresh: true };
    const events = [offer, endOfMedia, endOfGathering, complete, hidden, changed, unavailable, restored, available, motion, progress];
    for (const event of events) stdout.write(JSON.stringify(event) + '\n');
    expect(onEvent.mock.calls).toEqual(events.map(event => [event]));
    expect(kill).not.toHaveBeenCalled();
  } finally {
    peer.stop();
    await peer.done;
  }
});

it.each(['Native RTP ICE setup failed.', 'Native RTP offer timed out.'])(
  'reports %s exactly once and ignores late offers', async message => {
    vi.useFakeTimers();
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const stop = vi.fn(() => resolve());
    let emit!: (event: Record<string, unknown>) => void;
    const sessions = new CaptureGstreamerRtpSessions({
      probe: async () => ({ codecs: ['av1'], gpuCodecs: ['av1'] }),
      start: (_format, _options, onEvent) => {
        emit = onEvent;
        return { done, stop, control: vi.fn(), video: vi.fn(), audio: vi.fn() };
      }
    }, { type: 'format', format: 'D3D11', width: 1920, height: 1080, frameRate: 60 },
    ['av1'], { monitorHandle: '65537', allowRelayControl: true });
    const socket = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN, bufferedAmount: 0, send: vi.fn(), close: vi.fn(), terminate: vi.fn()
    });
    try {
      sessions.accept(socket as unknown as WebSocket);
      socket.emit('message', Buffer.from(JSON.stringify({
        type: 'start', codec: 'av1', maxBitrate: 5_000_000, audio: false, remoteControl: true,
        iceServers: [], iceTransportPolicy: 'all'
      })), false);
      if (message === 'Native RTP ICE setup failed.') emit({ type: 'error', message });
      else {
        await vi.advanceTimersByTimeAsync(7999);
        expect(stop).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(stop).toHaveBeenCalledOnce();
      emit({ type: 'offer', sdp: 'v=0\r\n' });
      await vi.advanceTimersByTimeAsync(8000);
      expect(socket.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'error', message }));
      expect(socket.close).toHaveBeenCalledOnce();
    } finally {
      await sessions.stop();
      vi.useRealTimers();
    }
  });

it.each([false, true])('leaves GPU congestion in the sender and forwards caps (SFU=%s)', async cloudflareSfu => {
  vi.useFakeTimers();
  try {
    const control = vi.fn();
    const startGpu = vi.fn();
    let emitEvent!: (event: Record<string, unknown>) => void;
    const runtime: NativeRtpRuntime = {
      probe: async () => ({ codecs: ['h265'], gpuCodecs: ['h265'] }),
      start: (_format, _command, onEvent, gpu) => {
        expect(_command.cloudflareSfu).toBe(cloudflareSfu || undefined);
        startGpu(gpu);
        emitEvent = onEvent;
        const { promise: done, resolve } = Promise.withResolvers<void>();
        return { done, stop: () => resolve(), control, video: vi.fn(), audio: vi.fn() };
      }
    };
    const sessions = new CaptureGstreamerRtpSessions(
      runtime,
      { type: 'format', format: 'D3D11', width: 1920, height: 1080, frameRate: 60 },
      ['h265'],
      { monitorHandle: '65537', hdr: true }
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
      ...(cloudflareSfu ? { cloudflareSfu: true } : {}),
      iceServers: [], iceTransportPolicy: 'all'
    })), false);
    expect(startGpu).toHaveBeenCalledExactlyOnceWith({ monitorHandle: '65537', hdr: true });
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

it('forwards a cursor change only after the secure-capable GPU sidecar advertises it', async () => {
  const control = vi.fn();
  let emitEvent!: (event: Record<string, unknown>) => void;
  const runtime: NativeRtpRuntime = {
    probe: async () => ({ codecs: ['av1'], gpuCodecs: ['av1'] }),
    start: (_format, _command, onEvent) => {
      emitEvent = onEvent;
      const { promise: done, resolve } = Promise.withResolvers<void>();
      return { done, stop: () => resolve(), control, video: vi.fn(), audio: vi.fn() };
    }
  };
  const sessions = new CaptureGstreamerRtpSessions(runtime,
    { type: 'format', format: 'D3D11', width: 1920, height: 1080, frameRate: 60 },
    ['av1'], { monitorHandle: '65537', getSecureCapture: () => ({ pipe: `BabaganCapture.${'a'.repeat(32)}`, token: '0'.repeat(64) }) });
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN, bufferedAmount: 0, send: vi.fn(), close: vi.fn(), terminate: vi.fn()
  }) as unknown as WebSocket;
  const send = (message: object) => socket.emit('message', Buffer.from(JSON.stringify(message)), false);
  sessions.accept(socket);
  try {
    send({ type: 'start', codec: 'av1', maxBitrate: 10_000_000, audio: false, remoteControl: true,
      iceServers: [], iceTransportPolicy: 'all' });
    const hide = { type: 'cursor-mode', epoch: 1, showCursor: false };
    send(hide);
    expect(control).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
    emitEvent({ type: 'offer', sdp: 'v=0\r\na=x-babagan-remote-cursor:1\r\n' });
    send(hide);
    expect(control).toHaveBeenCalledExactlyOnceWith(hide);
  } finally {
    await sessions.stop();
  }
});

it('carries bounded clipboard messages in both directions through the native RTP bridge', async () => {
  const child = new EventEmitter();
  const stdin = new PassThrough(), stdout = new PassThrough();
  const kill = vi.fn(() => { queueMicrotask(() => child.emit('close')); return true; });
  const writes: Buffer[] = [];
  stdin.on('data', (chunk: Buffer) => writes.push(chunk));
  vi.mocked(spawn).mockReturnValueOnce(Object.assign(child, { stdin, stdout, stderr: new PassThrough(), kill }) as unknown as ChildProcess);
  const runtime = createGstreamerRtpRuntime({ BABAGAN_GSTREAMER_PYTHON: 'isolated-python' })!;
  const sessions = new CaptureGstreamerRtpSessions(runtime,
    { type: 'format', format: 'D3D11', width: 320, height: 180, frameRate: 60 }, ['av1'], { monitorHandle: '65537' });
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN, bufferedAmount: 0, send: vi.fn(), close: vi.fn(), terminate: vi.fn()
  }) as unknown as WebSocket;
  const send = (message: object) => socket.emit('message', Buffer.from(JSON.stringify(message)), false);
  sessions.accept(socket);
  try {
    send({ type: 'start', codec: 'av1', maxBitrate: 5_000_000, audio: false, remoteControl: true,
      iceServers: [], iceTransportPolicy: 'all' });
    const message = JSON.stringify({ type: 'clipboard-write', id: '3b907392-8626-4dc3-93c7-e24c8efe6f9c',
      requestId: 'bbb4c2e2-e3fa-4ae4-8eb2-39364858a54d', text: '\u0001'.repeat(2_048) });
    expect(Buffer.byteLength(message)).toBeGreaterThan(8192);
    const command = { type: 'control', message };
    writes.length = 0;
    send(command);
    const record = Buffer.concat(writes);
    expect(record[4]).toBe('J'.charCodeAt(0));
    expect(JSON.parse(record.subarray(5).toString('utf8'))).toEqual(command);
    stdout.write(JSON.stringify(command) + '\n');
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify(command));
    const clipboard = { type: 'control', message: JSON.stringify({ type: 'clipboard-write',
      id: '3b907392-8626-4dc3-93c7-e24c8efe6f9c', requestId: 'bbb4c2e2-e3fa-4ae4-8eb2-39364858a54d',
      text: '会议'.repeat(3000) }) };
    expect(Buffer.byteLength(clipboard.message)).toBeGreaterThan(16_384);
    writes.length = 0;
    send(clipboard);
    expect(JSON.parse(Buffer.concat(writes).subarray(5).toString('utf8'))).toEqual(clipboard);
    stdout.write(JSON.stringify(clipboard) + '\n');
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify(clipboard));
    send({ type: 'control', message: 'a'.repeat(16_385) });
    expect(socket.close).toHaveBeenCalled();
  } finally {
    await sessions.stop();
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
  const encode = ({ index, captureUs, refreshEpoch }: TimedFrame, keyframe: boolean) => {
    output({ index, captureUs, refreshEpoch, keyframe, data: Buffer.from([index]) });
  };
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
