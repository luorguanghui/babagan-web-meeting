import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createGstreamerRtpRuntime } from './gstreamer-rtp.js';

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
