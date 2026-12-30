import {
  NATIVE_VIDEO_CODECS,
  type NativeCaptureVideoHeight,
  type NativeEncoderErrorReason,
  type NativeVideoCodec,
  P2P_ICE_DISCONNECT_TIMEOUT_MS,
  P2P_ICE_NEGOTIATION_MAX_MS,
  P2P_ICE_NEGOTIATION_PROGRESS_TIMEOUT_MS,
  P2P_ICE_NEGOTIATION_TIMEOUT_MS,
  P2P_TOTAL_UPLINK_BUDGET_BPS,
  type P2pHandover,
  type P2pHandoverRoute,
  type P2pRecoveryRoute,
  type P2pTurnProvider,
  type RtpLossWindow,
  type ScreenShareActualVideo,
  type ScreenShareCodec
} from '@meeting/contracts';
import { Type } from '@sinclair/typebox';

import { apiRequest } from '../api/client.js';
import { applyBrowserVideoCodecPreference, setScreenVideoEncoding, type NativeAutoCodecSelection } from './browser-video-encoding.js';
import { advertiseHevcDataChannel, advertiseNativeRtpRetry, advertiseRtpVideoEncoder, hasActiveMedia, readHevcLevel,
  supportsHevcDataChannel, withNativeScreenBitrateHints } from './native-screen-sdp.js';
import { computeResolutionScale } from './screen-resolution.js';
export { computeResolutionScale } from './screen-resolution.js';
import {
  advertiseRouteHandover,
  allowsDirectRouteTrickle,
  belongsToIceGather,
  deserializeIceCandidate,
  directIceServers,
  directRouteFamily,
  directRouteSdp,
  markHandoverOffer,
  markRecoveryRoute,
  iceConfigurationExpiresSoon,
  iceRestartGeneration,
  iceUsernameFragments,
  markIceRestartSdp,
  normalizeP2pIceServerConfiguration,
  serializeIceCandidate,
  stripHandoverIceCandidates,
  withDefaultIceMediaLine,
  type P2pIceServerConfiguration
} from './p2p-ice.js';
import {
  inspectP2pMediaHealth,
  inspectSenderVideoStats,
  type SenderVideoStats
} from './p2p-media-health.js';
import type { Peer } from './p2p-signaling.js';
import { browserPunchPath, type PunchHooks } from './p2p-punch.js';
import { advertiseRemoteControl, advertiseRemoteMotion, createRemoteMotionChannel, hasRemoteControl, hasRemoteMotion,
  REMOTE_CONTROL_CHANNEL, REMOTE_CONTROL_CHANNEL_OPTIONS } from './remote-control-protocol.js';
import { hevcFirstVideoCodecs, normalizeScreenEncodingEngine, type ScreenEncodingEngine } from './screen-share.js';
import { getNativeNvencSource, getNativeRtpSource } from './native-capture.js';
import { NativeRtpPeer, type NativeRtpSource, type NativeRtpState, type NativeRtpVideoStats } from './native-rtp-peer.js';
import type { RemoteControlTransport } from './remote-control-host.js';
import { ProjectAudioCapture } from './software-media/audio.js';
import { readActualScreenVideo, readScreenSenderEncoding, viewerLinkKey, type ScreenQualitySource } from './screen-share-quality.js';
import { summarizeWebRtcStats } from './webrtc-stats.js';
import { iceElapsedMs, incrementIceCounter, type ScreenIceAttemptReason,
  type ScreenIcePolicyReason, type ScreenIceRetryReason } from './screen-ice-diagnostics.js';

export type ViewerSessionState = 'negotiating' | 'p2p' | 'turn' | 'livekit-fallback' | 'closed';

/** Lower bound used only when the selected aggregate budget can afford it. */
export const P2P_VIEWER_BITRATE_FLOOR = 1_000_000;


/** Allow an in-place write to settle before one bounded encoder re-drive. */
const P2P_RESOLUTION_RECOVERY_SAMPLES = 5;
const P2P_RESOLUTION_RECOVERY_RETRY_MS = 30_000;
const PERSONAL_NATIVE_START_ATTEMPTS = 3;

/**
 * Per-viewer encoding settings applied to each P2P `RTCPeerConnection`.
 * Mirrors `ScreenSharePublishOptions` so both the SFU fallback and the direct
 * path encode the share the same way (codec, frame rate, degradation).
 */
export interface P2pShareOptions {
  nativeCapture?: boolean;
  encodingPreference?: 'hardware' | 'compatible';
  encodingEngine?: ScreenEncodingEngine;
  maxBitrate: number;
  /** The authorized personal capture may negotiate a different per-viewer height. */
  maxVideoHeight?: NativeCaptureVideoHeight;
  frameRate: number;
  degradationPreference: RTCDegradationPreference;
  codec: ScreenShareCodec;
}

/**
 * Sharer-side P2P session controller for the screen share: one `RTCPeerConnection`
 * per viewer (star topology), with a per-viewer fallback state machine.
 * Negotiating/direct sessions may enter `livekit-fallback`; an established
 * failed TURN relay is automatically rebuilt with fresh ICE credentials.
 *
 * The controller never publishes media itself: a `livekit-fallback` state is
 * surfaced via `onViewerFallback` and the subscription, and the caller (Task 7)
 * decides whether to publish a LiveKit screen track for those viewers.
 */
export interface P2pShareController {
  start(stream: MediaStream, options: P2pShareOptions, viewers: Peer[], recoverNegotiating?: boolean): Promise<void>;
  handleAnswer(from: string, sdp: string, generation?: string): Promise<void>;
  handleIce(from: string, candidate: string | null, generation?: string): Promise<void>;
  handleMediaReady(from: string, generation?: string): void;
  handleViewerLeft(identity: string): void;
  handleHandover(from: string, message: P2pHandover): void;
  /** A viewer asked (via the retry button) for a fresh offer: rebuild their session. */
  handleRetry(from: string, restartGeneration?: string, route?: P2pRecoveryRoute): void;
  recoverControlLink?(identity: string): void;
  setPersonalVideoHeight?(identity: string, height: NativeCaptureVideoHeight): Promise<boolean>;
  /** Probe relayed viewers and re-offer only where media has not started. */
  retryAll(viewers: Peer[]): Promise<void>;
  stop(): Promise<void>;   // 关闭全部 PC，广播 bye
  setExternalRawVideoDemand?(required: boolean): Promise<void>;
  getViewerStates(): ReadonlyMap<string, ViewerSessionState>;
  getViewerTurnProviders?(): ReadonlyMap<string, P2pTurnProvider>;
  getEncodingDiagnostics?(sampled?: readonly ScreenQualitySource[]): ReadonlyMap<string, P2pEncodingDiagnostics>;

  refreshIceServers?(configuration: P2pIceServerConfiguration): void;
  getStatsReports(): Promise<RTCStatsReport[]>;
  getQualitySources?(): Promise<ScreenQualitySource[]>;
  getRtpLossWindows?(): readonly RtpLossWindow[];
  subscribe(listener: (states: ReadonlyMap<string, ViewerSessionState>) => void): () => void;
}

export interface P2pEncodingDiagnostics {
  audioRedActive?: boolean;
  audioSocketDrops?: number;
  audioInboxDrops?: number;
  actualVideo?: ScreenShareActualVideo;
  profileTargetBitrateBps: number;
  transportBitrateCapBps: number;
  encoderTargetBitrateBps?: number;
  rtcEstimateBps?: number;
  selectedAddressFamily?: NativeRtpState['selectedAddressFamily'];
  scaleResolutionDownBy: number;
  provider?: P2pTurnProvider;
}

/**
 * Minimal signaling surface the controller needs. `P2pSignalingClient` satisfies
 * it structurally, so tests can inject a fake without a WebSocket.
 */
export interface P2pShareSignaling extends PunchHooks {
  sendDirectProbe?(to: string, generation: string): void;
  supportsIceRestart?(): boolean;
  supportsRouteRetry?(): boolean;
  supportsHandover?(): boolean;
  supportsQualityHandover?(): boolean;
  sendOffer(to: string, sdp: string, generation?: string, turnProvider?: P2pTurnProvider): void;
  sendIce(to: string, candidate: string | null, generation?: string): void;
  sendBye(to: string, reason?: string): void;
}

export interface NativeEncodingDiagnostic {
  event: 'native-encoder-error' | 'native-encoder-retry' | 'browser-encoder-fallback';
  generation: string;
  route?: P2pHandoverRoute;
  codec: NativeVideoCodec;
  reason?: NativeEncoderErrorReason;
}

export interface P2pShareControllerDependencies {
  onNativeEncoding?: (diagnostic: NativeEncodingDiagnostic) => void;
  onNativeVideoStats?: (generation: string, stats: NativeRtpVideoStats) => void;
  onMediaRecovery?: (reason: ScreenIceRetryReason, generation: string) => void;
  attachRemoteControl?: (identity: string, channel: RTCDataChannel, pc: RTCPeerConnection, track: MediaStreamTrack,
    motion?: RTCDataChannel) => () => void;
  attachNativeRemoteControl?: (identity: string, control: RemoteControlTransport, track: MediaStreamTrack) => () => void;
  isRemoteControlEngaged?: (peer: RTCPeerConnection) => boolean;
  allowRelayedControl?: boolean;
  slug: string;
  signaling: P2pShareSignaling;
  /** PC factory; defaults to `window.RTCPeerConnection` with the fetched ICE servers. */
  createPeerConnection?: (iceServers: RTCIceServer[]) => RTCPeerConnection;
  iceTransportPolicy?: RTCIceTransportPolicy;
  icePolicyReason?: ScreenIcePolicyReason;
  /** ICE credentials; defaults to `GET /api/v1/meetings/:slug/ice-servers`. */
  fetchIceServers?: () => Promise<RTCIceServer[] | P2pIceServerConfiguration>;
  /** Fired once per viewer that moves to `livekit-fallback` (the caller publishes the LiveKit screen track). */
  onViewerFallback?: (identity: string) => void;
  /** Called before an existing peer is closed to recover transport. */
  onPeerRecovery?: (identity: string) => void;
  /** Fired when every tracked viewer has left (`closed`); the caller may then stop the whole share. */
  onAllViewersClosed?: () => void;
  /** Injectable scheduler used by tests; production samples the selected ICE pair once per second. */
  scheduleTransportChecks?: (check: () => Promise<void>, intervalMs: number) => () => void;

  /** Monotonic clock (ms); defaults to `Date.now`. Injectable for deadline tests. */
  now?: () => number;
}

export const IceServersResponseSchema = Type.Object({
  iceServers: Type.Array(Type.Object({
    urls: Type.Array(Type.String()),
    username: Type.Optional(Type.String()),
    credential: Type.Optional(Type.String())
  })),
  availableTurnProviders: Type.Optional(Type.Array(Type.Literal('coturn'))),
  turnProvider: Type.Optional(Type.Literal('coturn')),
  turnCredentialsExpiresAt: Type.Optional(Type.Integer())
});

const ICE_RESTART_MAX_QUEUED_CANDIDATES = 120;

interface IceRestartAttempt {
  previousGeneration: string;
  timer?: ReturnType<typeof setTimeout>;
  answering?: boolean;
}

interface NativeRtpSession {
  startup?: { deadline: number; attempt: number };
  handover?: HandoverPrepare;
  nativeOnly?: true;
  controlAccepted?: boolean;
  route?: P2pHandoverRoute;
  identity: string;
  generation: string;
  track: MediaStreamTrack;
  source: NativeRtpSource;
  configuration: P2pIceServerConfiguration;
  peer: NativeRtpPeer;
  codec: NativeVideoCodec;
  hevcLevel?: number;
  canUseHevcDataChannel: boolean;
  hevcDataChannel: boolean;
  remainingCodecs: readonly NativeVideoCodec[];
  startedAt: number;
  maxBitrate: number;
  state: Exclude<ViewerSessionState, 'livekit-fallback'>;
  connected?: NativeRtpState;
  connectedSince?: number;
  ready: boolean;
  retried: boolean;
  replacing?: boolean;
  offerSent: boolean;
  answerSent: boolean;
  localCandidates: Array<string | null>;
  remoteCandidates: Array<RTCIceCandidateInit | null>;
  timeout?: ReturnType<typeof setTimeout>;
  disconnectTimer?: ReturnType<typeof setTimeout>;
  detachControl?: () => void;
}

interface ViewerSession {
  handover?: HandoverPrepare;
  nativeOnly?: true;
  route?: P2pHandoverRoute;
  iceRestartAttempt?: IceRestartAttempt;
  iceRestartAttempted?: boolean;
  localIceEnded?: boolean;
  restartLocalIceFragments?: Set<string>;
  ignoreLateIceCandidates?: boolean;
  identity: string;
  generation: string;
  pc: RTCPeerConnection;
  startedAt: number;
  attemptReason: ScreenIceAttemptReason;
  lastIceRetry?: { reason: ScreenIceRetryReason; at: number };
  localCandidateErrors: number;
  iceServerUnreachableErrors?: number;
  remoteCandidateErrors: number;
  turnProvider: P2pTurnProvider;
  videoSender?: RTCRtpSender;
  videoTransceiver?: RTCRtpTransceiver;
  openBrowserVideo?: () => Promise<MediaStreamTrack>;
  codecSelection?: NativeAutoCodecSelection;
  options: P2pShareOptions;
  state: ViewerSessionState;
  queuedCandidates?: Array<RTCIceCandidateInit | undefined>;
  queuedLocalCandidates: Array<string | null>;
  pendingOffer: boolean;
  offerSent: boolean;
  pcClosed: boolean;
  remoteControl?: { channel: RTCDataChannel; track: MediaStreamTrack; motion?: RTCDataChannel; accepted?: boolean; detach?: () => void };
  transportConnected: boolean;
  mediaReadyReceived: boolean;
  mediaReadyConfirmed: boolean;
  senderParameterTail: Promise<void>;
  /** A rejected browser write must be retried after SDP or by the monitor. */
  senderParametersPending: boolean;
  transportSampleTail: Promise<void>;
  stopTransportMonitor?: () => void;
  negotiationTimer?: ReturnType<typeof setTimeout>;
  disconnectTimer?: ReturnType<typeof setTimeout>;
  recoveryPending?: boolean;
  recoveringTurn?: boolean;
  /** First-offer timestamp of this negotiation; caps progress extensions and the auto retry. */
  negotiationStartedAt: number;
  /** One bounded automatic re-drive with fresh ICE credentials before falling back. */
  autoRetried: boolean;
  resolutionProtected: boolean;
  directLowResolutionSamples: number;
  directHealthyResolutionSamples: number;
  directEncoderRecoveryAttempted: boolean;
  directEncoderRecoveryPending: boolean;
  directEncoderRecoveryRetryAt?: number;

}

type SenderSession = NativeRtpSession | ViewerSession;
type HandoverPrepare = Extract<P2pHandover, { action: 'prepare' }>;

class P2pShareControllerImpl implements P2pShareController {
  private readonly createPeerConnection: (iceServers: RTCIceServer[]) => RTCPeerConnection;
  private readonly fetchIceServers: () => Promise<RTCIceServer[] | P2pIceServerConfiguration>;
  private readonly scheduleTransportChecks: (check: () => Promise<void>, intervalMs: number) => () => void;
  private readonly nowMs: () => number;
  private readonly sessions = new Map<string, ViewerSession>();
  private readonly nativeSessions = new Map<string, NativeRtpSession>();
  private readonly handoverAlternates = new Map<string, SenderSession>();
  private readonly pendingHandovers = new Map<string, HandoverPrepare>();
  private nativeAudio?: ProjectAudioCapture;
  private nativeAudioFailed = false;
  private readonly listeners = new Set<(states: ReadonlyMap<string, ViewerSessionState>) => void>();
  private iceConfiguration?: P2pIceServerConfiguration;
  private iceRefreshTimer?: ReturnType<typeof setTimeout>;
  /** The captured share the sessions publish; kept for retry re-drives. */
  private activeStream?: MediaStream;
  // Other publishers can reuse this capture track. Only the hybrid publisher knows its external demand.
  private externalRawVideoDemand = true;
  /** The selected per-viewer P2P tier; the aggregate of all session caps stays under the uplink budget. */
  private activeOptions?: P2pShareOptions;
  private nextGeneration = 0;
  private readonly diagnosticKeys = new Map<string, string>();
  private readonly recoveryRoutes = new Map<string, P2pRecoveryRoute>();
  private nextRetryToken = 0;
  private readonly pendingRetryTokens = new Map<string, number>();
  private pendingRoster?: Set<string>;

  constructor(private readonly deps: P2pShareControllerDependencies) {
    this.createPeerConnection = deps.createPeerConnection
      ?? ((servers) => new RTCPeerConnection({ iceServers: servers, iceTransportPolicy: deps.iceTransportPolicy ?? 'all' }));
    this.fetchIceServers = deps.fetchIceServers ?? defaultFetchIceServers(deps.slug);
    this.scheduleTransportChecks = deps.scheduleTransportChecks ?? ((check, intervalMs) => {
      const timer = setInterval(() => { void check(); }, intervalMs);
      return () => clearInterval(timer);
    });
    this.nowMs = deps.now ?? Date.now;
  }

  async start(
    stream: MediaStream,
    options: P2pShareOptions,
    viewers: Peer[],
    recoverNegotiating = false
  ): Promise<void> {
    if (options.encodingEngine !== undefined) {
      options = { ...options, encodingEngine: normalizeScreenEncodingEngine(options.encodingEngine) };
    }
    this.activeStream = stream;
    this.activeOptions = options;
    const roster = this.pendingRoster = new Set(viewers.map(viewer => viewer.identity));
    const iceConfiguration = await this.resolveIceServers(recoverNegotiating);
    if (this.pendingRoster !== roster) return;
    this.pendingRoster = undefined;
    const sessionsToEstablish: ViewerSession[] = [];
    for (const viewer of viewers) {
      if (!roster.has(viewer.identity) || this.hasHandover(viewer.identity)) continue;
      const native = this.nativeSessions.get(viewer.identity);
      if (native && native.state !== 'closed' && !(recoverNegotiating && native.state === 'negotiating')) continue;
      if (native) {
        this.closeNativeSession(native);
        this.nativeSessions.delete(viewer.identity);
      }
      const existing = this.sessions.get(viewer.identity);
      // A viewer that left and rejoined starts a fresh session; p2p/fallback sessions keep running.
      if (existing && existing.state !== 'closed'
        && !(recoverNegotiating && existing.state === 'negotiating')) continue;
      this.cancelHandover(viewer.identity);
      if (existing) this.closeSession(existing);
      this.pendingRetryTokens.delete(viewer.identity);
      if (this.startNativeSession(viewer.identity, stream, options, iceConfiguration)) {
        this.sessions.delete(viewer.identity);
        continue;
      }
      const session = this.createSession(viewer.identity, stream, options, iceConfiguration);
      sessionsToEstablish.push(session);
    }
    this.stopUnusedNativeAudio();
    this.emit();
    await this.rebalanceBitrates();
    const establishes = sessionsToEstablish.map((session) => this.establishSession(session));
    // Existing negotiations are not re-offered here. The signaling client
    // retains their offer/candidates across a temporary socket outage; making
    // another offer on the same PC would mix two trickle-ICE transactions.
    await Promise.all(establishes);
  }

  async handleAnswer(from: string, sdp: string, generation?: string): Promise<void> {
    const sender = this.senderForSignal(from, generation);
    if (sender && 'peer' in sender && sender.state !== 'closed') {
      const native = sender;
      if (native.replacing || generation !== native.generation || !native.offerSent || native.answerSent) return;
      if (!hasActiveMedia(sdp, native.hevcDataChannel ? 'application' : 'video')
        || (native.hevcLevel !== undefined && (readHevcLevel(sdp, true) ?? 0) < native.hevcLevel)) {
        if (native.canUseHevcDataChannel && !native.hevcDataChannel && supportsHevcDataChannel(sdp)) {
          await this.replaceNativeSession(native, [native.codec, ...native.remainingCodecs], false, true);
        } else {
          await this.replaceNativeSession(native, native.remainingCodecs);
        }
        return;
      }
      if (this.activeStream?.getAudioTracks().length && !hasActiveMedia(sdp, 'audio')) {
        this.fallbackNative(native);
        return;
      }
      native.answerSent = true;
      if (!native.peer.answer(native.nativeOnly ? stripHandoverIceCandidates(sdp) : directRouteSdp(sdp, native.route))) {
        this.fallbackNative(native);
        return;
      }
      native.controlAccepted = hasRemoteControl(sdp);
      if (this.activeSender(from) === native) this.attachSenderControl(native);
      for (const candidate of native.remoteCandidates.splice(0)) {
        if (!native.peer.candidate(candidate)) { this.fallbackNative(native); break; }
      }
      return;
    }
    const session = sender && 'pc' in sender ? sender : undefined;
    if (session?.iceRestartAttempt) {
      if (generation === session.generation && session.offerSent) {
        await this.applyIceRestartAnswer(session, sdp, session.iceRestartAttempt);
      }
      return;
    }
    if (!session || session.state !== 'negotiating') return;
    if ((session.route || generation !== undefined) && generation !== session.generation) return;
    try {
      sdp = session.nativeOnly ? stripHandoverIceCandidates(sdp) : directRouteSdp(sdp, session.route);
      await session.pc.setRemoteDescription({ type: 'answer', sdp: session.options.nativeCapture
        ? withNativeScreenBitrateHints(sdp, session.options.maxBitrate) : sdp });
      const control = session.remoteControl;
      if (!session.pcClosed && control && !control.detach) {
        control.accepted = hasRemoteControl(sdp);
        if (!control.accepted || !hasRemoteMotion(sdp)) {
          control.motion?.close();
          control.motion = undefined;
        }
        if (!control.accepted) control.channel.close();
        else if (this.activeSender(from) === session) this.attachSenderControl(session);
      }
      if (session.codecSelection) await this.applySenderParameters(session);
      await this.flushCandidates(session);
    } catch {
      this.fallback(session, 'description-error');
    }
  }

  async handleIce(from: string, candidate: string | null, generation?: string): Promise<void> {
    const sender = this.senderForSignal(from, generation);
    if (!sender || sender.nativeOnly || !allowsDirectRouteTrickle(candidate, sender.route)) return;
    if (sender && 'peer' in sender && sender.state !== 'closed') {
      const native = sender;
      if (native.replacing || generation !== native.generation) return;
      const init = candidate === null ? null : deserializeIceCandidate(candidate);
      if (!native.answerSent) {
        if (native.remoteCandidates.length < ICE_RESTART_MAX_QUEUED_CANDIDATES) native.remoteCandidates.push(init);
      } else if (!native.peer.candidate(init)) this.fallbackNative(native);
      return;
    }
    const session = sender && 'pc' in sender ? sender : undefined;
    if (!session || (session.state !== 'negotiating' && session.state !== 'p2p' && session.state !== 'turn')) return;
    if ((session.route || session.iceRestartAttempted || generation !== undefined) && generation !== session.generation) return;
    const init = candidate === null ? undefined : deserializeIceCandidate(candidate);
    if (session.queuedCandidates !== undefined) {
      if (session.iceRestartAttempt && session.queuedCandidates.length >= ICE_RESTART_MAX_QUEUED_CANDIDATES) return;
      session.queuedCandidates.push(init);
    } else {
      await this.applyCandidate(session, init);
    }
  }

  handleMediaReady(from: string, generation?: string): void {
    const sender = this.senderForSignal(from, generation);
    if (sender && 'peer' in sender && sender.state !== 'closed') {
      const native = sender;
      if (!native.replacing && generation === native.generation) {
        native.ready = true;
        this.refreshNativeState(native);
      }
      return;
    }
    const session = sender && 'pc' in sender ? sender : undefined;
    if (!session || session.state !== 'negotiating') return;
    if ((session.route || generation !== undefined) && generation !== session.generation) return;
    session.mediaReadyReceived = true;
    this.confirmMediaReady(session);
  }

  handleHandover(from: string, message: P2pHandover): void {
    if (!this.deps.signaling.supportsHandover?.() || this.deps.iceTransportPolicy === 'relay') return;
    const active = this.activeSender(from);
    if (!active || active.state === 'closed' || active.state === 'livekit-fallback') return;
    const alternate = this.handoverAlternates.get(from);
    if (message.action === 'prepare') {
      if ((message.nativeOnly && (!message.qualityProbe || message.route !== 'ipv4-direct'))
        || (message.route === 'ipv6-direct' && !message.qualityProbe)
        || (message.qualityProbe && (!this.deps.signaling.supportsQualityHandover?.()
          || !message.attemptId || !directRouteFamily(message.route)))) return;
      if (message.generation !== active.generation || !active.offerSent || this.hasHandover(from)
        || this.pendingRetryTokens.has(from) || ('peer' in active ? active.replacing : active.iceRestartAttempt)) return;
      this.pendingHandovers.set(from, message);
      void this.prepareHandover(active, message);
      return;
    }

    if (message.generation === active.generation) {
      if (!message.keepProbing) this.cancelHandover(from);
      return;
    }
    if (!alternate || message.generation !== alternate.generation
      || ('peer' in alternate ? !alternate.ready : !alternate.mediaReadyReceived)) return;

    this.handoverAlternates.delete(from);
    alternate.handover = undefined;
    this.sessions.delete(from);
    this.nativeSessions.delete(from);
    if ('peer' in alternate) this.nativeSessions.set(from, alternate);
    else this.sessions.set(from, alternate);

    // Keep the original data channel attached during initial probing: disposing
    // the host link closes the underlying browser data channel.
    if (message.keepProbing) this.handoverAlternates.set(from, active);
    else this.closeSender(active);
    if (alternate.route === 'ipv4-direct' || alternate.route === 'turn') this.recoveryRoutes.set(from, alternate.route);
    else this.recoveryRoutes.delete(from);
    this.attachSenderControl(alternate);
    this.stopUnusedNativeAudio();
    this.emit();
    void this.rebalanceBitrates();
  }

  private async prepareHandover(active: SenderSession, request: HandoverPrepare): Promise<void> {
    const { identity } = active;
    try {
      const configuration = await this.resolveIceServers().catch(() => undefined);
      const stream = this.activeStream;
      const options = this.activeOptions;
      if (!configuration || !stream || !options || this.pendingHandovers.get(identity) !== request
        || this.activeSender(identity) !== active) return;

      if ('peer' in active && this.startNativeSession(identity, stream, options, configuration,
        [active.codec, ...active.remainingCodecs], false, request, active.hevcDataChannel)) {
        await this.rebalanceBitrates();
        return;
      }
      const session = this.createSession(identity, stream, options, configuration, 'viewer-request', request);
      await this.rebalanceBitrates();
      await this.establishSession(session);
    } catch {
      // A setup failure leaves the selected sender running.
    } finally {
      if (this.pendingHandovers.get(identity) === request) this.pendingHandovers.delete(identity);
    }
  }

  private activeSender(identity: string): SenderSession | undefined {
    return this.nativeSessions.get(identity) ?? this.sessions.get(identity);
  }

  private senderForSignal(identity: string, generation?: string): SenderSession | undefined {
    const alternate = this.handoverAlternates.get(identity);
    if (alternate && generation === alternate.generation) return alternate;
    return this.activeSender(identity);
  }

  private ownsSender(session: SenderSession): boolean {
    return this.activeSender(session.identity) === session || this.handoverAlternates.get(session.identity) === session;
  }

  private hasHandover(identity: string): boolean {
    return this.pendingHandovers.has(identity) || this.handoverAlternates.has(identity);
  }

  private suppressSenderRecovery(session: SenderSession): boolean {
    if (!this.ownsSender(session)) return true;
    if (this.handoverAlternates.get(session.identity) === session) {
      this.cancelHandover(session.identity);
      return true;
    }
    return this.hasHandover(session.identity);
  }

  private cancelHandover(identity: string): void {
    this.pendingHandovers.delete(identity);
    const alternate = this.handoverAlternates.get(identity);
    if (!alternate) return;
    this.handoverAlternates.delete(identity);
    this.closeSender(alternate);
    this.stopUnusedNativeAudio();
    void this.updateNativePreviewRate();
    void this.rebalanceBitrates();
  }

  private allNativeSenders(): NativeRtpSession[] {
    return [...this.nativeSessions.values(), ...this.handoverAlternates.values()]
      .filter((session): session is NativeRtpSession => 'peer' in session);
  }

  private closeSender(session: SenderSession): void {
    if ('peer' in session) this.closeNativeSession(session);
    else this.closeSession(session);
  }

  private attachSenderControl(session: SenderSession): void {
    if ('peer' in session) {
      if (!session.controlAccepted || session.detachControl) return;
      try { session.detachControl = this.deps.attachNativeRemoteControl?.(session.identity, session.peer.control, session.track); }
      catch { /* An unavailable input channel does not prevent viewing. */ }
      return;
    }
    const control = session.remoteControl;
    if (!control?.accepted || control.detach) return;
    try {
      control.detach = control.motion
        ? this.deps.attachRemoteControl?.(session.identity, control.channel, session.pc, control.track, control.motion)
        : this.deps.attachRemoteControl?.(session.identity, control.channel, session.pc, control.track);
    } catch { control.channel.close(); control.motion?.close(); }
  }

  private detachSenderControl(session: SenderSession): void {
    if ('peer' in session) {
      session.detachControl?.();
      session.detachControl = undefined;
    } else if (session.remoteControl) {
      session.remoteControl.detach?.();
      session.remoteControl.detach = undefined;
    }
  }

  private confirmMediaReady(session: ViewerSession): void {
    if (!session.transportConnected || !session.mediaReadyReceived || session.mediaReadyConfirmed) return;
    session.mediaReadyConfirmed = true;
    void this.updateNativePreviewRate();
    session.recoveringTurn = false;
    this.clearTimers(session);
    this.armTransportMonitor(session);
    void this.queueTransportStateUpdate(session);
  }

  handleViewerLeft(identity: string): void {
    this.cancelHandover(identity);
    this.pendingRoster?.delete(identity);
    this.recoveryRoutes.delete(identity);
    this.diagnosticKeys.delete(identity);
    this.pendingRetryTokens.delete(identity);
    const native = this.nativeSessions.get(identity);
    if (native && native.state !== 'closed') {
      this.closeNativeSession(native);
      this.stopUnusedNativeAudio();
      this.emit();
      void this.rebalanceBitrates();
      if (this.allViewersClosed()) this.deps.onAllViewersClosed?.();
    }
    const session = this.sessions.get(identity);
    if (!session) return;
    if (session.state !== 'closed') {
      this.clearTimers(session);
      this.closePc(session);
      this.transition(session, 'closed');
      if (this.allViewersClosed()) this.deps.onAllViewersClosed?.();
    }
  }

  handleRetry(from: string, restartGeneration?: string, route?: P2pRecoveryRoute): void {
    if (this.activeStream === undefined || this.activeOptions === undefined) return;
    const native = this.nativeSessions.get(from);
    const existing = this.sessions.get(from);
    const activeNative = native && native.state !== 'closed' ? native : undefined;
    if (restartGeneration !== undefined && this.hasHandover(from)) return;
    if (route) {
      if (!restartGeneration || (activeNative ?? existing)?.generation !== restartGeneration
        || existing?.state === 'closed' || this.deps.iceTransportPolicy === 'relay') return;
      if (this.recoveryRoutes.get(from) === route && this.pendingRetryTokens.has(from)) return;
      this.recoveryRoutes.set(from, route);
    } else if (restartGeneration === undefined) {
      this.recoveryRoutes.delete(from);
    }
    this.cancelHandover(from);
    if (activeNative) {
      if (route || activeNative.route !== this.recoveryRoutes.get(from)) {
        void this.replaceNativeSession(activeNative, [activeNative.codec, ...activeNative.remainingCodecs]);
      } else if (restartGeneration === undefined || restartGeneration === activeNative.generation) this.recoverNativeSession(activeNative);
      return;
    }
    if (restartGeneration !== undefined && !route) {
      if (existing?.generation === restartGeneration) void this.restartActiveIce(existing);
      return;
    }
    const recoveringTurn = route === 'turn' || existing?.state === 'turn' || existing?.recoveringTurn === true;
    // Keep media, candidate checks and transport monitoring alive while the
    // credential API is in flight. A failed refresh must not close the only
    // working connection; retryViewer replaces it once credentials are ready.
    const retryToken = ++this.nextRetryToken;
    this.pendingRetryTokens.set(from, retryToken);
    // A fresh PC and offer: the viewer rebuilds its session on the new offer,
    // so stale candidates from a failed attempt can never poison the retry.
    void this.retryViewer(from, retryToken, recoveringTurn, route);
  }

  recoverControlLink(identity: string): void {
    if (this.pendingRetryTokens.has(identity) || this.hasHandover(identity)) return;
    const native = this.nativeSessions.get(identity);
    if (native && !native.replacing && (native.state === 'p2p' || native.state === 'turn')) {
      if (native.route === 'ipv6-direct') this.handleRetry(identity);
      else this.handleRetry(identity, native.generation, native.route);
      return;
    }
    const browser = this.sessions.get(identity);
    if (browser && !browser.recoveryPending && (browser.state === 'p2p' || browser.state === 'turn')) {
      if (browser.route && browser.route !== 'ipv6-direct') this.handleRetry(identity, browser.generation, browser.route);
      else this.handleRetry(identity);
    }
  }

  async setPersonalVideoHeight(identity: string, height: NativeCaptureVideoHeight): Promise<boolean> {
    const options = this.activeOptions;
    const stream = this.activeStream;
    const track = stream?.getVideoTracks()[0];
    const source = track && getNativeRtpSource(track);
    if (!this.deps.allowRelayedControl || options?.maxVideoHeight === undefined || !source?.maxVideoHeight
      || source.signal.aborted || height > source.maxVideoHeight) return false;
    if (options.maxVideoHeight === height) return true;
    const native = this.nativeSessions.get(identity);
    const browser = this.sessions.get(identity);
    if (native && native.state !== 'closed') {
      this.cancelHandover(identity);
      this.activeOptions = { ...options, maxVideoHeight: height };
      // Change the sender's geometry under the same capture and personal grant.
      // An ongoing route rebuild reads the latest options when it creates its peer.
      if (!native.replacing) await this.replaceNativeSession(native, [native.codec, ...native.remainingCodecs], native.retried);
    } else if (browser && !browser.pcClosed) {
      this.activeOptions = { ...options, maxVideoHeight: height };
      await this.rebalanceBitrates();
    } else return false;
    return this.activeStream === stream && this.activeOptions?.maxVideoHeight === height;
  }

  private async restartActiveIce(session: ViewerSession): Promise<void> {
    const { pc } = session;
    if (session.state !== 'turn' || !session.mediaReadyConfirmed || session.pcClosed || session.iceRestartAttempted
      || session.recoveryPending || this.pendingRetryTokens.has(session.identity) || pc.signalingState !== 'stable'
      || (pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed')
      || !session.localIceEnded || pc.iceGatheringState !== 'complete' || typeof pc.restartIce !== 'function'
      || !this.deps.signaling.supportsIceRestart?.()) return;
    session.iceRestartAttempted = true;
    const attempt: IceRestartAttempt = { previousGeneration: session.generation };
    session.iceRestartAttempt = attempt;
    this.deps.signaling.releasePunch?.(session.identity, session.generation);
    session.generation = iceRestartGeneration(session.generation);
    session.lastIceRetry = { reason: 'direct-probe', at: this.nowMs() };
    session.localIceEnded = false;
    session.offerSent = false;
    session.queuedCandidates = [];
    attempt.timer = setTimeout(() => { void this.cancelIceRestart(session, attempt); }, P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    try {
      pc.restartIce();
      const offer = await pc.createOffer();
      if (session.pcClosed || session.iceRestartAttempt !== attempt) return;
      const configuredSdp = offer.sdp === undefined ? undefined : configureOpusSdp(offer.sdp);
      if (configuredSdp === undefined) throw new Error('ICE restart offer has no SDP');
      const sdp = session.options.nativeCapture ? withNativeScreenBitrateHints(configuredSdp, session.options.maxBitrate) : configuredSdp;
      session.restartLocalIceFragments = iceUsernameFragments(sdp);
      await pc.setLocalDescription({ type: 'offer', sdp });
      if (session.pcClosed) return;
      if (session.iceRestartAttempt !== attempt) {
        await this.rollbackIceOffer(pc);
        return;
      }
      // The viewer may commit its answer as soon as it gets this offer.
      // Keep the old media and accept a delayed answer on this PC.
      clearTimeout(attempt.timer);
      this.bindBrowserPunch(session,sdp);
      this.deps.signaling.sendOffer(session.identity, this.annotateRecoveryOffer(session, markIceRestartSdp(sdp, 'probe')), session.generation, session.turnProvider);
      session.offerSent = true;
      this.flushLocalCandidates(session);
    } catch {
      if (!session.offerSent) await this.cancelIceRestart(session, attempt);
    }
  }

  private async applyIceRestartAnswer(session: ViewerSession, sdp: string, attempt: IceRestartAttempt): Promise<void> {
    if (attempt.answering) return;
    attempt.answering = true;
    clearTimeout(attempt.timer);
    try {
      await session.pc.setRemoteDescription({ type: 'answer', sdp: session.options.nativeCapture
        ? withNativeScreenBitrateHints(sdp, session.options.maxBitrate) : sdp });
      if (session.pcClosed) return;
      session.iceRestartAttempt = undefined;
      await this.flushCandidates(session);
    } catch {
      // The viewer can already have committed its local answer. Keep the
      // offer eligible for a valid answer without tearing down usable media.
      attempt.answering = false;
    }
  }

  private async cancelIceRestart(session: ViewerSession, attempt: IceRestartAttempt): Promise<void> {
    if (session.pcClosed || session.iceRestartAttempt !== attempt) return;
    clearTimeout(attempt.timer);
    session.iceRestartAttempt = undefined;
    session.generation = attempt.previousGeneration;
    session.offerSent = true;
    session.queuedCandidates = undefined;
    session.queuedLocalCandidates.length = 0;
    session.ignoreLateIceCandidates = true;
    await this.rollbackIceOffer(session.pc);
  }

  private async rollbackIceOffer(pc: RTCPeerConnection): Promise<void> {
    if (pc.signalingState === 'have-local-offer') {
      await pc.setLocalDescription({ type: 'rollback' }).catch(() => undefined);
    }
  }

  private async retryViewer(from: string, retryToken: number, recoveringTurn: boolean, route?: P2pRecoveryRoute): Promise<void> {
    const previous = this.sessions.get(from);
    const previousNative = this.nativeSessions.get(from);
    const awaitingFirstFrame = previous?.state === 'negotiating' && !previous.mediaReadyReceived;
    const iceConfiguration = await this.resolveIceServers(route === undefined).catch(() => undefined);
    if (this.pendingRetryTokens.get(from) !== retryToken) return;
    this.pendingRetryTokens.delete(from);
    // The share may have stopped while the credentials were in flight.
    if (iceConfiguration === undefined || this.activeStream === undefined || this.activeOptions === undefined) return;
    const current = this.sessions.get(from);
    // Another recovery may have replaced the connection while this request
    // waited. Do not tear down the newer negotiation or healthy media.
    if (current !== previous || this.nativeSessions.get(from) !== previousNative) return;
    if (!route && awaitingFirstFrame && current?.mediaReadyReceived && !current.pcClosed) return;
    if ((!current || current.pcClosed) && this.startNativeSession(from, this.activeStream, this.activeOptions, iceConfiguration)) {
      this.sessions.delete(from);
      this.emit();
      await this.rebalanceBitrates();
      return;
    }
    if (current) {
      this.deps.onPeerRecovery?.(from);
      this.closeSession(current);
    }
    const session = this.createSession(from, this.activeStream, this.activeOptions, iceConfiguration, 'viewer-request');
    session.recoveringTurn = recoveringTurn;

    this.emit();
    await this.rebalanceBitrates();
    await this.establishSession(session);
  }

  private needsManualOffer(identity: string, sender?: SenderSession): boolean {
    if (this.hasHandover(identity) || this.pendingRetryTokens.has(identity)) return false;
    if (!sender || sender.state === 'closed' || sender.state === 'livekit-fallback') return true;
    // Path classification can lag the viewer's first decoded frame.
    return sender.state === 'negotiating' && ('peer' in sender
      ? !sender.ready && !sender.replacing : !sender.mediaReadyReceived && !sender.recoveryPending);
  }

  async retryAll(viewers: Peer[]): Promise<void> {
    const stream = this.activeStream;
    const options = this.activeOptions;
    if (stream === undefined || options === undefined) return;
    const retry = new Map<string, SenderSession | undefined>();
    for (const { identity } of viewers) {
      const sender = this.activeSender(identity);
      if (sender?.state === 'turn' && this.deps.iceTransportPolicy !== 'relay') {
        this.deps.signaling.sendDirectProbe?.(identity, sender.generation);
      } else if (this.needsManualOffer(identity, sender)) retry.set(identity, sender);
    }
    if (!retry.size) return;
    const roster = this.pendingRoster = new Set(retry.keys());
    const iceConfiguration = await this.resolveIceServers(true).catch(() => undefined);
    if (this.pendingRoster !== roster) return;
    this.pendingRoster = undefined;
    if (!iceConfiguration) return;
    const sessionsToEstablish: ViewerSession[] = [];
    for (const identity of roster) {
      const sender = this.activeSender(identity);
      if (sender !== retry.get(identity) || !this.needsManualOffer(identity, sender)) continue;
      if (sender) this.closeSender(sender);
      this.nativeSessions.delete(identity);
      this.sessions.delete(identity);
      if (this.startNativeSession(identity, stream, options, iceConfiguration)) continue;
      sessionsToEstablish.push(this.createSession(identity, stream, options, iceConfiguration, 'manual'));
    }

    this.emit();
    this.stopUnusedNativeAudio();
    await this.rebalanceBitrates();
    const establishes = sessionsToEstablish.map((session) => this.establishSession(session));
    await Promise.all(establishes);
  }

  async stop(): Promise<void> {
    const track = this.activeStream?.getVideoTracks()[0];
    const source = track && getNativeRtpSource(track);
    const restoreRawRate = source?.texturePreview
      ? source.setRawFrameRate?.(15) : this.setExternalRawVideoDemand(true);
    if (this.iceRefreshTimer !== undefined) clearTimeout(this.iceRefreshTimer);
    this.iceRefreshTimer = undefined;
    this.recoveryRoutes.clear();
    this.activeStream = undefined;
    this.activeOptions = undefined;
    this.pendingRoster = undefined;
    this.diagnosticKeys.clear();
    for (const identity of this.handoverAlternates.keys()) this.cancelHandover(identity);
    this.pendingHandovers.clear();
    for (const session of this.nativeSessions.values()) {
      if (session.state !== 'closed') this.deps.signaling.sendBye(session.identity);
      this.closeNativeSession(session);
    }
    this.nativeSessions.clear();
    const closeAudio = this.nativeAudio?.close().catch(() => undefined);
    this.nativeAudio = undefined;
    this.nativeAudioFailed = false;

    this.pendingRetryTokens.clear();
    for (const session of this.sessions.values()) {
      if (session.state !== 'closed') this.deps.signaling.sendBye(session.identity);
      // Mark the session closed synchronously *before* `pc.close()`: a pending
      // establishSession/handleAnswer may otherwise reject from the close and
      // fall back after stop() has already cleared the map (phantom fallback).
      session.state = 'closed';
      this.closeSession(session);
    }
    this.sessions.clear();
    this.emit();
    await Promise.all([restoreRawRate, closeAudio]);
  }

  getViewerStates(): ReadonlyMap<string, ViewerSessionState> {
    const snapshot = new Map<string, ViewerSessionState>();
    for (const [identity, session] of this.nativeSessions) snapshot.set(identity, session.state);
    for (const [identity, session] of this.sessions) snapshot.set(identity, session.state);
    return snapshot;
  }
  getViewerTurnProviders(): ReadonlyMap<string, P2pTurnProvider> {
    const snapshot = new Map<string, P2pTurnProvider>();
    for (const [identity, session] of this.nativeSessions) {
      if (session.state === 'turn') snapshot.set(identity, session.configuration.turnProvider);
    }
    for (const [identity, session] of this.sessions) {
      if (session.state === 'turn') snapshot.set(identity, session.turnProvider);
    }
    return snapshot;
  }

  getEncodingDiagnostics(sampled?: readonly ScreenQualitySource[]): ReadonlyMap<string, P2pEncodingDiagnostics> {
    const snapshot = new Map<string, P2pEncodingDiagnostics>();
    for (const [identity, session] of this.nativeSessions) {
      if (session.state === 'closed') continue;
      const stats = session.peer.getVideoStats();
      const report = session.peer.getRtcReport();
      const rtc = report && inspectSenderVideoStats(report);
      snapshot.set(identity, {
        actualVideo: this.activeNativeVideo(session),
        audioRedActive: stats?.audioRedActive,
        audioSocketDrops: stats?.audioSocketDrops,
        audioInboxDrops: stats?.audioInboxDrops,
        profileTargetBitrateBps: this.activeOptions?.maxBitrate ?? session.maxBitrate,
        transportBitrateCapBps: session.peer.getSenderLimits()?.maxBitrate ?? session.maxBitrate,
        encoderTargetBitrateBps: stats?.encoderBitrateBps ?? rtc?.encoderTargetBitrateBps,
        rtcEstimateBps: stats?.congestionEstimateBps ?? rtc?.availableOutgoingBitrateBps,
        selectedAddressFamily: session.connected?.selectedAddressFamily,
        scaleResolutionDownBy: 1,
        ...(session.state === 'turn' ? { provider: session.configuration.turnProvider } : {})
      });
    }
    for (const [identity, session] of this.sessions) {
      if (session.pcClosed || session.state === 'closed' || session.state === 'livekit-fallback') continue;
      const sourceScale = computeResolutionScale(session.videoSender?.track?.getSettings?.() ?? {}, session.options.maxVideoHeight) ?? 1;
      const source = sampled?.find(item => item.key === session.pc);
      const report = source?.report;
      snapshot.set(identity, {
        actualVideo: source && report ? readActualScreenVideo(source, 'sender', summarizeWebRtcStats([report])) : undefined,
        profileTargetBitrateBps: this.activeOptions?.maxBitrate
          ?? session.options.maxBitrate,
        transportBitrateCapBps: session.options.maxBitrate,
        scaleResolutionDownBy: sourceScale,
        ...(session.state === 'turn' ? { provider: session.turnProvider } : {})
      });
    }
    return snapshot;
  }

  refreshIceServers(configuration: P2pIceServerConfiguration): void {
    this.iceConfiguration = configuration;
    for (const session of this.sessions.values()) {
      if (session.pcClosed) continue;
      if (session.state !== 'turn') session.turnProvider = configuration.turnProvider;
      try {
        session.pc.setConfiguration({ iceServers: directRouteFamily(session.route)
          ? directIceServers(configuration.iceServers, session.route) : configuration.iceServers });
      } catch {
        // A session may be closing while credentials refresh; its next retry
        // will use the refreshed configuration.
      }
    }
    this.armIceRefresh(configuration);

  }

  async getStatsReports(): Promise<RTCStatsReport[]> {
    const active = [...this.sessions.values()].filter((session) => !session.pcClosed);
    const native = this.allNativeSenders().flatMap(session => session.peer.getRtcReport() ?? []);
    return [...native, ...await Promise.all(active.map((session) => session.pc.getStats()))];
  }

  getRtpLossWindows(): readonly RtpLossWindow[] {
    return [...this.nativeSessions.values()].flatMap(session => session.peer.getRtpLossWindows());
  }

  async getQualitySources(): Promise<ScreenQualitySource[]> {
    const requestedPolicy = this.deps.iceTransportPolicy ?? 'all';
    const policyReason = this.deps.icePolicyReason ?? 'default';
    const native: ScreenQualitySource[] = [];
    for (const session of this.nativeSessions.values()) {
      if (session.state === 'closed') continue;
      native.push({
        viewerLinkKey: viewerLinkKey(session.generation),
        requestedEngine: this.activeOptions?.encodingEngine, requestedCodec: this.activeOptions?.codec,
        userCapBps: this.activeOptions?.maxBitrate, key: session.peer, transport: session.state,
        actualVideo: this.activeNativeVideo(session),
        nativeRtpStats: session.peer.getVideoStats(), report: session.peer.getRtcReport(),
        rtpLossWindows: session.peer.getRtpLossWindows(),
        encoding: session.peer.getSenderLimits() ?? { maxBitrate: session.maxBitrate },
        turnProvider: session.state === 'turn' ? session.configuration.turnProvider : undefined,
        ice: { requestedPolicy, appliedPolicy: requestedPolicy, policyReason: session.route ? 'ipv6-loss' : policyReason,
          state: session.connected?.iceConnectionState ?? 'new', gatheringState: session.connected?.iceGatheringState ?? 'new',
          ageMs: iceElapsedMs(this.nowMs(), session.startedAt), attemptReason: 'initial',
          selectedPair: session.connected && {
            addressFamily: session.connected.selectedAddressFamily,
            localCandidateType: session.connected.localCandidateType,
            remoteCandidateType: session.connected.remoteCandidateType
          },
          localCandidateErrors: 0, remoteCandidateErrors: 0 }
      });
    }
    const active = [...this.sessions.values()].filter(session => !session.pcClosed
      && session.state !== 'closed' && session.state !== 'livekit-fallback');
    const browser: ScreenQualitySource[] = await Promise.all(active.map(async session => {
      const report = await session.pc.getStats().catch(() => undefined);
      const now = this.nowMs();
      const lastRetry = session.lastIceRetry;
      return {
        requestedEngine: session.options.encodingEngine, requestedCodec: session.options.codec,
        viewerLinkKey: viewerLinkKey(session.generation), userCapBps: this.activeOptions?.maxBitrate,
        key: session.pc,
        transport: session.state === 'p2p' || session.state === 'turn' ? session.state : 'negotiating',
        turnProvider: session.state === 'turn' ? session.turnProvider : undefined,
        ice: {
          requestedPolicy,
          appliedPolicy: session.pc.getConfiguration?.().iceTransportPolicy ?? requestedPolicy,
          policyReason: session.route ? 'ipv6-loss' : policyReason,
          state: session.pc.iceConnectionState,
          gatheringState: session.pc.iceGatheringState,
          ageMs: iceElapsedMs(now, session.startedAt),
          attemptReason: session.attemptReason,
          lastRetryReason: lastRetry?.reason,
          lastRetryAgoMs: lastRetry && iceElapsedMs(now, lastRetry.at),
          localCandidateErrors: session.localCandidateErrors,
          iceServerUnreachableErrors: session.iceServerUnreachableErrors,
          remoteCandidateErrors: session.remoteCandidateErrors
        },
        report,
        encoding: readScreenSenderEncoding(session.videoSender)
      };
    }));
    return [...native, ...browser];
  }

  subscribe(listener: (states: ReadonlyMap<string, ViewerSessionState>) => void): () => void {
    this.listeners.add(listener);
    listener(this.getViewerStates());
    return () => this.listeners.delete(listener);
  }

  private async resolveIceServers(forceRefresh = false): Promise<P2pIceServerConfiguration> {
    if (forceRefresh || this.iceConfiguration === undefined
      || iceConfigurationExpiresSoon(this.iceConfiguration, this.nowMs() / 1_000)) {
      // Refresh before creating a PC, but retain the current configuration
      // until the request succeeds so an outage cannot erase active ICE state.
      const stream = this.activeStream;
      const configuration = normalizeP2pIceServerConfiguration(await this.fetchIceServers());
      if (this.activeStream === stream) this.refreshIceServers(configuration);
      return configuration;
    }
    return this.iceConfiguration!;
  }

  private armIceRefresh(configuration: P2pIceServerConfiguration): void {
    if (this.iceRefreshTimer !== undefined) clearTimeout(this.iceRefreshTimer);
    this.iceRefreshTimer = undefined;
    if (configuration.turnCredentialsExpiresAt === undefined) return;
    const delay = Math.max(1_000, (configuration.turnCredentialsExpiresAt - this.nowMs() / 1_000 - 60) * 1_000);
    this.iceRefreshTimer = setTimeout(() => {
      this.iceRefreshTimer = undefined;
      void this.refreshIceServersFromProvider();
    }, delay);
  }

  private async refreshIceServersFromProvider(): Promise<void> {
    if (this.activeStream === undefined || this.activeOptions === undefined) return;
    try {
      this.refreshIceServers(normalizeP2pIceServerConfiguration(await this.fetchIceServers()));
    } catch {
      // A transient provider outage must not tear down a healthy session. Try
      this.iceRefreshTimer = setTimeout(() => {
        this.iceRefreshTimer = undefined;
        void this.refreshIceServersFromProvider();
      }, 2_000);
    }
  }

  private startNativeSession(identity: string, stream: MediaStream, options: P2pShareOptions,
    configuration: P2pIceServerConfiguration, remainingCodecs?: readonly NativeVideoCodec[], retried = false,
    handover?: HandoverPrepare, hevcDataChannel = false, startup?: NativeRtpSession['startup']): boolean {
    if (!options.nativeCapture || (options.encodingEngine !== 'native-auto' && options.encodingEngine !== 'native-hevc-first')) return false;
    const track = stream.getVideoTracks()[0];
    const source = track && getNativeRtpSource(track);
    if (!source || source.signal.aborted) return false;
    const audioTrack = stream.getAudioTracks()[0];
    if (audioTrack && this.nativeAudioFailed) return false;
    const preference = options.encodingEngine === 'native-hevc-first' ? hevcFirstVideoCodecs : NATIVE_VIDEO_CODECS;
    const [codec, ...alternatives] = remainingCodecs ?? preference.filter(item =>
      source.codecs.includes(item) && (options.codec === 'auto' || options.codec === item));
    if (!codec) return false;
    const canUseHevcDataChannel = codec === 'h265' && options.encodingEngine === 'native-hevc-first' && source.hevcDataChannel === true;
    if (hevcDataChannel && !canUseHevcDataChannel) return false;
    const key = this.diagnosticKeys.get(identity) ?? crypto.randomUUID().replaceAll('-', '');
    this.diagnosticKeys.set(identity, key);
    const generation = `share-${key}-${++this.nextGeneration}`;
    const remoteControl = !!this.deps.attachNativeRemoteControl && track.getSettings?.().displaySurface === 'monitor';
    const maxVideoHeight = this.deps.allowRelayedControl && source.maxVideoHeight && options.maxVideoHeight
      ? (options.maxVideoHeight === 2160 && source.maxVideoHeight === 2160 ? 2160 : 1080) : undefined;
    const route = handover?.route ?? this.recoveryRoutes.get(identity);
    // Personal capture starts a local sender before ICE can even begin. Share one
    // deadline across its cold starts, independently of subsequent route retries.
    const startedAt = this.nowMs();
    if (!startup && !handover && this.deps.allowRelayedControl && !directRouteFamily(route)) {
      startup = { deadline: startedAt + P2P_ICE_NEGOTIATION_MAX_MS, attempt: 1 };
    }
    let session: NativeRtpSession;
    const ownsSession = () => this.ownsSender(session) && session.state !== 'closed' && !session.replacing;
    try {
      const peer = new NativeRtpPeer(source, {
        codec, maxBitrate: options.maxBitrate, maxVideoHeight, audio: !!audioTrack, remoteControl, allowRelayedControl: this.deps.allowRelayedControl,
        ...(hevcDataChannel ? { hevcDataChannel: true } : {}),
        iceServers: directRouteFamily(route) ? directIceServers(configuration.iceServers, route) : configuration.iceServers,
        iceTransportPolicy: this.deps.iceTransportPolicy ?? 'all'
      }, {
        offer: sdp => {
          if (!ownsSession() || session.offerSent) return;
          if (!hasActiveMedia(sdp, hevcDataChannel ? 'application' : 'video', true) || (audioTrack && !hasActiveMedia(sdp, 'audio', true))) {
            if (handover) this.fallbackSupplementalNative(session, handover);
            else this.fallbackNative(session);
            return;
          }
          session.offerSent = true;
          if (startup && startup.attempt > 1) {
            clearTimeout(session.timeout);
            session.timeout = setTimeout(checkTimeout, P2P_ICE_NEGOTIATION_MAX_MS);
          }
          if (codec === 'h265') session.hevcLevel = readHevcLevel(sdp);
          let offer = advertiseRtpVideoEncoder(remoteControl && /^m=application /m.test(sdp) ? advertiseRemoteControl(sdp) : sdp,
            source.platform === 'android' ? 'android' : 'nvenc');
          if (canUseHevcDataChannel) offer = advertiseHevcDataChannel(offer);
          const annotated = this.annotateRecoveryOffer(session, advertiseNativeRtpRetry(offer));
          if (this.deps.iceTransportPolicy !== 'relay' && route !== 'turn') {
            this.deps.signaling.registerPunch?.(identity,generation,'sharer',annotated,{
              add: candidate => { if (!peer.candidate(candidate, true)) throw new Error('Native ICE rejected the candidate'); },
              inspect: async () => {
                const state = session.connected;
                return { path: state?.direct ? 'direct' : state?.localCandidateType === 'relay' || state?.remoteCandidateType === 'relay' ? 'relay' : 'unknown',
                  ip:state?.selectedRemoteIp,port:state?.selectedRemotePort,video:peer.getVideoProgress(),
                  control:!!session.detachControl && peer.control.available() };
              }
            },route === 'ipv4-direct');
          }
          this.deps.signaling.sendOffer(identity, annotated, generation, configuration.turnProvider);
          for (const candidate of session.localCandidates.splice(0)) this.sendLocalCandidate(session, candidate);
        },
        candidate: candidate => {
          if (!ownsSession()) return;
          const serialized = candidate === null ? null : JSON.stringify(candidate);
          if (session.offerSent) this.sendLocalCandidate(session, serialized);
          else if (session.localCandidates.length < ICE_RESTART_MAX_QUEUED_CANDIDATES) session.localCandidates.push(serialized);
        },
        state: state => {
          if (!ownsSession()) return;
          session.connected = state;
          this.refreshNativeState(session);
        },
        error: message => {
          if (!ownsSession()) return;
          let reason: NativeEncodingDiagnostic['reason'] = 'sender-error';
          switch (message) {
            case 'Native RTP offer timed out.': reason = 'offer-timeout'; break;
            case 'Native RTP ICE setup failed.': reason = 'ice-setup-error'; break;
            case 'GStreamer sender pipeline error': reason = 'pipeline-error'; break;
            case 'Native RTP signaling interrupted.':
            case 'Native RTP peer disconnected': reason = 'local-connection-lost'; break;
            case 'Native RTP sender exited.':
            case 'The native GStreamer RTP sender exited.':
            case 'The native GStreamer RTP sender stopped.': reason = 'helper-exited'; break;
          }
          this.reportNativeEncoding(session, 'native-encoder-error', reason);
          if ((hevcDataChannel || (source.platform === 'android' && !handover && session.remainingCodecs.length))
            && !source.signal.aborted) {
            void this.replaceNativeSession(session, session.remainingCodecs);
          } else if (this.deps.allowRelayedControl && this.activeSender(identity) === session
            && session.ready && !source.signal.aborted && this.canRetryNativeSession(session)) {
            void this.replaceNativeSession(session, [codec, ...session.remainingCodecs], true);
          } else if (!session.offerSent && !session.source.signal.aborted) {
            if (handover) this.fallbackSupplementalNative(session, handover);
            // The helper can time out resolving ICE servers before emitting SDP.
            // This is not a codec rejection. Keep the original NVENC preference.
            else if (session.startup && (reason === 'offer-timeout' || reason === 'ice-setup-error'
              || reason === 'local-connection-lost' || reason === 'helper-exited')) {
              void this.replaceNativeSession(session, [codec, ...session.remainingCodecs], session.retried);
            } else void this.replaceNativeSession(session, session.remainingCodecs);
          } else this.fallbackNative(session);
        },
        videoStats: stats => {
          if (ownsSession() && this.activeSender(identity) === session) this.deps.onNativeVideoStats?.(generation, stats);
        }
      });
      session = { identity, generation, route, handover, nativeOnly: handover?.nativeOnly,
        track, source, configuration, peer, codec, canUseHevcDataChannel, hevcDataChannel, state: 'negotiating', ready: false, retried,
        remainingCodecs: alternatives, startup, startedAt, maxBitrate: options.maxBitrate,
        offerSent: false, answerSent: false, localCandidates: [], remoteCandidates: [] };
      if (handover) this.handoverAlternates.set(identity, session);
      else this.nativeSessions.set(identity, session);
      const checkTimeout = () => {
        if (!ownsSession()) return;
        if (startup && !session.offerSent) {
          this.reportNativeEncoding(session, 'native-encoder-error', 'offer-timeout');
          this.fallbackNative(session);
        } else if (this.deps.signaling.isPunchActive?.(identity, generation)) {
          session.timeout = setTimeout(checkTimeout, P2P_ICE_NEGOTIATION_PROGRESS_TIMEOUT_MS);
        } else if (handover && !session.offerSent) this.fallbackSupplementalNative(session, handover);
        else this.recoverNativeSession(session);
      };
      session.timeout = setTimeout(checkTimeout, startup ? startup.deadline - startedAt
        : directRouteFamily(route) ? P2P_ICE_NEGOTIATION_TIMEOUT_MS : P2P_ICE_NEGOTIATION_MAX_MS);
      // Android attaches the approved playback-capture track directly. Never re-record it in Web Audio.
      if (audioTrack && source.platform !== 'android') this.startNativeAudio(audioTrack);
      return true;
    } catch {
      return false;
    }
  }

  private reportNativeEncoding(session: NativeRtpSession, event: NativeEncodingDiagnostic['event'],
    reason?: NativeEncodingDiagnostic['reason']): void {
    this.deps.onNativeEncoding?.({ event, reason, generation: session.generation, route: session.route, codec: session.codec });
  }

  private fallbackSupplementalNative(session: NativeRtpSession, handover: HandoverPrepare): void {
    const { identity } = session;
    if (this.handoverAlternates.get(identity) !== session) return;
    this.cancelHandover(identity);
    const active = this.activeSender(identity);
    const stream = this.activeStream;
    const options = this.activeOptions;
    if (active?.generation !== handover.generation || !stream || !options || session.source.signal.aborted) return;
    try {
      const browser = this.createSession(identity, stream, options, this.iceConfiguration ?? session.configuration,
        'encoder-recovery', handover);
      this.reportNativeEncoding(session, 'browser-encoder-fallback');
      void this.rebalanceBitrates().then(() => this.establishSession(browser));
    } catch {
      // The selected sender keeps running if browser setup also fails.
    }
  }

  private refreshNativeState(session: NativeRtpSession): void {
    const state = session.connected;
    if (!state) return;
    if (state.connectionState === 'connected'
      && (state.iceConnectionState === 'connected' || state.iceConnectionState === 'completed')) {
      session.connectedSince ??= this.nowMs();
    } else session.connectedSince = undefined;
    if (!session.ready && state.connectionState !== 'closed' && state.iceConnectionState !== 'closed'
      && (state.connectionState === 'failed' || state.iceConnectionState === 'failed')
      && this.deps.signaling.isPunchActive?.(session.identity, session.generation)) return;
    if (state.connectionState === 'failed' || state.connectionState === 'closed'
      || state.iceConnectionState === 'failed' || state.iceConnectionState === 'closed') {
      this.recoverNativeSession(session);
      return;
    }
    if (state.connectionState === 'disconnected' || state.iceConnectionState === 'disconnected') {
      session.disconnectTimer ??= setTimeout(() => this.recoverNativeSession(session), P2P_ICE_DISCONNECT_TIMEOUT_MS);
      return;
    }
    if (state.connectionState !== 'connected') return;
    clearTimeout(session.disconnectTimer);
    session.disconnectTimer = undefined;
    if (!session.ready) return;
    clearTimeout(session.timeout);
    const relay = state.localCandidateType === 'relay' || state.remoteCandidateType === 'relay';
    session.state = relay ? 'turn' : state.direct ? 'p2p' : 'negotiating';
    if (this.activeSender(session.identity) === session) this.emit();
  }

  private activeNativeVideo(session: NativeRtpSession): ScreenShareActualVideo | undefined {
    if (!session.ready || session.connected?.connectionState !== 'connected') return;
    const codec = session.codec === 'h265' ? 'H265' : session.codec === 'h264' ? 'H264' : 'AV1';
    return { codec, encoder: session.source.platform === 'android' ? 'android' : 'nvenc',
      mediaTransport: session.hevcDataChannel ? 'webrtc-datachannel' : 'webrtc-rtp' };
  }

  private closeNativeSession(session: NativeRtpSession): void {
    this.deps.signaling.releasePunch?.(session.identity,session.generation);
    session.state = 'closed';
    session.replacing = false;
    clearTimeout(session.timeout);
    clearTimeout(session.disconnectTimer);
    this.detachSenderControl(session);
    session.peer.close();
  }

  private recoverNativeSession(session: NativeRtpSession): void {
    if (session.replacing || session.state === 'closed' || this.suppressSenderRecovery(session)) return;
    if (session.route === 'ipv4-direct') {
      this.handleRetry(session.identity, session.generation, 'turn');
      return;
    }
    // A missing answer or a late ICE connection says nothing about decode support.
    // Give the accepted codec a full first-frame window on an uninterrupted path.
    // Explicit SDP rejection still tries the next codec immediately in handleAnswer.
    if (!session.ready && session.answerSent && session.connectedSince !== undefined
      && this.nowMs() - session.connectedSince >= P2P_ICE_NEGOTIATION_TIMEOUT_MS) {
      void this.replaceNativeSession(session, session.remainingCodecs);
    } else if (this.canRetryNativeSession(session)) {
      void this.replaceNativeSession(session, [session.codec, ...session.remainingCodecs], true);
    } else {
      this.fallbackNative(session);
    }
  }

  private canRetryNativeSession(session: NativeRtpSession): boolean {
    return !session.retried || (session.ready && this.nowMs() - session.startedAt >= P2P_ICE_NEGOTIATION_MAX_MS);
  }

  private async replaceNativeSession(session: NativeRtpSession, codecs: readonly NativeVideoCodec[], retried = false,
    hevcDataChannel = session.hevcDataChannel && codecs[0] === 'h265'): Promise<void> {
    if (session.replacing || session.state === 'closed' || this.suppressSenderRecovery(session)) return;
    const startup = !session.offerSent && session.startup
      ? { ...session.startup, attempt: session.startup.attempt + 1 } : undefined;
    if (codecs.length === 0 || (startup && (startup.attempt > PERSONAL_NATIVE_START_ATTEMPTS
      || startup.deadline - this.nowMs() < P2P_ICE_NEGOTIATION_TIMEOUT_MS))) {
      this.fallbackNative(session);
      return;
    }
    session.replacing = true;
    this.reportNativeEncoding(session, 'native-encoder-retry');
    this.deps.signaling.releasePunch?.(session.identity,session.generation);
    clearTimeout(session.timeout);
    clearTimeout(session.disconnectTimer);
    this.deps.onPeerRecovery?.(session.identity);
    session.peer.close();
    await session.peer.waitForClose();
    if (this.nativeSessions.get(session.identity) !== session || !session.replacing) return;
    const stream = this.activeStream, options = this.activeOptions;
    if (!stream || !options || stream.getVideoTracks()[0] !== session.track) {
      this.fallbackNative(session);
      return;
    }
    const configuration = this.iceConfiguration ?? session.configuration;
    if (!this.startNativeSession(session.identity, stream, options, configuration, codecs, retried, undefined, hevcDataChannel, startup)) {
      this.fallbackNative(session);
      return;
    }
    this.closeNativeSession(session);
    this.emit();
    void this.rebalanceBitrates();
  }

  private fallbackNative(session: NativeRtpSession): void {
    if (!this.ownsSender(session) || session.state === 'closed' || this.suppressSenderRecovery(session)) return;
    const stream = this.activeStream, options = this.activeOptions;
    const canFallback = stream && options && !session.source.signal.aborted
      && stream.getVideoTracks()[0] === session.track && session.track.readyState !== 'ended';
    const recoveringTurn = session.route === 'turn' || session.state === 'turn';
    if (canFallback) this.deps.onPeerRecovery?.(session.identity);
    this.closeNativeSession(session);
    this.stopUnusedNativeAudio();
    if (!canFallback) { this.emit(); return; }
    try {
      const browser = this.createSession(session.identity, stream, options, this.iceConfiguration ?? session.configuration, 'encoder-recovery');
      browser.recoveringTurn = recoveringTurn;
      this.reportNativeEncoding(session, 'browser-encoder-fallback');
      this.nativeSessions.delete(session.identity);
      this.emit();
      void this.rebalanceBitrates().then(() => this.establishSession(browser));
    } catch {
      this.emit();
    }
  }

  private startNativeAudio(track: MediaStreamTrack): void {
    if (this.nativeAudio) return;
    const fail = () => {
      if (this.nativeAudio !== audio) return;
      this.nativeAudioFailed = true;
      for (const session of this.allNativeSenders()) this.fallbackNative(session);
    };
    const audio = this.nativeAudio = new ProjectAudioCapture((data, timestampUs) => {
      for (const session of this.allNativeSenders()) session.peer.audio(data, timestampUs);
    }, fail, { localOpus: this.deps.icePolicyReason === 'cloudflare-recovery' });
    void audio.start(track).catch(fail);
  }

  private stopUnusedNativeAudio(): void {
    if (this.allNativeSenders().some(session => session.state !== 'closed')) return;
    const audio = this.nativeAudio;
    this.nativeAudio = undefined;
    void audio?.close().catch(() => undefined);
  }

  private createSession(
    identity: string,
    stream: MediaStream,
    options: P2pShareOptions,
    iceConfiguration: P2pIceServerConfiguration,
    attemptReason: ScreenIceAttemptReason = 'initial',
    handover?: HandoverPrepare
  ): ViewerSession {
    const route = handover?.route ?? this.recoveryRoutes.get(identity);
    const pc = this.createPeerConnection(directRouteFamily(route) ? directIceServers(iceConfiguration.iceServers, route) : iceConfiguration.iceServers);
    const key = this.diagnosticKeys.get(identity) ?? crypto.randomUUID().replaceAll('-', '');
    this.diagnosticKeys.set(identity, key);
    const session: ViewerSession = {
      identity, route, handover, nativeOnly: handover?.nativeOnly,
      generation: `share-${key}-${++this.nextGeneration}`,
      pc,
      startedAt: this.nowMs(),
      attemptReason,
      localCandidateErrors: 0,
      remoteCandidateErrors: 0,
      turnProvider: iceConfiguration.turnProvider,
      options,
      state: 'negotiating',
      queuedCandidates: [],
      queuedLocalCandidates: [],
      pendingOffer: false,
      offerSent: false,
      pcClosed: false,
      transportConnected: false,
      mediaReadyReceived: false,
      mediaReadyConfirmed: false,
      senderParameterTail: Promise.resolve(),
      senderParametersPending: false,
      transportSampleTail: Promise.resolve(),
      negotiationStartedAt: 0,
      autoRetried: false,
      resolutionProtected: false,
      directLowResolutionSamples: 0,
      directHealthyResolutionSamples: 0,
      directEncoderRecoveryAttempted: false,
      directEncoderRecoveryPending: false
    };
    for (const track of stream.getVideoTracks().slice(0, 1)) {
      // A transceiver (not `addTrack`) so we can set codec preferences before
      // the offer is created; the bitrate/frame-rate cap is applied later via
      // `setParameters` so a failure there stays best-effort.
      const transceiver = pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
      session.videoTransceiver = transceiver;
      session.videoSender = transceiver.sender;
      session.openBrowserVideo = getNativeRtpSource(track)?.openBrowserVideo;
    }
    for (const track of stream.getAudioTracks().slice(0, 1)) {
      track.contentHint = 'music';
      const sender = pc.addTrack(track, stream);
      if (options.maxBitrate >= 1_500_000) preferScreenAudioRed(pc, sender);
    }
    if (options.nativeCapture && this.deps.attachRemoteControl) {
      const track = stream.getVideoTracks()[0];
      if (track?.getSettings?.().displaySurface === 'monitor') {
        try {
          const channel = pc.createDataChannel(REMOTE_CONTROL_CHANNEL, REMOTE_CONTROL_CHANNEL_OPTIONS);
          session.remoteControl = { channel, track, motion: createRemoteMotionChannel(pc) };
        } catch { /* The screen can still be shared. */ }
      }
    }
    pc.onicecandidate = (event) => this.handleLocalCandidate(session, event);
    pc.onicecandidateerror = (event) => {
      session.localCandidateErrors = incrementIceCounter(session.localCandidateErrors);
      if (event.errorCode === 701) {
        session.iceServerUnreachableErrors = incrementIceCounter(session.iceServerUnreachableErrors ?? 0);
      }
    };
    pc.oniceconnectionstatechange = () => this.handleIceConnectionState(session);
    if (handover) this.handoverAlternates.set(identity, session);
    else this.sessions.set(identity, session);
    return session;
  }

  private async establishSession(session: ViewerSession): Promise<void> {
    session.pendingOffer = true;
    this.clearNegotiationTimer(session);
    try {
      await this.updateNativePreviewRate();
      if (session.pcClosed || !this.ownsSender(session)) return;
      if (session.openBrowserVideo && session.videoSender) {
        const preview = await session.openBrowserVideo();
        if (session.pcClosed || !this.ownsSender(session)) return;
        if (preview.readyState !== 'live') throw new Error('Authorized browser fallback ended.');
        await session.videoSender.replaceTrack(preview);
        if (session.pcClosed || !this.ownsSender(session)) return;
        if (session.remoteControl) session.remoteControl.track = preview;
        session.openBrowserVideo = undefined;
      }
      if (session.videoTransceiver) {
        session.codecSelection = await applyBrowserVideoCodecPreference(session.videoTransceiver, session.options,
          session.options.encodingPreference ?? 'hardware', session.videoSender?.track?.getSettings?.() ?? {}, 'p2p');
      }
      if (session.pcClosed || !this.ownsSender(session)) return;
      if (session.videoSender) {
        await this.applySenderParameters(session);
      }
      if (session.pcClosed || !this.ownsSender(session)) return;
      const offer = await session.pc.createOffer();
      const configuredSdp = offer.sdp !== undefined ? configureOpusSdp(offer.sdp) : undefined;
      const sdp = configuredSdp !== undefined && session.options.nativeCapture
        ? withNativeScreenBitrateHints(configuredSdp, session.options.maxBitrate) : configuredSdp;
      const offerWithSdp = sdp !== undefined ? { ...offer, sdp } : offer;
      await session.pc.setLocalDescription(offerWithSdp);
      if (session.state === 'closed' || session.state === 'livekit-fallback') return; // left or fell back mid-establish
      // Some browsers cannot accept encoding parameters before local SDP
      // creates the encodings. Retry before the remote can start receiving.
      if (session.senderParametersPending) await this.applySenderParameters(session);
      if (session.pcClosed || !this.ownsSender(session)) return;
      if (offerWithSdp.sdp === undefined) throw new Error('createOffer returned no SDP');
      let signaledSdp = session.remoteControl ? advertiseRemoteControl(offerWithSdp.sdp) : offerWithSdp.sdp;
      if (session.remoteControl?.motion) signaledSdp = advertiseRemoteMotion(signaledSdp);
      if (session.videoSender) signaledSdp = advertiseRtpVideoEncoder(signaledSdp, 'browser');
      if (typeof session.pc.restartIce === 'function' && this.deps.signaling.supportsIceRestart?.()) {
        signaledSdp = markIceRestartSdp(signaledSdp, '1');
      }
      signaledSdp = this.annotateRecoveryOffer(session, signaledSdp);
      this.bindBrowserPunch(session,signaledSdp);
      this.deps.signaling.sendOffer(session.identity, signaledSdp, session.generation, session.turnProvider);
      session.offerSent = true;
      this.flushLocalCandidates(session);
      this.armNegotiationTimer(session);
    } catch {
      this.fallback(session, 'description-error');
    } finally {
      session.pendingOffer = false;
    }
  }

  private handleLocalCandidate(session: ViewerSession, event: RTCPeerConnectionIceEvent): void {
    if (session.pcClosed || session.state === 'closed' || session.state === 'livekit-fallback' || session.ignoreLateIceCandidates) return;
    if (session.iceRestartAttempted && !belongsToIceGather(session.pc, event, session.restartLocalIceFragments)) return;
    const candidate = event.candidate ? serializeIceCandidate(event.candidate) : null;
    if (!session.offerSent) {
      session.queuedLocalCandidates.push(candidate);
      return;
    }
    this.sendLocalCandidate(session, candidate);
  }

  private flushLocalCandidates(session: ViewerSession): void {
    const queued = session.queuedLocalCandidates.splice(0);
    for (const candidate of queued) this.sendLocalCandidate(session, candidate);
  }

  private annotateRecoveryOffer(session: ViewerSession | NativeRtpSession, sdp: string): string {
    if (this.deps.iceTransportPolicy === 'relay') return sdp;
    const supportsHandover = this.deps.signaling.supportsHandover?.();
    if (supportsHandover || this.deps.signaling.supportsRouteRetry?.()) sdp = markRecoveryRoute(sdp, session.route ?? 'auto');
    if (supportsHandover) sdp = advertiseRouteHandover(sdp, this.deps.signaling.supportsQualityHandover?.());
    if (session.handover) {
      sdp = markHandoverOffer(sdp, session.handover.generation, session.handover.attemptId, session.nativeOnly);
      if (session.route === 'ipv6-direct') sdp = sdp.replace(/(\r?\n)(?=m=)/, '$1a=x-babagan-ipv6-punch:1$1');
    }
    return session.nativeOnly ? stripHandoverIceCandidates(sdp) : directRouteSdp(sdp, session.route);
  }

  private sendLocalCandidate(session: ViewerSession | NativeRtpSession, candidate: string | null): void {
    if (session.nativeOnly || !allowsDirectRouteTrickle(candidate, session.route)) return;
    this.deps.signaling.sendIce(session.identity, candidate, session.generation);
    if (candidate === null && 'pc' in session) session.localIceEnded = true;
  }

  private handleIceConnectionState(session: ViewerSession): void {
    if (session.state === 'closed' || session.state === 'livekit-fallback') return;
    const state = session.pc.iceConnectionState;
    if (state === 'connected' || state === 'completed') {
      session.transportConnected = true;
      this.clearDisconnectTimer(session);
      this.confirmMediaReady(session);
    } else if (state === 'disconnected') {
      session.transportConnected = false;
      if (session.disconnectTimer === undefined) {
        session.disconnectTimer = setTimeout(() => {
          session.disconnectTimer = undefined;
          if (session.state === 'p2p' || session.state === 'turn' || session.state === 'negotiating') {
            this.fallback(session, 'ice-disconnected');
          }
        }, P2P_ICE_DISCONNECT_TIMEOUT_MS);
      }
    } else if (state === 'failed') {
      session.transportConnected = false;
      if (session.state === 'negotiating' && this.deps.signaling.isPunchActive?.(session.identity, session.generation)) return;
      this.fallback(session, 'ice-failed');
    } else if (state === 'checking') {
      // A live candidate-pair check is real progress: a slow-but-viable path
      // (fresh relay allocation, asymmetric NAT re-check) gets more time
      // instead of being killed by the fixed first-offer deadline.
      if (session.state === 'negotiating') this.armNegotiationTimer(session);
    } else if (state === 'closed') {
      this.clearTimers(session);
    }
  }

  /**
   * Arms the negotiation deadline. Every ICE progress event (`checking`)
   * re-arms it for `P2P_ICE_NEGOTIATION_PROGRESS_TIMEOUT_MS` from now, but the
   * deadline never moves past `P2P_ICE_NEGOTIATION_MAX_MS` after the first
   * offer — a permanently stuck session still terminates.
   */
  private armNegotiationTimer(session: ViewerSession): void {
    this.clearNegotiationTimer(session);
    const now = this.nowMs();
    if (session.negotiationStartedAt === 0) session.negotiationStartedAt = now;
    const deadline = Math.min(
      session.negotiationStartedAt + (directRouteFamily(session.route) ? P2P_ICE_NEGOTIATION_TIMEOUT_MS : P2P_ICE_NEGOTIATION_MAX_MS),
      now + P2P_ICE_NEGOTIATION_PROGRESS_TIMEOUT_MS
    );
    const delay = Math.max(0, deadline - now);
    session.negotiationTimer = setTimeout(() => {
      session.negotiationTimer = undefined;
      if (session.state === 'negotiating') void this.handleNegotiationTimeout(session);
    }, delay);
  }

  /**
   * The negotiation outlived its deadline. Before permanently falling back,
   * the session gets exactly one automatic re-drive with a fresh PC and fresh
   * ICE credentials: expired TURN credentials or a transient first-attempt
   * failure otherwise strand an asymmetric connection (A→B direct works while
   * B→A does not) on the SFU forever.
   */
  private async handleNegotiationTimeout(session: ViewerSession): Promise<void> {
    if (session.state !== 'negotiating' || session.mediaReadyConfirmed) return;
    if (this.deps.signaling.isPunchActive?.(session.identity, session.generation)) {
      this.clearNegotiationTimer(session);
      session.negotiationTimer = setTimeout(() => { void this.handleNegotiationTimeout(session); }, P2P_ICE_NEGOTIATION_PROGRESS_TIMEOUT_MS);
      return;
    }
    if (session.route === 'ipv4-direct') {
      this.fallback(session, 'negotiation-timeout');
      return;
    }
    if (this.suppressSenderRecovery(session)) return;
    session.lastIceRetry = { reason: 'negotiation-timeout', at: this.nowMs() };
    if (session.autoRetried) {
      this.fallback(session, 'negotiation-timeout');
      return;
    }
    session.autoRetried = true;
    if (this.activeStream === undefined || this.activeOptions === undefined) {
      this.fallback(session, 'negotiation-timeout');
      return;
    }
    const iceConfiguration = await this.resolveIceServers(true).catch(() => undefined);
    // The viewer left, the share stopped, or a retry already replaced this
    // session while the credential refresh was in flight.
    if (this.sessions.get(session.identity) !== session || this.hasHandover(session.identity)
      || session.state !== 'negotiating' || session.mediaReadyConfirmed) return;
    if (iceConfiguration === undefined) {
      this.fallback(session, 'negotiation-timeout');
      return;
    }
    // Replace the stalled session with a fresh PC, fresh credentials and a
    // fresh offer generation; the viewer treats the offer as a renegotiation.
    this.closeSession(session);
    const replacement = this.createSession(session.identity, this.activeStream, this.activeOptions, iceConfiguration, 'negotiation-timeout');
    replacement.autoRetried = true;
    replacement.recoveringTurn = session.recoveringTurn;
    replacement.directEncoderRecoveryAttempted = session.directEncoderRecoveryAttempted;
    replacement.directEncoderRecoveryRetryAt = session.directEncoderRecoveryRetryAt;
    await this.rebalanceBitrates();
    await this.establishSession(replacement);
  }

  private async flushCandidates(session: ViewerSession): Promise<void> {
    const queued = session.queuedCandidates;
    session.queuedCandidates = undefined;
    if (!queued || session.pcClosed) return;
    // Submit the entire backlog to WebRTC's operations chain in arrival order.
    // Yielding after one add lets a new candidate or end marker overtake it.
    await Promise.all(queued.map((init) => this.applyCandidate(session, init)));
  }

  private async updateTransportState(session: ViewerSession): Promise<void> {
    try {
      const report = await session.pc.getStats();
      if (!this.ownsSender(session) || session.pcClosed) return;
      const health = inspectP2pMediaHealth(report);
      if ((session.state === 'negotiating' || session.state === 'p2p' || session.state === 'turn')
        && health.path !== 'unknown') {
        const classifiedState: ViewerSessionState = health.path === 'relay' ? 'turn' : 'p2p';
        if (classifiedState !== session.state) this.transition(session, classifiedState);
      }
      const sender = inspectSenderVideoStats(report);
      this.syncSessionProviderFromStats(session, sender);
      if (!this.hasHandover(session.identity)) await this.adaptEncodingPressure(session, sender);
    } catch {
      // Candidate-pair stats may be briefly unavailable after media-ready.
      // The usable session remains active and later UI stats can classify it.
    }
  }

  private syncSessionProviderFromStats(session: ViewerSession, sender: SenderVideoStats): void {
    if (session.state !== 'turn' || sender.selectedLocalCandidateUrl === undefined) return;
    const provider: P2pTurnProvider | undefined = /^turns?:/i.test(sender.selectedLocalCandidateUrl)
        ? 'coturn'
        : undefined;
    if (provider === undefined || provider === session.turnProvider) return;
    session.turnProvider = provider;
    this.emit();

  }

  /** Keep browser encoders on the SFU resolution-first policy on either ICE path. */
  private async adaptEncodingPressure(session: ViewerSession, sender: SenderVideoStats): Promise<void> {
    if (this.sessions.get(session.identity) !== session || session.pcClosed) return;
    if (session.state !== 'p2p' && session.state !== 'turn') return;
    if (session.state === 'p2p') {
      // Repair the requested direct layer regardless of bitrate, frame rate
      // or limitation label, before considering a bounded encoder re-drive.
      const parameters = session.videoSender?.getParameters();
      const encoding = parameters?.encodings[0];
      const sourceScale = computeResolutionScale(session.videoSender?.track?.getSettings?.() ?? {}, session.options.maxVideoHeight) ?? 1;
      const collapsed = this.hasCollapsedResolution(session, sender);
      const needsRepair = session.senderParametersPending
        || parameters?.degradationPreference !== 'maintain-resolution'
        || encoding?.scaleResolutionDownBy !== sourceScale
        || encoding?.maxBitrate !== session.options.maxBitrate
        || encoding?.maxFramerate !== session.options.frameRate;
      if (needsRepair || collapsed !== session.resolutionProtected) {
        session.resolutionProtected = collapsed;
        await this.applySenderParameters(session);
      }
      const hasOutput = sender.frameWidth !== undefined && sender.frameHeight !== undefined
        && sender.frameWidth > 0 && sender.frameHeight > 0;
      // Rebuilding a flowing share replaces this viewer's remote-control channel.
      session.directLowResolutionSamples = !this.deps.isRemoteControlEngaged?.(session.pc) && collapsed
        && !session.senderParametersPending && this.directOutputCanRecover(session, sender)
        ? session.directLowResolutionSamples + 1 : 0;
      session.directHealthyResolutionSamples = hasOutput && !collapsed
        ? session.directHealthyResolutionSamples + 1 : 0;
      if (session.directHealthyResolutionSamples >= P2P_RESOLUTION_RECOVERY_SAMPLES && !session.directEncoderRecoveryPending) {
        session.directEncoderRecoveryAttempted = false;
      }
      if (session.directLowResolutionSamples >= P2P_RESOLUTION_RECOVERY_SAMPLES
        && !session.directEncoderRecoveryAttempted && !session.directEncoderRecoveryPending
        && this.nowMs() >= (session.directEncoderRecoveryRetryAt ?? 0)) {
        void this.recoverDirectResolution(session);
      }
      return;
    }

    // TURN uses the same scale and degradation policy as Cloudflare SFU.
    // Repair rejected or externally changed parameters without creating another connection.
    const parameters = session.videoSender?.getParameters();
    const encoding = parameters?.encodings[0];
    const sourceScale = computeResolutionScale(session.videoSender?.track?.getSettings?.() ?? {}, session.options.maxVideoHeight) ?? 1;
    if (session.senderParametersPending || parameters?.degradationPreference !== 'maintain-resolution'
      || encoding?.scaleResolutionDownBy !== sourceScale || encoding?.maxBitrate !== session.options.maxBitrate
      || encoding?.maxFramerate !== session.options.frameRate) await this.applySenderParameters(session);
  }

  private hasCollapsedResolution(session: ViewerSession, sender: SenderVideoStats): boolean {
    const sourceSettings = session.videoSender?.track?.getSettings?.() ?? {};
    const sourceWidth = sourceSettings.width;
    const sourceHeight = sourceSettings.height;
    const outputWidth = sender.frameWidth;
    const outputHeight = sender.frameHeight;
    if (sourceWidth === undefined || sourceHeight === undefined
      || outputWidth === undefined || outputHeight === undefined
      || sourceWidth <= 0 || sourceHeight <= 0 || outputWidth <= 0 || outputHeight <= 0) return false;
    const direct = session.state === 'p2p';
    const minimumSourceShortSide = Math.min(direct ? session.options.maxVideoHeight ?? 1080 : 720, Math.min(sourceWidth, sourceHeight));
    return Math.min(outputWidth, outputHeight) < minimumSourceShortSide * (direct ? 0.95 : 0.8);
  }

  private directOutputCanRecover(session: ViewerSession, sender: SenderVideoStats): boolean {
    if (sender.qualityLimitationReason === 'cpu' || !(sender.framesPerSecond !== undefined && sender.framesPerSecond > 0)) return false;
    const captureFps = session.videoSender?.track?.getSettings?.().frameRate ?? session.options.frameRate;
    return sender.qualityLimitationReason === 'none'
      || sender.framesPerSecond >= Math.min(captureFps, session.options.frameRate) * 0.85
      || (sender.availableOutgoingBitrateBps ?? 0) >= session.options.maxBitrate;
  }

  /** Equivalent to the useful part of a manual transport toggle, for one viewer. */
  private async recoverDirectResolution(session: ViewerSession): Promise<void> {
    session.directEncoderRecoveryPending = true;
    let replaced = false;
    try {
      // Keep the existing stream alive until fresh credentials are available.
      const configuration = await this.resolveIceServers(true).catch(() => undefined);
      if (!configuration || this.hasHandover(session.identity) || this.sessions.get(session.identity) !== session || session.pcClosed
        || session.state !== 'p2p' || !this.activeStream || !this.activeOptions
        || this.deps.isRemoteControlEngaged?.(session.pc)) return;
      const latestReport = await session.pc.getStats();
      if (inspectP2pMediaHealth(latestReport).path !== 'direct') return;
      const latest = inspectSenderVideoStats(latestReport);
      if (!this.hasCollapsedResolution(session, latest) || !this.directOutputCanRecover(session, latest)) return;
      if (this.hasHandover(session.identity) || this.sessions.get(session.identity) !== session || session.pcClosed || session.state !== 'p2p'
        || !this.activeStream || !this.activeOptions || this.deps.isRemoteControlEngaged?.(session.pc)) return;
      this.closeSession(session);
      const replacement = this.createSession(session.identity, this.activeStream, this.activeOptions, configuration, 'encoder-recovery');
      replaced = true;
      // A persistent hardware/codec limit must not cause endless renegotiation.
      replacement.directEncoderRecoveryAttempted = true;
      this.emit();
      await this.rebalanceBitrates();
      await this.establishSession(replacement);
    } catch {
      // A failed probe/write keeps the usable old stream whenever possible.
    } finally {
      session.directEncoderRecoveryPending = false;
      if (!replaced && this.sessions.get(session.identity) === session && !session.pcClosed) {
        if (this.deps.isRemoteControlEngaged?.(session.pc)) {
          session.directLowResolutionSamples = 0;
        } else {
          // Back off after a failed recovery probe while the old stream can still run.
          session.directEncoderRecoveryRetryAt = this.nowMs() + P2P_RESOLUTION_RECOVERY_RETRY_MS;
        }
      }
    }
  }

  /** Applies this active viewer's fair share without disturbing other sessions. */
  private async applySenderParameters(session: ViewerSession): Promise<void> {
    session.senderParameterTail = session.senderParameterTail.then(async () => {
      if (session.videoSender === undefined || session.pcClosed) return;
      try {
        const { options } = session;
        const scale = computeResolutionScale(session.videoSender.track?.getSettings?.() ?? {}, options.maxVideoHeight) ?? 1;
        await setScreenVideoEncoding(session.videoSender, {
          maxBitrate: options.maxBitrate, maxFramerate: options.frameRate, scaleResolutionDownBy: scale
        }, session.pc.remoteDescription?.type === 'answer' ? session.codecSelection : undefined);
        session.senderParametersPending = false;
      } catch {
        session.senderParametersPending = true;
        // Bitrate tuning is best-effort; a failure must not kill the session or
        // poison the tail, so a later rebalance can retry with fresh parameters.
      }
    });
    await session.senderParameterTail;
  }

  private armTransportMonitor(session: ViewerSession): void {
    session.stopTransportMonitor?.();
    session.stopTransportMonitor = this.scheduleTransportChecks(
      () => this.queueTransportStateUpdate(session),
      1_000
    );
  }

  private async queueTransportStateUpdate(session: ViewerSession): Promise<void> {
    session.transportSampleTail = session.transportSampleTail
      .then(() => this.updateTransportState(session))
      .catch(() => undefined);
    await session.transportSampleTail;
  }


  private async rebalanceBitrates(): Promise<void> {
    const selected = this.activeOptions;
    if (selected === undefined) return;
    const active = [...this.sessions.values(), ...this.handoverAlternates.values()].filter((session): session is ViewerSession =>
      'pc' in session && !session.pcClosed && (session.state === 'negotiating' || session.state === 'p2p' || session.state === 'turn'));
    const native = this.allNativeSenders().filter(session => session.state !== 'closed');
    const sendersPerViewer = new Map<string, number>();
    for (const { identity } of [...active, ...native]) {
      sendersPerViewer.set(identity, (sendersPerViewer.get(identity) ?? 0) + 1);
    }
    const viewerCount = sendersPerViewer.size;
    if (viewerCount === 0) return;
    const fairShare = Math.floor(P2P_TOTAL_UPLINK_BUDGET_BPS / viewerCount);
    const perViewer = Math.min(selected.maxBitrate, fairShare);
    const viewerCap = selected.maxBitrate >= P2P_VIEWER_BITRATE_FLOOR * viewerCount
      ? Math.max(P2P_VIEWER_BITRATE_FLOOR, perViewer)
      : perViewer;
    // Two overlapping routes to a viewer share its video budget. Equal caps let
    // a quality handover compare both paths at the same offered bitrate.
    const perSender = ({ identity }: SenderSession) => Math.floor(viewerCap / (sendersPerViewer.get(identity) ?? 1));
    for (const session of native) {
      session.maxBitrate = perSender(session);
      session.peer.bitrate(session.maxBitrate);
    }
    await Promise.all(active.map(async session => {
      session.options = { ...selected, maxBitrate: perSender(session) };
      await this.applySenderParameters(session);
    }));
  }

  private async applyCandidate(session: ViewerSession, init: RTCIceCandidateInit | undefined): Promise<void> {
    try {
      if (init === undefined) {
        await session.pc.addIceCandidate(undefined); // end-of-candidates (candidate: null on the wire)
      } else {
        await session.pc.addIceCandidate(withDefaultIceMediaLine(init, session.pc.remoteDescription?.sdp));
      }
    } catch {
      // Stale or un-matchable candidates are common with trickle ICE; ignore per candidate.
      if (init?.candidate) session.remoteCandidateErrors = incrementIceCounter(session.remoteCandidateErrors);
    }
  }

  private fallback(session: ViewerSession, reason: ScreenIceRetryReason): void {
    if (session.pcClosed || session.state === 'closed' || session.state === 'livekit-fallback'
      || this.suppressSenderRecovery(session)) return;
    this.deps.onMediaRecovery?.(reason, session.generation);
    if (session.route === 'ipv4-direct') {
      this.handleRetry(session.identity, session.generation, 'turn');
      return;
    }
    if (session.state === 'turn' || session.recoveringTurn) {
      if (session.state === 'negotiating') {
        this.clearNegotiationTimer(session);
        if (session.disconnectTimer === undefined) {
          session.disconnectTimer = setTimeout(() => {
            session.disconnectTimer = undefined;
            void this.recoverTurnSession(session, reason);
          }, P2P_ICE_DISCONNECT_TIMEOUT_MS);
        }
        return;
      }
      void this.recoverTurnSession(session, reason);
      return;
    }
    this.clearTimers(session);
    this.closePc(session, reason);
    this.transition(session, 'livekit-fallback');
    this.deps.onViewerFallback?.(session.identity);
  }

  private async recoverTurnSession(session: ViewerSession, reason: ScreenIceRetryReason): Promise<void> {
    const ownsRecoveringSession = () => this.sessions.get(session.identity) === session && !session.pcClosed
      && !this.hasHandover(session.identity)
      && (session.state === 'turn' || (session.state === 'negotiating' && session.recoveringTurn));
    if (session.recoveryPending || !ownsRecoveringSession()) return;
    session.lastIceRetry = { reason, at: this.nowMs() };
    session.recoveryPending = true;
    this.clearNegotiationTimer(session);
    this.clearDisconnectTimer(session);
    const configuration = await this.resolveIceServers(true).catch(() => undefined);
    session.recoveryPending = false;
    if (!ownsRecoveringSession() || !this.activeStream || !this.activeOptions) return;
    if (configuration === undefined) {
      // The API can be unreachable during the same outage as ICE. Do not
      // strand the viewer just because the first credential refresh failed.
      session.disconnectTimer = setTimeout(() => {
        session.disconnectTimer = undefined;
        if (ownsRecoveringSession()) void this.recoverTurnSession(session, reason);
      }, P2P_ICE_DISCONNECT_TIMEOUT_MS);
      return;
    }
    this.closeSession(session);
    const replacement = this.createSession(session.identity, this.activeStream, this.activeOptions, configuration, reason);
    replacement.recoveringTurn = true;
    this.emit();
    await this.rebalanceBitrates();
    await this.establishSession(replacement);
  }

  private closeSession(session: ViewerSession): void {
    this.clearTimers(session);
    this.closePc(session);
  }

  private bindBrowserPunch(session: ViewerSession, sdp: string): void {
    if (session.route === 'turn' || this.deps.iceTransportPolicy === 'relay') return;
    this.deps.signaling.registerPunch?.(session.identity,session.generation,'sharer',sdp,
      browserPunchPath(session.pc,'sharer',() => !!session.remoteControl?.detach && session.remoteControl.channel.readyState === 'open'),session.route === 'ipv4-direct');
  }

  private closePc(session: ViewerSession, reason?: string): void {
    if (session.pcClosed) return;
    this.deps.signaling.releasePunch?.(session.identity, session.generation, reason);
    session.pcClosed = true;
    clearTimeout(session.iceRestartAttempt?.timer);
    this.detachSenderControl(session);
    try {
      session.pc.close();
    } catch {
      // Already closed by the browser; nothing to do.
    }
  }

  private clearTimers(session: ViewerSession): void {
    this.clearNegotiationTimer(session);
    this.clearDisconnectTimer(session);
    session.stopTransportMonitor?.();
    session.stopTransportMonitor = undefined;
  }

  private clearDisconnectTimer(session: ViewerSession): void {
    if (session.disconnectTimer !== undefined) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = undefined;
    }
  }

  private clearNegotiationTimer(session: ViewerSession): void {
    if (session.negotiationTimer !== undefined) {
      clearTimeout(session.negotiationTimer);
      session.negotiationTimer = undefined;
    }
  }

  private transition(session: ViewerSession, state: ViewerSessionState): void {
    session.state = state;
    if (this.activeSender(session.identity) === session) {
      this.emit();
      void this.rebalanceBitrates();
    }

  }


  private allViewersClosed(): boolean {
    const sessions = [...this.sessions.values(), ...this.nativeSessions.values()];
    return sessions.length > 0 && sessions.every(session => session.state === 'closed');
  }

  setExternalRawVideoDemand(required: boolean): Promise<void> {
    this.externalRawVideoDemand = required;
    return this.updateNativePreviewRate() ?? Promise.resolve();
  }

  private updateNativePreviewRate(): Promise<void> | undefined {
    const track = this.activeStream?.getVideoTracks()[0];
    const source = track && (getNativeRtpSource(track) ?? getNativeNvencSource(track));
    if (!source?.setRawFrameRate) return;
    const active = [...this.sessions.values(), ...this.handoverAlternates.values()].filter(session =>
      'pc' in session && !session.pcClosed && session.state !== 'closed' && session.state !== 'livekit-fallback');
    const previewOnly = !this.externalRawVideoDemand && active.length === 0
      && (('texturePreview' in source && source.texturePreview)
        || [...this.nativeSessions.values()].some(session => session.ready && (session.state === 'p2p' || session.state === 'turn')));
    return source.setRawFrameRate(previewOnly ? 15 : 'full');
  }

  private emit(): void {
    void this.updateNativePreviewRate();
    const snapshot = this.getViewerStates();
    for (const listener of this.listeners) listener(snapshot);
  }
}


function preferScreenAudioRed(pc: RTCPeerConnection, sender: RTCRtpSender): void {
  // Offer only codecs actually exposed by this browser. Preserve the other
  // codecs and their order for older receivers and keep voice independent.
  try {
    const audio = pc.getTransceivers?.().find(item => item.sender === sender);
    if (!audio?.setCodecPreferences || typeof RTCRtpSender === 'undefined') return;
    const codecs = RTCRtpSender.getCapabilities?.('audio')?.codecs ?? [];
    const opus = codecs.findIndex(c => c.mimeType.toLowerCase() === 'audio/opus');
    const red = codecs.findIndex(c => c.mimeType.toLowerCase() === 'audio/red' && c.clockRate === 48_000);
    if (opus < 0 || red <= opus) return;
    const ordered = [...codecs];
    ordered.splice(opus, 0, ...ordered.splice(red, 1));
    audio.setCodecPreferences(ordered);
  } catch { /* Leave unsupported WebViews on negotiated Opus. */ }
}

/**
 * Configures Opus codec in the SDP for high-fidelity stereo audio and higher bitrate.
 * If the SDP does not contain Opus (e.g. mock test SDP), it is returned unchanged.
 */
export function configureOpusSdp(sdp: string): string {
  const opusMatch = sdp.match(/a=rtpmap:(\d+)\s+opus\/48000\/2/i);
  if (!opusMatch) return sdp;
  const pt = opusMatch[1];
  const fmtpRegex = new RegExp(`a=fmtp:${pt}\\s+(.*)`);
  if (fmtpRegex.test(sdp)) {
    return sdp.replace(fmtpRegex, (_match, params) => {
      const existing = params.split(';').map((p: string) => p.trim());
      const additions = ['stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=128000'];
      for (const add of additions) {
        const key = add.split('=')[0];
        if (!existing.some((p: string) => p.startsWith(`${key}=`))) {
          existing.push(add);
        }
      }
      return `a=fmtp:${pt} ${existing.join(';')}`;
    });
  }
  return sdp.replace(opusMatch[0], `${opusMatch[0]}\r\na=fmtp:${pt} minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000`);
}

function defaultFetchIceServers(slug: string): () => Promise<P2pIceServerConfiguration> {
  return async () => {
    const response = await apiRequest<P2pIceServerConfiguration>(
      `/meetings/${encodeURIComponent(slug)}/ice-servers`,
      IceServersResponseSchema
    );
    return response;
  };
}

export function createP2pShareController(dependencies: P2pShareControllerDependencies): P2pShareController {
  return new P2pShareControllerImpl(dependencies);
}
