import type { ScreenMoqConnectionResponse, ScreenMoqProgress } from '@meeting/contracts';
import type { ScreenSharePublishOptions } from './screen-share.js';
import type { MoqMediaReading } from './screen-moq-stats.js';

/** Only local media setup failures are eligible for another transport. */
export class MoqMediaError extends Error {
  constructor(message: string, readonly stage: Exclude<ScreenMoqProgress['stage'], 'ready'> = 'transport') {
    super(message);
  }
}

export interface MoqMediaSession {
  close(): void;
  closed: Promise<void>;
  readStats?(): Promise<MoqMediaReading>;
  hasSentVideo?(): boolean;
  videoFrames?(): number;
  readonly encoder?: 'nvenc' | 'browser';
  readonly nativeEncoderFailed?: boolean;
}

type OpenPublisher = (
  connection: ScreenMoqConnectionResponse, stream: MediaStream, options: ScreenSharePublishOptions, signal: AbortSignal
) => Promise<MoqMediaSession>;

interface PublicationApi {
  publish(signal: AbortSignal): Promise<ScreenMoqConnectionResponse>;
  ready(shareId: string, signal: AbortSignal, frames?: number): Promise<void>;
  stop(shareId: string): Promise<void>;
}

const heartbeatMs = 8_000;
const heartbeatRetryMs = 2_000;
type RepairReason = 'no-video' | 'viewer-stalled' | 'native-encoder';

export class MoqScreenPublisher {
  private readonly lifetime = new AbortController();
  private shareId?: string;
  private media?: MoqMediaSession;
  private heartbeat?: ReturnType<typeof setTimeout>;
  private closing?: Promise<void>;
  private missedHeartbeat = false;
  private readyAt?: number;
  private readonly waitingViewers = new Map<string, { sent: boolean; last: number; requests: number }>();

  constructor(
    private readonly api: PublicationApi,
    private readonly open: OpenPublisher,
    private readonly onFailure: (reason?: RepairReason) => void
  ) {}

  async start(stream: MediaStream, options: ScreenSharePublishOptions): Promise<void> {
    const signal = this.lifetime.signal;
    try {
      await this.openPublication(stream, options, signal, true);
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private async openPublication(stream: MediaStream, options: ScreenSharePublishOptions, signal: AbortSignal, retry: boolean): Promise<void> {
    signal.throwIfAborted();
    const connection = await this.api.publish(signal);
    if (signal.aborted) {
      await this.api.stop(connection.shareId).catch(() => undefined);
      signal.throwIfAborted();
    }
    this.shareId = connection.shareId;
    let media: MoqMediaSession;
    try {
      media = await this.open(connection, stream, options, signal);
    } catch (error) {
      // A live transport can still have a refused namespace. Do not send a
      // ready heartbeat or reuse that relay when trying once more.
      if (!retry || signal.aborted || !(error instanceof MoqMediaError) || error.stage !== 'announce') throw error;
      this.shareId = undefined;
      await this.api.stop(connection.shareId);
      return this.openPublication(stream, options, signal, false);
    }
    if (signal.aborted) {
      media.close();
      signal.throwIfAborted();
    }
    this.media = media;
    const lostDuringConfirmation = () => {
      signal.throwIfAborted();
      throw new MoqMediaError('MoQ media closed during publication.');
    };
    await Promise.race([
      this.api.ready(connection.shareId, signal),
      media.closed.then(lostDuringConfirmation, lostDuringConfirmation)
    ]);
    signal.throwIfAborted();
    this.readyAt = Date.now();
    const disconnected = () => this.fail(media.nativeEncoderFailed ? 'native-encoder' : undefined);
    void media.closed.then(disconnected, disconnected);
    this.scheduleHeartbeat(heartbeatMs);
  }

  getStatsSession(): MoqMediaSession | undefined {
    return this.media;
  }

  // An acknowledged namespace can strand either the first subscription
  // or a resubscription. Never reset a live feed on behalf of one viewer
  // when another participant could still be watching it.
  viewerTransport(identity: string, transport: 'peer' | 'sfu', soleViewer = false): void {
    const sent = this.media?.hasSentVideo?.();
    if (transport === 'sfu' || this.readyAt === undefined || sent === undefined || (sent && !soleViewer)) {
      this.waitingViewers.delete(identity);
      return;
    }
    const now = Date.now();
    const prior = this.waitingViewers.get(identity);
    if (!prior || prior.sent !== sent || now - prior.last > 8_000) {
      this.waitingViewers.set(identity, { sent, last: now, requests: 1 });
      return;
    }
    // Replayed signaling messages are not fresh evidence of a stall.
    if (now - prior.last < 4_000) return;
    prior.last = now;
    prior.requests++;
    if (now - this.readyAt >= 8_000 && prior.requests >= (sent ? 3 : 2)) {
      void this.fail(sent ? 'viewer-stalled' : 'no-video');
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.lifetime.abort();
    clearTimeout(this.heartbeat);
    this.waitingViewers.clear();
    this.media?.close();
    this.media = undefined;
    const id = this.shareId;
    this.shareId = undefined;
    this.closing = id ? this.api.stop(id).catch(() => undefined) : Promise.resolve();
    return this.closing;
  }

  private scheduleHeartbeat(delay: number): void {
    this.heartbeat = setTimeout(() => { void this.renew(); }, delay);
  }

  private async renew(): Promise<void> {
    const signal = this.lifetime.signal;
    if (signal.aborted || !this.shareId) return;
    try {
      await this.api.ready(this.shareId, signal, this.media?.videoFrames?.());
      if (!signal.aborted) {
        this.missedHeartbeat = false;
        this.scheduleHeartbeat(heartbeatMs);
      }
    } catch {
      if (signal.aborted) return;
      if (this.missedHeartbeat) await this.fail();
      else {
        this.missedHeartbeat = true;
        this.scheduleHeartbeat(heartbeatRetryMs);
      }
    }
  }

  private async fail(reason?: RepairReason): Promise<void> {
    if (this.lifetime.signal.aborted) return;
    const cleanup = this.close();
    this.onFailure(reason);
    await cleanup;
  }
}
