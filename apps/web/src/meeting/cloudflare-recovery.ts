import type { CloudflareSfuPublication } from '@meeting/contracts';
import { ApiRequestError } from '../api/client.js';
import type { CloudflareScreenSession } from './cloudflare-sfu.js';
import type { ScreenSharePublishOptions } from './screen-share.js';
import type { BrowserEncodingPreference } from './browser-video-encoding.js';

type Session = Pick<CloudflareScreenSession, 'publish' | 'subscribe' | 'close' | 'getStatsReport'>
  & Partial<Pick<CloudflareScreenSession, 'getQualitySource' | 'usedAndroidReceiver'>>;
export function isTerminalCloudflareError(error: unknown): boolean {
  return error instanceof ApiRequestError && [401, 403, 404, 410].includes(error.status);
}

export class SfuRouteUnavailable extends Error {}

/** One allocation at a time; recovery never stops the original screen capture. */
export class CloudflareScreenRecovery {
  private session?: Session;
  private operation?: (session: Session) => Promise<void>;
  private publisher = false;
  private stopped = false;
  private generation = 0;
  private failures = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private videoTimer?: ReturnType<typeof setTimeout>;
  private displayedStream?: MediaStream;
  private confirmed = false;
  private tail: Promise<void> = Promise.resolve();
  private closePromise?: Promise<void>;
  private playback?: { at: number; frames: number; packets: number; nacks: number; id: string; ssrc?: number;
    received?: number; lost?: number; sparseHealthy: boolean };
  private relayingSlowPlayback = false;
  private androidFallback = false;
  private physicalSfu = true;

  constructor(private readonly deps: {
    createSession(onStream: (stream: MediaStream) => void, onError: (error: unknown) => void, physicalSfu: boolean): Session;
    onStream?(stream: MediaStream): void;
    onError?(error: unknown): void;
    onRecovering?(recovering: boolean): void;
  }) {}

  publish(stream: MediaStream, options: ScreenSharePublishOptions, preference: BrowserEncodingPreference = 'hardware'): Promise<void> {
    this.publisher = true;
    return this.start(s => s.publish(stream, options, preference));
  }
  subscribe(publication: CloudflareSfuPublication): Promise<void> {
    return this.start(s => this.androidFallback ? s.subscribe(publication, true) : s.subscribe(publication));
  }
  private start(operation: (session: Session) => Promise<void>): Promise<void> {
    if (this.operation || this.stopped) return Promise.reject(new Error('Screen recovery already started or stopped.'));
    this.operation = operation;
    const starting = this.attempt(true);
    this.tail = starting.catch(() => undefined);
    return starting;
  }
  retry(): void {
    if (this.stopped || !this.operation) return;
    this.fail(this.generation, new Error('Reconnecting Cloudflare SFU.'));
  }
  getStatsReport(): Promise<RTCStatsReport | undefined> {
    return this.session?.getStatsReport() ?? Promise.resolve(undefined);
  }
  confirmPlayback(stream: MediaStream): boolean {
    if (this.stopped || stream !== this.displayedStream) return false;
    this.confirmed = true;
    clearTimeout(this.videoTimer);
    this.failures = 0;
    return true;
  }
  async getQualitySource() {
    const session = this.session;
    if (!session) return undefined;
    const generation = this.generation;
    const source = session.getQualitySource
      ? await session.getQualitySource()
      : { key: session, transport: 'cloudflare-sfu' as const, report: await session.getStatsReport() };
    if (session !== this.session || generation !== this.generation) return;
    if (!this.publisher && this.confirmed && !this.retryTimer && source?.report && !globalThis.document?.hidden) {
      this.observePlayback(source.report);
    } else {
      this.playback = undefined;
    }
    return source;
  }
  // A long-RTT path can keep delivering packets but lose most complete
  // pictures. Leave the subscription running to detect recovery. A static
  // desktop or a single lost keyframe must not create a second upload.
  private observePlayback(report: RTCStatsReport) {
    const video = [...report.values()].find(s => s.type === 'inbound-rtp' && s.kind === 'video');
    if (!video || ![video.framesDecoded, video.packetsReceived].every(Number.isFinite)) {
      this.playback = undefined;
      return;
    }
    const current = { at: performance.now(), frames: video.framesDecoded, packets: video.packetsReceived,
      nacks: Number.isFinite(video.nackCount) ? video.nackCount : 0, id: video.id, ssrc: video.ssrc,
      received: video.framesReceived, lost: video.packetsLost, sparseHealthy: false };
    const previous = this.playback;
    if (!previous || current.id !== previous.id || current.ssrc !== previous.ssrc || current.frames < previous.frames
      || current.packets < previous.packets || current.nacks < previous.nacks) {
      this.playback = current;
      return;
    }
    const seconds = (current.at - previous.at) / 1000;
    if (seconds < 6) return;
    this.playback = current;
    if (seconds > 10) return;
    const fps = (current.frames - previous.frames) / seconds;
    // Static documents may only refresh every two seconds. Require two
    // windows of new, complete pictures without fresh loss or NACKs.
    const decoded = current.frames - previous.frames;
    current.sparseHealthy = decoded >= 2 && current.packets > previous.packets
      && current.packets - previous.packets < 150 * seconds
      && Number.isFinite(current.lost) && current.lost === previous.lost && current.nacks === previous.nacks
      && current.received - (previous.received ?? NaN) === decoded;
    if (!this.relayingSlowPlayback && fps < 10 && current.packets - previous.packets >= 150 * seconds
      && (fps === 0 || current.nacks - previous.nacks >= 5 * seconds)) {
      this.relayingSlowPlayback = true;
      this.deps.onRecovering?.(true);
    } else if (this.relayingSlowPlayback && (fps >= 22 || (previous.sparseHealthy && current.sparseHealthy))) {
      this.relayingSlowPlayback = false;
      this.deps.onRecovering?.(false);
    }
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.stopped = true;
    this.displayedStream = undefined;
    this.generation++;
    clearTimeout(this.retryTimer); clearTimeout(this.videoTimer);
    const session = this.session; this.session = undefined;
    this.closePromise = Promise.all([this.tail, session?.close()]).then(() => undefined);
    return this.closePromise;
  }
  private async attempt(initial = false): Promise<void> {
    if (this.stopped) return;
    this.playback = undefined;
    this.relayingSlowPlayback = false;
    const generation = ++this.generation;
    this.displayedStream = undefined;
    this.confirmed = false;
    const session = this.deps.createSession(stream => {
      if (!this.current(generation)) return;
      // Mount the stream so the visible player can render it. An unmuted
      // track alone cannot cancel the deadline or reset retry backoff.
      this.displayedStream = stream;
      this.deps.onStream?.(stream);
      this.deps.onRecovering?.(false);
    }, error => this.fail(generation, error), this.physicalSfu);
    this.session = session;
    try {
      await this.operation!(session);
      if (!this.current(generation)) return;
      if (this.publisher) {
        this.failures = 0;
        this.deps.onRecovering?.(false);
      } else if (!this.confirmed) {
        const check = () => {
          if (!this.current(generation) || this.confirmed) return;
          if (globalThis.document?.hidden) {
            this.videoTimer = setTimeout(check, 12_000);
            return;
          }
          this.fail(generation, new Error('Cloudflare SFU did not deliver screen video.'));
        };
        this.videoTimer = setTimeout(check, 12_000);
      }
    } catch (error) {
      this.fail(generation, error);
      if (initial && !this.stopped && isTerminalCloudflareError(error)) throw error;
    }
  }
  private current(generation: number): boolean { return !this.stopped && this.generation === generation; }
  private fail(generation: number, error: unknown): void {
    if (!this.current(generation)) return;
    if (!this.publisher && this.session?.usedAndroidReceiver) this.androidFallback = true;
    if (error instanceof SfuRouteUnavailable) this.physicalSfu = false;
    this.generation++; // Invalidate duplicate errors and late stream callbacks immediately.
    this.displayedStream = undefined;
    this.confirmed = false;
    clearTimeout(this.videoTimer);
    // Authentication/authorization errors require a fresh join or share grant.
    if (isTerminalCloudflareError(error)) {
      this.deps.onRecovering?.(false);
      this.deps.onError?.(error);
      return;
    }
    this.deps.onRecovering?.(true);
    this.deps.onError?.(error);
    const delay = Math.min(10000, 500 * 2 ** Math.min(this.failures++, 5));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      const previous = this.session; this.session = undefined;
      // Close can wait for an outstanding allocation. TURN runs independently.
      this.tail = Promise.all([this.tail, previous?.close()]).then(() => this.attempt());
    }, delay);
  }
}
