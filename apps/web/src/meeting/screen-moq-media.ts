import { Connection, Origin, Path, Time } from '@moq/net';
import * as Publish from '@moq/publish';
import * as Watch from '@moq/watch';
import { Signal, type Getter } from '@moq/signals';
import { changeScreenTrack } from './screen-stream.js';
import { computeResolutionScale } from './screen-resolution.js';
import { MoqMediaError, type MoqMediaSession } from './screen-moq.js';
import type { MoqMediaReading, MoqRoute } from './screen-moq-stats.js';
import type { ScreenSharePublishOptions } from './screen-share.js';
import { createMoqTransport, mediaRoutes, protocol, type MediaGrant } from './screen-moq-transport.js';
import { watchMoqAnnouncement } from './screen-moq-announcement.js';
import { getNativeNvencSource } from './native-capture.js';
import { openMoqNvenc } from './screen-moq-nvenc.js';

export { supportsMoqPublisher, supportsMoqSubscriber } from './screen-moq-support.js';

const STARTUP_TIMEOUT_MS = 12_000;
const MAX_AUTO_DELAY_MS = 350;
const RECOVERY_DELAY = Time.Milli(300);
const mainTrack = 'video/screen';
const compatibilityTrack = 'video/compatible';

class MediaSession implements MoqMediaSession {
  private readonly controller = new AbortController();
  private readonly resources: Array<() => void> = [];
  private readonly completion = Promise.withResolvers<void>();
  readonly closed = this.completion.promise;
  readonly signal = this.controller.signal;

  private currentStage: MoqMediaError['stage'] = 'transport';
  get stage() { return this.currentStage; }
  set stage(value: MoqMediaError['stage']) {
    this.currentStage = value;
    this.report?.({ route: this.route, stage: value, previousFailure: this.previousFailure });
  }
  private deadline?: ReturnType<typeof setTimeout>;

  setDeadline(stage: MoqMediaError['stage'], ms: number): void {
    this.stage = stage;
    clearTimeout(this.deadline);
    this.deadline = setTimeout(this.close, ms);
  }

  started(): void {
    clearTimeout(this.deadline);
    this.report?.({ route: this.route, stage: 'ready', previousFailure: this.previousFailure });
  }

  constructor(signal: AbortSignal, readonly route: MoqRoute, private readonly report: MediaGrant['report'],
    private readonly previousFailure?: MoqMediaError['stage']) {
    this.stage = 'transport';
    signal.addEventListener('abort', this.close, { once: true });
    this.add(() => signal.removeEventListener('abort', this.close));
    if (signal.aborted) this.close();
  }

  add(dispose: () => void): void {
    if (this.signal.aborted) dispose();
    else this.resources.push(dispose);
  }

  own<T extends { close(): void }>(resource: T): T {
    this.add(() => resource.close());
    return resource;
  }

  readonly close = (): void => {
    if (this.signal.aborted) return;
    clearTimeout(this.deadline);
    this.controller.abort();
    for (const dispose of this.resources.reverse()) {
      try { dispose(); } catch { /* Release the remaining resources. */ }
    }
    this.resources.length = 0;
    this.completion.resolve();
  };

  async until<T>(promise: Promise<T>): Promise<T> {
    return await Promise.race([
      promise,
      this.closed.then(() => { throw this.signal.reason; })
    ]);
  }
}

async function openSession<T>(grant: MediaGrant, signal: AbortSignal, start: (session: MediaSession) => Promise<T>, failure: string): Promise<T> {
  const [route] = mediaRoutes();
  if (!route) throw new MoqMediaError(failure);
  const deadline = performance.now() + STARTUP_TIMEOUT_MS;
  let previousFailure: MoqMediaError['stage'] | undefined;
  for (;;) {
    const session = new MediaSession(signal, route, grant.report, previousFailure);
    // A transient SETUP close can occur after QUIC succeeds. Both attempts
    // share one startup budget, and neither switches to a server bridge.
    const timer = setTimeout(session.close, Math.max(0, deadline - performance.now()));
    try {
      session.signal.throwIfAborted();
      const result = await start(session);
      session.signal.throwIfAborted();
      session.started();
      return result;
    } catch {
      session.close();
      if (signal.aborted) throw new DOMException('MoQ screen sharing was canceled.', 'AbortError');
      if (previousFailure || session.stage !== 'setup' || deadline - performance.now() < 5_000) {
        throw new MoqMediaError(failure, session.stage);
      }
      previousFailure = session.stage;
    } finally {
      clearTimeout(timer);
    }
  }
}

async function openTransport(grant: MediaGrant, session: MediaSession, retry: boolean): Promise<WebTransport> {
  const transport = await createMoqTransport(grant, session.route, session.signal);
  // A failed handshake rejects both ready and closed. A discarded attempt
  // must not tear down its replacement. Both share one startup deadline.
  void transport.closed.catch(() => undefined);
  try {
    await session.until(transport.ready);
  } catch (error) {
    transport.close();
    if (retry && !session.signal.aborted) return openTransport(grant, session, false);
    throw error;
  }
  session.own(transport);
  void transport.closed.then(session.close, session.close);
  return transport;
}

async function connect(grant: MediaGrant, session: MediaSession, origin: Origin.Producer, role: 'publish' | 'subscribe') {
  const url = new URL(grant.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Invalid MoQ relay URL');
  // The native transport needs the token in the URL path. The SDK must only
  // receive the origin, because its diagnostics include the pathname.
  const transport = await openTransport(grant, session, role === 'publish' && session.route === 'direct');
  if (!('protocol' in transport) || transport.protocol !== protocol) throw new Error('MoQ protocol unavailable');
  session.stage = 'setup';
  const announcement = role === 'publish' ? watchMoqAnnouncement(transport) : undefined;
  const peer = await session.until(Connection.connect({
    url: new URL(url.origin), transport: announcement?.transport ?? transport, signal: session.signal,
    // The authorized API response already names the broadcast. Some relays
    // accept a namespace query but never send the corresponding entry.
    ...(role === 'publish' ? { publish: origin.consume() } : { consume: origin, discovery: false })
  }).then(value => session.own(value)));
  void peer.closed.then(session.close, session.close);
  return { peer, protocol, announcement } as const;
}

async function relayReading(peer: Awaited<ReturnType<typeof Connection.connect>>): Promise<Partial<MoqMediaReading>> {
  try {
    const { rtt, bytesSent, bytesReceived } = await peer.stats();
    return {
      relayRttMs: rtt,
      transportBytesSent: bytesSent,
      transportBytesReceived: bytesReceived
    };
  } catch {
    // A browser may expose no transport counters or refuse stats after closing.
    return {};
  }
}

function cloneTrack(session: MediaSession, source: MediaStreamTrack): MediaStreamTrack {
  const track = source.clone();
  session.add(() => track.stop());
  track.contentHint = source.contentHint;
  return track;
}

export async function openMoqPublisher(
  grant: MediaGrant, stream: MediaStream, options: ScreenSharePublishOptions, signal: AbortSignal
): Promise<MoqMediaSession> {
  return openSession(grant, signal, async session => {
    const videoSource = stream.getVideoTracks()[0];
    if (!videoSource) throw new Error('Missing screen video track');
    const origin = session.own(new Origin.Producer());
    const { peer, protocol, announcement } = await connect(grant, session, origin, 'publish');
    session.stage = 'encoder';
    session.signal.throwIfAborted();
    const announce = new Signal(false);
    const broadcast = session.own(new Publish.Broadcast({
      origin, name: Path.from(grant.namespace), enabled: true, announce
    }));
    const sourceSize = videoSource.getSettings();
    const codec = options.codec === 'vp8' ? 'vp8' : 'avc1';
    const native = options.nativeCapture && options.encodingEngine !== 'browser' && codec === 'avc1'
      ? getNativeNvencSource(videoSource) : undefined;
    let nativeEncoderFailed = false;
    let nvenc: Awaited<ReturnType<typeof openMoqNvenc>> | undefined;
    if (native?.codecs.includes('h264')) {
      try {
        nvenc = session.own(await session.until(openMoqNvenc(native, broadcast, mainTrack, options, session.signal, reason => {
          nativeEncoderFailed = reason === 'encoder';
          session.close();
        })));
      } catch {
        session.signal.throwIfAborted();
        native.signal.throwIfAborted();
        // Driver busy or unavailable at startup. Keep the grant and capture.
      }
    }
    const scale = computeResolutionScale(sourceSize);
    let capture: Publish.Video.Capture | undefined;
    const browserFrames = () => capture ??= session.own(new Publish.Video.Capture({
      source: { track: cloneTrack(session, videoSource) as Publish.Video.StreamTrack }
    }));
    const encoder = nvenc ?? session.own(new Publish.Video.Encoder(mainTrack, {
      broadcast, capture: browserFrames(), enabled: true,
      config: {
        codec, frameRate: options.frameRate, maxBitrate: options.maxBitrate, keyframeInterval: Time.Milli(1_000),
        maxScale: scale === undefined ? undefined : 1 / (scale * scale)
      }
    }));
    // Do not start or advertise a software rendition beside a working NVENC
    // stream. On a slow direct connection, requesting both makes loss worse.
    const compatible = !nvenc && (codec !== 'vp8' || (sourceSize.height ?? 0) > 720)
      ? session.own(new Publish.Video.Encoder(compatibilityTrack, {
        broadcast, capture: browserFrames(), enabled: true,
        config: { codec: 'vp8', maxPixels: 1280 * 720, frameRate: options.frameRate,
          maxBitrate: Math.min(3_500_000, options.maxBitrate), keyframeInterval: Time.Milli(1_000) }
      })) : undefined;
    const catalogs: Array<Getter<unknown>> = [encoder.out.catalog];
    const audioSource = stream.getAudioTracks()[0];
    let audioEncoder: Publish.Audio.Encoder | undefined;
    if (audioSource) {
      const audioTrack = cloneTrack(session, audioSource) as Publish.Audio.StreamTrack;
      const audioCapture = session.own(new Publish.Audio.Capture({
        source: { track: audioTrack, kind: 'music' }, enabled: true
      }));
      audioEncoder = session.own(new Publish.Audio.Encoder('audio/system', {
        broadcast, capture: audioCapture, enabled: true, codec: { mime: 'opus', bitrate: 128_000 }
      }));
      catalogs.push(audioEncoder.out.catalog);
    }
    await Promise.all(catalogs.map(catalog => waitForValue(session, catalog)));
    if (audioEncoder) await prepareAudioCatalog(session, broadcast);
    session.setDeadline('announce', 3_500);
    announce.set(true);
    if (!announcement || !await session.until(announcement.accepted)) throw new Error('MoQ publication refused');
    return {
      close: session.close, closed: session.closed,
      get nativeEncoderFailed() { return nativeEncoderFailed; },
      encoder: nvenc ? 'nvenc' : 'browser',
      videoFrames: () => encoder.out.stats.peek().frames + (compatible?.out.stats.peek().frames ?? 0),
      hasSentVideo: () => encoder.out.stats.peek().frames > 0 || (compatible?.out.stats.peek().frames ?? 0) > 0,
      async readStats(): Promise<MoqMediaReading> {
        const secondary = compatible?.out.active.peek();
        const primary = encoder.out.active.peek();
        const selected = secondary && !primary && compatible ? compatible : encoder;
        const catalog = selected.out.catalog.peek();
        const resolved = 'resolved' in selected.out ? selected.out.resolved.peek() : undefined;
        const video = selected.out.stats.peek();
        return {
          encoder: selected === nvenc ? 'nvenc' : 'browser',
          rendition: secondary ? primary ? 'both' : 'compatible' : 'main',
          targetFps: options.frameRate,
          codec: catalog?.codec ?? resolved?.codec,
          width: catalog?.codedWidth ?? resolved?.width,
          height: catalog?.codedHeight ?? resolved?.height,
          frameCount: video.frames,
          videoBytes: encoder.out.stats.peek().bytes + (compatible?.out.stats.peek().bytes ?? 0),
          audioBytes: audioEncoder?.out.stats.peek().bytes,
          hasAudio: Boolean(audioEncoder),
          ...await relayReading(peer),
          protocol, route: session.route
        };
      }
    };
  }, 'MoQ screen sharing could not start.');
}

async function prepareAudioCatalog(session: MediaSession, broadcast: Publish.Broadcast): Promise<void> {
  // OpusHead is only available after the first encode. Advertising the empty
  // description first makes Watch restart the audio subscription in place.
  // Cloudflare can reject that second SUBSCRIBE before the first has closed.
  const local = broadcast.net.peek()?.track('audio/system').subscribe().ordered();
  if (!local) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A muted source must not hold up the screen.
    await session.until(Promise.race([
      local.readFrame(),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 750); })
    ]));
  } finally {
    clearTimeout(timer);
    local.close();
  }
}

async function waitForValue<T>(session: MediaSession, signal: Getter<T | undefined>): Promise<void> {
  if (signal.peek() !== undefined) return;
  const ready = Promise.withResolvers<void>();
  const unsubscribe = signal.subscribe(value => { if (value !== undefined) ready.resolve(); });
  try {
    await session.until(ready.promise);
  } finally {
    unsubscribe();
  }
}

function attachSystemAudio(session: MediaSession, root: Getter<AudioNode | undefined>, stream: MediaStream): void {
  let release: (() => void) | undefined;
  const update = (node: AudioNode | undefined) => {
    release?.();
    release = undefined;
    if (!node) return;
    try {
      const destination = (node.context as AudioContext).createMediaStreamDestination();
      const track = destination.stream.getAudioTracks()[0];
      if (!track) return;
      release = () => {
        track.stop();
        changeScreenTrack(stream, 'removeTrack', track);
        try { node.disconnect(destination); } catch { /* A detached worklet may already be gone. */ }
      };
      node.connect(destination);
      changeScreenTrack(stream, 'addTrack', track);
    } catch {
      release?.();
      release = undefined;
    }
  };
  session.add(() => release?.());
  session.add(root.subscribe(update));
  update(root.peek());
}

export async function openMoqSubscriber(grant: MediaGrant, signal: AbortSignal): Promise<MoqMediaSession & { stream: MediaStream }> {
  return openSession(grant, signal, async session => {
    const origin = session.own(new Origin.Producer());
    const { peer, protocol } = await connect(grant, session, origin, 'subscribe');
    session.setDeadline('catalog', 3_500);
    const canvas = document.createElement('canvas');
    const stream = canvas.captureStream();
    session.add(() => stream.getVideoTracks().forEach(track => track.stop()));
    const delay = new Signal<Watch.Delay>('auto');
    const target = new Signal<Watch.Video.Target>({ name: mainTrack });
    const player = session.own(new Watch.Player({
      origin, name: Path.from(grant.namespace), catalogFormat: 'hang', canvas, enabled: true, announced: false, target,
      visible: 'always', volume: 0, probe: peer.probe, delay
    }));
    // A rendition's historic peak can keep auto several seconds behind
    // live. Cap the shared audio/video clock once per subscription. Changing
    // this input on every sample would repeatedly restart audio decoding.
    const limitDelay = (ms: number) => {
      if (ms > MAX_AUTO_DELAY_MS && delay.peek() === 'auto') delay.set(RECOVERY_DELAY);
    };
    session.add(player.sync.out.delay.subscribe(limitDelay));
    limitDelay(player.sync.out.delay.peek());
    // The existing meeting player owns volume and playback controls. Route the
    // decoded audio into that same MediaStream without sending sound to speakers twice.
    attachSystemAudio(session, player.audio.out.root, stream);
    await waitForValue(session, player.broadcast.out.catalog);
    session.setDeadline('frame', 5_000);
    adaptToDecoder(session, player, target);
    await waitForValue(session, player.renderer.out.frame);
    let rendered = 1;
    session.add(player.renderer.out.frame.subscribe(frame => { if (frame) rendered++; }));
    return {
      close: session.close, closed: session.closed, stream,
      videoFrames: () => rendered,
      async readStats(): Promise<MoqMediaReading> {
        const config = player.video.source.out.config.peek();
        const display = player.video.out.display.peek();
        const video = player.video.out.stats.peek();
        const rendered = player.renderer.out.timestamp.peek();
        const latest = player.video.out.buffered.peek().at(-1)?.end;
        return {
          playoutTargetMs: player.sync.out.delay.peek(),
          delayLimited: delay.peek() !== 'auto',
          // Same video timeline, excluding independent audio progress on a static screen.
          videoBacklogMs: latest !== undefined && rendered !== undefined ? Math.max(0, Math.round(latest - rendered)) : undefined,
          codec: config?.codec,
          width: display?.width ?? config?.codedWidth,
          height: display?.height ?? config?.codedHeight,
          // The SDK increments this count as frames are submitted to WebCodecs.
          frameCount: video?.frameCount,
          videoBytes: video?.bytesReceived,
          audioBytes: player.audio.out.stats.peek()?.bytesReceived,
          hasAudio: player.audio.source.out.config.peek() !== undefined,
          ...await relayReading(peer),
          protocol, route: session.route
        };
      }
    };
  }, 'MoQ screen sharing could not be played.');
}

function adaptToDecoder(session: MediaSession, player: Watch.Player, target: Signal<Watch.Video.Target>): void {
  let lateSamples = 0;
  let missing = 0;
  const timer = setInterval(() => {
    if (document.hidden || !player.video.source.out.available.peek()[compatibilityTrack]) return;
    const rendered = player.renderer.out.timestamp.peek();
    const latest = player.video.out.buffered.peek().at(-1)?.end;
    missing = rendered === undefined ? missing + 1 : 0;
    lateSamples = rendered !== undefined && latest !== undefined && latest - rendered > 1_200 ? lateSamples + 1 : 0;
    if (missing >= 4 || lateSamples >= 3) {
      // Stay on the compatible rendition for this subscription. Toggling
      // rapidly can race an outstanding unsubscribe at a remote relay.
      target.set({ name: compatibilityTrack });
      clearInterval(timer);
    }
  }, 500);
  session.add(() => clearInterval(timer));
}
