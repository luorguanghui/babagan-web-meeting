import { afterEach, expect, it, vi } from 'vitest';
import { ProjectPeerReceiver } from './peer-receiver.js';
vi.mock('./audio.js', () => ({ ProjectAudioPlayback: class {
  async initialize() {} clear() {} async close() {}
} }));

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('presents shared-audio video at its media deadline between poll ticks and cancels queued frames on close', async () => {
  vi.useFakeTimers();
  try {
    let output!: VideoDecoderInit['output'];
    vi.stubGlobal('VideoDecoder', class {
      static async isConfigSupported() { return { supported: true }; }
      state = 'configured';
      constructor(options: VideoDecoderInit) { output = options.output; }
      configure() {} close() { this.state = 'closed'; }
    });
    const track = { requestFrame: vi.fn(), stop() {} }, drawImage = vi.fn();
    const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream: vi.fn(), onError: vi.fn() });
    const internal = receiver as unknown as { canvas: object; controlMessage(raw: string): Promise<void> };
    internal.canvas = { width: 1920, height: 1080, getContext: () => ({ drawImage }),
      captureStream: () => ({ getVideoTracks: () => [track], getTracks: () => [track] }) };
    await internal.controlMessage(JSON.stringify({ type: 'config', generation: 1, codec: 'vp8', width: 1920, height: 1080, audio: true }));
    await vi.advanceTimersByTimeAsync(7);
    const frames = [0, 16667].map(timestamp => ({ timestamp, displayWidth: 1920, displayHeight: 1080, close: vi.fn() }));
    for (const frame of frames) output(frame as unknown as VideoFrame);
    await vi.advanceTimersByTimeAsync(99);
    expect(drawImage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(drawImage).toHaveBeenCalledOnce();
    await receiver.close();
    await vi.advanceTimersByTimeAsync(100);
    expect(drawImage).toHaveBeenCalledOnce();
    expect(frames.every(frame => frame.close.mock.calls.length === 1)).toBe(true);
  } finally { vi.useRealTimers(); }
});

it.each([30, 53, 60])('renders first and sustained %ifps frames when decoding runs before the 100ms display buffer tick', async fps => {
  let now = 0, output!: VideoDecoderInit['output'];
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported() { return { supported: true }; }
    state = 'configured'; decodeQueueSize = 0;
    constructor(options: VideoDecoderInit) { output = options.output; }
    configure() {} close() { this.state = 'closed'; }
  });
  const draw = vi.fn(), requestFrame = vi.fn(), onStream = vi.fn();
  const track = { requestFrame, stop() {} };
  const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
  let width = 0, height = 0, resizes = 0;
  const canvas = { get width() { return width; }, set width(value: number) { width = value; resizes++; },
    get height() { return height; }, set height(value: number) { height = value; resizes++; },
    getContext: () => ({ drawImage: draw }), captureStream: () => stream };
  const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream, onError(message) { throw new Error(message); } });
  const internals = receiver as unknown as { canvas: object; controlMessage(raw: string): Promise<void>; tick(): void; display: unknown[] };
  internals.canvas = canvas;
  await internals.controlMessage(JSON.stringify({ type: 'config', generation: 2, codec: 'avc1.42c02a', width: 1920, height: 1080, audio: true }));
  const frames = Array.from({ length: 90 }, (_, index) => ({ timestamp: Math.round(index * 1000000 / fps), displayWidth: 1920, displayHeight: 1080, close: vi.fn() }));
  for (let index = 0; index < frames.length; index++) {
    now = index * 1000 / fps;
    output(frames[index] as unknown as VideoFrame);
    internals.tick();
  }
  expect(onStream).toHaveBeenCalledOnce();
  expect(receiver.getStats().renderedFrames).toBeGreaterThanOrEqual(80);
  expect(receiver.getStats().droppedFrames).toBe(0);
  expect(requestFrame).toHaveBeenCalledTimes(receiver.getStats().renderedFrames);
  expect(internals.display.length).toBeLessThanOrEqual(12);
  expect(resizes).toBe(2);
  await receiver.close();
  expect(frames.every(frame => frame.close.mock.calls.length === 1)).toBe(true);
});

it.each([30, 60])('keeps video-only %ifps playback alive after a sustained delivery delay', async fps => {
  let now = 0, output!: VideoDecoderInit['output'];
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported() { return { supported: true }; }
    state = 'configured'; decodeQueueSize = 0;
    constructor(options: VideoDecoderInit) { output = options.output; }
    configure() {} close() { this.state = 'closed'; }
  });
  const requestFrame = vi.fn(), track = { requestFrame, stop() {} };
  const onStream = vi.fn(), draw = vi.fn();
  const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream, onError(message) { throw new Error(message); } });
  const internal = receiver as unknown as { canvas: object; controlMessage(raw: string): Promise<void>; tick(): void; display: unknown[] };
  internal.canvas = { width: 1920, height: 1080, getContext: () => ({ drawImage: draw }),
    captureStream: () => ({ getVideoTracks: () => [track], getTracks: () => [track] }) };
  await internal.controlMessage(JSON.stringify({ type: 'config', generation: 2, codec: 'avc1.42c02a', width: 1920, height: 1080, audio: false }));
  const frames = Array.from({ length: 180 }, (_, index) => ({ timestamp: Math.round(index * 1000000 / fps), displayWidth: 1920, displayHeight: 1080, close: vi.fn() }));
  for (let index = 0; index < frames.length; index++) {
    now = index * 1000 / fps + (index >= 90 ? 450 : 0);
    output(frames[index] as unknown as VideoFrame);
    internal.tick();
  }
  expect(receiver.getStats().renderedFrames).toBe(180);
  expect(receiver.getStats().droppedFrames).toBe(0);
  expect(requestFrame).toHaveBeenCalledTimes(180);
  expect(internal.display).toHaveLength(0);
  expect(onStream).toHaveBeenCalledOnce();
  await receiver.close();
  expect(frames.every(frame => frame.close.mock.calls.length === 1)).toBe(true);
});

it('presents the first video-only decoded frame without waiting 100ms or a timer tick', async () => {
  let output!: VideoDecoderInit['output'];
  vi.spyOn(performance, 'now').mockReturnValue(500);
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported() { return { supported: true }; }
    state = 'configured'; decodeQueueSize = 0;
    constructor(options: VideoDecoderInit) { output = options.output; }
    configure() {} close() { this.state = 'closed'; }
  });
  const onStream = vi.fn(), requestFrame = vi.fn(), track = { requestFrame, stop() {} };
  const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream, onError(message) { throw new Error(message); } });
  const internal = receiver as unknown as { canvas: object; controlMessage(raw: string): Promise<void> };
  internal.canvas = { width: 1920, height: 1080, getContext: () => ({ drawImage() {} }),
    captureStream: () => ({ getVideoTracks: () => [track], getTracks: () => [track] }) };
  await internal.controlMessage(JSON.stringify({ type: 'config', generation: 2, codec: 'avc1.42c02a', width: 1920, height: 1080, audio: false }));
  const frame = { timestamp: 1000000, displayWidth: 1920, displayHeight: 1080, close: vi.fn() };
  output(frame as unknown as VideoFrame);
  expect(onStream).toHaveBeenCalledOnce();
  expect(requestFrame).toHaveBeenCalledOnce();
  expect(frame.close).toHaveBeenCalledOnce();
  await receiver.close();
});

it('presents the latest decoded picture of a late burst while shared audio stays on its own deadline', async () => {
  let now = 1000, output!: VideoDecoderInit['output'];
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported() { return { supported: true }; }
    state = 'configured';
    constructor(options: VideoDecoderInit) { output = options.output; }
    configure() {} close() { this.state = 'closed'; }
  });
  const drawImage = vi.fn(), track = { requestFrame() {}, stop() {} };
  const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream: vi.fn(), onError: vi.fn() });
  const internal = receiver as unknown as { canvas: object; clock: { anchor(sourceUs: number, localMs: number): void };
    controlMessage(raw: string): Promise<void>; tick(): void };
  internal.canvas = { width: 1920, height: 1080, getContext: () => ({ drawImage }),
    captureStream: () => ({ getVideoTracks: () => [track], getTracks: () => [track] }) };
  await internal.controlMessage(JSON.stringify({ type: 'config', generation: 2, codec: 'avc1.42c02a', width: 1920, height: 1080, audio: true }));
  for (let tick = 1; tick <= 30; tick++) {
    now += 50;
    internal.clock.anchor(now * 1000, now);
    const burst = [470, 453, 436].map(age => ({ timestamp: (now - age) * 1000, displayWidth: 1920, displayHeight: 1080, close: vi.fn() }));
    for (const frame of burst) output(frame as unknown as VideoFrame);
    internal.tick();
    expect(drawImage).toHaveBeenCalledTimes(tick);
    expect(drawImage.mock.calls.at(-1)![0]).toBe(burst[2]);
    expect(burst.every(f => f.close.mock.calls.length === 1)).toBe(true);
  }
  expect(receiver.getStats().droppedFrames).toBe(60);
  await receiver.close();
});

it('presents decoded VideoFrames directly via MediaStreamTrackGenerator when available without 2D canvas copies', async () => {
  let output!: VideoDecoderInit['output'];
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported() { return { supported: true }; }
    state = 'configured';
    constructor(options: VideoDecoderInit) { output = options.output; }
    configure() {} close() { this.state = 'closed'; }
  });
  const written: VideoFrame[] = [];
  const trackStop = vi.fn(), writerClose = vi.fn(async () => undefined);
  vi.stubGlobal('MediaStreamTrackGenerator', class {
    kind = 'video';
    stop = trackStop;
    writable = { getWriter: () => ({ desiredSize: 1, write: async (frame: VideoFrame) => { written.push(frame); }, close: writerClose }) };
  });
  vi.stubGlobal('MediaStream', class {
    constructor(private readonly tracks: unknown[]) {}
    getTracks() { return this.tracks; }
    getAudioTracks() { return []; }
    addTrack(track: unknown) { this.tracks.push(track); }
  });
  const onStream = vi.fn();
  const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream, onError(message) { throw new Error(message); } });
  const internal = receiver as unknown as { controlMessage(raw: string): Promise<void> };
  await internal.controlMessage(JSON.stringify({ type: 'config', generation: 2, codec: 'avc1.64002a', width: 1920, height: 1080, audio: false }));
  const frame = { timestamp: 1000000, displayWidth: 1920, displayHeight: 1080, close: vi.fn() };
  output(frame as unknown as VideoFrame);
  await vi.waitFor(() => expect(frame.close).toHaveBeenCalledOnce());
  expect(onStream).toHaveBeenCalledOnce();
  expect(written).toEqual([frame]);
  expect(receiver.getStats().renderedFrames).toBe(1);
  await receiver.close();
  expect(writerClose).toHaveBeenCalledOnce();
  expect(trackStop).toHaveBeenCalledOnce();
});
