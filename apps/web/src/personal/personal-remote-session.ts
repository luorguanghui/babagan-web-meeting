import type { ClientHostRequest, NativeCaptureVideoHeight, PersonalAccount, PersonalClientMessage, PersonalDevice, PersonalServerMessage, PersonalSession, PersonalSignal, P2pHandover } from '@meeting/contracts';
import { PersonalDiagnosticEventSchema, PersonalPunchDiagnosticSchema, personalEncoderErrorReason, type PersonalDiagnostics } from '@meeting/contracts';
import { Value } from '@sinclair/typebox/value';

import type { ClientHost, HostRequestOptions } from '../client/host-bridge.js';
import { iceCredentialsExpireSoon, turnCredentialsExpirySeconds } from '../meeting/ice-credentials.js';
import { capturePersonalWindowsScreen, getNativeCaptureVideoHeight } from '../meeting/native-capture.js';
import type { NativeRtpVideoStats } from '../meeting/native-rtp-peer.js';
import { createP2pShareController, type P2pShareController } from '../meeting/p2p-share-controller.js';
import { P2pViewerController, type P2pViewerVideoStatsSource, type ViewerP2pState, type ViewerTurnSwitchState } from '../meeting/p2p-viewer-controller.js';
import { readRtpVideoEncoder } from '../meeting/native-screen-sdp.js';
import { singleVideoCodec } from '../meeting/screen-video-decoding.js';
import { readRecoveryRoute } from '../meeting/p2p-ice.js';
import { RemoteControlHost } from '../meeting/remote-control-host.js';
import { REMOTE_CONTROL_RETRY_DELAY_MS } from '../meeting/remote-control-protocol.js';
import { RemoteControlViewer, type RemoteControlViewerStatus } from '../meeting/remote-control-viewer.js';
import { readScreenBitrate } from '../meeting/screen-bitrate-preference.js';
import { screenShareQualityPresets } from '../meeting/screen-share.js';
import type { PunchCoordinator } from '../meeting/p2p-punch.js';
import { PersonalPunch } from './personal-punch.js';
import { PersonalRemoteLog } from './personal-remote-log.js';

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
  turnSwitchState?: ViewerTurnSwitchState;
  switchToTurn(): void;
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
  readonly log: PersonalRemoteLog;
  private lastLoggedControl?: string;
  private lastLoggedRoute?: string;
  private lastNativeVideoStats?: { generation: string; stats: NativeRtpVideoStats };
  private lastSecureCaptureLog?: { generation: string; backend: string; transfer?: string; at: number };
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
  private waitingForResumedControl = false;
  private iceServers: RTCIceServer[];
  private iceRefreshTimer?: ReturnType<typeof setTimeout>;
  private iceRefresh?: { result: Promise<RTCIceServer[]>; finish(servers?: RTCIceServer[]): void };
  private videoHeight: NativeCaptureVideoHeight = 1080;
  private maxVideoHeight: NativeCaptureVideoHeight = 1080;
  private pendingVideoHeight?: NativeCaptureVideoHeight;
  private videoHeightFailed = false;
  private videoHeightTimer?: ReturnType<typeof setTimeout>;
  private applyingVideoHeight = false;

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
    this.log = new PersonalRemoteLog(this.id, this.role, options.device.platform);
    this.log.record('session-start', { route: attachment.relayOnly ? 'turn' : 'auto' });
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
    else this.startViewer();
    this.scheduleIceRefresh();
  }

  diagnostics(final: boolean, includeIPv6Status = false, includeStartupErrors = false): PersonalDiagnostics {
    const events = this.log.getSnapshot().flatMap(({ at, event, generation, route, encoder, codec, reason, secureCapture, motionApply, motionRoundTrip }) => {
      const wireReason = event === 'native-encoder-error' && personalEncoderErrorReason(reason, includeStartupErrors);
      const entry = { at: Date.parse(at), event, generation, route, encoder, codec,
        ...(wireReason ? { reason: wireReason } : {}),
        ...(secureCapture ? { secureCapture } : {}), ...(motionApply ? { motionApply } : {}),
        ...(motionRoundTrip ? { motionRoundTrip } : {}) };
      return Value.Check(PersonalDiagnosticEventSchema, entry) ? [entry] : [];
    }).slice(-24);
    const punch = (this.punch?.coordinator.history() ?? []).flatMap(({ at, id, stage, generation, detail, ipv6Status }) => {
      const entry = { at, punchId: id, stage, generation,
        ...(includeIPv6Status && stage === 'sampling' && ipv6Status && { ipv6Status }),
        ...(stage === 'direct' && (detail === 'IPv4' || detail === 'IPv6') && { family: detail === 'IPv4' ? 4 : 6 }) };
      const fields = stage === 'round' && /^([a-z-]+) IPv([46]) #([1-3])(?: · STUN local ([1-8])\/([1-8]), peer ([1-8])\/([1-8]))?$/.exec(detail ?? '');
      const withDetails = fields ? { ...entry, mode: fields[1], family: Number(fields[2]), round: Number(fields[3]),
        ...(fields[4] && { localSamples: Number(fields[4]), localPorts: Number(fields[5]), peerSamples: Number(fields[6]), peerPorts: Number(fields[7]) }) }
        : stage === 'fallback' ? { ...entry, reason: detail === 'media-preflight-timeout' ? 'preflight-timeout' : detail } : entry;
      if (Value.Check(PersonalPunchDiagnosticSchema, withDetails)) return [withDetails];
      return Value.Check(PersonalPunchDiagnosticSchema, entry) ? [entry] : [];
    }).slice(-24);
    return { type: 'diagnostics', sessionId: this.id, final, events, punch };
  }

  getRtpLossWindows() { return this.share?.getRtpLossWindows?.() ?? []; }

  private recordNativeVideoStats(generation: string, stats: NativeRtpVideoStats): void {
    const previous = this.lastNativeVideoStats?.generation === generation ? this.lastNativeVideoStats.stats : undefined;
    this.lastNativeVideoStats = { generation, stats };
    const secure = stats.secureCapture;
    const wasSecure = previous?.secureCapture;
    // Older host packages report a cumulative count without a desktop flag.
    if (!secure || !(secure.active ?? (secure.uploadedFrames > (wasSecure?.uploadedFrames ?? 0)))) {
      this.lastSecureCaptureLog = undefined;
      return;
    }
    const backend = secure.backend === 'dxgi-cached' ? 'dxgi' : secure.backend;
    const last = this.lastSecureCaptureLog;
    if (last?.generation === generation && last.backend === backend && last.transfer === secure.transfer
        && stats.at - last.at < 5_000) return;
    this.lastSecureCaptureLog = { generation, backend, transfer: secure.transfer, at: stats.at };
    const elapsed = previous ? stats.at - previous.at : 0;
    const rate = (current?: number, before?: number) => {
      if (elapsed <= 0 || current === undefined || before === undefined || current < before) return;
      const fps = 1000 * (current - before) / elapsed;
      if (fps <= 240) return Math.round(fps * 10) / 10;
    };
    const { backend: source, transfer, width, height, grabMs, captureToRtpP95Ms } = secure;
    this.log.record('secure-capture', { generation, secureCapture: {
      backend: source, transfer, width, height, grabMs, captureToRtpP95Ms,
      pipeFps: rate(secure.readFrames, wasSecure?.readFrames),
      uploadFps: rate(secure.uploadedFrames, wasSecure?.uploadedFrames),
      encodedFps: rate(stats.encodedFrames, previous?.encodedFrames)
    } });
  }

  get resumable(): boolean { return this.attachment.resumable === true; }
  get pausedNetwork(): boolean { return this.networkPaused; }
  get lockedDesktop(): boolean { return this.desktopLocked; }

  pauseNetwork(): void {
    if (this.networkPaused || this.lifetime.signal.aborted) return;
    this.networkPaused = true;
    this.log.record('signaling-paused');
    this.pauseControl(true);
    this.punch?.coordinator.pauseSignaling();
  }

  resumeNetwork(): void {
    if (!this.networkPaused || this.lifetime.signal.aborted) return;
    this.networkPaused = false;
    this.log.record('signaling-resumed');
    if (this.role === 'host' && this.resumable) {
      this.options.send({ type: 'desktop-lock', sessionId: this.id, locked: this.desktopLocked });
    }
    if (!this.desktopLocked) this.resumeControl(true);
    else this.options.changed();
  }

  private pauseControl(preservePlayback = false): void {
    this.recovering = true;
    this.requested = false;
    if (!preservePlayback) {
      this.mediaReady = false;
      this.presentedStream = undefined;
    }
    clearTimeout(this.deadline);
    this.clearControlRetry();
    this.remoteViewer?.setSignalingAvailable(false);
    this.remoteHost?.setSignalingAvailable(false);
    this.options.changed();
  }

  private resumeControl(preservePlayback = false): void {
    const stream = this.viewer?.getStream();
    const route = this.viewer?.getState();
    const canReuse = preservePlayback && this.mediaReady && stream && stream === this.presentedStream
      && this.remoteViewer?.matchesStream(stream) && (route === 'p2p' || route === 'turn');
    clearTimeout(this.deadline);
    this.deadline = setTimeout(this.controlRecoveryDeadline, CONTROL_RECOVERY_TIMEOUT_MS);
    if (this.role === 'viewer' && !canReuse) this.requestReplacement();
    this.remoteHost?.setSignalingAvailable(true);
    this.remoteViewer?.setSignalingAvailable(true);
    if (canReuse && !this.requested && this.controlRetryTimer === undefined) {
      this.waitingForResumedControl = true;
      this.controlRetryTimer = setTimeout(this.checkResumedControl, REMOTE_CONTROL_RETRY_DELAY_MS);
    }
    this.options.changed();
  }

  private checkResumedControl = (): void => {
    this.controlRetryTimer = undefined;
    if (!this.recovering || this.controlBlocked || this.networkPaused || this.desktopLocked
      || this.requested || this.requestControlOnPlayback()) return;
    const stream = this.viewer?.getStream();
    // The host can re-advertise input after signaling has resumed at the viewer.
    if (stream && stream === this.presentedStream && this.viewer?.hasRecentVideo()
      && this.remoteViewer?.hasOpenChannelFor(stream)) {
      this.controlRetryTimer = setTimeout(this.checkResumedControl, REMOTE_CONTROL_RETRY_DELAY_MS);
      return;
    }
    this.requestReplacement();
  };

  private requestReplacement(): void {
    this.clearControlRetry();
    this.mediaReady = false;
    this.presentedStream = undefined;
    this.viewer?.setIceTransportPolicy(this.iceTransportPolicy);
    this.send({ type: 'retry', sessionId: this.id });
  }

  private setDesktopLocked(locked: boolean): void {
    if (this.desktopLocked === locked || this.lifetime.signal.aborted) return;
    this.desktopLocked = locked;
    this.log.record(locked ? 'desktop-locked' : 'desktop-unlocked');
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
      turnSwitchState: this.viewer.getTurnSwitchState(), switchToTurn: this.switchToTurn,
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
        case 'offer':
          this.logDescription(message, 'received');
          this.punch?.offer(message);
          await this.viewer?.acceptOffer(from, message.sdp, message.generation);
          break;
        case 'answer':
          this.logDescription(message, 'received');
          if (this.punch?.answer(message) !== false) await this.share?.handleAnswer(from, message.sdp, message.generation);
          break;
        case 'ice': {
          const deliver = async (candidate: string | null) => {
            if (this.lifetime.signal.aborted) return;
            if (this.viewer) await this.viewer.handleIce(from, candidate, message.generation);
            else await this.share?.handleIce(from, candidate, message.generation);
          };
          if (!this.punch?.deferIce(message, () => { void deliver(null).catch(() => this.end('unavailable', 'ice-delivery-failed')); })) {
            await deliver(message.candidate);
          }
          break;
        }
        case 'punch':
          this.punch?.receive(message);
          break;
        case 'media-ready':
          this.log.record('media-ready', { direction: 'received', generation: message.generation });
          this.share?.handleMediaReady(from, message.generation);
          break;
        case 'route-handover':
          this.logHandover(message, 'received');
          this.share?.handleHandover?.(from, message);
          break;
        case 'retry': {
          const route = 'route' in message ? message.route : undefined;
          this.log.record('peer-retry', { direction: 'received', route, generation: message.iceRestartGeneration });
          this.share?.handleRetry(from, message.iceRestartGeneration, route);
          break;
        }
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
    } catch { this.end('unavailable', 'signal-processing-failed'); }
  }

  close(): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    clearTimeout(this.deadline);
    this.clearControlRetry();
    clearTimeout(this.iceRefreshTimer);
    clearTimeout(this.videoHeightTimer);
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
    const direction = sent ? 'sent' : 'send-failed';
    if (message.type === 'offer' || message.type === 'answer') this.logDescription(message, direction);
    else if (message.type === 'retry') {
      this.log.record('peer-retry', { direction, route: 'route' in message ? message.route : undefined,
        generation: message.iceRestartGeneration });
    } else if (message.type === 'media-ready') this.log.record('media-ready', { direction, generation: message.generation });
    return sent;
  };

  private logDescription(message: PersonalDescription, direction: 'sent' | 'received' | 'send-failed'): void {
    this.log.record(message.type, { direction, route: readRecoveryRoute(message.sdp),
      encoder: readRtpVideoEncoder(message.sdp), codec: singleVideoCodec(message.sdp, message.type === 'offer'),
      generation: message.generation });
  }

  private logHandover(handover: P2pHandover, direction: 'sent' | 'received' | 'send-failed'): void {
    this.log.record(handover.action === 'prepare' ? 'handover-prepare' : 'handover-select', {
      direction, generation: handover.generation,
      route: handover.action === 'prepare' ? handover.route : undefined
    });
  }

  private logControl(status?: { phase: string; reason?: string }): void {
    const phase = status?.phase ?? 'detached';
    const key = phase + ':' + (status?.reason ?? '');
    if (key === this.lastLoggedControl) return;
    this.lastLoggedControl = key;
    this.log.record('control-state', { phase, reason: status?.reason });
  }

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

  private sendHandover = (_peer: string, handover: P2pHandover): boolean => {
    if (this.lifetime.signal.aborted || this.networkPaused || !this.attachment.routeHandover
      || (handover.action === 'prepare' && (handover.qualityProbe || handover.nativeOnly || handover.route === 'ipv6-direct')
        && !this.attachment.qualityHandover)) return false;
    const sent = this.options.send({ type: 'route-handover', sessionId: this.id, ...handover });
    this.logHandover(handover, sent ? 'sent' : 'send-failed');
    return sent;
  };

  private end(reason: 'stopped' | 'unavailable', detail: string): void {
    if (this.lifetime.signal.aborted) return;
    this.log.record('session-ending', { reason, detail });
    this.options.ended(reason);
  }

  private connectionDeadline = (): void => {
    // Honor the shared probe's bounded rounds while the original personal
    // session is still negotiating. Control recovery keeps its own deadline.
    if (this.punch?.probing()) this.deadline = setTimeout(this.connectionDeadline, REMOTE_CONTROL_RETRY_DELAY_MS);
    else this.end('unavailable', 'initial-connection-timeout');
  };

  private controlRecoveryDeadline = (waitedForIpv4 = false): void => {
    if (this.punch?.ipv4RecoveryUntil() !== undefined) {
      this.deadline = setTimeout(() => this.controlRecoveryDeadline(true), REMOTE_CONTROL_RETRY_DELAY_MS);
    } else if (waitedForIpv4) {
      // The viewer may now be opening the fallback peer and requesting a fresh grant.
      this.deadline = setTimeout(this.finishControlRecovery, CONTROL_RECOVERY_TIMEOUT_MS);
    } else this.finishControlRecovery();
  };

  private finishControlRecovery = (): void => {
    const senderRoute = this.share?.getViewerStates().get(this.peer.id);
    const playing = this.viewer ? this.viewer.hasRecentVideo() : senderRoute === 'p2p' || senderRoute === 'turn';
    if (!this.controlled || !playing) {
      this.end('unavailable', 'control-recovery-timeout');
      return;
    }
    this.log.record('view-only', { reason: 'control-recovery-timeout' });
    this.clearControlRetry();
    if (this.viewer) {
      this.requested = false;
      this.recovering = false;
      this.controlBlocked = true;
      this.remoteViewer?.cancelPendingRequest();
    }
    this.options.changed();
  };

  private getVideoStatsSource = () => this.viewer?.getVideoStatsSource();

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
    return this.attachment.relayOnly || this.viewer?.getTurnSwitchState() === 'pinned' ? 'relay' : 'all';
  }

  private switchToTurn = (): void => {
    if (!this.networkPaused && !this.desktopLocked) this.viewer?.requestTurnSwitch();
  };

  private clearControlRetry(): void {
    clearTimeout(this.controlRetryTimer);
    this.controlRetryTimer = undefined;
    this.waitingForResumedControl = false;
  }

  private markTransportLoss = (reason = 'control-channel-unavailable'): void => {
    const hostGrant = this.role === 'host' && this.remoteHost?.getSnapshot() !== undefined;
    if (this.lifetime.signal.aborted || this.networkPaused || this.desktopLocked || this.controlBlocked
      || (!this.requested && !this.controlled && !this.recovering && !hostGrant)) return;
    if (!this.recovering) {
      this.recovering = true;
      clearTimeout(this.deadline);
      this.deadline = setTimeout(this.controlRecoveryDeadline, CONTROL_RECOVERY_TIMEOUT_MS);
    }
    this.requested = false;
    this.log.record('control-interrupted', { reason });
    // The viewer can renew authorization on this peer when its channel still works.
    if (this.role === 'host' && (reason === 'input-unavailable' || reason === 'request-cancelled')) {
      this.options.changed();
      return;
    }
    if (this.controlRetryTimer !== undefined) return;
    this.controlRetryTimer = setTimeout(() => {
      this.controlRetryTimer = undefined;
      if (this.viewer && this.requestControlOnPlayback()) return;
      this.log.record('control-retry', { detail: 'rebuild-peer' });
      if (this.viewer) this.viewer.recoverControlLink();
      else this.share?.recoverControlLink?.(this.peer.id);
    }, REMOTE_CONTROL_RETRY_DELAY_MS);
    this.options.changed();
  };

  private requestControlOnPlayback(view = this.getPlayback()): boolean {
    if (this.networkPaused || this.desktopLocked || this.requested || this.controlBlocked
      || !this.mediaReady || view?.control?.phase !== 'ready' || !view.stream || view.stream !== this.presentedStream
      || !view.controller.matchesStream(view.stream)) return false;
    this.clearControlRetry();
    this.requested = true;
    this.log.record('control-requested', { generation: view.getVideoStatsSource()?.generation });
    view.controller.request();
    return true;
  }

  private retryControl = (): void => {
    const view = this.getPlayback();
    if (!view || !this.controlBlocked || this.lifetime.signal.aborted) return;
    this.controlBlocked = false;
    if (!this.requestControlOnPlayback(view)) {
      this.requested = true;
      this.markTransportLoss();
    }
    this.options.changed();
  };

  private markControlActive(): void {
    if (this.networkPaused || this.desktopLocked) return;
    this.controlled = true;
    this.recovering = false;
    clearTimeout(this.deadline);
    this.clearControlRetry();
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
    const remote = this.remoteViewer = new RemoteControlViewer({
      onTransportLost: () => this.markTransportLoss(),
      onFirstInput: stage => this.log.record(`control-input-${stage}`, { generation: this.getVideoStatsSource()?.generation }),
      onMotionRoundTrip: motionRoundTrip => this.log.record('motion-round-trip', {
        generation: this.getVideoStatsSource()?.generation, motionRoundTrip
      }),
      preserveSessionOnTransportLoss: true
    });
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
      sendBye: () => this.end('unavailable', 'video-recovery-exhausted')
    }, this.iceServers, {
      iceTransportPolicy: this.iceTransportPolicy,
      allowProjectMedia: false,
      allowRelayedControlPlayout: true,
      attachRemoteControl: (channel, pc, getStream, options) => remote.attach(channel, pc, getStream, options),
      isRemoteControlEngaged: remote.isEngagedOn,
      isRemoteControlActive: remote.isActiveOn,
      onMediaRecovery: (reason, generation) => this.log.record('media-recovery', { reason, generation }),
      onPeerRecovery: details => {
        const revision = ++this.peerRecoveryRevision;
        this.mediaReady = false;
        this.presentedStream = undefined;
        this.markTransportLoss('peer-replaced');
        if (details?.hasDecodedVideo) queueMicrotask(() => {
          if (this.lifetime.signal.aborted || revision !== this.peerRecoveryRevision) return;
          this.mediaReady = true;
          update();
        });
      },
      onFallback: () => { if (!this.networkPaused && !this.desktopLocked) this.end('unavailable', 'video-recovery-exhausted'); }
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
          this.clearControlRetry();
        } else if (reason === 'unavailable' || reason === 'busy' || reason === 'timeout') {
          this.markTransportLoss(reason);
        } else if (reason === 'ended' || (this.controlled && !this.recovering && view?.control?.phase !== 'requesting')) {
          this.end('stopped', 'control-stopped');
          return;
        }
      }
      if (this.waitingForResumedControl || this.controlRetryTimer === undefined || view?.control?.reason === undefined) {
        this.requestControlOnPlayback(view);
      }
      this.options.changed();
    };
    this.confirmPlayback = stream => {
      if (this.lifetime.signal.aborted || this.viewer?.getStream() !== stream || this.presentedStream === stream) return;
      this.presentedStream = stream;
      const source = this.viewer.getVideoStatsSource();
      this.log.record('playback-confirmed', { generation: source?.generation, encoder: source?.rtpVideoEncoder });
      update();
    };
    let controlActive = false;
    this.unsubscribe.push(remote.subscribe(() => {
      const status = remote.getSnapshot();
      const active = status?.phase === 'active';
      // Input confirmations also publish snapshots. Only a grant change should reset playout.
      if (active !== controlActive) {
        controlActive = active;
        this.viewer?.controlPlayoutChanged();
      }
      this.logControl(status);
      update();
    }),
      this.viewer.subscribe(state => {
        if (state === 'p2p' || state === 'turn') {
          const source = this.viewer?.getVideoStatsSource();
          const key = [state, source?.generation, source?.rtpVideoEncoder].join(':');
          if (key !== this.lastLoggedRoute) {
            this.lastLoggedRoute = key;
            this.log.record('media-route', { route: state, generation: source?.generation, encoder: source?.rtpVideoEncoder });
          }
        }
        update();
      }));
    remote.setSignalingAvailable(true);
    this.options.changed();
  }

  private async startHost(attachment: Extract<PersonalSession, { role: 'host' }>): Promise<void> {
    const { host, account, device } = this.options;
    if (host?.platform !== 'windows') { this.end('unavailable', 'windows-capture-unavailable'); return; }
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
      this.log.record('capture-ready');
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
          void controlRelease.catch(() => this.end('unavailable', 'previous-control-release-failed'));
          return await released as T;
        },
        subscribe: listener => host.subscribe(listener)
      };
      const remote = this.remoteHost = new RemoteControlHost(
        () => controlHost, identity => identity === this.peer.id ? this.peer.label : undefined, true, this.markTransportLoss,
        motionApply => this.log.record('motion-apply', { motionApply })
      );
      this.unsubscribe.push(remote.subscribe(() => {
        const status = remote.getSnapshot();
        this.logControl(status);
        if (status?.phase === 'active') {
          this.markControlActive();
        } else if (this.controlled && !this.recovering && !status) this.end('stopped', 'control-stopped');
      }));
      this.screenEnded = () => this.end('stopped', 'capture-ended');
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
          sendBye: () => this.end('stopped', 'sender-stopped')
        },
        attachRemoteControl: (...args) => {
          const detach = remote.attach(...args);
          this.clearControlRetry();
          return detach;
        },
        attachNativeRemoteControl: (...args) => {
          const detach = remote.attachTransport(...args);
          this.clearControlRetry();
          return detach;
        },
        isRemoteControlEngaged: remote.isEngagedOn,
        allowRelayedControl: true,
        onNativeEncoding: ({ event, ...details }) => this.log.record(event, details),
        onNativeVideoStats: (generation, stats) => this.recordNativeVideoStats(generation, stats),
        onMediaRecovery: (reason, generation) => this.log.record('media-recovery', { reason, generation }),
        onPeerRecovery: () => this.markTransportLoss('peer-replaced'),
        onViewerFallback: () => { if (!this.networkPaused && !this.desktopLocked) this.end('unavailable', 'video-recovery-exhausted'); }
      });
      await this.share.setExternalRawVideoDemand?.(false);
      if (this.lifetime.signal.aborted) return;
      await this.share.start(stream, {
        codec: 'auto', encodingEngine: 'native-auto', nativeCapture: true,
        frameRate: profile.frameRate, maxBitrate: readScreenBitrate(), maxVideoHeight: this.videoHeight,
        degradationPreference: profile.degradationPreference
      }, [{ identity: this.peer.id, nickname: this.peer.label }]);
      this.sendVideoHeight();
    } catch { this.end('unavailable', 'capture-or-sender-start-failed'); }
  }
}
