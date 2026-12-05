import type { ClientHostRequest, NativeCaptureVideoHeight, PersonalAccount, PersonalClientMessage, PersonalDevice, PersonalServerMessage, PersonalSession, PersonalSignal, P2pHandover } from '@meeting/contracts';

import type { ClientHost, HostRequestOptions } from '../client/host-bridge.js';
import { iceCredentialsExpireSoon, turnCredentialsExpirySeconds } from '../meeting/ice-credentials.js';
import { capturePersonalWindowsScreen, getNativeCaptureVideoHeight } from '../meeting/native-capture.js';
import { createP2pShareController, type P2pShareController } from '../meeting/p2p-share-controller.js';
import { P2pViewerController, type P2pViewerVideoStatsSource, type ViewerP2pState } from '../meeting/p2p-viewer-controller.js';
import { RemoteControlHost } from '../meeting/remote-control-host.js';
import { RemoteControlViewer, type RemoteControlViewerStatus } from '../meeting/remote-control-viewer.js';
import { readScreenBitrate } from '../meeting/screen-bitrate-preference.js';
import { inspectP2pMediaHealth } from '../meeting/p2p-media-health.js';
import { screenShareQualityPresets } from '../meeting/screen-share.js';
import type { PunchCoordinator } from '../meeting/p2p-punch.js';
import { PersonalPunch } from './personal-punch.js';
import { PersonalVideoBitrate } from './personal-video-bitrate.js';

type PersonalDescription = Extract<PersonalSignal, { type: 'offer' | 'answer' }>;
type PersonalIce = Extract<PersonalSignal, { type: 'ice' }>;
type PersonalHandover = Extract<PersonalClientMessage, { type: 'route-handover' }>;
type PersonalIceServers = Extract<PersonalServerMessage, { type: 'ice-servers' }>;
interface NativeControlGrant {
  nativeId: unknown;
  result: Promise<{ allowed?: boolean }>;
  allowed?: boolean;
}
const CONNECTION_TIMEOUT_MS = 60_000;
const CONTROL_RETRY_DELAY_MS = 2_000;
const CONTROL_RECOVERY_TIMEOUT_MS = 30_000;
const ICE_REFRESH_TIMEOUT_MS = 2_000;
const VIDEO_RESOLUTION_TIMEOUT_MS = 12_000;

export interface PersonalViewerSnapshot {
  controller: RemoteControlViewer;
  transport: ViewerP2pState;
  stream?: MediaStream;
  control?: RemoteControlViewerStatus;
  controlBlocked: boolean;
  retryControl(): void;
  videoHeight: NativeCaptureVideoHeight;
  maxVideoHeight: NativeCaptureVideoHeight;
  pendingVideoHeight?: NativeCaptureVideoHeight;
  videoHeightFailed: boolean;
  improvingRoute?: boolean;
  recovering: boolean;
  desktopLocked: boolean;
  setVideoHeight(height: NativeCaptureVideoHeight): void;
  getVideoStatsSource(): P2pViewerVideoStatsSource | undefined;
  punch?: PunchCoordinator;
  confirmPlayback(stream: MediaStream): void;
}

export class PersonalRemoteSession {
  readonly id: string;
  readonly role: PersonalSession['role'];
  readonly peer: PersonalDevice;
  private readonly lifetime = new AbortController();
  private viewer?: P2pViewerController;
  private remoteViewer?: RemoteControlViewer;
  private share?: P2pShareController;
  private remoteHost?: RemoteControlHost;
  private readonly punch?: PersonalPunch;
  private stream?: MediaStream;
  private screenEnded?: () => void;
  private unsubscribe: Array<() => void> = [];
  private requested = false;
  private mediaReady = false;
  private presentedStream?: MediaStream;
  private confirmPlayback?: (stream: MediaStream) => void;
  private controlled = false;
  private peerRecoveryRevision = 0;
  private controlBlocked = false;
  private recovering = false;
  private networkPaused = false;
  private desktopLocked = false;
  private deadline: ReturnType<typeof setTimeout>;
  private controlRetryTimer?: ReturnType<typeof setTimeout>;
  private iceServers: RTCIceServer[];
  private iceRefreshTimer?: ReturnType<typeof setTimeout>;
  private iceRefresh?: { result: Promise<RTCIceServer[]>; finish(servers?: RTCIceServer[]): void };
  private videoHeight: NativeCaptureVideoHeight = 1080;
  private maxVideoHeight: NativeCaptureVideoHeight = 1080;
  private pendingVideoHeight?: NativeCaptureVideoHeight;
  private videoHeightFailed = false;
  private videoHeightTimer?: ReturnType<typeof setTimeout>;
  private applyingVideoHeight = false;
  private videoBitrate?: PersonalVideoBitrate;
  private lossTimer?: ReturnType<typeof setInterval>;
  private samplingLoss = false;
  private previousVideo?: {
    key: object; generation: string; pairId: string;
    video: NonNullable<ReturnType<typeof inspectP2pMediaHealth>['inboundVideo']>;
  };

  constructor(private readonly attachment: PersonalSession, private readonly options: {
    account: PersonalAccount;
    device: PersonalDevice;
    host?: ClientHost;
    transportHost?: ClientHost;
    send(message: PersonalClientMessage): boolean;
    changed(): void;
    ended(reason: 'stopped' | 'unavailable'): void;
  }) {
    this.id = attachment.sessionId;
    this.role = attachment.role;
    this.peer = attachment.peer;
    this.iceServers = attachment.iceServers;
    if (attachment.punch && !attachment.relayOnly && options.transportHost) {
      this.punch = new PersonalPunch(this.id, options.device.id, this.peer.id, this.role, options.transportHost,
        message => !this.lifetime.signal.aborted && options.send(message));
    }
    this.deadline = setTimeout(this.connectionDeadline, CONNECTION_TIMEOUT_MS);
  }

  start(): void {
    const attachment = this.attachment;
    if (attachment.role === 'host') void this.startHost(attachment);
    else {
      this.startViewer();
      if (this.resumable) this.lossTimer = setInterval(() => { void this.sampleVideoLoss(); }, 2_000);
    }
    this.scheduleIceRefresh();
  }

  get resumable(): boolean { return this.attachment.resumable === true; }
  get pausedNetwork(): boolean { return this.networkPaused; }
  get lockedDesktop(): boolean { return this.desktopLocked; }

  pauseNetwork(): void {
    if (this.networkPaused || this.lifetime.signal.aborted) return;
    this.networkPaused = true;
    this.pauseControl();
    this.punch?.coordinator.reset('signaling-disconnected');
  }

  resumeNetwork(): void {
    if (!this.networkPaused || this.lifetime.signal.aborted) return;
    this.networkPaused = false;
    if (this.role === 'host' && this.resumable) {
      this.options.send({ type: 'desktop-lock', sessionId: this.id, locked: this.desktopLocked });
    }
    if (!this.desktopLocked) this.resumeControl();
    else this.options.changed();
  }

  private pauseControl(): void {
    this.recovering = true;
    this.requested = this.mediaReady = false;
    this.presentedStream = undefined;
    this.previousVideo = undefined;
    clearTimeout(this.deadline);
    clearTimeout(this.controlRetryTimer);
    this.controlRetryTimer = undefined;
    this.remoteViewer?.setSignalingAvailable(false);
    this.remoteHost?.setSignalingAvailable(false);
    this.options.changed();
  }

  private resumeControl(): void {
    this.remoteViewer?.setSignalingAvailable(true);
    this.remoteHost?.setSignalingAvailable(true);
    this.viewer?.setIceTransportPolicy(this.iceTransportPolicy);
    clearTimeout(this.deadline);
    this.deadline = setTimeout(this.controlRecoveryDeadline, CONTROL_RECOVERY_TIMEOUT_MS);
    if (this.role === 'viewer') this.send({ type: 'retry', sessionId: this.id });
    this.options.changed();
  }

  private setDesktopLocked(locked: boolean): void {
    if (this.desktopLocked === locked || this.lifetime.signal.aborted) return;
    this.desktopLocked = locked;
    if (this.role === 'host' && this.resumable && !this.networkPaused) {
      this.options.send({ type: 'desktop-lock', sessionId: this.id, locked });
    }
    if (locked) this.pauseControl();
    else if (!this.networkPaused) this.resumeControl();
    else this.options.changed();
  }

  getPlayback(): PersonalViewerSnapshot | undefined {
    if (!this.viewer || !this.remoteViewer || !this.confirmPlayback) return undefined;
    return { controller: this.remoteViewer, transport: this.viewer.getState(),
      stream: this.viewer.getStream() ?? undefined, control: this.remoteViewer.getSnapshot(), confirmPlayback: this.confirmPlayback,
      controlBlocked: this.controlBlocked, retryControl: this.retryControl,
      videoHeight: this.videoHeight, maxVideoHeight: this.maxVideoHeight, pendingVideoHeight: this.pendingVideoHeight,
      videoHeightFailed: this.videoHeightFailed, setVideoHeight: this.setVideoHeight, getVideoStatsSource: this.getVideoStatsSource,
      improvingRoute: this.viewer.isImprovingRoute(),
      recovering: this.recovering, desktopLocked: this.desktopLocked,
      ...(this.punch && { punch: this.punch.coordinator }) };
  }

  async receive(message: PersonalSignal | PersonalIceServers | PersonalHandover | Extract<PersonalServerMessage, { type: 'punch' }>): Promise<void> {
    if (this.lifetime.signal.aborted || message.sessionId !== this.id) return;
    try {
      const from = this.peer.id;
      switch (message.type) {
        case 'desktop-lock':
          if (this.role === 'viewer' && this.resumable) this.setDesktopLocked(message.locked);
          break;
        case 'video-loss': {
          if (this.role !== 'host' || !this.resumable || !this.share || this.networkPaused || this.desktopLocked) break;
          this.videoBitrate ??= new PersonalVideoBitrate(readScreenBitrate());
          const ceiling = this.videoBitrate.observe(message, Date.now());
          if (ceiling !== undefined) this.share.setPersonalBitrateCeiling?.(from, ceiling);
          break;
        }
        case 'offer':
          this.punch?.offer(message);
          await this.viewer?.acceptOffer(from, message.sdp, message.generation);
          break;
        case 'answer':
          if (this.punch?.answer(message) !== false) await this.share?.handleAnswer(from, message.sdp, message.generation);
          break;
        case 'ice': {
          const deliver = async (candidate: string | null) => {
            if (this.lifetime.signal.aborted) return;
            if (this.viewer) await this.viewer.handleIce(from, candidate, message.generation);
            else await this.share?.handleIce(from, candidate, message.generation);
          };
          if (!this.punch?.deferIce(message, () => { void deliver(null).catch(() => this.end('unavailable')); })) {
            await deliver(message.candidate);
          }
          break;
        }
        case 'punch':
          this.punch?.receive(message);
          break;
        case 'media-ready': this.share?.handleMediaReady(from, message.generation); break;
        case 'route-handover':
          this.share?.handleHandover?.(from, message);
          break;
        case 'retry': this.share?.handleRetry(from, message.iceRestartGeneration, 'route' in message ? message.route : undefined); break;
        case 'video-resolution':
          if (this.role === 'host') await this.applyVideoHeight(message.videoHeight);
          break;
        case 'video-resolution-state':
          if (this.role === 'viewer') {
            clearTimeout(this.videoHeightTimer);
            this.videoHeightFailed = this.pendingVideoHeight !== undefined && this.pendingVideoHeight !== message.videoHeight;
            this.pendingVideoHeight = undefined;
            this.videoHeight = message.videoHeight;
            this.maxVideoHeight = message.maxVideoHeight;
            this.options.changed();
          }
          break;
        case 'ice-servers':
          this.iceServers = message.iceServers;
          this.viewer?.updateIceServers(this.iceServers);
          this.share?.refreshIceServers?.({ iceServers: this.iceServers, turnProvider: 'coturn' });
          this.iceRefresh?.finish(this.iceServers);
          this.scheduleIceRefresh();
          break;
      }
    } catch { this.end('unavailable'); }
  }

  close(): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    clearTimeout(this.deadline);
    clearTimeout(this.controlRetryTimer);
    clearTimeout(this.iceRefreshTimer);
    clearTimeout(this.videoHeightTimer);
    clearInterval(this.lossTimer);
    this.iceRefresh?.finish();
    for (const stop of this.unsubscribe.splice(0)) stop();
    this.remoteViewer?.setSignalingAvailable(false);
    this.remoteHost?.setSignalingAvailable(false);
    this.punch?.close();
    this.viewer?.close();
    void this.share?.stop().catch(() => undefined);
    for (const track of this.stream?.getTracks() ?? []) {
      if (this.screenEnded) track.removeEventListener('ended', this.screenEnded);
      track.stop();
    }
    this.stream = undefined;
  }

  private send = (message: PersonalSignal): boolean => {
    if (this.lifetime.signal.aborted || this.networkPaused) return false;
    const sent = this.options.send(message);
    return sent;
  };

  private sendDescription(type: PersonalDescription['type'], sdp: string, generation?: string): void {
    const message = { type, sessionId: this.id, sdp, generation };
    if (this.punch) this.punch.sendDescription(message, this.send);
    else this.send(message);
  }

  private sendIce(candidate: PersonalIce['candidate'], generation?: string): void {
    const message = { type: 'ice' as const, sessionId: this.id, candidate, generation };
    if (this.punch) this.punch.sendIce(message, this.send);
    else this.send(message);
  }

  private sendHandover = (_peer: string, handover: P2pHandover): boolean =>
    !this.lifetime.signal.aborted && !this.networkPaused && !!this.attachment.routeHandover &&
    (handover.action !== 'prepare' || (!handover.qualityProbe && !handover.nativeOnly && handover.route !== 'ipv6-direct')
      || !!this.attachment.qualityHandover) &&
    this.options.send({ type: 'route-handover', sessionId: this.id, ...handover });

  private end(reason: 'stopped' | 'unavailable'): void {
    if (!this.lifetime.signal.aborted) this.options.ended(reason);
  }

  private connectionDeadline = (): void => {
    // Honor the shared probe's bounded rounds while the original personal
    // session is still negotiating. Control recovery keeps its own deadline.
    if (this.punch?.probing()) this.deadline = setTimeout(this.connectionDeadline, CONTROL_RETRY_DELAY_MS);
    else this.end('unavailable');
  };

  private controlRecoveryDeadline = (waitedForIpv4 = false): void => {
    if (this.punch?.ipv4RecoveryUntil() !== undefined) {
      this.deadline = setTimeout(() => this.controlRecoveryDeadline(true), CONTROL_RETRY_DELAY_MS);
    } else if (waitedForIpv4) {
      // The viewer may now be opening the fallback peer and requesting a fresh grant.
      this.deadline = setTimeout(() => this.end('unavailable'), CONTROL_RECOVERY_TIMEOUT_MS);
    } else this.end('unavailable');
  };

  private getVideoStatsSource = () => this.viewer?.getVideoStatsSource();

  private async sampleVideoLoss(): Promise<void> {
    if (this.samplingLoss || this.networkPaused || this.desktopLocked || this.lifetime.signal.aborted) return;
    const source = this.getVideoStatsSource();
    if (!this.presentedStream || !source?.generation || this.viewer?.isImprovingRoute()) {
      this.previousVideo = undefined;
      return;
    }
    this.samplingLoss = true;
    try {
      const report = await source.getReport();
      if (!report || this.networkPaused || this.desktopLocked || this.lifetime.signal.aborted
        || this.getVideoStatsSource()?.key !== source.key || this.viewer?.isImprovingRoute()) return;
      const { inboundVideo: video, pairId } = inspectP2pMediaHealth(report);
      if (!video || !pairId) { this.previousVideo = undefined; return; }
      const previous = this.previousVideo;
      this.previousVideo = { key: source.key, generation: source.generation, pairId, video };
      if (previous?.key !== source.key || previous.generation !== source.generation || previous.pairId !== pairId
        || previous.video.id !== video.id || previous.video.ssrc !== video.ssrc) return;
      const { bytesReceived, packetsReceived, packetsLost } = video;
      const old = previous.video;
      if (bytesReceived === undefined || packetsReceived === undefined || packetsLost === undefined
        || old.bytesReceived === undefined || old.packetsReceived === undefined || old.packetsLost === undefined) return;
      const elapsed = video.timestamp - old.timestamp;
      const received = packetsReceived - old.packetsReceived;
      const lost = Math.max(0, packetsLost - old.packetsLost);
      const receivedBitsPerSecond = Math.floor((bytesReceived - old.bytesReceived) * 8000 / elapsed);
      if (elapsed < 1_500 || elapsed > 5_000 || received < 1 || received > 100_000 || lost > 100_000
        || receivedBitsPerSecond < 1 || receivedBitsPerSecond > 100_000_000) return;
      this.send({ type: 'video-loss', sessionId: this.id, generation: source.generation, received, lost, receivedBitsPerSecond });
    } catch { this.previousVideo = undefined; }
    finally { this.samplingLoss = false; }
  }

  private setVideoHeight = (height: NativeCaptureVideoHeight): void => {
    if (this.role !== 'viewer' || this.lifetime.signal.aborted || this.remoteViewer?.getSnapshot()?.phase !== 'active'
      || height === this.videoHeight || height > this.maxVideoHeight || this.pendingVideoHeight !== undefined) return;
    if (!this.send({ type: 'video-resolution', sessionId: this.id, videoHeight: height })) return;
    this.pendingVideoHeight = height;
    this.videoHeightFailed = false;
    this.options.changed();
    this.videoHeightTimer = setTimeout(() => {
      this.pendingVideoHeight = undefined;
      this.videoHeightFailed = true;
      this.options.changed();
    }, VIDEO_RESOLUTION_TIMEOUT_MS);
  };

  private sendVideoHeight(): void {
    if (this.maxVideoHeight === 2160) {
      this.send({ type: 'video-resolution-state', sessionId: this.id, videoHeight: this.videoHeight, maxVideoHeight: 2160 });
    } else this.send({ type: 'video-resolution-state', sessionId: this.id, videoHeight: 1080, maxVideoHeight: 1080 });
  }

  private async applyVideoHeight(height: NativeCaptureVideoHeight): Promise<void> {
    if (this.applyingVideoHeight) return;
    if (height !== this.videoHeight && height <= this.maxVideoHeight && this.remoteHost?.getSnapshot()?.phase === 'active') {
      this.applyingVideoHeight = true;
      try {
        if (await this.share?.setPersonalVideoHeight?.(this.peer.id, height)) this.videoHeight = height;
      } catch { /* Report the previous setting and keep the session open. */ }
      finally { this.applyingVideoHeight = false; }
    }
    this.sendVideoHeight();
  }

  private get iceTransportPolicy(): RTCIceTransportPolicy {
    return this.attachment.relayOnly ? 'relay' : 'all';
  }

  private markTransportLoss = (): void => {
    const hostGrant = this.role === 'host' && this.remoteHost?.getSnapshot() !== undefined;
    if (this.lifetime.signal.aborted || this.networkPaused || this.desktopLocked || this.controlBlocked
      || (!this.requested && !this.controlled && !this.recovering && !hostGrant)) return;
    if (!this.recovering) {
      this.recovering = true;
      clearTimeout(this.deadline);
      this.deadline = setTimeout(this.controlRecoveryDeadline, CONTROL_RECOVERY_TIMEOUT_MS);
    }
    this.requested = false;
    this.mediaReady = false;
    this.presentedStream = undefined;
    if (this.controlRetryTimer !== undefined) return;
    this.controlRetryTimer = setTimeout(() => {
      this.controlRetryTimer = undefined;
      if (this.viewer) this.viewer.recoverControlLink();
      else this.share?.recoverControlLink?.(this.peer.id);
    }, CONTROL_RETRY_DELAY_MS);
    this.options.changed();
  };

  private retryControl = (): void => {
    const view = this.getPlayback();
    if (!view || !this.controlBlocked || this.lifetime.signal.aborted) return;
    this.controlBlocked = false;
    this.requested = true;
    if (this.mediaReady && view.control?.phase === 'ready' && view.stream === this.presentedStream && view.stream) {
      view.controller.request();
    } else this.markTransportLoss();
    this.options.changed();
  };

  private markControlActive(): void {
    if (this.networkPaused || this.desktopLocked) return;
    this.controlled = true;
    this.recovering = false;
    clearTimeout(this.deadline);
    clearTimeout(this.controlRetryTimer);
    this.controlRetryTimer = undefined;
  }

  private scheduleIceRefresh(delayMs?: number): void {
    clearTimeout(this.iceRefreshTimer);
    const expiry = turnCredentialsExpirySeconds(this.iceServers);
    if (this.lifetime.signal.aborted || expiry === undefined) return;
    const remaining = expiry * 1_000 - Date.now();
    const delay = delayMs ?? Math.max(1_000, remaining - Math.min(60_000, remaining / 2));
    this.iceRefreshTimer = setTimeout(() => {
      void this.refreshIceServers().catch(() => this.scheduleIceRefresh(5_000));
    }, delay);
  }

  private refreshIceServers(): Promise<RTCIceServer[]> {
    if (this.iceRefresh) return this.iceRefresh.result;
    let finish!: (servers?: RTCIceServer[]) => void;
    const result = new Promise<RTCIceServer[]>((resolve, reject) => {
      const timer = setTimeout(() => finish(), ICE_REFRESH_TIMEOUT_MS);
      finish = servers => {
        if (this.iceRefresh?.finish !== finish) return;
        this.iceRefresh = undefined;
        clearTimeout(timer);
        if (servers) resolve(servers);
        else reject(new Error('Personal TURN credentials could not be refreshed'));
      };
    });
    this.iceRefresh = { result, finish };
    if (this.lifetime.signal.aborted || !this.options.send({ type: 'ice-servers', sessionId: this.id })) finish();
    return result;
  }

  private startViewer(): void {
    const sessionId = this.id;
    const remote = this.remoteViewer = new RemoteControlViewer(this.markTransportLoss);
    this.viewer = new P2pViewerController({
      ...this.punch?.hooks,
      sendAnswer: (_to, sdp, generation) => this.sendDescription('answer', sdp, generation),
      sendIce: (_to, candidate, generation) => this.sendIce(candidate, generation),
      sendMediaReady: (_to, generation) => {
        this.mediaReady = true;
        this.send({ type: 'media-ready', sessionId, generation });
        queueMicrotask(update);
      },
      sendRetry: () => this.send({ type: 'retry', sessionId }),
      sendRouteRetry: (_to, iceRestartGeneration, route) => this.send({ type: 'retry', sessionId, iceRestartGeneration, route }),
      supportsHandover: () => !!this.attachment.routeHandover,
      supportsQualityHandover: () => !!this.attachment.qualityHandover,
      sendHandover: this.sendHandover,
      sendIceRestart: (_to, iceRestartGeneration) => this.send({ type: 'retry', sessionId, iceRestartGeneration }),
      sendBye: () => this.end('unavailable')
    }, this.iceServers, {
      iceTransportPolicy: this.iceTransportPolicy,
      attachRemoteControl: (channel, pc, getStream, options) => remote.attach(channel, pc, getStream, options),
      isRemoteControlEngaged: remote.isEngagedOn,
      onPeerRecovery: details => {
        const revision = ++this.peerRecoveryRevision;
        this.mediaReady = false;
        this.presentedStream = undefined;
        this.markTransportLoss();
        if (details?.hasDecodedVideo) queueMicrotask(() => {
          if (this.lifetime.signal.aborted || revision !== this.peerRecoveryRevision) return;
          this.mediaReady = true;
          update();
        });
      },
      onFallback: () => { if (!this.networkPaused && !this.desktopLocked) this.end('unavailable'); }
    });
    const update = () => {
      if (this.lifetime.signal.aborted) return;
      const view = this.getPlayback();
      if (view?.control?.phase === 'active') {
        if (!this.recovering || this.requested) this.markControlActive();
      } else if (this.requested || (this.controlled && !this.recovering && !this.controlBlocked)) {
        const reason = view?.control?.reason;
        if (reason === 'declined') {
          // Screen viewing is separately authorized. Keep it visible without
          // re-requesting Windows input unless the viewer explicitly retries.
          this.requested = false;
          this.controlBlocked = true;
          clearTimeout(this.controlRetryTimer);
          this.controlRetryTimer = undefined;
        } else if (reason === 'unavailable' || reason === 'busy' || reason === 'timeout') {
          this.markTransportLoss();
        } else if (reason === 'ended' || (this.controlled && !this.recovering && view?.control?.phase !== 'requesting')) {
          this.end('stopped');
          return;
        }
      }
      if (!this.networkPaused && !this.desktopLocked && !this.requested && !this.controlBlocked
        && this.mediaReady && view?.control?.phase === 'ready' && view.stream && view.stream === this.presentedStream) {
        this.requested = true;
        remote.request();
      }
      this.options.changed();
    };
    this.confirmPlayback = stream => {
      if (this.lifetime.signal.aborted || this.viewer?.getStream() !== stream || !remote.matchesStream(stream)
        || this.presentedStream === stream) return;
      this.presentedStream = stream;
      update();
    };
    this.unsubscribe.push(remote.subscribe(update), this.viewer.subscribe(update));
    remote.setSignalingAvailable(true);
    this.options.changed();
  }

  private async startHost(attachment: Extract<PersonalSession, { role: 'host' }>): Promise<void> {
    const { host, account, device } = this.options;
    if (host?.platform !== 'windows') { this.end('unavailable'); return; }
    const sessionId = this.id;
    this.unsubscribe.push(host.subscribe(event => {
      if (event.event === 'personal.desktop' && event.sessionId === sessionId && typeof event.locked === 'boolean') {
        this.setDesktopLocked(event.locked);
      }
    }));
    try {
      const profile = screenShareQualityPresets.motion;
      const stream = await capturePersonalWindowsScreen(host, {
        accountId: account.id, deviceId: device.id, sessionId, ticket: attachment.ticket
      }, { video: { frameRate: profile.frameRate } }, this.lifetime.signal);
      if (this.lifetime.signal.aborted) { stream.getTracks().forEach(track => track.stop()); return; }
      this.stream = stream;
      const track = stream.getVideoTracks()[0];
      track.contentHint = profile.contentHint;
      this.maxVideoHeight = getNativeCaptureVideoHeight(track) ?? 1080;
      let controlRelease: Promise<void> | undefined;
      let lastGrant: NativeControlGrant | undefined;
      const controlHost: ClientHost = {
        platform: host.platform,
        request: async <T>(method: ClientHostRequest['method'], params?: Record<string, unknown>, options?: HostRequestOptions): Promise<T> => {
          if (method === 'remoteControl.request') {
            const previousRelease = controlRelease;
            const result = (async () => {
              await previousRelease;
              if (this.lifetime.signal.aborted) throw new DOMException('Personal session ended', 'AbortError');
              return host.request<{ allowed?: boolean }>('personal.request', { ...params, personalSessionId: sessionId },
                { ...options, signal: this.lifetime.signal });
            })();
            const grant: NativeControlGrant = { nativeId: params?.sessionId, result };
            lastGrant = grant;
            const authorization = await result;
            grant.allowed = authorization?.allowed;
            return authorization as T;
          }
          if (method !== 'remoteControl.stop' || !this.recovering || this.lifetime.signal.aborted) {
            return host.request<T>(method, params, options);
          }
          const grant = lastGrant?.nativeId === params?.sessionId ? lastGrant : undefined;
          const release = () => host.request<{ ok?: boolean }>('personal.releaseControl', { ...params, personalSessionId: sessionId }, options);
          const released = !grant || grant.allowed === true ? release() : (async () => {
            const authorization = await grant.result.catch(() => undefined);
            if (authorization?.allowed === false || this.lifetime.signal.aborted) return { ok: true };
            return release();
          })();
          controlRelease = released.then(result => {
            if (!result.ok) throw new Error('The previous control grant could not be released');
          });
          void controlRelease.catch(() => this.end('unavailable'));
          return await released as T;
        },
        subscribe: listener => host.subscribe(listener)
      };
      const remote = this.remoteHost = new RemoteControlHost(
        () => controlHost, identity => identity === this.peer.id ? this.peer.label : undefined, true, this.markTransportLoss
      );
      this.unsubscribe.push(remote.subscribe(() => {
        if (remote.getSnapshot()?.phase === 'active') {
          this.markControlActive();
        } else if (this.controlled && !this.recovering && !remote.getSnapshot()) this.end('stopped');
      }));
      this.screenEnded = () => this.end('stopped');
      track.addEventListener('ended', this.screenEnded, { once: true });
      remote.setSignalingAvailable(!this.networkPaused && !this.desktopLocked);
      this.share = createP2pShareController({
        slug: sessionId,
        // The viewer's relay-only policy guarantees a TURN hop. The host can use
        // its direct leg to the relay, which also works with the native RTP sender.
        fetchIceServers: async () => iceCredentialsExpireSoon(this.iceServers) ? this.refreshIceServers() : this.iceServers,
        signaling: {
          ...this.punch?.hooks,
          supportsRouteRetry: () => !attachment.relayOnly,
          supportsHandover: () => !!attachment.routeHandover,
          supportsQualityHandover: () => !!attachment.qualityHandover,
          supportsIceRestart: () => true,
          sendOffer: (_to, sdp, generation) => this.sendDescription('offer', sdp, generation),
          sendIce: (_to, candidate, generation) => this.sendIce(candidate, generation),
          sendBye: () => this.end('stopped')
        },
        attachRemoteControl: (...args) => remote.attach(...args),
        attachNativeRemoteControl: (...args) => remote.attachTransport(...args),
        isRemoteControlEngaged: remote.isEngagedOn,
        allowRelayedControl: true,
        onPeerRecovery: this.markTransportLoss,
        onViewerFallback: () => { if (!this.networkPaused && !this.desktopLocked) this.end('unavailable'); }
      });
      await this.share.setExternalRawVideoDemand?.(false);
      if (this.lifetime.signal.aborted) return;
      await this.share.start(stream, {
        codec: 'auto', encodingEngine: 'native-auto', nativeCapture: true,
        frameRate: profile.frameRate, maxBitrate: readScreenBitrate(), maxVideoHeight: this.videoHeight,
        degradationPreference: profile.degradationPreference
      }, [{ identity: this.peer.id, nickname: this.peer.label }]);
      this.sendVideoHeight();
    } catch { this.end('unavailable'); }
  }
}
