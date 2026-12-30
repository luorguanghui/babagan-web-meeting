import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Connection, Time } from '@moq/net';
import { Signal } from '@moq/signals';
import type { Sync } from '@moq/watch';
import * as nativeCapture from './native-capture.js';
import * as nativeMoq from './screen-moq-nvenc.js';
import { openMoqPublisher, openMoqSubscriber } from './screen-moq-media.js';
import type { ScreenSharePublishOptions } from './screen-share.js';

const {
  playerFrames, playerAudio, decoderVideo, decoderAudio, videoConfig, audioConfig, videoDisplay, clocks,
  encoderCatalog, encoderStats, encoderResolved, audioCatalog, audioStats, closedResources, audioSubscription, videoTarget,
  videoAvailable, videoBuffered, remoteCatalog
} = vi.hoisted(() => ({
  playerFrames: { peek: vi.fn(), subscribe: vi.fn() },
  clocks: [] as Sync[],
  audioSubscription: vi.fn(),
  videoTarget: vi.fn(),
  videoAvailable: vi.fn(),
  videoBuffered: vi.fn(),
  remoteCatalog: { peek: vi.fn(), subscribe: vi.fn() },
  playerAudio: { peek: vi.fn(), subscribe: vi.fn() },
  decoderVideo: { peek: vi.fn() },
  decoderAudio: { peek: vi.fn() },
  videoConfig: { peek: vi.fn() },
  audioConfig: { peek: vi.fn() },
  videoDisplay: { peek: vi.fn() },
  encoderCatalog: { peek: vi.fn(), subscribe: vi.fn() },
  encoderStats: { peek: vi.fn() },
  encoderResolved: { peek: vi.fn() },
  audioCatalog: { peek: vi.fn(), subscribe: vi.fn() },
  audioStats: { peek: vi.fn() },
  closedResources: vi.fn()
}));

vi.mock('@moq/net', async importOriginal => {
  const original = await importOriginal<typeof import('@moq/net')>();
  return { ...original, Connection: { connect: vi.fn() } };
});
vi.mock('@moq/publish', () => {
  class Resource { close = closedResources; }
  class VideoEncoder extends Resource {
    constructor(readonly name: string) { super(); }
    get out() { return { catalog: encoderCatalog, stats: this.name === 'video/compatible' ? { peek: () => ({ bytes: 0 }) } : encoderStats,
      active: { peek: () => false }, resolved: encoderResolved }; }
  }
  class AudioEncoder extends Resource { out = { catalog: audioCatalog, stats: audioStats }; }
  class Broadcast extends Resource { net = { peek: audioSubscription }; }
  return { Broadcast, Video: { Capture: Resource, Encoder: VideoEncoder }, Audio: { Capture: Resource, Encoder: AudioEncoder } };
});
vi.mock('@moq/watch', async importOriginal => {
  const { Sync } = await importOriginal<typeof import('@moq/watch')>();
  return {
    Player: class {
      readonly sync: Sync;
      constructor(props: ConstructorParameters<typeof Sync>[0]) {
        this.sync = new Sync(props);
        clocks.push(this.sync);
        videoTarget((props as { target: unknown }).target);
      }
      broadcast = { out: { catalog: remoteCatalog } };
      renderer = { out: { frame: playerFrames, timestamp: { peek: () => 1000 } } };
      video = { out: { display: videoDisplay, stats: decoderVideo, buffered: { peek: videoBuffered } },
        source: { out: { config: videoConfig, available: { peek: videoAvailable } } } };
      audio = { out: { root: playerAudio, stats: decoderAudio }, source: { out: { config: audioConfig } } };
      close = () => { this.sync.close(); closedResources(); };
    }
  };
});

const grant = { url: 'https://draft-18.cloudflare.mediaoverquic.com/test-token', namespace: 'meeting/unique' };
const options: ScreenSharePublishOptions = { codec: 'h264', frameRate: 30, maxBitrate: 4_000_000, degradationPreference: 'maintain-resolution' };

function mediaTrack(kind: 'video' | 'audio') {
  const owned = { kind, stop: vi.fn() };
  const original = { kind, stop: vi.fn(), clone: vi.fn(() => owned), getSettings: () => ({ width: 1920, height: 1080 }) };
  return { owned, original };
}

function stream(...tracks: ReturnType<typeof mediaTrack>['original'][]) {
  return {
    getVideoTracks: () => tracks.filter(t => t.kind === 'video'),
    getAudioTracks: () => tracks.filter(t => t.kind === 'audio')
  } as unknown as MediaStream;
}

class TestWebTransport {
  static last: TestWebTransport;
  get protocol() { return 'moqt-18'; }
  readonly ready = Promise.resolve();
  readonly closed = new Promise(() => {});
  readonly close = vi.fn();
  constructor(readonly url: string) { TestWebTransport.last = this; }
  async createBidirectionalStream() {
    return { readable: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(Uint8Array.of(7, 0, 0)); } }) };
  }
}

let peer: ReturnType<typeof Promise.withResolvers<null>>;
let peerClose: ReturnType<typeof vi.fn>;
let peerStats: ReturnType<typeof vi.fn>;

beforeEach(() => {
  clocks.length = 0;
  vi.resetAllMocks();
  peer = Promise.withResolvers<null>();
  peerClose = vi.fn();
  peerStats = vi.fn(async () => ({}));
  encoderCatalog.peek.mockReturnValue({ codec: 'avc1.640028' });
  audioCatalog.peek.mockReturnValue({ codec: 'opus' });
  remoteCatalog.peek.mockReturnValue({});
  videoAvailable.mockReturnValue({});
  videoBuffered.mockReturnValue([{ start: 990, end: 1170 }]);
  playerAudio.subscribe.mockReturnValue(vi.fn());
  vi.mocked(Connection.connect).mockImplementation(async options => {
    if (options.publish) await options.transport!.createBidirectionalStream();
    return { close: peerClose, closed: peer.promise, stats: peerStats } as unknown as Awaited<ReturnType<typeof Connection.connect>>;
  });
  vi.stubGlobal('WebTransport', TestWebTransport);
});

afterEach(() => {
  Reflect.deleteProperty(HTMLCanvasElement.prototype, 'captureStream');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MoQ browser media sessions', () => {
  it.each([false, true])('uses native video directly and falls back on the same grant only when unavailable=%s', async unavailable => {
    const video = mediaTrack('video');
    vi.spyOn(nativeCapture, 'getNativeNvencSource').mockReturnValue({
      width: 1920, height: 1080, codecs: ['h264'], signal: new AbortController().signal, open: vi.fn()
    });
    const open = vi.spyOn(nativeMoq, 'openMoqNvenc').mockImplementation(async () => {
      if (unavailable) throw new Error('Driver unavailable');
      return { close: vi.fn(), out: {
        catalog: new Signal({ codec: 'avc1.42c02a', codedWidth: 1920, codedHeight: 1080 }),
        active: new Signal(true), stats: new Signal({ frames: 60, bytes: 1024 })
      } } as unknown as Awaited<ReturnType<typeof nativeMoq.openMoqNvenc>>;
    });
    encoderStats.peek.mockReturnValue({ frames: 30, bytes: 512 });
    const session = await openMoqPublisher(grant, stream(video.original), { ...options, nativeCapture: true,
      frameRate: 60, encodingEngine: 'native-auto' }, new AbortController().signal);
    expect(open).toHaveBeenCalledOnce();
    expect(Connection.connect).toHaveBeenCalledOnce();
    expect(video.original.clone).toHaveBeenCalledTimes(unavailable ? 1 : 0);
    expect(await session.readStats?.()).toMatchObject({ targetFps: 60, encoder: unavailable ? 'browser' : 'nvenc',
      frameCount: unavailable ? 30 : 60, rendition: 'main' });
    session.close();
    expect(video.original.stop).not.toHaveBeenCalled();
  });

  it('waits for the Opus header from a local subscription and releases it without waiting for a viewer', async () => {
    const first = Promise.withResolvers<void>();
    const local = { readFrame: vi.fn(() => first.promise), close: vi.fn() };
    audioSubscription.mockReturnValue({ track: () => ({ subscribe: () => ({ ordered: () => local }) }) });
    const report = vi.fn();
    const opening = openMoqPublisher({ ...grant, report }, stream(mediaTrack('video').original, mediaTrack('audio').original),
      options, new AbortController().signal);
    await vi.waitFor(() => expect(local.readFrame).toHaveBeenCalledOnce());
    expect(report.mock.lastCall?.[0].stage).toBe('encoder');
    first.resolve();
    const session = await opening;
    expect(local.close).toHaveBeenCalledOnce();
    expect(report.mock.calls.map(([value]) => value.stage)).toEqual(['transport', 'setup', 'encoder', 'announce', 'ready']);
    expect(JSON.stringify(report.mock.calls)).not.toContain('test-token');
    session.close();
  });

  it('distinguishes a missing catalog from a handshake failure and cancels the waiting player', async () => {
    vi.useFakeTimers();
    try {
      const stop = vi.fn();
      Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
        configurable: true, value: () => ({ getVideoTracks: () => [{ stop }] })
      });
      remoteCatalog.peek.mockReturnValue(undefined);
      const release = vi.fn();
      remoteCatalog.subscribe.mockReturnValue(release);
      const result = expect(openMoqSubscriber(grant, new AbortController().signal)).rejects.toMatchObject({ stage: 'catalog' });
      await vi.advanceTimersByTimeAsync(3_600);
      await result;
      expect(stop).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('changes only a persistently backlogged player to the compatible rendition', async () => {
    vi.useFakeTimers();
    try {
      playerFrames.peek.mockReturnValue({ timestamp: 1000 });
      videoAvailable.mockReturnValue({ 'video/screen': {}, 'video/compatible': {} });
      Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
        configurable: true, value: () => ({ getVideoTracks: () => [] })
      });
      const session = await openMoqSubscriber(grant, new AbortController().signal);
      const target = videoTarget.mock.lastCall?.[0];
      await vi.advanceTimersByTimeAsync(3_000);
      expect(target.peek().name).toBe('video/screen');
      videoBuffered.mockReturnValue([{ start: 1000, end: 3200 }]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(target.peek().name).toBe('video/screen');
      await vi.advanceTimersByTimeAsync(500);
      expect(target.peek().name).toBe('video/compatible');
      session.close();
    } finally { vi.useRealTimers(); }
  });

  it('rejects a refused namespace even after the transport and encoders are ready', async () => {
    vi.spyOn(TestWebTransport.prototype, 'createBidirectionalStream').mockResolvedValue({
      readable: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(Uint8Array.of(5, 0, 1, 0)); } })
    });
    const video = mediaTrack('video');
    await expect(openMoqPublisher(grant, stream(video.original), options, new AbortController().signal))
      .rejects.toMatchObject({ stage: 'announce' });
    expect(TestWebTransport.last.close).toHaveBeenCalledOnce();
    expect(video.owned.stop).toHaveBeenCalledOnce();
    expect(video.original.stop).not.toHaveBeenCalled();
  });

  it('reopens a failed publisher handshake with the same grant before giving up', async () => {
    const attempts: TestWebTransport[] = [];
    vi.stubGlobal('WebTransport', class extends TestWebTransport {
      constructor(url: string) {
        super(url);
        attempts.push(this);
        if (attempts.length === 1) {
          const failed = Promise.reject(new Error('Opening handshake failed'));
          Object.assign(this, { ready: failed, closed: failed });
        }
      }
    });
    const video = mediaTrack('video');
    const session = await openMoqPublisher(grant, stream(video.original), options, new AbortController().signal);
    expect(attempts.map(transport => transport.url)).toEqual([grant.url, grant.url]);
    expect(attempts[0].close).toHaveBeenCalledOnce();
    expect(attempts[1].close).not.toHaveBeenCalled();
    expect(video.original.stop).not.toHaveBeenCalled();
    session.close();
    expect(attempts[1].close).toHaveBeenCalledOnce();
  });

  it('allows one fast SETUP disconnect to reconnect directly without changing the grant', async () => {
    const report = vi.fn();
    vi.mocked(Connection.connect).mockRejectedValueOnce(new Error('setup closed'));
    const video = mediaTrack('video');
    const session = await openMoqPublisher({ ...grant, report }, stream(video.original), options, new AbortController().signal);
    expect(Connection.connect).toHaveBeenCalledTimes(2);
    expect(report.mock.lastCall?.[0]).toMatchObject({ route: 'direct', stage: 'ready', previousFailure: 'setup' });
    expect(video.original.stop).not.toHaveBeenCalled();
    session.close();
  });

  it('keeps the relay token out of SDK URLs and stops only the publisher’s owned clones on disconnect', async () => {
    const video = mediaTrack('video');
    const audio = mediaTrack('audio');
    const session = await openMoqPublisher(grant, stream(video.original, audio.original), options, new AbortController().signal);
    expect(TestWebTransport.last.url).toBe(grant.url);
    expect(vi.mocked(Connection.connect).mock.calls[0]?.[0].url.href).toBe('https://draft-18.cloudflare.mediaoverquic.com/');

    peer.resolve(null);
    await session.closed;
    session.close();
    expect(video.owned.stop).toHaveBeenCalledOnce();
    expect(audio.owned.stop).toHaveBeenCalledOnce();
    expect(video.original.stop).not.toHaveBeenCalled();
    expect(audio.original.stop).not.toHaveBeenCalled();
    expect(peerClose).toHaveBeenCalledOnce();
  });

  it('returns a secret-free error and closes the transport after a setup failure', async () => {
    vi.mocked(Connection.connect).mockRejectedValue(new Error('rejected ' + grant.url));
    const video = mediaTrack('video');
    await expect(openMoqPublisher(grant, stream(video.original), options, new AbortController().signal)).rejects.toThrow(/^MoQ screen sharing could not start\.$/);
    expect(TestWebTransport.last.close).toHaveBeenCalledOnce();
    expect(video.original.stop).not.toHaveBeenCalled();
  });

  it('reads cumulative encoded media counters and the negotiated relay statistics', async () => {
    encoderCatalog.peek.mockReturnValue({ codec: 'avc1.640028', codedWidth: 1600, codedHeight: 900 });
    encoderStats.peek.mockReturnValue({ frames: 21, bytes: 23_456 });
    audioStats.peek.mockReturnValue({ bytes: 543 });
    peerStats.mockResolvedValue({ rtt: 18.5, bytesSent: 24_200, bytesReceived: 65 });
    const session = await openMoqPublisher(grant, stream(mediaTrack('video').original, mediaTrack('audio').original),
      options, new AbortController().signal);
    expect(await session.readStats?.()).toEqual({
      protocol: 'moqt-18', route: 'direct', codec: 'avc1.640028', width: 1600, height: 900,
      encoder: 'browser', targetFps: 30, rendition: 'main',
      frameCount: 21, videoBytes: 23_456, audioBytes: 543, hasAudio: true,
      relayRttMs: 18.5, transportBytesSent: 24_200, transportBytesReceived: 65
    });
    encoderStats.peek.mockReturnValue({ frames: 29, bytes: 26_491 });
    expect(await session.readStats?.()).toMatchObject({ frameCount: 29, videoBytes: 26_491 });
    session.close();
  });

  it('bounds a persistent catalog peak on the real SDK clock without stats polling or reconnecting', async () => {
    playerFrames.peek.mockReturnValue({ timestamp: 100 });
    Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
      configurable: true, value: () => ({ getVideoTracks: () => [] })
    });
    const session = await openMoqSubscriber(grant, new AbortController().signal);
    const clock = clocks[0];
    const jitter = new Signal<Time.Milli | undefined>(Time.Milli(50));
    const dispose = clock.register(jitter);
    try {
      await vi.waitFor(() => expect(clock.out.delay.peek()).toBe(150));
      jitter.set(Time.Milli(5_000));
      await vi.waitFor(() => expect(clock.out.delay.peek()).toBe(300));
      expect(clock.out.maxAge.peek()).toBe(300);
      expect(peerStats).not.toHaveBeenCalled();
      expect(peerClose).not.toHaveBeenCalled();
      expect(await session.readStats?.()).toMatchObject({ playoutTargetMs: 300, videoBacklogMs: 170, delayLimited: true });
    } finally { dispose(); session.close(); }
  });

  it('reads viewer media counters when transport statistics are unavailable', async () => {
    playerFrames.peek.mockReturnValue({ timestamp: 100 });
    decoderVideo.peek.mockReturnValue({ frameCount: 38, bytesReceived: 30_245 });
    decoderAudio.peek.mockReturnValue({ bytesReceived: 777 });
    videoConfig.peek.mockReturnValue({ codec: 'vp8', codedWidth: 1920, codedHeight: 1088 });
    videoDisplay.peek.mockReturnValue({ width: 1920, height: 1080 });
    audioConfig.peek.mockReturnValue({ codec: 'opus' });
    peerStats.mockRejectedValue(new Error('transport stats unavailable ' + grant.url));
    Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
      configurable: true, value: () => ({ getVideoTracks: () => [] })
    });
    const session = await openMoqSubscriber(grant, new AbortController().signal);
    expect(await session.readStats?.()).toEqual({
      protocol: 'moqt-18', route: 'direct', codec: 'vp8', width: 1920, height: 1080,
      frameCount: 38, videoBytes: 30_245, audioBytes: 777, hasAudio: true,
      playoutTargetMs: 100, videoBacklogMs: 170, delayLimited: false
    });
    session.close();
  });

  it('does not report publication ready without a supported encoder and live input frame', async () => {
    encoderCatalog.peek.mockReturnValue(undefined);
    const dispose = vi.fn();
    encoderCatalog.subscribe.mockReturnValue(dispose);
    const abort = new AbortController();
    const video = mediaTrack('video');
    const startup = openMoqPublisher(grant, stream(video.original), options, abort.signal);
    await vi.waitFor(() => expect(encoderCatalog.subscribe).toHaveBeenCalledOnce());
    abort.abort();
    await expect(startup).rejects.toMatchObject({ name: 'AbortError' });
    expect(dispose).toHaveBeenCalledOnce();
    expect(video.owned.stop).toHaveBeenCalledOnce();
  });

  it('stops the viewer output tracks when the caller aborts', async () => {
    const output = { stop: vi.fn() };
    const audio = { stop: vi.fn() };
    const returnedStream = { getVideoTracks: () => [output], getTracks: () => [output], addTrack: vi.fn(), removeTrack: vi.fn() };
    const source = {
      context: { createMediaStreamDestination: () => ({ stream: { getAudioTracks: () => [audio] } }) },
      connect: vi.fn(),
      disconnect: vi.fn()
    };
    Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
      configurable: true, value: () => returnedStream
    });
    playerFrames.peek.mockReturnValue({ timestamp: 100 });
    playerAudio.peek.mockReturnValue(source);
    const abort = new AbortController();
    try {
      const session = await openMoqSubscriber(grant, abort.signal);
      expect(session.stream).toBe(returnedStream);
      expect(returnedStream.addTrack).toHaveBeenCalledWith(audio);
      abort.abort();
      await session.closed;
      expect(output.stop).toHaveBeenCalledOnce();
      expect(audio.stop).toHaveBeenCalledOnce();
      expect(source.disconnect).toHaveBeenCalledOnce();
    } finally {
      Reflect.deleteProperty(HTMLCanvasElement.prototype, 'captureStream');
    }
  });
});
