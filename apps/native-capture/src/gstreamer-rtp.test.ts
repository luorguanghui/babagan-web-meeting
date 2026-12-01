import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { CaptureGstreamerRtpSessions, createGstreamerRtpRuntime, type NativeRtpRuntime } from './gstreamer-rtp.js';

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: vi.fn()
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

it('reacts rapidly to GPU congestion decreases without waiting the full increase debounce', async () => {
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
    await vi.advanceTimersByTimeAsync(110);
    expect(control).toHaveBeenCalledWith({ type: 'video-bitrate', videoBitrate: 1_339_285 });
    control.mockClear();

    // Pending increase (300ms) is superseded by a sudden congestion decrease (100ms).
    emitEvent({ type: 'estimated-bitrate', bitsPerSecond: 4_000_000 });
    await vi.advanceTimersByTimeAsync(50);
    expect(control).not.toHaveBeenCalled();
    emitEvent({ type: 'estimated-bitrate', bitsPerSecond: 900_000 });
    await vi.advanceTimersByTimeAsync(110);
    expect(control).toHaveBeenCalledWith({ type: 'video-bitrate', videoBitrate: 803_571 });
    await sessions.stop();
  } finally {
    vi.useRealTimers();
  }
});
