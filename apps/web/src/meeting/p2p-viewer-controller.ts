import {
  P2P_ICE_DISCONNECT_TIMEOUT_MS,
  P2P_ICE_NEGOTIATION_MAX_MS,
  P2P_ICE_NEGOTIATION_TIMEOUT_MS,
  P2P_RTP_STALL_TIMEOUT_MS,
  type P2pHandover, type P2pHandoverRoute, type P2pRecoveryRoute, type P2pTurnProvider
} from '@meeting/contracts';
import { MotionDeliveryWindow } from './motion-delivery.js';
import { ProjectPeerReceiver } from './software-media/peer-receiver.js';
import type { ProjectStats } from './software-media/encoder.js';

import { inspectP2pMediaHealth, normalizedIpAddress, type P2pMediaHealth } from './p2p-media-health.js';
import { changeScreenTrack } from './screen-stream.js';
import { ScreenPlayout } from './screen-playout.js';
import { InteractiveVideoPlayout } from './interactive-video-playout.js';
import { AndroidScreenPlayout, supportsAndroidScreenPlayout } from './android-screen-playout.js';
import type { ClientHost } from '../client/host-bridge.js';
import { NativeScreenPeer, offersNativeRtpVideo, windowsScreenReceiver, type ViewerControlChannel,
  type ViewerControlPeer } from './native-screen-peer.js';
import { DirectMediaQualityComparison, directRttBudgetMs, repairPressure,
  type DirectMediaComparisonResult, type DirectQualityMode } from './p2p-direct-quality.js';
import { advertiseHevcDataChannel, hasActiveMedia, readHevcLevel, readRtpVideoEncoder, supportsHevcDataChannel,
  supportsNativeRtpRetry, withIndependentNativeScreenAudio } from './native-screen-sdp.js';
import { preferEfficientAv1Decoding, supportsHevcWebCodecs } from './screen-video-decoding.js';
import { browserPunchPath, supportsNativeProbeRounds, type DirectQualityRecord, type PunchHooks,
  type PunchRetryRound, type PunchRoundWindow } from './p2p-punch.js';
import {
  belongsToIceGather, deserializeIceCandidate, hasIceRestartSdp, iceRestartGeneration,
  allowsDirectRouteTrickle, directIceServers, directRouteFamily, directRouteSdp, isNativeOnlyHandover, readRecoveryRoute,
  handoverAttemptId, handoverBaseGeneration, iceUsernameFragments, IPv6RouteCandidates, type IPv6Exclusion,
  serializeIceCandidate, supportsHandoverAttempts,
  stripHandoverIceCandidates, supportsQualityHandover, supportsRouteHandover, withDefaultIceMediaLine
} from './p2p-ice.js';
import { viewerLinkKey, type ScreenQualitySource } from './screen-share-quality.js';
import { iceElapsedMs, incrementIceCounter, type ScreenIceAttemptReason,
  type ScreenIcePolicyReason, type ScreenIceRetryReason } from './screen-ice-diagnostics.js';
import { configureOpusSdp } from './p2p-share-controller.js';
import { advertiseRemoteControl, advertiseRemoteCursor, advertiseRemoteMotion, createRemoteMotionChannel, hasRemoteControl, hasRemoteCursor, hasRemoteMotion, parseRemoteControlMessage,
  REMOTE_CONTROL_CHANNEL, REMOTE_CONTROL_CHANNEL_OPTIONS } from './remote-control-protocol.js';
import { CONTROL_LABEL, MEDIA_LABEL } from './software-media/protocol.js';
import { markNativePlaybackStream } from './software-media/frame-cadence.js';

export type ViewerP2pState = 'idle' | 'negotiating' | 'p2p' | 'turn' | 'livekit';

export interface P2pViewerVideoStatsSource extends Pick<ScreenQualitySource, 'key' | 'rtpVideoEncoder'> {
  track?: MediaStreamTrack;
  generation?: string;
  transport: 'p2p' | 'turn' | 'negotiating';
  turnProvider?: P2pTurnProvider;
  getReport(): Promise<RTCStatsReport | undefined>;
}

const P2P_QUALITY_MIN_INTERVAL_PACKETS = 20;
const P2P_QUALITY_LOSS_THRESHOLD = 0.15;
const P2P_QUALITY_BAD_SAMPLE_LIMIT = 8;
const P2P_QUALITY_PROBE_SAMPLE_LIMIT = 3;
const P2P_QUALITY_FIRST_PROBE_MS = 12_000;
const P2P_QUALITY_COOLDOWN_MS = 120_000;
const P2P_QUALITY_COMPARISON_MS = 8_000;
const P2P_EARLY_ICE_MAX_CANDIDATES = 32;
const P2P_RECENT_OFFER_LIMIT = 64;
const P2P_ROUTE_RETRY_INTERVAL_MS = 2_000;
const P2P_INITIAL_RELAY_DELAY_MS = 5_000;
const P2P_DIRECT_RETRY_MIN_DELAY_MS = 5_000;
// The normal Auto punch has three rounds and a capability discovery window.
const P2P_INITIAL_PUNCH_MAX_MS = 355_000;
const P2P_AUTO_RETRY_DELAYS_MS = [2_000, 30_000, 60_000] as const;

/**
 * Minimal signaling surface the viewer controller needs. `P2pSignalingClient`
 * satisfies it structurally, so tests can inject a fake without a WebSocket.
 */
export interface P2pViewerSignaling extends PunchHooks {
  sendAnswer(to: string, sdp: string, generation?: string): void;
  sendIce(to: string, candidate: string | null, generation?: string): void;
  sendMediaReady(to: string, generation?: string): void;
  sendRetry(to: string): void;
  sendRouteRetry?(to: string, generation: string, route: P2pRecoveryRoute): boolean;
  supportsHandover?(): boolean;
  supportsQualityHandover?(): boolean;
  sendHandover?(to: string, message: P2pHandover): boolean;
  sendIceRestart?(to: string, generation: string): boolean;
  resumeConnection?(): void;
  sendBye(to: string, reason?: string): void;
}

export type ViewerTurnSwitchState = 'available' | 'switching' | 'failed' | 'pinned';

export interface P2pViewerControllerDependencies {
  getPlaybackElement?: () => HTMLVideoElement | null;
  attachRemoteControl?: (channel: ViewerControlChannel, pc: ViewerControlPeer, getStream: () => MediaStream | undefined,
    options?: { supportsLocalCursor?: boolean; motionChannel?: ViewerControlChannel; initialAvailability?: boolean }) => () => void;
  isRemoteControlEngaged?: (peer: ViewerControlPeer) => boolean;
  /** Only a granted, live control session may change the presentation delay. */
  isRemoteControlActive?: (peer: ViewerControlPeer) => boolean;
  /** Personal devices may use immediate presentation on a healthy TURN path. */
  allowRelayedControlPlayout?: boolean;
  /** Check AV1 decoding performance before accepting screen video on Android. */
  preferEfficientAv1?: boolean;
  /** Synchronize Android meeting audio with the screen even when control is available. */
  preserveScreenAudioSync?: boolean;
  /** WebView2 can use WebCodecs when its native RTP answer rejects HEVC. */
  preferHevcDataChannel?: boolean;
  /** Accept the legacy screen-media DataChannels in addition to RTP. */
  allowProjectMedia?: boolean;
  onProjectMediaError?: (message: string) => void;
  /** PC factory; defaults to `window.RTCPeerConnection` with the given ICE servers and policy. */
  createPeerConnection?: (iceServers: RTCIceServer[], iceTransportPolicy?: RTCIceTransportPolicy) => RTCPeerConnection;
  nativeReceiver?: () => ClientHost | undefined;
  /** ICE policy for the next peer connection. `relay` forces TURN. */
  iceTransportPolicy?: RTCIceTransportPolicy;
  icePolicyReason?: ScreenIcePolicyReason;
  turnProvider?: P2pTurnProvider;
  /** Fired once when the viewer moves to `livekit` (the caller subscribes the LiveKit screen track). */
  onFallback?: () => void;
  /** Requests the LiveKit handover; invoke `complete` only after its first frame is rendered. */
  onFallbackRequested?: (complete: () => void) => void;
  /** Called before replacing an accepted peer connection or requesting recovery. */
  onPeerRecovery?: (details?: { hasDecodedVideo: true }) => void;
  onMediaRecovery?: (reason: ScreenIceRetryReason, generation?: string) => void;
  healthSampleIntervalMs?: number;
  now?: () => number;
  scheduleHealthChecks?: (check: () => Promise<void>, intervalMs: number) => () => void;
}

interface ViewerPcSession {
  route?: P2pHandoverRoute | 'auto';
  supportsHandover?: boolean;
  supportsHandoverAttempts?: boolean;
  supportsQualityHandover?: boolean;
  supportsNativeProbeRounds?: boolean;
  nativeOnly?: boolean;
  qualityCandidate?: boolean;
  ipv6Candidates: IPv6RouteCandidates;
  qualityFamily?: 'IPv4' | 'IPv6';
  qualityPair?: string;
  qualityMode?: DirectQualityMode;
  qualityVideo?: P2pMediaHealth['inboundVideo'];
  qualityDegradedSamples?: number;
  qualityDegradedSince?: number;
  initialRelayTimer?: ReturnType<typeof setTimeout>;
  lastDirectMediaAt?: number;
  nextPunchAttemptAt?: number;
  requestedRoute?: { route: P2pRecoveryRoute; generation: string };
  routeRecoveryCancelled?: boolean;
  routeTimer?: ReturnType<typeof setTimeout>;
  probeDeadlineTimer?: ReturnType<typeof setTimeout>;
  ipv4DeliveredVideo?: boolean;
  lastQualityAt?: number;
  lastIpv6Pair?: string;
  ipv6LossSince?: number;
  ipv6LossSamples: number;
  delivery?: MotionDeliveryWindow;
  deliveryConfirmation?: ReturnType<typeof setTimeout>;
  project?: ProjectPeerReceiver;
  pc: RTCPeerConnection | NativeScreenPeer;
  rtpVideoEncoder?: ScreenQualitySource['rtpVideoEncoder'];
  assembleScreenTracks?: boolean;
  splitNativeAudio?: boolean;
  screenPlayout?: ScreenPlayout;
  synchronizedScreenAudio?: boolean;
  nativeVideoRejected?: boolean;
  hevcDataChannel?: boolean;
  rtpScreenAudio?: MediaStreamTrack;
  supportsNativeRtpRetry?: boolean;
  iceTransportPolicy: RTCIceTransportPolicy;
  startedAt: number;
  attemptReason: ScreenIceAttemptReason;
  localCandidateErrors: number;
  iceServerUnreachableErrors?: number;
  remoteCandidateErrors: number;
  recoveryReason?: ScreenIceRetryReason;
  turnProvider: P2pTurnProvider;
  generation?: string;
  supportsIceRestart?: boolean;
  iceRestartRequested?: boolean;
  iceRestartApplying?: boolean;
  localIceEnded?: boolean;
  restartLocalIceFragments?: Set<string>;
  queuedLocalCandidates?: Array<string | null>;
  pcClosed: boolean;
  detachRemoteControl?: () => void;
  controlChannel?: ViewerControlChannel;
  motionChannel?: ViewerControlChannel;
  supportsLocalCursor?: boolean;
  initialControlAvailability?: boolean;
  stopWatchingControlAvailability?: () => void;
  queuedCandidates: Array<RTCIceCandidateInit | undefined>;
  mediaTimer?: ReturnType<typeof setTimeout>;
  disconnectTimer?: ReturnType<typeof setTimeout>;
  recoveryTimer?: ReturnType<typeof setTimeout>;
  recoveringPeer?: boolean;
  stream?: MediaStream;
  videoTrack?: MediaStreamTrack;
  videoReceiver?: RTCRtpReceiver;
  interactivePlayout?: InteractiveVideoPlayout;
  androidPlayout?: AndroidScreenPlayout;
  stopHealthMonitor?: () => void;
  lastBytesReceived: number;
  lastFramesDecoded: number;
  directMediaPair?: string;
  lastProgressAt: number;
  lastPacketsReceived?: number;
  lastPacketsLost?: number;
  lastFreezeCount?: number;
  poorQualitySamples: number;
  mediaReadySent: boolean;
  healthSampleTail: Promise<void>;
  fallbackPending: boolean;
  /** One bounded media-timer extension while ICE is still making progress. */
  mediaTimerExtended: boolean;
}

interface ViewerHandover {
  base: ViewerPcSession;
  route: P2pHandoverRoute;
  initial: boolean;
  deadline: number;
  timer?: ReturnType<typeof setTimeout>;
  prepared: boolean;
  attemptId?: string;
  selectBaseFirst?: boolean;
  directRetry?: DirectRetry;
  retryAfterTurn?: DirectRetry;
  quality?: QualityHandover;
  manualTurn?: true;
}

interface QualityRoute {
  route: 'ipv4-direct' | 'ipv6-direct';
  nativeRound?: PunchRetryRound;
  exclude?: IPv6Exclusion;
}

interface QualityHandover {
  comparison: DirectMediaQualityComparison;
  remaining: QualityRoute[];
  exclude?: IPv6Exclusion;
  nativeRetryAt: number;
  nativeOnly: boolean;
  recoverOnFailure: boolean;
  compareUntil?: number;
  lastResult?: DirectMediaComparisonResult;
  lastReady?: { health: P2pMediaHealth; at: number };
}

interface DirectRetry {
  /** Only scheduled follow-up rounds carry a punch round number. */
  round?: PunchRetryRound;
  at: number;
}

/**
 * Viewer-side P2P screen-share controller for the current sharer
 * (`idle -> negotiating -> p2p|turn`). An optional background peer can
 * establish media while the selected peer continues playback and control.
 * Only an explicit user SFU selection moves the viewer to `livekit`.
 *
 * The controller never sends offers; it answers the sharer's offer, trickle-ICEs
 * over the signaling channel, and collects the incoming screen audio/video into
 * one `MediaStream`. Peer sessions request a fresh offer when:
 * - no video RTP arrives within `P2P_ICE_NEGOTIATION_TIMEOUT_MS` of the answer,
 * - ICE stays `disconnected` for `P2P_ICE_DISCONNECT_TIMEOUT_MS`, or
 * - ICE reaches `failed`.
 *
 * Recovery retains the transport preference and last picture while retrying
 * at a bounded rate. Explicit SFU selection sends `bye` and keeps the old peer
 * connection until the SFU first-frame handover completes.
 *
 * An ordinary offer from the current sharer can re-drive negotiation after
 * reconnect. A supplemental offer has its own generation and can only
 * replace the selected peer after its video decodes.
 */
export class P2pViewerController {
  private readonly allowProjectMedia: boolean;
  private readonly preferEfficientAv1: boolean;
  private readonly preserveScreenAudioSync: boolean;
  private readonly preferHevcDataChannel: boolean;
  private readonly onProjectMediaError?: (message: string) => void;
  private readonly getPlaybackElement?: () => HTMLVideoElement | null;
  private readonly attachRemoteControl?: P2pViewerControllerDependencies['attachRemoteControl'];
  private readonly isRemoteControlActive?: P2pViewerControllerDependencies['isRemoteControlActive'];
  private readonly allowRelayedControlPlayout: boolean;
  private readonly isRemoteControlEngaged?: P2pViewerControllerDependencies['isRemoteControlEngaged'];
  private readonly createPeerConnection: (iceServers: RTCIceServer[], policy: RTCIceTransportPolicy) => RTCPeerConnection;
  private readonly nativeReceiver: () => ClientHost | undefined;
  private nativeReceiverFailed = false;
  private iceTransportPolicy: RTCIceTransportPolicy;
  private readonly relayPolicyReason: ScreenIcePolicyReason;
  private turnProvider: P2pTurnProvider;
  private readonly onFallback?: () => void;
  private readonly onFallbackRequested?: (complete: () => void) => void;
  private readonly onPeerRecovery?: P2pViewerControllerDependencies['onPeerRecovery'];
  private readonly onMediaRecovery?: P2pViewerControllerDependencies['onMediaRecovery'];
  private readonly healthSampleIntervalMs: number;
  private readonly now: () => number;
  private readonly scheduleHealthChecks: (check: () => Promise<void>, intervalMs: number) => () => void;
  private readonly listeners = new Set<(state: ViewerP2pState) => void>();
  private state: ViewerP2pState = 'idle';
  private sharerIdentity?: string;
  private session?: ViewerPcSession;
  private background?: ViewerPcSession;
  private handover?: ViewerHandover;
  private improvingAutoProbe = false;
  private turnSwitchFailed = false;
  private stream: MediaStream | null = null;
  private earlyIce?: { from: string; generation?: string; candidates: Array<string | null> };
  private lastRecoveryRequestAt?: number;
  private lastIceRetry?: { reason: ScreenIceRetryReason; at: number };
  private autoRetryTimer?: ReturnType<typeof setTimeout>;
  private autoRetryAttempt = 0;
  private directStableSince?: number;
  private nextQualityProbeAt = 0;
  private desiredRoute?: P2pRecoveryRoute;
  private ipv4Deadline?: number;
  private readonly recentOffers = new Set<string>();
  private latestOfferGeneration?: string;
  private explicitSfu = false;
  private closed = false;

  constructor(
    private readonly signaling: P2pViewerSignaling,
    private iceServers: RTCIceServer[],
    dependencies: P2pViewerControllerDependencies = {}
  ) {
    const createPeerConnection = dependencies.createPeerConnection
      ?? ((servers, policy) => new RTCPeerConnection({ iceServers: servers, iceTransportPolicy: policy }));
    this.createPeerConnection = createPeerConnection;
    this.nativeReceiver = dependencies.nativeReceiver ?? windowsScreenReceiver;
    this.iceTransportPolicy = dependencies.iceTransportPolicy ?? 'all';
    this.relayPolicyReason = dependencies.icePolicyReason ?? 'viewer-turn';
    this.turnProvider = dependencies.turnProvider ?? 'coturn';
    this.onFallback = dependencies.onFallback;
    this.allowProjectMedia = dependencies.allowProjectMedia ?? true;
    this.preferEfficientAv1 = dependencies.preferEfficientAv1 ?? false;
    this.preserveScreenAudioSync = dependencies.preserveScreenAudioSync ?? false;
    this.preferHevcDataChannel = dependencies.preferHevcDataChannel ?? false;
    this.onProjectMediaError = dependencies.onProjectMediaError;
    this.getPlaybackElement = dependencies.getPlaybackElement;
    this.attachRemoteControl = dependencies.attachRemoteControl;
    this.isRemoteControlEngaged = dependencies.isRemoteControlEngaged;
    this.isRemoteControlActive = dependencies.isRemoteControlActive;
    this.allowRelayedControlPlayout = dependencies.allowRelayedControlPlayout ?? false;
    this.onFallbackRequested = dependencies.onFallbackRequested;
    this.onPeerRecovery = dependencies.onPeerRecovery;
    this.onMediaRecovery = dependencies.onMediaRecovery;
    this.healthSampleIntervalMs = dependencies.healthSampleIntervalMs ?? 1_000;
    this.now = dependencies.now ?? Date.now;
    this.scheduleHealthChecks = dependencies.scheduleHealthChecks ?? ((check, intervalMs) => {
      const timer = setInterval(() => { void check(); }, intervalMs);
      return () => clearInterval(timer);
    });
  }

  /**
   * Accepts an offer from the current sharer and answers it. Offers from anyone
   * else are ignored (the server already enforces this; this is a client-side
   * double check). A validated supplemental offer leaves the selected peer
   * in place while its replacement negotiates.
   */
  async acceptOffer(from: string, sdp: string, generation?: string): Promise<void> {
    if (this.closed) return;
    if (this.sharerIdentity === undefined) this.sharerIdentity = from;
    if (from !== this.sharerIdentity) return;
    if (this.explicitSfu) return;
    if (hasIceRestartSdp(sdp, 'probe')) {
      const session = this.session;
      if (session?.iceRestartRequested && this.state === 'turn' && this.iceTransportPolicy === 'all' && session.iceTransportPolicy === 'all'
        && session.generation !== undefined && generation === iceRestartGeneration(session.generation)) {
        await this.applyIceRestartOffer(session, sdp, generation);
      }
      return;
    }
    const advertisedRoute = readRecoveryRoute(sdp);
    const handoverBase = handoverBaseGeneration(sdp);
    const handover = this.handover;
    if (handoverBase !== undefined) {
      if (!generation || !handover?.prepared || handover.base !== this.session || this.background
        || handover.base.generation !== handoverBase || handover.route !== advertisedRoute
        || handover.attemptId !== handoverAttemptId(sdp)
        || !!handover.quality?.nativeOnly !== isNativeOnlyHandover(sdp)
        || !this.canHandover(handover.base, handover.manualTurn) || !this.recordNewOffer(generation)) return;
      const candidate = this.createSession('remote-offer', generation, handover.route, sdp, handover.quality?.exclude);
      candidate.supportsHandover = supportsRouteHandover(sdp);
      candidate.supportsHandoverAttempts = supportsHandoverAttempts(sdp);
      candidate.supportsQualityHandover = supportsQualityHandover(sdp);
      candidate.supportsNativeProbeRounds = supportsNativeProbeRounds(sdp);
      candidate.nativeOnly = handover.quality?.nativeOnly;
      candidate.qualityCandidate = handover.quality !== undefined;
      this.background = candidate;
      if (directRouteFamily(handover.route)) handover.deadline = this.now() + P2P_ICE_NEGOTIATION_TIMEOUT_MS;
      this.scheduleHandoverCheck(handover);
      await this.answerOffer(candidate, sdp);
      return;
    }
    if (advertisedRoute === 'ipv6-direct' || (generation !== undefined && !this.recordNewOffer(generation))) return;
    if (handover && this.session?.mediaReadySent) return;
    const precedingSession = this.session;
    const requestedRoute = this.desiredRoute;
    const followingIpv4 = requestedRoute === 'ipv4-direct'
      || (precedingSession?.route === 'ipv4-direct' && !precedingSession.routeRecoveryCancelled);
    // A TURN offer can complete an IPv4 recovery initiated by either endpoint.
    // A delayed incompatible offer never replaces the receiving peer.
    if (this.iceTransportPolicy === 'all' && precedingSession && requestedRoute && requestedRoute !== advertisedRoute
      && !(requestedRoute === 'ipv4-direct' && advertisedRoute === 'turn')) {
      if (generation !== undefined) {
        this.latestOfferGeneration = generation;
        this.requestRecoveryRoute(precedingSession, requestedRoute);
      }
      return;
    }
    if (this.iceTransportPolicy === 'all' && advertisedRoute === 'turn' && requestedRoute !== 'turn' && !followingIpv4) return;
    const route = this.iceTransportPolicy === 'all' ? advertisedRoute : undefined;
    this.latestOfferGeneration = generation;
    if (route === 'turn') {
      this.desiredRoute = 'turn';
      this.ipv4Deadline = undefined;
    }
    this.clearAutoRetry();
    const attemptReason = this.session === undefined ? 'initial' : 'remote-offer';
    const recoveryReason = this.session?.recoveringPeer ? this.session.recoveryReason : undefined;
    const recoveringPeer = this.session?.recoveringPeer === true;
    const previousStream = this.stream;
    if (precedingSession) this.onPeerRecovery?.();
    this.clearHandover();
    this.teardownSession();
    this.stream = previousStream;
    const session = this.createSession(attemptReason, generation, route, sdp);
    session.supportsHandover = supportsRouteHandover(sdp);
    session.supportsHandoverAttempts = supportsHandoverAttempts(sdp);
    session.supportsQualityHandover = supportsQualityHandover(sdp);
    session.supportsNativeProbeRounds = supportsNativeProbeRounds(sdp);
    session.recoveringPeer = recoveringPeer;
    session.recoveryReason = recoveryReason;
    if (this.earlyIce?.from === from && (this.earlyIce.generation === generation
      || (route === undefined && (generation === undefined || this.earlyIce.generation === undefined)))) {
      session.queuedCandidates.push(...this.earlyIce.candidates.map((candidate) =>
        candidate === null ? undefined : deserializeIceCandidate(candidate)
      ));
    }
    this.earlyIce = undefined;
    this.session = session;
    this.transition('negotiating');
    if (route === 'ipv4-direct') {
      this.desiredRoute = 'ipv4-direct';
      this.ipv4Deadline ??= this.now() + P2P_ICE_NEGOTIATION_TIMEOUT_MS;
      session.probeDeadlineTimer = setTimeout(() => {
        if (!session.ipv4DeliveredVideo) this.recoverPeer(session, 'negotiation-timeout');
      }, Math.max(0, this.ipv4Deadline - this.now()));
    }
    if (route === 'auto' && attemptReason === 'initial' && this.canHandover(session)) {
      const startRelay = () => {
        session.initialRelayTimer = undefined;
        if (this.session === session && !session.mediaReadySent) this.beginHandover(session, 'turn', true);
      };
      session.initialRelayTimer = setTimeout(() => {
        const state = session.pc.iceConnectionState;
        if ((state === 'connected' || state === 'completed') && session.lastDirectMediaAt !== undefined
          && this.now() - session.lastDirectMediaAt <= 2 * this.healthSampleIntervalMs) {
          // The selected direct route is delivering media. Let the decoder
          // use the rest of the regular no-picture window before staging TURN.
          session.initialRelayTimer = setTimeout(startRelay, P2P_ICE_NEGOTIATION_TIMEOUT_MS - P2P_INITIAL_RELAY_DELAY_MS);
        } else startRelay();
      }, P2P_INITIAL_RELAY_DELAY_MS);
    }
    await this.answerOffer(session, sdp);
  }

  private async answerOffer(session: ViewerPcSession, offer: string): Promise<void> {
    const routeSdp = directRouteSdp(offer, session.route);
    const sdp = session.nativeOnly ? stripHandoverIceCandidates(routeSdp) : session.ipv6Candidates.filterSdp('remote', routeSdp);
    const pc = session.pc;
    const native = pc instanceof NativeScreenPeer;
    session.rtpVideoEncoder = readRtpVideoEncoder(sdp);
    const supportsHevcData = this.allowProjectMedia && this.preferHevcDataChannel && supportsHevcDataChannel(sdp);
    session.hevcDataChannel = supportsHevcData && !hasActiveMedia(sdp, 'video', true) && hasActiveMedia(sdp, 'application', true);
    const nativeSender = session.rtpVideoEncoder === 'nvenc' || session.rtpVideoEncoder === 'android';
    session.supportsNativeRtpRetry = (nativeSender || session.hevcDataChannel) && supportsNativeRtpRetry(sdp);
    session.supportsIceRestart = !native && hasIceRestartSdp(sdp, '1');
    const supportsLocalCursor = hasRemoteCursor(sdp) && (native ? pc.supportsCursor
      : typeof HTMLVideoElement !== 'undefined' && typeof HTMLVideoElement.prototype.requestVideoFrameCallback === 'function');
    let motionChannel: ViewerControlChannel | undefined;
    try {
      if (this.attachRemoteControl && hasRemoteControl(sdp)) {
        try {
          session.controlChannel = session.pc.createDataChannel(REMOTE_CONTROL_CHANNEL, REMOTE_CONTROL_CHANNEL_OPTIONS);
          motionChannel = hasRemoteMotion(sdp) ? createRemoteMotionChannel(session.pc) : undefined;
          session.motionChannel = motionChannel;
          session.supportsLocalCursor = supportsLocalCursor;
          if (session === this.session && session.initialRelayTimer === undefined && this.handover?.base !== session) {
            this.activateRemoteControl(session);
          } else {
            this.watchControlAvailability(session, session.controlChannel);
          }
        } catch { this.clearControlChannels(session); motionChannel = undefined; }
      }
      // Android can pace the two native tracks from their RTP clocks. Keep
      // their negotiated identities stable across grants and ICE restarts.
      const audio = hasActiveMedia(sdp, 'audio', true);
      const canMatch = this.preserveScreenAudioSync && audio && supportsAndroidScreenPlayout(sdp);
      session.assembleScreenTracks = !native && audio && session.rtpVideoEncoder === 'nvenc'
        && !!session.controlChannel && (!this.preserveScreenAudioSync || canMatch);
      session.synchronizedScreenAudio = audio;
      if (native) {
        session.interactivePlayout = new InteractiveVideoPlayout(session.pc as NativeScreenPeer, audio, this.allowRelayedControlPlayout);
      }
      let playbackSdp = sdp;
      if (!native && !session.hevcDataChannel) {
        if (canMatch && session.rtpVideoEncoder === 'nvenc' && session.controlChannel) {
          playbackSdp = withIndependentNativeScreenAudio(sdp);
          session.splitNativeAudio = playbackSdp !== sdp;
        }
        if (canMatch && /^a=(?:ssrc:\d+ )?msid:babagan-screen-audio(?:\s|$)/m.test(playbackSdp)) {
          session.androidPlayout = new AndroidScreenPlayout(session.splitNativeAudio ? new ScreenPlayout(true) : undefined);
          session.assembleScreenTracks = true;
        } else session.screenPlayout = new ScreenPlayout(this.preserveScreenAudioSync);
      }
      await session.pc.setRemoteDescription({ type: 'offer', sdp: playbackSdp });
      if (!this.ownsSession(session)) return;
      if (native && session.controlChannel?.readyState === 'closed') {
        session.detachRemoteControl?.();
        session.detachRemoteControl = undefined;
        this.clearControlChannels(session);
        motionChannel = undefined;
      }
      if (motionChannel?.readyState === 'closed') {
        session.motionChannel = motionChannel = undefined;
      }
      let answer = await session.pc.createAnswer();
      if (this.preferEfficientAv1 && !(session.pc instanceof NativeScreenPeer)) {
        // A rejected native media section asks the sharer to try its next codec.
        // Supplemental routes keep the codec of the active connection.
        const canRetryNativeCodec = session.supportsNativeRtpRetry && this.session === session;
        answer = await preferEfficientAv1Decoding(session.pc, answer, canRetryNativeCodec, () => this.ownsSession(session));
      }
      if (!this.ownsSession(session)) return;
      const answerSdp = answer.sdp !== undefined && !native ? configureOpusSdp(answer.sdp) : answer.sdp;
      session.nativeVideoRejected = nativeSender && answerSdp !== undefined
        && /^v=0\r?\n/.test(answerSdp) && !hasActiveMedia(answerSdp, 'video');
      const requestHevc = session.nativeVideoRejected && session.supportsNativeRtpRetry
        && supportsHevcData && this.session === session && await supportsHevcWebCodecs(readHevcLevel(sdp));
      if (!this.ownsSession(session)) return;
      const answerWithSdp = answerSdp !== undefined ? { ...answer, sdp: answerSdp } : answer;
      await session.pc.setLocalDescription(answerWithSdp);
      if (!this.ownsSession(session)) return;
      if (answerWithSdp.sdp === undefined) throw new Error('createAnswer returned no SDP');
      let signaledSdp = requestHevc ? advertiseHevcDataChannel(answerWithSdp.sdp) : answerWithSdp.sdp;
      if (session.controlChannel) {
        signaledSdp = advertiseRemoteControl(signaledSdp);
        if (motionChannel && !session.nativeVideoRejected) signaledSdp = advertiseRemoteMotion(signaledSdp);
        if (supportsLocalCursor && !session.nativeVideoRejected) signaledSdp = advertiseRemoteCursor(signaledSdp);
      }
      this.publishAnswer(session, signaledSdp, offer);
      if (session.nativeVideoRejected) {
        if (this.background === session) this.clearHandoverCandidate();
        else this.closePc(session);
        return;
      }
      await this.flushCandidates(session);
      if (!this.ownsSession(session)) return;
      if (this.session === session) this.armMediaTimer(session);
      this.armHealthMonitor(session);
    } catch {
      if (native && this.ownsSession(session)) this.nativeReceiverFailed = true;
      this.recoverPeer(session, 'description-error');
    }
  }

  private activateRemoteControl(session: ViewerPcSession): void {
    if (!this.attachRemoteControl || !session.controlChannel || session.detachRemoteControl) return;
    session.stopWatchingControlAvailability?.();
    session.stopWatchingControlAvailability = undefined;
    const { supportsLocalCursor, motionChannel, initialControlAvailability } = session;
    session.detachRemoteControl = supportsLocalCursor || motionChannel || initialControlAvailability !== undefined
      ? this.attachRemoteControl(session.controlChannel, session.pc, () => session.stream, {
          ...(supportsLocalCursor ? { supportsLocalCursor } : {}), ...(motionChannel ? { motionChannel } : {}),
          ...(initialControlAvailability !== undefined ? { initialAvailability: initialControlAvailability } : {})
        })
      : this.attachRemoteControl(session.controlChannel, session.pc, () => session.stream);
  }

  private watchControlAvailability(session: ViewerPcSession, channel: ViewerControlChannel): void {
    const receive = (event: Event) => {
      const message = parseRemoteControlMessage((event as MessageEvent).data);
      if (message?.type === 'availability') session.initialControlAvailability = message.available;
    };
    channel.addEventListener?.('message', receive);
    session.stopWatchingControlAvailability = () => channel.removeEventListener?.('message', receive);
  }

  private clearControlChannels(session: ViewerPcSession): void {
    session.stopWatchingControlAvailability?.();
    session.stopWatchingControlAvailability = undefined;
    session.controlChannel?.close();
    session.motionChannel?.close();
    session.controlChannel = undefined;
    session.motionChannel = undefined;
  }

  private recordNewOffer(generation: string): boolean {
    const latest = this.latestOfferGeneration;
    if (generation === this.session?.generation || this.recentOffers.has(generation)) return false;
    const key = viewerLinkKey(generation);
    if (latest && key && viewerLinkKey(latest) === key
      && Number(generation.split('-')[2]) <= Number(latest.split('-')[2])) return false;
    if (this.recentOffers.size >= P2P_RECENT_OFFER_LIMIT) {
      const oldest = this.recentOffers.values().next().value;
      if (oldest !== undefined) this.recentOffers.delete(oldest);
    }
    this.recentOffers.add(generation);
    return true;
  }

  private async applyIceRestartOffer(session: ViewerPcSession, sdp: string, generation: string): Promise<void> {
    if (!this.ownsSession(session) || session.iceRestartApplying) return;
    const { pc } = session;
    const previousGeneration = session.generation;
    if (this.sharerIdentity && previousGeneration) this.signaling.releasePunch?.(this.sharerIdentity,previousGeneration);
    const previousLocalIceEnded = session.localIceEnded;
    session.generation = generation;
    session.localIceEnded = false;
    session.iceRestartApplying = true;
    session.queuedLocalCandidates = [];
    try {
      await pc.setRemoteDescription({
        type: 'offer',
        sdp: session.splitNativeAudio ? withIndependentNativeScreenAudio(sdp) : sdp
      });
      if (!this.ownsSession(session)) return;
      const answer = await pc.createAnswer();
      if (!this.ownsSession(session)) return;
      if (answer.sdp === undefined) throw new Error('ICE restart answer has no SDP');
      const answerSdp = configureOpusSdp(answer.sdp);
      session.restartLocalIceFragments = iceUsernameFragments(answerSdp);
      await pc.setLocalDescription({ type: 'answer', sdp: answerSdp });
      if (!this.ownsSession(session) || this.sharerIdentity === undefined) return;
      this.publishAnswer(session, answerSdp, sdp);
      this.latestOfferGeneration = generation;
      session.iceRestartApplying = false;
      await this.flushCandidates(session);
    } catch {
      if (!this.ownsSession(session)) return;
      session.queuedLocalCandidates = undefined;
      session.generation = previousGeneration;
      session.localIceEnded = previousLocalIceEnded;
      session.restartLocalIceFragments = undefined;
      session.queuedCandidates.length = 0;
      if (pc.signalingState === 'have-remote-offer') {
        await pc.setRemoteDescription({ type: 'rollback' }).catch(() => undefined);
      }
    } finally {
      session.iceRestartApplying = false;
    }
  }

  async handleIce(from: string, candidate: string | null, generation?: string): Promise<void> {
    if (this.closed) return;
    if (this.sharerIdentity === undefined) {
      if (this.earlyIce?.from !== from || this.earlyIce.generation !== generation) {
        this.earlyIce = { from, generation, candidates: [] };
      }
      if (this.earlyIce.candidates.length >= P2P_EARLY_ICE_MAX_CANDIDATES) {
        this.earlyIce.candidates.shift();
      }
      this.earlyIce.candidates.push(candidate);
      return;
    }
    if (from !== this.sharerIdentity) return;
    const session = generation !== undefined && generation === this.background?.generation ? this.background : this.session;
    if (session === undefined || session.pcClosed || session.nativeOnly) return;
    if ((session.route !== undefined || session.iceRestartRequested || (generation !== undefined && session.generation !== undefined))
      && generation !== session.generation) return;
    if (session.iceRestartApplying || session.pc.remoteDescription === null) {
      session.queuedCandidates.push(candidate === null ? undefined : deserializeIceCandidate(candidate));
      return;
    }
    await this.applyCandidate(session, candidate === null ? undefined : deserializeIceCandidate(candidate));
  }

  getStream(): MediaStream | null {
    return this.stream;
  }
  hasRecentVideo(): boolean {
    const session = this.session;
    return Boolean(session?.mediaReadySent && !session.pcClosed && !session.fallbackPending
      && session.stream && session.stream === this.stream && this.now() - session.lastProgressAt < P2P_RTP_STALL_TIMEOUT_MS);
  }

  getProjectStats(): ProjectStats | undefined { return this.session?.project?.getStats(); }
  resumeProjectAudio(): Promise<void> { return this.session?.project?.resumeAudio() ?? Promise.resolve(); }

  getState(): ViewerP2pState {
    return this.state;
  }

  controlPlayoutChanged(): void {
    const session = this.session;
    if (!session) return;
    const active = this.isRemoteControlActive?.(session.pc) === true;
    session.screenPlayout?.setControl(active, this.now());
    session.androidPlayout?.setControl(active, this.now());
    if (!active) session.interactivePlayout?.reset();
    else if (session.pc instanceof NativeScreenPeer && (!session.synchronizedScreenAudio || session.pc.supportsClockedControl)) {
      // Switch out of the viewing buffer as soon as the grant takes effect.
      session.interactivePlayout?.reset(true);
    }
  }

  isImprovingRoute(): boolean {
    return this.handover !== undefined || this.improvingAutoProbe;
  }

  /**
   * Replaces the ICE servers used by the next session (the next offer builds a
   * fresh PC). Called after the page refreshes soon-to-expire TURN
   * credentials, so late shares still gather relay candidates.
   */
  updateIceServers(
    iceServers: RTCIceServer[],
    turnProvider: P2pTurnProvider = this.turnProvider
  ): void {
    this.iceServers = iceServers;
    this.turnProvider = turnProvider;
    for (const session of [this.session, this.background]) {
      if (!session || session.pcClosed) continue;
      if (session !== this.session || this.state !== 'turn') session.turnProvider = turnProvider;
      try {
        session.pc.setConfiguration({
          iceServers: directRouteFamily(session.route) && session.route !== 'auto'
            ? directIceServers(iceServers, session.route) : iceServers,
          iceTransportPolicy: session.iceTransportPolicy
        });
      } catch {
        // The browser may reject a configuration update while closing; the
        // next session still receives the refreshed credentials.
      }
    }
  }

  /** Sets the policy used by the next peer connection. */
  setIceTransportPolicy(policy: RTCIceTransportPolicy): void {
    if (policy === 'relay' && this.sharerIdentity && this.session?.generation) this.signaling.releasePunch?.(this.sharerIdentity,this.session.generation);
    this.cancelRouteRecovery();
    this.iceTransportPolicy = policy;
    this.turnSwitchFailed = false;
    this.updateAutoProbeStatus();
    this.lastIceRetry = { reason: 'settings', at: this.now() };
    this.explicitSfu = false;
    this.clearAutoRetry();
    if (this.session) {
      this.clearRecoveryTimer(this.session);
      this.session.recoveringPeer = false;
    }
    this.armAutoRetry();
  }

  getTurnSwitchState(): ViewerTurnSwitchState | undefined {
    if (this.iceTransportPolicy === 'relay') return 'pinned';
    const session = this.session;
    if (!session?.mediaReadySent || (this.state !== 'p2p' && this.state !== 'turn')) return;
    if (this.handover?.manualTurn) return 'switching';
    if (session.iceTransportPolicy !== 'relay' && !this.canHandover(session, true)) return;
    return this.turnSwitchFailed ? 'failed' : 'available';
  }

  requestTurnSwitch(): void {
    const session = this.session;
    const state = this.getTurnSwitchState();
    if (!session || (state !== 'available' && state !== 'failed')) return;
    // A timed-out attempt can still occupy the sender's alternate slot if signaling was offline.
    if ((this.handover || session.iceTransportPolicy !== 'relay') && !this.sendHandoverSelection(session)) {
      this.turnSwitchFailed = true;
      this.emit();
      return;
    }
    this.clearHandover();
    this.turnSwitchFailed = false;
    if (session.iceTransportPolicy === 'relay') {
      this.setIceTransportPolicy('relay');
      this.emit();
      return;
    }
    this.beginHandover(session, 'turn', false, undefined, undefined, true);
  }

  /** Requests an immediate handover to the LiveKit SFU path. */
  requestSfu(): void {
    if (this.closed) return;
    if (this.sharerIdentity && this.session?.generation) this.signaling.releasePunch?.(this.sharerIdentity,this.session.generation);
    this.cancelRouteRecovery();
    this.explicitSfu = true;
    this.clearAutoRetry();
    const session = this.session;
    if (session !== undefined
      && (this.state === 'negotiating' || this.state === 'p2p' || this.state === 'turn')) {
      this.handoverToSfu(session);
      return;
    }
    this.transition('livekit');
  }

  async getStatsReport(): Promise<RTCStatsReport | undefined> {
    const session = this.session;
    if (session === undefined || session.pcClosed || this.closed) return undefined;
    return session.pc.getStats();
  }

  getVideoStatsSource(): P2pViewerVideoStatsSource | undefined {
    const session = this.session;
    const track = session?.videoTrack;
    const receiver = session?.videoReceiver;
    const stream = session?.stream;
    if (session?.pc instanceof NativeScreenPeer && stream) {
      const { generation, pc } = session;
      const isCurrent = () => this.ownsSession(session) && !session.fallbackPending
        && this.stream === stream && session.generation === generation;
      if (!isCurrent()) return;
      return {
        key: pc, generation, rtpVideoEncoder: session.rtpVideoEncoder, turnProvider: session.turnProvider,
        transport: this.state === 'p2p' || this.state === 'turn' ? this.state : 'negotiating',
        getReport: async () => {
          if (!isCurrent()) return;
          const report = await pc.getStats();
          if (isCurrent()) return report;
        }
      };
    }
    if (!session || !track || receiver?.track !== track || !stream?.getVideoTracks().includes(track)) return;
    const { generation } = session;
    // During handover getStream() can still be displaying the previous peer's last frame.
    const isCurrent = () => this.ownsSession(session) && !session.fallbackPending
      && this.stream === stream && session.stream === stream && session.videoReceiver === receiver
      && session.videoTrack === track && track.readyState !== 'ended' && session.generation === generation;
    if (!isCurrent()) return;
    return {
      key: session.pc, track, generation, rtpVideoEncoder: session.rtpVideoEncoder, turnProvider: session.turnProvider,
      transport: this.state === 'p2p' || this.state === 'turn' ? this.state : 'negotiating',
      getReport: async () => {
        if (!isCurrent()) return;
        const report = await (receiver.getStats?.() ?? session.pc.getStats(track));
        if (isCurrent()) return report;
      }
    };
  }

  async getQualitySource(): Promise<ScreenQualitySource | undefined> {
    const session = this.session;
    if (!session || session.pcClosed || this.closed) return undefined;
    const report = await session.pc.getStats().catch(() => undefined);
    if (session !== this.session || session.pcClosed || this.closed) return undefined;
    const state = this.state;
    const now = this.now();
    const lastRetry = this.lastIceRetry;
    return {
      key: session.pc, viewerLinkKey: viewerLinkKey(session.generation), transport: state === 'p2p' || state === 'turn' ? state : 'negotiating',
      turnProvider: state === 'turn' ? session.turnProvider : undefined,
      ice: {
        requestedPolicy: this.iceTransportPolicy,
        appliedPolicy: session.pc.getConfiguration?.().iceTransportPolicy ?? session.iceTransportPolicy,
        policyReason: session.route && session.route !== 'auto' && !session.qualityCandidate ? 'ipv6-loss'
          : session.iceTransportPolicy === 'relay' ? this.relayPolicyReason : 'default',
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
      report, project: session.project?.getStats(), rtpVideoEncoder: session.rtpVideoEncoder,
      matchedVideoTargetMs: session.screenPlayout?.requestedVideoMs ?? session.androidPlayout?.requestedVideoMs
    };
  }

  /** Identity of the current P2P sharer, if a session was ever established. */
  getSharerIdentity(): string | undefined {
    return this.sharerIdentity;
  }

  getTurnProvider(): P2pTurnProvider | undefined {
    return this.state === 'turn' ? this.session?.turnProvider : undefined;
  }

  /** Rebuild a failed private control channel when its media peer still delivers. */
  recoverControlLink(expectedPeer?: ViewerControlPeer): void {
    const session = this.session;
    if (!session || (expectedPeer && expectedPeer !== session.pc) || !this.ownsSession(session)
      || session.requestedRoute || session.recoveringPeer
      || (this.state !== 'p2p' && this.state !== 'turn' && !session.mediaReadySent)) return;
    if (this.handover) {
      if (this.state !== 'turn' || !this.handover.directRetry
        || session.controlChannel?.readyState === 'connecting' || session.controlChannel?.readyState === 'open') return;
      this.sendHandoverSelection(session);
      this.clearHandover();
      this.emit();
    }
    if (session.route && session.route !== 'auto' && session.route !== 'ipv6-direct'
      && this.requestRecoveryRoute(session, session.route)) return;
    this.requestRetry('ice-disconnected');
  }

  /** A sharer can invite the current viewer to probe, never force a rebuild or change its policy. */
  handleDirectProbe(from: string, generation: string): void {
    const session = this.session;
    if (from !== this.sharerIdentity || session?.generation !== generation || this.state !== 'turn'
      || session.recoveringPeer || !session.mediaReadySent || !session.supportsHandover) return;
    this.requestRetry('manual');
  }

  /** Probe beside working media. Only re-drive the offer when the viewer needs a new session. */
  requestRetry(reason: ScreenIceRetryReason = 'manual'): void {
    if (this.closed || this.sharerIdentity === undefined) return;
    if (reason === 'manual' && (this.explicitSfu || this.iceTransportPolicy === 'relay' || this.handover)) return;
    if (reason === 'manual' || reason === 'settings') this.nativeReceiverFailed = false;
    this.lastIceRetry = { reason, at: this.now() };
    if (reason === 'settings' && this.handover && this.session) {
      this.sendHandoverSelection(this.session);
      this.clearHandover();
      this.emit();
    }
    if (this.iceTransportPolicy === 'all' && !this.explicitSfu) this.signaling.resumeConnection?.();
    const session = this.session;
    if (reason === 'direct-probe' && session?.generation && this.signaling.isPunchActive?.(this.sharerIdentity,session.generation)) return;
    if ((reason === 'manual' || reason === 'direct-probe') && session?.mediaReadySent && !session.recoveringPeer) {
      if (this.state === 'turn' && session.supportsHandover) {
        // An unavailable signaling socket must not turn a probe into a queued full retry.
        if (!session.requestedRoute && !session.iceRestartApplying) {
          this.beginHandover(session, 'ipv4-direct', false, { at: this.now() });
        }
        return;
      }
      if (reason === 'manual' && this.hasRecentVideo()) return;
    }
    // Only legacy retries can replace the selected peer. A parallel probe
    // must leave immediate recovery available if the displayed route fails.
    if (reason === 'direct-probe') this.lastRecoveryRequestAt = this.now();
    if (session && this.iceTransportPolicy === 'all' && !this.explicitSfu && reason === 'manual') {
      if (session.route === 'ipv4-direct') {
        if (this.requestRecoveryRoute(session, 'ipv4-direct')) return;
      }
      if (session.route === 'turn' || session.requestedRoute) {
        this.cancelRouteRecovery();
        this.signaling.sendRetry(this.sharerIdentity);
        return;
      }
    }
    if (session?.supportsNativeRtpRetry && session.generation
      && this.signaling.sendIceRestart?.(this.sharerIdentity, session.generation)) return;
    if (reason === 'direct-probe' && this.state === 'turn' && session?.supportsIceRestart && session.generation) {
      if (session.iceRestartRequested || !session.localIceEnded || session.pc.iceGatheringState !== 'complete') return;
      if (this.signaling.sendIceRestart?.(this.sharerIdentity, session.generation)) {
        session.iceRestartRequested = true;
        return;
      }
    }
    this.signaling.sendRetry(this.sharerIdentity);
  }

  subscribe(listener: (state: ViewerP2pState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  /** Terminates the session: closes the PC, clears timers, and returns to `idle`. */
  close(): void {
    if (this.closed) return;
    this.cancelRouteRecovery(false);
    this.closed = true;
    this.clearAutoRetry();
    this.teardownSession();
    this.sharerIdentity = undefined;
    this.earlyIce = undefined;
    this.recentOffers.clear();
    this.transition('idle');
  }

  private createSession(attemptReason: ScreenIceAttemptReason, generation?: string, route?: ViewerPcSession['route'], sdp?: string,
    exclude?: IPv6Exclusion): ViewerPcSession {
    const policy = route === 'turn' ? 'relay' : this.iceTransportPolicy;
    const servers = directRouteFamily(route) && route !== 'auto' ? directIceServers(this.iceServers, route) : this.iceServers;
    const host = !this.nativeReceiverFailed && sdp && offersNativeRtpVideo(sdp) ? this.nativeReceiver() : undefined;
    const pc = host ? new NativeScreenPeer(host, servers, policy) : this.createPeerConnection(servers, policy);
    const startedAt = this.now();
    const session: ViewerPcSession = {
      pc,
      ipv6Candidates: new IPv6RouteCandidates(exclude),
      iceTransportPolicy: policy, route, ipv6LossSamples: 0,
      startedAt,
      attemptReason,
      localCandidateErrors: 0,
      remoteCandidateErrors: 0,
      turnProvider: this.turnProvider,
      generation,
      pcClosed: false,
      queuedCandidates: [],
      queuedLocalCandidates: [],
      lastBytesReceived: 0,
      lastFramesDecoded: 0,
      lastProgressAt: startedAt,
      poorQualitySamples: 0,
      mediaReadySent: false,
      healthSampleTail: Promise.resolve(),
      fallbackPending: false,
      mediaTimerExtended: false
    };
    if (pc instanceof NativeScreenPeer) {
      pc.onicecandidate = event => this.handleLocalCandidate(session, event);
      pc.oniceconnectionstatechange = () => {
        if (pc.failed && this.ownsSession(session)) {
          this.nativeReceiverFailed = true;
          if (session === this.session && session.mediaReadySent && !session.fallbackPending) {
            // A dead renderer cannot be kept as the base of a route probe.
            // Cancel the probe so a fresh offer can replace it immediately.
            if (this.handover) this.cancelRouteRecovery();
            this.recoverPeer(session, 'media-stalled');
            return;
          }
        }
        this.handleIceConnectionState(session);
      };
      pc.addEventListener('video', () => {
        if (!this.ownsSession(session) || !pc.stream || session.stream === pc.stream) return;
        session.stream = pc.stream;
        this.armHealthMonitor(session);
        void this.queueMediaHealthSample(session);
      });
      return session;
    }
    pc.ontrack = (event) => this.handleTrack(session, event);
    pc.ondatachannel = event => {
      if (!this.allowProjectMedia || !this.ownsSession(session)
        || (event.channel.label !== CONTROL_LABEL && event.channel.label !== MEDIA_LABEL)) {
        event.channel.close(); return;
      }
      session.project ??= new ProjectPeerReceiver({ pc,
        isRemoteControlEngaged: () => this.isRemoteControlActive?.(pc) === true,
        onStream: stream => {
          if (!this.ownsSession(session)) return;
          if (session.hevcDataChannel) {
            // Keep the RTP audio outside the video decoder's owned canvas stream.
            stream = new MediaStream(stream.getVideoTracks());
            if (session.rtpScreenAudio) stream.addTrack(session.rtpScreenAudio);
            markNativePlaybackStream(stream);
          }
          session.stream = stream;
          session.videoTrack = stream.getVideoTracks()[0];
          if (this.session === session) {
            this.stream = stream;
            this.emit();
          }
          this.armHealthMonitor(session);
          void this.queueMediaHealthSample(session);
        }, onError: message => {
          if (!this.ownsSession(session)) return;
          if (this.background === session) { this.clearHandoverCandidate(); return; }
          this.clearHandover();
          this.onProjectMediaError?.(message); this.teardownSession(); this.transition('idle');
        } });
      session.project.acceptChannel(event.channel);
    };
    pc.onicecandidate = (event) => this.handleLocalCandidate(session, event);
    pc.onicecandidateerror = (event) => {
      session.localCandidateErrors = incrementIceCounter(session.localCandidateErrors);
      if (event.errorCode === 701) {
        session.iceServerUnreachableErrors = incrementIceCounter(session.iceServerUnreachableErrors ?? 0);
      }
    };
    pc.oniceconnectionstatechange = () => this.handleIceConnectionState(session);
    return session;
  }

  private teardownSession(): void {
    const session = this.session;
    this.session = undefined;
    this.improvingAutoProbe = false;
    this.stream = null;
    if (session !== undefined) this.disposeSession(session);
  }

  private disposeSession(session: ViewerPcSession): void {
    this.clearMediaTimer(session);
    this.clearDisconnectTimer(session);
    this.clearRecoveryTimer(session);
    this.clearHealthMonitor(session);
    clearTimeout(session.initialRelayTimer);
    session.stopWatchingControlAvailability?.();
    if (session.videoTrack) session.videoTrack.onunmute = null;
    session.interactivePlayout?.reset();
    this.closePc(session);
  }

  private ownsSession(session: ViewerPcSession): boolean {
    return (this.session === session || this.background === session) && !session.pcClosed && !this.closed;
  }

  private handleTrack(session: ViewerPcSession, event: RTCTrackEvent): void {
    if (!this.ownsSession(session)) return;
    const { track } = event;
    if (session.hevcDataChannel && track.kind === 'audio') {
      if (session.rtpScreenAudio && session.stream) changeScreenTrack(session.stream, 'removeTrack', session.rtpScreenAudio);
      session.rtpScreenAudio = track;
      if (session.stream) changeScreenTrack(session.stream, 'addTrack', track);
      return;
    }
    if (event.receiver) session.screenPlayout?.attach(event.receiver);
    if (session.assembleScreenTracks) {
      // Some receivers deliver separate stream objects for a shared timeline.
      if (event.receiver) session.androidPlayout?.attach(event.receiver);
      session.stream ??= new MediaStream();
      changeScreenTrack(session.stream, 'addTrack', track);
    } else if (event.streams.length > 0) {
      session.stream = event.streams[0];
    } else {
      // The sharer adds tracks without explicit streams; assemble our own stream.
      session.stream ??= new MediaStream();
      changeScreenTrack(session.stream, 'addTrack', track);
    }
    if (this.session === session && (this.stream === null || session.mediaReadySent)) this.stream = session.stream;
    if (track.kind === 'video') {
      session.interactivePlayout?.reset();
      session.videoReceiver = event.receiver;
      session.interactivePlayout = !session.screenPlayout && !session.androidPlayout && event.receiver
        ? new InteractiveVideoPlayout(event.receiver) : undefined;
      this.watchVideoMedia(session, track);
    }
  }

  /**
   * The browser reports whether a remote track is actually receiving data via
   * its muted state: a track that arrives muted unmutes on the first RTP. Until
   * the video track unmutes, the 8s no-media timer keeps running.
   */
  private watchVideoMedia(session: ViewerPcSession, track: MediaStreamTrack): void {
    session.videoTrack = track;
    track.onunmute = () => { void this.queueMediaHealthSample(session); };
    if (!track.muted) void this.queueMediaHealthSample(session);
  }

  private async sampleMediaHealth(session: ViewerPcSession): Promise<void> {
    if (!this.ownsSession(session) || session.fallbackPending || session.nativeVideoRejected) return;
    try {
      const report = await session.pc.getStats();
      const health = this.inspectMediaHealth(session, report);
      const project = session.project?.getStats();
      if (project) { health.bytesReceived = project.receivedBytes; health.framesDecoded = project.decodedFrames; }
      if (!this.ownsSession(session) || session.fallbackPending) return;
      const hasDecodedVideo = session.pc instanceof NativeScreenPeer
        ? session.stream !== undefined && health.framesDecoded > 0 : project ? project.renderedFrames > 0 : session.videoTrack !== undefined
        && !session.videoTrack.muted && health.bytesReceived > 0 && health.framesDecoded > 0;
      const progressed = health.framesDecoded > session.lastFramesDecoded;
      const background = this.background === session;
      if (!background && session.pc instanceof NativeScreenPeer && session.pc.presentationStalled(report, this.now())) {
        session.pc.reportRenderFailure();
        return;
      }
      // Evaluate both receivers under the same viewing/control policy. The
      // candidate has its own repair history and never receives the grant.
      const policyPeer = background ? this.handover?.quality && this.handover.base.pc : session.pc;
      const active = !!policyPeer && !project && hasDecodedVideo && this.isRemoteControlActive?.(policyPeer) === true;
      if (policyPeer && !project && hasDecodedVideo) {
        session.screenPlayout?.observe(active, health, this.now());
        session.androidPlayout?.observe(report, active, health, this.now());
      } else if (policyPeer) {
        session.androidPlayout?.missingSample(this.now());
        session.screenPlayout?.missingSample(this.now());
      }
      // Older native hosts turn off the video clock on control. Leave the
      // synchronized mode in place on those hosts whenever sound is present.
      session.interactivePlayout?.observe(active && (!session.synchronizedScreenAudio
        || (session.pc instanceof NativeScreenPeer && session.pc.supportsClockedControl)), health);
      if (background) {
        session.lastFramesDecoded = health.framesDecoded;
        if (hasDecodedVideo && progressed) session.lastProgressAt = this.now();
        if (hasDecodedVideo && (session.route !== 'auto' || progressed)) {
          const handover = this.handover;
          if (handover?.quality) await this.compareDirectCandidate(handover, session, health, progressed, project);
          else if (!handover?.directRetry || progressed) this.selectBackground(session, health);
        }
        return;
      }
      if (this.handover?.initial && this.handover.base === session && hasDecodedVideo && progressed && health.path === 'direct') {
        this.sendMediaReady(session);
        if (this.sendHandoverSelection(session)) {
          this.clearHandover();
          this.emit();
        }
      }
      if (hasDecodedVideo && this.handover?.base !== session && !session.detachRemoteControl) {
        try { this.activateRemoteControl(session); } catch { this.clearControlChannels(session); }
      }
      const nativeIdle = this.hasHealthyIdleNativeSource(session);
      if (nativeIdle) session.lastProgressAt = this.now();
      if (project?.implementation && session.mediaReadySent && this.getPlaybackElement) {
        const stage = nativeIdle ? undefined : this.stagePresentation(session);
        if (stage) {
          session.delivery ??= new MotionDeliveryWindow();
          const now = this.now();
          if (session.delivery.sample(now, project.encodedFrames, stage.presented)) {
            this.confirmStageDelivery(session, stage, now, session.delivery.sourceFps);
            session.delivery.reset();
          }
        } else {
          clearTimeout(session.deliveryConfirmation); session.deliveryConfirmation = undefined;
          session.delivery?.reset();
        }
      }
      // Receiving undecodable packets does not mean the picture is moving.
      // Native RTP applies its own congestion control while frames keep decoding.
      // Keep its hard decode-stall and ICE recovery paths active.
      const qualityRetry = this.observeQuality(session, health);
      const poorQuality = qualityRetry !== undefined;
      const receivingMedia = health.bytesReceived > session.lastBytesReceived;
      if (session.initialRelayTimer !== undefined && health.path === 'direct' && receivingMedia) {
        session.lastDirectMediaAt = this.now();
      }
      const directPair = health.path === 'direct' ? health.pairCounterId ?? health.pairId : undefined;
      session.directMediaPair = this.state === 'turn' && (receivingMedia || session.directMediaPair === directPair)
        ? directPair : undefined;
      session.lastBytesReceived = health.bytesReceived;
      session.lastFramesDecoded = health.framesDecoded;
      if (progressed) {
        session.lastProgressAt = this.now();
        if (this.directStableSince !== undefined
          && this.now() - this.directStableSince >= P2P_ICE_NEGOTIATION_MAX_MS) this.autoRetryAttempt = 0;
        if (session.pc.iceConnectionState !== 'failed'
          && session.pc.iceConnectionState !== 'disconnected'
          && !poorQuality) {
          session.recoveringPeer = false;
          this.clearRecoveryTimer(session);
          this.lastRecoveryRequestAt = undefined;
          this.armAutoRetry();
        }
      }

      // Media that actually decodes is the success signal; the path is only a
      // classification. `getStats` may transiently lack the selected pair or
      // its candidate stats (path 'unknown') even while RTP is flowing — that
      // must not be mistaken for a failed negotiation while the picture moves.
      const family = directRouteFamily(session.route);
      if (family && (health.path === 'relay' || (health.addressFamily && health.addressFamily !== family))) {
        this.recoverPeer(session, 'ipv4-unreachable');
        return;
      }
      if (session.route === 'ipv4-direct' && !session.ipv4DeliveredVideo && hasDecodedVideo) {
        session.ipv4DeliveredVideo = true;
        this.ipv4Deadline = undefined;
        clearTimeout(session.probeDeadlineTimer);
      }
      if (this.state === 'negotiating' && hasDecodedVideo) {
        clearTimeout(session.initialRelayTimer);
        session.initialRelayTimer = undefined;
        if (session.stream && this.stream !== session.stream) {
          this.stream = session.stream;
          this.emit();
        }
        session.recoveringPeer = false;
        this.clearMediaTimer(session);
        this.sendMediaReady(session);
        // A relay-only peer connection can prove its path from the policy
        // once real video has decoded, even when mobile WebRTC stats omit the
        // selected candidate-pair metadata.
        if (health.path === 'relay'
          || (health.path === 'unknown' && session.iceTransportPolicy === 'relay')) {
          this.watchAutoOnRelay(session);
          this.transition('turn');
        }
        else if (health.path === 'direct' || session.ipv4DeliveredVideo) this.transition('p2p');
      } else if ((this.state === 'p2p' || this.state === 'turn') && health.path !== 'unknown') {
        const classifiedState: ViewerP2pState = health.path === 'relay' ? 'turn' : 'p2p';
        const directPlaying = hasDecodedVideo && progressed && (receivingMedia || session.directMediaPair !== undefined);
        if (this.state === 'turn' && classifiedState === 'p2p' && directPlaying
          && session.route === 'auto' && this.handover?.directRetry && this.sendHandoverSelection(session)) {
          this.desiredRoute = undefined;
          this.clearHandover();
        }
        if (classifiedState === 'turn') this.watchAutoOnRelay(session);
        if (classifiedState !== this.state && (classifiedState === 'turn' || directPlaying)) this.transition(classifiedState);
      }
      if (qualityRetry === 'ipv4-probe' && this.handover?.base === session && this.handover.quality
        && this.handover.route === 'ipv4-direct') this.handover.quality.recoverOnFailure = true;
      if (session.requestedRoute || (this.handover?.base === session && !this.handover.quality
        && !(this.state === 'turn' && this.handover.directRetry))) return;
      if (qualityRetry === 'ipv4-probe' && this.state === 'p2p'
        && (session.routeRecoveryCancelled || this.requestRecoveryRoute(session, 'ipv4-direct'))) return;
      if (poorQuality && this.state === 'p2p') {
        this.recoverPeer(session, 'media-quality');
        return;
      }
      const stallEligible = this.state === 'p2p' || this.state === 'turn'
        || (this.state === 'negotiating' && session.mediaReadySent);
      if (stallEligible && this.now() - session.lastProgressAt >= P2P_RTP_STALL_TIMEOUT_MS) {
        this.recoverPeer(session, 'media-stalled');
        return;
      }
      if (hasDecodedVideo) this.maybeCompareDirectRoutes(session, health);
    } catch {
      session.interactivePlayout?.reset();
      session.screenPlayout?.missingSample(this.now());
      session.androidPlayout?.missingSample(this.now());
      // Once negotiation has completed there is no media timer left. Repeated
      // stats errors must still be covered by the last decoded-frame deadline.
      if (this.hasHealthyIdleNativeSource(session)) session.lastProgressAt = this.now();
      if (session.mediaReadySent && this.now() - session.lastProgressAt >= P2P_RTP_STALL_TIMEOUT_MS) {
        this.recoverPeer(session, 'media-stalled');
      }
    }
  }

  private hasHealthyIdleNativeSource(session: ViewerPcSession): boolean {
    const state = session.pc.iceConnectionState;
    return session.mediaReadySent && (state === 'connected' || state === 'completed')
      && session.project?.isNativeVideoIdle() === true;
  }

  private stagePresentation(session: ViewerPcSession): { video: HTMLVideoElement; presented: number } | undefined {
    const video = this.getPlaybackElement?.();
    if (!video || video.paused || video.readyState < 2 || video.srcObject !== session.stream
      || (document.hidden && document.pictureInPictureElement !== video) || this.isRemoteControlEngaged?.(session.pc)) return;
    try {
      const count = video.getVideoPlaybackQuality?.();
      if (count) return { video, presented: count.totalVideoFrames - count.droppedVideoFrames };
    } catch { /* A detached media element can stop exposing playback quality. */ }
  }

  private confirmStageDelivery(session: ViewerPcSession, start: { video: HTMLVideoElement; presented: number }, at: number, sourceFps: number): void {
    if (session.deliveryConfirmation !== undefined) return;
    session.deliveryConfirmation = setTimeout(() => {
      session.deliveryConfirmation = undefined;
      if (!this.ownsSession(session) || session.fallbackPending || this.hasHealthyIdleNativeSource(session)) return;
      const elapsed = this.now() - at, latest = this.stagePresentation(session);
      if (!latest || latest.video !== start.video || elapsed <= 0 || elapsed > 500 || latest.presented < start.presented) return;
      // The two preceding poor windows may cover a path which has just recovered. Confirm at the actual player.
      if (latest.presented - start.presented < Math.floor(sourceFps * elapsed / 1000 * 0.8)) session.project?.requestVideoTrack();
    }, 450);
  }

  private armHealthMonitor(session: ViewerPcSession): void {
    this.clearHealthMonitor(session);
    session.stopHealthMonitor = this.scheduleHealthChecks(
      async () => {
        await this.queueMediaHealthSample(session);
      },
      this.healthSampleIntervalMs
    );
  }

  private async queueMediaHealthSample(session: ViewerPcSession): Promise<void> {
    session.healthSampleTail = session.healthSampleTail
      .then(() => this.sampleMediaHealth(session))
      .catch(() => undefined)
      .then(() => { if (this.session === session) this.updateAutoProbeStatus(); });
    await session.healthSampleTail;
  }

  private qualityMode(session: ViewerPcSession): DirectQualityMode {
    return this.isRemoteControlActive?.(session.pc) === true ? 'control' : 'meeting';
  }

  private observeQuality(session: ViewerPcSession, health: P2pMediaHealth): 'ipv4-probe' | 'media-quality' | undefined {
    const now = this.now();
    const previousAt = session.lastQualityAt;
    const received = health.packetsReceived - (session.lastPacketsReceived ?? health.packetsReceived);
    const lost = health.packetsLost - (session.lastPacketsLost ?? health.packetsLost);
    const freezes = health.freezeCount - (session.lastFreezeCount ?? health.freezeCount);
    session.lastQualityAt = now;
    session.lastPacketsReceived = health.packetsReceived;
    session.lastPacketsLost = health.packetsLost;
    session.lastFreezeCount = health.freezeCount;
    const valid = previousAt !== undefined && received >= 0 && lost >= 0 && freezes >= 0;
    const population = received + lost;
    const highLoss = valid && population >= P2P_QUALITY_MIN_INTERVAL_PACKETS && lost / population >= P2P_QUALITY_LOSS_THRESHOLD;
    session.qualityFamily = health.directPath?.addressFamily;
    const qualityPair = health.directPath && health.pairCounterId;
    const repair = previousAt !== undefined && !session.project
      ? repairPressure(session.qualityVideo, health.inboundVideo, now - previousAt) : undefined;
    session.qualityVideo = health.inboundVideo;
    const mode = this.qualityMode(session);
    const rtt = Math.max(health.iceRoundTripTimeMs ?? 0, health.remoteRoundTripTimeMs ?? 0);
    const degraded = valid && qualityPair && qualityPair === session.qualityPair && session.qualityMode === mode && previousAt !== undefined
      && now > previousAt && now - previousAt <= 3 * this.healthSampleIntervalMs
      && ((population >= P2P_QUALITY_MIN_INTERVAL_PACKETS && lost / population >= 0.07)
        || repair?.nackPressure || freezes > 0 || rtt > directRttBudgetMs[mode]);
    session.qualityMode = mode;
    session.qualityPair = qualityPair;
    session.qualityDegradedSamples = degraded ? (session.qualityDegradedSamples ?? 0) + 1 : 0;
    session.qualityDegradedSince = degraded ? session.qualityDegradedSince ?? previousAt : undefined;
    const ipv6Pair = (session.route === 'auto' || session.route === 'ipv6-direct') && this.iceTransportPolicy === 'all'
      && health.path === 'direct' && health.addressFamily === 'IPv6' ? health.pairId : undefined;
    if (ipv6Pair && ipv6Pair === session.lastIpv6Pair && highLoss
      && previousAt !== undefined && now - previousAt <= 3 * this.healthSampleIntervalMs) {
      session.ipv6LossSamples++;
      session.ipv6LossSince ??= previousAt;
    } else {
      session.ipv6LossSamples = 0;
      session.ipv6LossSince = undefined;
    }
    session.lastIpv6Pair = ipv6Pair;
    // Negotiated comparison owns quality-only changes in BOTH directions.
    // The legacy IPv6 retry would bypass cooldown and discard a playable
    // direct connection for TURN even when a candidate lost the comparison.
    if (health.path === 'direct' && this.canCompareDirectRoutes(session)) {
      session.poorQualitySamples = 0;
      return;
    }
    if (session.ipv6LossSamples >= P2P_QUALITY_BAD_SAMPLE_LIMIT && session.ipv6LossSince !== undefined
      && now - session.ipv6LossSince >= P2P_QUALITY_BAD_SAMPLE_LIMIT * this.healthSampleIntervalMs) return 'ipv4-probe';

    // Never replace a viable, pinned IPv4 route for quality alone. Keep legacy
    // freeze recovery on other routes and let native RTP manage its encoder.
    if (session.route === 'ipv4-direct' || (health.path === 'direct' && health.addressFamily === 'IPv4')
      || session.rtpVideoEncoder === 'nvenc' || this.isRemoteControlEngaged?.(session.pc)
      || !valid || (ipv6Pair && highLoss)) {
      session.poorQualitySamples = 0;
      return;
    }
    session.poorQualitySamples = highLoss || freezes > 0 ? session.poorQualitySamples + 1 : 0;
    if (session.poorQualitySamples >= P2P_QUALITY_BAD_SAMPLE_LIMIT) return 'media-quality';
  }

  private requestRecoveryRoute(session: ViewerPcSession, route: P2pRecoveryRoute): boolean {
    if (route === 'ipv4-direct' && (session.route === 'auto' || session.route === 'ipv6-direct') && session.mediaReadySent
      && this.canHandover(session)) {
      if (this.handover) return true;
      if (session.qualityFamily && this.canCompareDirectRoutes(session)) {
        return this.beginQualityHandover(session, [{route}], true);
      }
      return this.beginHandover(session, route, false);
    }
    const generation = this.latestOfferGeneration ?? session.generation;
    if (!this.ownsSession(session) || session.routeRecoveryCancelled || this.explicitSfu || this.iceTransportPolicy !== 'all'
      || !this.sharerIdentity || !generation || !this.signaling.sendRouteRetry) return false;
    if (route === 'turn' && session.route === 'ipv4-direct' && !session.ipv4DeliveredVideo && session.generation) {
      const deadline = this.signaling.ipv4RecoveryUntil?.(this.sharerIdentity, session.generation);
      if (deadline !== undefined && deadline > this.now()) {
        // Revisit early cancellation and the handoff from probing to ICE.
        // The legacy 8-second timer is kept when neither peer negotiated punching.
        clearTimeout(session.probeDeadlineTimer);
        session.probeDeadlineTimer = setTimeout(() => {
          session.probeDeadlineTimer = undefined;
          if (!session.ipv4DeliveredVideo) this.requestRecoveryRoute(session, 'turn');
        }, Math.min(1_000, deadline - this.now()));
        return true;
      }
    }
    if (session.requestedRoute?.route === route && session.requestedRoute.generation === generation
      && session.routeTimer !== undefined) return true;
    if (route === 'ipv4-direct') {
      this.ipv4Deadline ??= this.now() + P2P_ICE_NEGOTIATION_TIMEOUT_MS;
      if (this.now() >= this.ipv4Deadline) return this.requestRecoveryRoute(session, 'turn');
    } else this.ipv4Deadline = undefined;
    this.desiredRoute = route;
    session.requestedRoute = { route, generation };
    this.clearRecoveryTimer(session);
    this.clearAutoRetry();
    clearTimeout(session.routeTimer);
    const reason = route === 'ipv4-direct' ? 'ipv4-probe' : 'ipv4-unreachable';
    this.lastIceRetry = { reason, at: this.now() };
    this.onMediaRecovery?.(reason, generation);
    this.signaling.resumeConnection?.();
    this.onPeerRecovery?.();
    const sent = this.signaling.sendRouteRetry(this.sharerIdentity, generation, route);
    const untilIpv4Deadline = route === 'ipv4-direct' && this.ipv4Deadline !== undefined ? this.ipv4Deadline - this.now() : undefined;
    const interval = untilIpv4Deadline === undefined ? P2P_ROUTE_RETRY_INTERVAL_MS
      : sent ? untilIpv4Deadline : Math.min(untilIpv4Deadline, P2P_ROUTE_RETRY_INTERVAL_MS);
    session.routeTimer = setTimeout(() => {
      session.routeTimer = undefined;
      this.requestRecoveryRoute(session, route);
    }, interval);
    return true;
  }

  private cancelRouteRecovery(notify = true): void {
    const stoppingHandover = this.handover !== undefined;
    if (notify && stoppingHandover && this.session) this.sendHandoverSelection(this.session);
    this.clearHandover();
    this.desiredRoute = undefined;
    this.ipv4Deadline = undefined;
    if (!this.session) return;
    clearTimeout(this.session.routeTimer);
    clearTimeout(this.session.probeDeadlineTimer);
    clearTimeout(this.session.initialRelayTimer);
    this.session.requestedRoute = undefined;
    this.session.routeRecoveryCancelled = true;
    if (notify && stoppingHandover) this.emit();
  }

  private canHandover(session: ViewerPcSession, manualTurn = false): boolean {
    if (session.pc instanceof NativeScreenPeer && session.pc.failed) return false;
    return this.ownsSession(session) && (manualTurn || !session.routeRecoveryCancelled) && !this.explicitSfu
      && this.iceTransportPolicy === 'all' && (session.iceTransportPolicy === 'all' || session.route === 'turn')
      && !!session.generation
      && !!session.supportsHandover && this.signaling.supportsHandover?.() === true && !!this.signaling.sendHandover;
  }

  private canCompareDirectRoutes(session: ViewerPcSession): boolean {
    return this.canHandover(session) && !!session.supportsQualityHandover && !!session.supportsHandoverAttempts
      && this.signaling.supportsQualityHandover?.() !== false;
  }

  private inspectMediaHealth(session: ViewerPcSession, report: RTCStatsReport): P2pMediaHealth {
    const health = inspectP2pMediaHealth(report);
    const path = health.directPath;
    if (!path?.remoteAddress || !path.remotePort || !session.generation || !this.sharerIdentity) {
      if (session.nativeOnly) health.directPath = undefined;
      return health;
    }
    const actual = this.signaling.nativeDirectPath?.(this.sharerIdentity, session.generation, path.remoteAddress, path.remotePort);
    if (!actual) {
      // A native-only ICE pair names an adapter until we have the authenticated physical endpoint.
      if (session.nativeOnly) health.directPath = undefined;
      return health;
    }
    const remote = normalizedIpAddress(actual.remoteAddress);
    if (remote?.family === path.addressFamily) {
      health.directPath = { protocol: 'udp', addressFamily: remote.family, remoteAddress: remote.ip,
        remotePort: actual.remotePort, localInterfaceAddress: normalizedIpAddress(actual.localAddress)?.ip };
    } else health.directPath = undefined;
    return health;
  }

  private maybeCompareDirectRoutes(session: ViewerPcSession, health: P2pMediaHealth): void {
    const now = this.now();
    if (this.handover || this.state !== 'p2p' || !health.directPath || !this.canCompareDirectRoutes(session)
      || this.directStableSince === undefined || now - this.directStableSince < P2P_QUALITY_FIRST_PROBE_MS
      || now < this.nextQualityProbeAt || !this.hasSustainedDegradation(session, now)) return;
    const routes: QualityRoute[] = [{ route: health.directPath.addressFamily === 'IPv4' ? 'ipv6-direct' : 'ipv4-direct' }];
    const exclude = session.ipv6Candidates.alternative(health.directPath);
    if (exclude) routes.push({ route: 'ipv6-direct', exclude });
    if (session.supportsNativeProbeRounds && this.signaling.supportsNativeProbeRounds?.()) {
      routes.push({ route: 'ipv4-direct', nativeRound: 2 }, { route: 'ipv4-direct', nativeRound: 3 });
    }
    this.beginQualityHandover(session, routes);
  }

  private hasSustainedDegradation(session: ViewerPcSession, now: number): boolean {
    return session.qualityMode === this.qualityMode(session)
      && (session.qualityDegradedSamples ?? 0) >= P2P_QUALITY_PROBE_SAMPLE_LIMIT
      && session.lastQualityAt !== undefined && now - session.lastQualityAt <= 3 * this.healthSampleIntervalMs
      && session.qualityDegradedSince !== undefined
      && now - session.qualityDegradedSince >= P2P_QUALITY_PROBE_SAMPLE_LIMIT * this.healthSampleIntervalMs;
  }

  private beginQualityHandover(base: ViewerPcSession, [first, ...remaining]: QualityRoute[], recoverOnFailure = false,
    retryAt = this.now()): boolean {
    if (!first) return false;
    const directRetry = first.nativeRound ? { round: first.nativeRound, at: retryAt } : undefined;
    const quality: QualityHandover = {
      comparison: new DirectMediaQualityComparison(this.healthSampleIntervalMs),
      remaining, exclude: first.exclude, nativeRetryAt: retryAt, nativeOnly: first.nativeRound !== undefined, recoverOnFailure
    };
    if (!this.beginHandover(base, first.route, false, directRetry, quality)) return false;
    this.nextQualityProbeAt = this.now() + P2P_QUALITY_COOLDOWN_MS;
    return true;
  }

  private async compareDirectCandidate(handover: ViewerHandover, candidate: ViewerPcSession, health: P2pMediaHealth,
    progressed: boolean, project?: ProjectStats): Promise<void> {
    const quality = handover.quality;
    if (!quality || !health.directPath || health.directPath.addressFamily !== directRouteFamily(handover.route)) return;
    const sampledAt = this.now(), base = handover.base;
    // A nonzero lifetime decode counter can belong to a frozen background
    // stream. Only a fresh frame qualifies for emergency takeover.
    if (progressed) quality.lastReady = { health, at: sampledAt };
    this.sendMediaReady(candidate);
    if (quality.compareUntil === undefined) {
      quality.compareUntil = sampledAt + P2P_QUALITY_COMPARISON_MS;
      this.scheduleHandoverCheck(handover);
    }
    const oldReport = await base.pc.getStats().catch(() => undefined);
    if (this.handover !== handover || this.session !== base || this.background !== candidate) return;
    if (base.pc.iceConnectionState === 'failed' || base.pc.iceConnectionState === 'closed') {
      if (progressed) this.selectBackground(candidate, health);
      return;
    }
    if (!oldReport) return;
    const oldHealth = this.inspectMediaHealth(base, oldReport);
    const oldProject = base.project?.getStats();
    if ((oldProject?.decodedFrames ?? oldHealth.framesDecoded) > base.lastFramesDecoded) base.lastProgressAt = this.now();
    const result = quality.comparison.observe(
      { sampledAt: this.now(), health: oldHealth, project: oldProject, sourceId: base.videoTrack?.id },
      { sampledAt, health, project, sourceId: candidate.videoTrack?.id }, this.qualityMode(base));
    if (result.reason === 'collecting' && !result.consecutiveWins) quality.lastResult = undefined;
    if (result.reason !== 'stale' && result.reason !== 'collecting') quality.lastResult = result;
    if (result.decision === 'switch' || (progressed && this.now() - base.lastProgressAt >= P2P_RTP_STALL_TIMEOUT_MS)) {
      this.selectBackground(candidate, health);
    } else if (result.reason === 'same-path' && !quality.recoverOnFailure) {
      this.finishQualityHandover(handover);
    }
  }

  private finishQualityHandover(handover: ViewerHandover): void {
    const quality = handover.quality;
    if (!quality) return;
    const base = handover.base, candidate = this.background;
    this.recordQuality(handover, 'quality-keep', candidate);
    const selected = this.sendHandoverSelection(base);
    this.clearHandover();
    this.nextQualityProbeAt = this.now() + P2P_QUALITY_COOLDOWN_MS;
    // An intervening IPv6 comparison must not shorten the preceding IPv4 NAT cooldown.
    const now = this.now();
    const next = Math.max(now, quality.nativeRetryAt, handover.route === 'ipv4-direct' ? candidate?.nextPunchAttemptAt ?? now : now);
    if (selected && this.state === 'p2p' && this.hasSustainedDegradation(base, now)
      && this.beginQualityHandover(base, quality.remaining, false, next)) return;
    this.emit();
  }

  private recordQuality(handover: ViewerHandover, stage: DirectQualityRecord['stage'], candidate?: ViewerPcSession): void {
    const id = handover.attemptId, peer = this.sharerIdentity;
    const generation = candidate?.generation ?? handover.base.generation;
    if (!id || !peer || !generation) return;
    const result = handover.quality?.lastResult;
    const beforeLoss = result?.baseline?.lossRatio, afterLoss = result?.candidate?.lossRatio;
    const beforeRtt = result?.baseline?.iceRoundTripTimeMs, afterRtt = result?.candidate?.iceRoundTripTimeMs;
    const beforeNack = result?.baseline?.nackRatio, afterNack = result?.candidate?.nackRatio;
    const detail = [directRouteFamily(handover.route), this.qualityMode(handover.base), result?.reason, result?.regression,
      beforeNack === undefined || afterNack === undefined ? undefined
        : `NACK/1k ${Math.round(beforeNack * 1000)} → ${Math.round(afterNack * 1000)}`,
      beforeLoss === undefined || afterLoss === undefined ? undefined
        : `RTP ${(beforeLoss * 100).toFixed(1)}% → ${(afterLoss * 100).toFixed(1)}%`,
      beforeRtt === undefined || afterRtt === undefined ? undefined
        : `${Math.round(beforeRtt)} → ${Math.round(afterRtt)} ms`].filter(Boolean).join(' · ');
    this.signaling.recordQualityProbe?.({ id, peer, generation, stage, detail });
  }

  private beginHandover(base: ViewerPcSession, route: P2pHandoverRoute, initial: boolean, directRetry?: DirectRetry,
    quality?: QualityHandover, manualTurn?: true): boolean {
    if (this.handover || !this.canHandover(base, manualTurn)) return false;
    const duration = route === 'turn' ? P2P_ICE_NEGOTIATION_MAX_MS : P2P_ICE_NEGOTIATION_TIMEOUT_MS;
    const deadline = Math.max(this.now(), directRetry?.at ?? 0) + duration;
    const handover: ViewerHandover = { base, route, initial, deadline, prepared: false, directRetry, quality, manualTurn };
    // A timed-out probe may still occupy the sender's alternate slot after a socket outage.
    if (directRetry && !directRetry.round) handover.selectBaseFirst = true;
    this.handover = handover;
    this.clearAutoRetry();
    this.clearRecoveryTimer(base);
    this.clearMediaTimer(base);
    this.signaling.resumeConnection?.();
    this.prepareHandover(handover);
    this.scheduleHandoverCheck(handover);
    this.emit();
    return true;
  }

  private prepareHandover(handover: ViewerHandover): void {
    const { base, route } = handover;
    if (handover.prepared || !this.sharerIdentity || !base.generation
      || (handover.directRetry && this.now() < handover.directRetry.at)) return;
    if (handover.selectBaseFirst) {
      if (!this.sendHandoverSelection(base)) return;
      handover.selectBaseFirst = false;
    }
    if (base.supportsHandoverAttempts) handover.attemptId ??= crypto.randomUUID();
    handover.prepared = this.signaling.sendHandover?.(this.sharerIdentity, {
      action: 'prepare', generation: base.generation, route,
      ...(handover.attemptId ? { attemptId: handover.attemptId } : {}),
      ...(handover.quality ? { qualityProbe: true } : {}),
      ...(handover.quality?.nativeOnly ? { nativeOnly: true } : {})
    }) === true;
    if (handover.prepared && handover.quality) this.recordQuality(handover, 'quality-probe');
  }

  private scheduleHandoverCheck(handover: ViewerHandover): void {
    clearTimeout(handover.timer);
    const cooldown = (handover.directRetry?.at ?? 0) - this.now();
    const delay = cooldown > 0 ? cooldown : Math.max(0,
      Math.min((handover.quality?.compareUntil ?? handover.deadline) - this.now(), P2P_ROUTE_RETRY_INTERVAL_MS));
    handover.timer = setTimeout(() => {
      if (this.handover !== handover || this.session !== handover.base) return;
      // A native retry may have waited two minutes for the NAT cooldown.
      // Do not start a new connection on stale or already recovered media.
      if (!handover.prepared && handover.quality && handover.directRetry?.round
        && (this.state !== 'p2p' || !this.hasSustainedDegradation(handover.base, this.now()))) {
        this.clearHandover();
        this.emit();
        return;
      }
      const candidate = this.background;
      const window = this.readPunchRound(directRouteFamily(handover.route) ? candidate : handover.initial ? handover.base : undefined);
      const remaining = (handover.quality?.compareUntil ?? handover.deadline) - this.now();
      if (remaining > 0) {
        this.prepareHandover(handover);
        this.scheduleHandoverCheck(handover);
        return;
      }
      if (directRouteFamily(handover.route)) {
        const punchUntil = window?.until ?? (handover.route === 'ipv4-direct' && candidate?.generation && this.sharerIdentity
          ? this.signaling.ipv4RecoveryUntil?.(this.sharerIdentity, candidate.generation) : undefined);
        if (handover.quality?.compareUntil === undefined && punchUntil !== undefined && punchUntil > this.now()) {
          handover.deadline = Math.min(punchUntil, this.now() + 1_000);
          this.scheduleHandoverCheck(handover);
          return;
        }
      }
      if (handover.route === 'ipv4-direct') {
        if (handover.quality && (!handover.quality.recoverOnFailure
          || handover.base.ipv6LossSamples < P2P_QUALITY_BAD_SAMPLE_LIMIT)) {
          this.finishQualityHandover(handover);
          return;
        }
        if (handover.quality) {
          this.recordQuality(handover, 'quality-keep', candidate);
          handover.quality = undefined;
        }
        if (handover.directRetry) {
          const retry = handover.directRetry.round === 2
            ? this.nextDirectRetry(candidate, 3, true) : undefined;
          this.finishHandover(handover, retry);
          return;
        }
        handover.retryAfterTurn = this.nextDirectRetry(candidate, 2, handover.base.nextPunchAttemptAt !== undefined);
        this.clearHandoverCandidate();
        handover.route = 'turn';
        handover.prepared = false;
        handover.attemptId = undefined;
        handover.selectBaseFirst = true;
        handover.deadline = this.now() + P2P_ICE_NEGOTIATION_MAX_MS;
        this.prepareHandover(handover);
        this.scheduleHandoverCheck(handover);
        return;
      }
      if (handover.quality) {
        this.finishQualityHandover(handover);
        return;
      }
      const retry = handover.retryAfterTurn ?? (handover.initial && this.state === 'turn'
        ? this.nextDirectRetry(handover.base, 2) : undefined);
      this.finishHandover(handover, retry);
    }, delay);
  }

  private readPunchRound(session?: ViewerPcSession): PunchRoundWindow | undefined {
    if (!session?.generation || !this.sharerIdentity) return;
    const window = this.signaling.punchRoundWindow?.(this.sharerIdentity, session.generation);
    if (window) session.nextPunchAttemptAt = window.retryAt;
    return window;
  }

  private nextDirectRetry(session: ViewerPcSession | undefined, round: PunchRetryRound, alreadyProbing = false): DirectRetry | undefined {
    const at = session?.nextPunchAttemptAt;
    if (at === undefined && !alreadyProbing) return;
    return { round, at: at ?? this.now() + P2P_DIRECT_RETRY_MIN_DELAY_MS };
  }

  private finishHandover(handover: ViewerHandover, retry?: DirectRetry): void {
    const base = handover.base;
    const selected = this.sendHandoverSelection(base);
    this.clearHandover();
    if (selected && retry && this.beginHandover(base, 'ipv4-direct', false, retry)) return;
    if (handover.manualTurn) this.turnSwitchFailed = true;
    else if (!handover.initial && !handover.directRetry) base.routeRecoveryCancelled = true;
    if (handover.directRetry) this.armAutoRetry();
    if (this.state === 'negotiating') this.armMediaTimer(base);
    this.emit();
  }

  private clearHandoverCandidate(): void {
    const candidate = this.background;
    this.background = undefined;
    if (candidate) this.disposeSession(candidate);
  }

  private clearHandover(): void {
    clearTimeout(this.handover?.timer);
    this.handover = undefined;
    this.clearHandoverCandidate();
  }

  private sendHandoverSelection(session: ViewerPcSession, keepProbing?: true): boolean {
    if (!this.sharerIdentity || !session.generation) return false;
    return this.signaling.sendHandover?.(this.sharerIdentity, {
      action: 'select', generation: session.generation, ...(keepProbing ? { keepProbing } : {})
    }) === true;
  }

  private sendMediaReady(session: ViewerPcSession): void {
    if (session.mediaReadySent || this.sharerIdentity === undefined) return;
    session.mediaReadySent = true;
    if (session.generation === undefined) this.signaling.sendMediaReady(this.sharerIdentity);
    else this.signaling.sendMediaReady(this.sharerIdentity, session.generation);
  }

  private selectBackground(session: ViewerPcSession, health: P2pMediaHealth): boolean {
    const previous = this.session;
    const handover = this.handover;
    if (!previous || !handover || !session.stream) return false;
    if ((handover.quality || handover.directRetry) && ['failed', 'closed', 'disconnected'].includes(session.pc.iceConnectionState)) return false;
    if (previous.controlChannel && this.isRemoteControlEngaged?.(previous.pc) && session.controlChannel?.readyState !== 'open') return false;
    if (session.route === 'turn' && health.path === 'direct') return false;
    if (session.route === 'auto' && health.path !== 'direct') return false;
    const family = directRouteFamily(session.route);
    if (family && this.state === 'turn' && health.path !== 'direct') return false;
    if (family && (health.path === 'relay' || (health.addressFamily && health.addressFamily !== family))) return false;
    const keepProbing = handover.initial && previous === handover.base && session.route === 'turn';
    this.sendMediaReady(session);
    if (!this.sendHandoverSelection(session, keepProbing ? true : undefined)) return false;
    if (handover.quality) {
      this.recordQuality(handover, 'quality-switch', session);
      this.nextQualityProbeAt = this.now() + P2P_QUALITY_COOLDOWN_MS;
    }

    clearTimeout(handover.timer);
    this.onPeerRecovery?.({ hasDecodedVideo: true });
    if (previous.detachRemoteControl) {
      previous.detachRemoteControl();
      previous.detachRemoteControl = undefined;
    }
    this.session = session;
    this.background = keepProbing ? previous : undefined;
    if (keepProbing) {
      this.clearMediaTimer(previous);
      this.watchInitialAutoProbe(handover, session);
    }
    else {
      this.handover = undefined;
      this.disposeSession(previous);
    }
    this.latestOfferGeneration = session.generation;
    this.stream = session.stream;
    if (handover.manualTurn) this.iceTransportPolicy = 'relay';
    session.ipv4DeliveredVideo = session.route === 'ipv4-direct';
    session.lastProgressAt = this.now();
    this.desiredRoute = session.route === 'ipv4-direct' || (!handover.initial && session.route === 'turn')
      ? session.route : undefined;
    try { this.activateRemoteControl(session); } catch { this.clearControlChannels(session); }
    this.transition(session.route === 'turn' ? 'turn' : 'p2p');
    if (session.route === 'turn' && handover.retryAfterTurn) {
      this.beginHandover(session, 'ipv4-direct', false, handover.retryAfterTurn);
    }
    return true;
  }

  private watchAutoOnRelay(session: ViewerPcSession): void {
    if (this.handover || this.desiredRoute === 'turn' || session.route !== 'auto' || !this.canHandover(session)) return;
    this.readPunchRound(session);
    if (session.nextPunchAttemptAt === undefined) return;
    const handover: ViewerHandover = {
      base: session, route: 'turn', initial: true, prepared: true, deadline: session.startedAt + P2P_INITIAL_PUNCH_MAX_MS
    };
    this.handover = handover;
    this.clearAutoRetry();
    this.watchInitialAutoProbe(handover, session);
    if (this.state === 'turn') this.emit();
  }

  private watchInitialAutoProbe(handover: ViewerHandover, relay: ViewerPcSession): void {
    handover.timer = setTimeout(() => {
      if (this.handover !== handover || this.session !== relay) return;
      const age = this.now() - handover.base.startedAt;
      const window = this.readPunchRound(handover.base);
      const retry = this.nextDirectRetry(handover.base, 2);
      const probing = this.sharerIdentity && handover.base.generation
        && this.signaling.isPunchActive?.(this.sharerIdentity, handover.base.generation);
      const waiting = retry ? window !== undefined && window.until > this.now()
        : age < P2P_ICE_NEGOTIATION_MAX_MS || probing;
      if (age < P2P_INITIAL_PUNCH_MAX_MS && waiting) {
        this.watchInitialAutoProbe(handover, relay);
        return;
      }
      if (!this.sendHandoverSelection(relay) && age < P2P_INITIAL_PUNCH_MAX_MS) {
        this.watchInitialAutoProbe(handover, relay);
        return;
      }
      this.desiredRoute = 'turn';
      if (handover.base === relay && this.sharerIdentity && relay.generation) {
        this.signaling.releasePunch?.(this.sharerIdentity, relay.generation, 'round-finished');
      }
      this.clearHandover();
      if (retry && this.beginHandover(relay, 'ipv4-direct', false, retry)) return;
      this.emit();
    }, P2P_ROUTE_RETRY_INTERVAL_MS);
  }

  private handleLocalCandidate(session: ViewerPcSession, event: Pick<RTCPeerConnectionIceEvent, 'candidate'>): void {
    if (!this.ownsSession(session) || this.sharerIdentity === undefined || session.nativeVideoRejected) return;
    if (session.iceRestartRequested && !belongsToIceGather(session.pc, event, session.restartLocalIceFragments)) return;
    const candidate = event.candidate ? serializeIceCandidate(event.candidate) : null;
    if (session.nativeOnly || !allowsDirectRouteTrickle(candidate, session.route)
      || (candidate && !session.ipv6Candidates.allowCandidate('local', deserializeIceCandidate(candidate).candidate))) return;
    if (session.queuedLocalCandidates) session.queuedLocalCandidates.push(candidate);
    else this.publishLocalCandidate(session, candidate);
  }

  private publishAnswer(session: ViewerPcSession, sdp: string, offer: string): void {
    if (this.sharerIdentity === undefined) return;
    const routeSdp = directRouteSdp(sdp, session.route);
    const answer = session.nativeOnly ? stripHandoverIceCandidates(routeSdp) : session.ipv6Candidates.filterSdp('local', routeSdp);
    if (session.generation && (session.route !== 'ipv6-direct' || /^a=x-babagan-ipv6-punch:1\r?$/m.test(offer))
      && session.iceTransportPolicy !== 'relay'
      && !session.nativeVideoRejected && !this.explicitSfu) {
      const path = browserPunchPath(session.pc,'viewer',() => !!session.detachRemoteControl && session.controlChannel?.readyState === 'open',
        () => session.project?.getStats().decodedFrames);
      path.ipv6Candidates = session.ipv6Candidates;
      this.signaling.registerPunch?.(this.sharerIdentity,session.generation,'viewer',answer,
        path,session.route === 'ipv4-direct',offer,
        this.background === session ? this.handover?.directRetry?.round : undefined);
      this.readPunchRound(session);
    }
    if (session.generation === undefined) this.signaling.sendAnswer(this.sharerIdentity, answer);
    else this.signaling.sendAnswer(this.sharerIdentity, answer, session.generation);
    const queued = session.queuedLocalCandidates;
    session.queuedLocalCandidates = undefined;
    for (const candidate of queued ?? []) this.publishLocalCandidate(session, candidate);
  }

  private publishLocalCandidate(session: ViewerPcSession, candidate: string | null): void {
    if (!this.ownsSession(session) || this.sharerIdentity === undefined || session.fallbackPending || session.nativeVideoRejected) return;
    if (candidate === null) session.localIceEnded = true;
    if (session.generation === undefined) this.signaling.sendIce(this.sharerIdentity, candidate);
    else this.signaling.sendIce(this.sharerIdentity, candidate, session.generation);
  }

  private async flushCandidates(session: ViewerPcSession): Promise<void> {
    const queued = session.queuedCandidates;
    session.queuedCandidates = [];
    await Promise.all(queued.map(init => this.applyCandidate(session, init)));
  }

  private async applyCandidate(session: ViewerPcSession, init: RTCIceCandidateInit | undefined): Promise<void> {
    if (!this.ownsSession(session)) return;
    if (session.nativeOnly || (init?.candidate && !allowsDirectRouteTrickle(init.candidate, session.route))
      || !session.ipv6Candidates.allowCandidate('remote', init?.candidate)) return;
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

  private armMediaTimer(session: ViewerPcSession): void {
    this.clearMediaTimer(session);
    if (this.state !== 'negotiating') return; // media already flowing
    session.mediaTimer = setTimeout(() => {
      session.mediaTimer = undefined;
      if (!this.ownsSession(session) || this.state !== 'negotiating') return;
      // A pending initial TURN check will stage the alternate without replacing Auto.
      if (session.initialRelayTimer !== undefined && this.canHandover(session)) return;
      const iceState = session.pc.iceConnectionState;
      if (this.sharerIdentity && session.generation && this.signaling.isPunchActive?.(this.sharerIdentity,session.generation)) {
        this.armMediaTimer(session);
        return;
      }
      if (!session.mediaTimerExtended && iceState === 'checking') {
        // ICE is still making progress (fresh relay allocation, asymmetric
        // NAT re-check, or the sharer's automatic re-offer window): extend the
        // deadline once instead of abandoning a still-viable negotiation. A
        // stalled state ('new' with no checks) or a connected link with no
        // media keeps the fail-fast behavior.
        session.mediaTimerExtended = true;
        this.armMediaTimer(session);
        return;
      }
      this.recoverPeer(session, 'negotiation-timeout');
    }, P2P_ICE_NEGOTIATION_TIMEOUT_MS);
  }

  private handleIceConnectionState(session: ViewerPcSession): void {
    if (!this.ownsSession(session) || session.nativeVideoRejected) return;
    const state = session.pc.iceConnectionState;
    if (state === 'connected' || state === 'completed') {
      this.clearDisconnectTimer(session);
    } else if (state === 'checking') {
      // Progress while negotiating re-arms the no-media deadline so a slow
      // convergence is not killed by a timer measured from the answer alone.
      if (this.state === 'negotiating' && !session.mediaReadySent) this.armMediaTimer(session);
    } else if (state === 'disconnected') {
      if (session.disconnectTimer === undefined) {
        session.disconnectTimer = setTimeout(() => {
          session.disconnectTimer = undefined;
          if (this.ownsSession(session)
            && (this.state === 'negotiating' || this.state === 'p2p' || this.state === 'turn')) {
            this.recoverPeer(session, 'ice-disconnected');
          }
        }, P2P_ICE_DISCONNECT_TIMEOUT_MS);
      }
    } else if (state === 'failed') {
      if (this.state === 'negotiating' && this.sharerIdentity && session.generation
        && this.signaling.isPunchActive?.(this.sharerIdentity, session.generation)) return;
      if (this.state === 'negotiating' || this.state === 'p2p' || this.state === 'turn') this.recoverPeer(session, 'ice-failed');
    } else if (state === 'closed') {
      this.clearDisconnectTimer(session);
    }
  }

  private recoverPeer(session: ViewerPcSession, reason: ScreenIceRetryReason): void {
    if (!this.ownsSession(session)
      || this.closed
      || (this.state !== 'negotiating' && this.state !== 'p2p' && this.state !== 'turn')) return;
    if (session.pc instanceof NativeScreenPeer && session.pc.connectionState === 'connected'
      && reason === 'negotiation-timeout' && !session.stream) this.nativeReceiverFailed = true;
    if (this.handover) {
      if (this.background === session && reason === 'description-error') this.clearHandoverCandidate();
      if (this.session !== session || (this.handover.base === session
        && !(this.state === 'turn' && this.handover.directRetry) && !this.handover.quality)) return;
      const ready = this.handover.quality?.lastReady;
      if (ready && this.background && (reason === 'ice-failed' || reason === 'media-stalled' || reason === 'ice-disconnected')
        && this.now() - ready.at <= this.healthSampleIntervalMs * 2 && this.selectBackground(this.background, ready.health)) return;
      this.sendHandoverSelection(session);
      this.clearHandover();
      this.emit();
    }
    if (session.requestedRoute) return;
    if (!session.recoveringPeer || session.recoveryReason !== reason) this.onMediaRecovery?.(reason, session.generation);
    if ((session.route === 'ipv4-direct' || session.route === 'turn' || this.desiredRoute === 'turn')
      && this.requestRecoveryRoute(session, 'turn')) return;
    if (session.route === 'ipv6-direct' && this.requestRecoveryRoute(session, 'ipv4-direct')) return;
    if (session.lastIpv6Pair && this.requestRecoveryRoute(session, 'ipv4-direct')) return;
    if (!session.recoveringPeer && reason !== 'media-quality') this.onPeerRecovery?.();
    session.recoveringPeer = true;
    session.recoveryReason = reason;
    this.clearMediaTimer(session);
    this.clearDisconnectTimer(session);
    this.clearAutoRetry();
    this.requestPeerRecovery(session);
  }

  private handoverToSfu(session: ViewerPcSession): void {
    if (!this.ownsSession(session) || session.fallbackPending) return;
    session.fallbackPending = true;
    session.detachRemoteControl?.();
    this.clearMediaTimer(session);
    this.clearDisconnectTimer(session);
    this.clearRecoveryTimer(session);
    this.clearHealthMonitor(session);
    if (this.sharerIdentity !== undefined) this.signaling.sendBye(this.sharerIdentity, 'fallback');
    this.transition('livekit');
    this.onFallback?.();
    let completed = false;
    const complete = () => {
      if (completed) return;
      completed = true;
      this.closePc(session);
      if (this.session === session) {
        this.session = undefined;
        this.stream = null;
      }
    };
    if (this.onFallbackRequested) this.onFallbackRequested(complete);
    else complete();
  }

  private clearMediaTimer(session: ViewerPcSession): void {
    if (session.mediaTimer !== undefined) {
      clearTimeout(session.mediaTimer);
      session.mediaTimer = undefined;
    }
  }

  private requestPeerRecovery(session: ViewerPcSession): void {
    if (!this.ownsSession(session) || session.recoveryTimer !== undefined) return;
    if (session.recoveryReason === 'media-quality' && this.isRemoteControlEngaged?.(session.pc)) {
      session.recoveringPeer = false;
      return;
    }
    // Allow the sharer's full negotiation window before repeating a request.
    // Keep retrying if signaling/credential refresh was unavailable during the
    // outage; a new offer, decoded media, explicit SFU or close cancels this.
    const remainingCooldown = this.lastRecoveryRequestAt === undefined ? 0
      : Math.max(0, P2P_ICE_NEGOTIATION_MAX_MS - (this.now() - this.lastRecoveryRequestAt));
    session.recoveryTimer = setTimeout(() => {
      session.recoveryTimer = undefined;
      if (this.ownsSession(session) && session.recoveringPeer) this.requestPeerRecovery(session);
    }, remainingCooldown || P2P_ICE_NEGOTIATION_MAX_MS);
    if (remainingCooldown === 0) {
      this.lastRecoveryRequestAt = this.now();
      this.requestRetry(session.recoveryReason);
    }
  }

  private clearRecoveryTimer(session: ViewerPcSession): void {
    if (session.recoveryTimer === undefined) return;
    clearTimeout(session.recoveryTimer);
    session.recoveryTimer = undefined;
  }

  private clearDisconnectTimer(session: ViewerPcSession): void {
    if (session.disconnectTimer !== undefined) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = undefined;
    }
  }

  private clearHealthMonitor(session: ViewerPcSession): void {
    clearTimeout(session.deliveryConfirmation); session.deliveryConfirmation = undefined;
    if (session.stopHealthMonitor !== undefined) {
      session.stopHealthMonitor();
      session.stopHealthMonitor = undefined;
    }
  }

  private closePc(session: ViewerPcSession): void {
    void session.project?.close();
    if (session.pcClosed) return;
    session.screenPlayout?.reset();
    session.androidPlayout?.reset();
    if (this.sharerIdentity && session.generation) this.signaling.releasePunch?.(this.sharerIdentity, session.generation,
      session.recoveringPeer ? session.recoveryReason : undefined);
    session.pcClosed = true;
    clearTimeout(session.routeTimer);
    clearTimeout(session.probeDeadlineTimer);
    session.queuedLocalCandidates = undefined;
    session.detachRemoteControl?.();
    try {
      session.pc.close();
    } catch {
      // Already closed by the browser; nothing to do.
    }
  }

  private transition(state: ViewerP2pState): void {
    if (state === 'p2p' && this.state !== 'p2p') this.directStableSince = this.now();
    else if (state !== 'p2p') this.directStableSince = undefined;
    this.state = state;
    this.updateAutoProbeStatus(false);
    if (state === 'p2p' || state === 'idle' || state === 'negotiating') this.clearAutoRetry();
    // Preserve backoff across short-lived recoveries to avoid mode flapping.
    this.armAutoRetry();
    this.emit();
  }

  private updateAutoProbeStatus(notify = true): void {
    const session = this.session;
    const improving = this.state === 'turn' && this.iceTransportPolicy === 'all' && !this.explicitSfu
      && session?.route === 'auto' && session.iceTransportPolicy === 'all' && !!session.generation
      && !!this.sharerIdentity && this.signaling.isPunchActive?.(this.sharerIdentity, session.generation) === true;
    if (this.improvingAutoProbe === improving) return;
    this.improvingAutoProbe = improving;
    if (notify && !this.handover) this.emit();
  }

  private armAutoRetry(): void {
    if (this.closed || this.explicitSfu || this.handover || this.desiredRoute || this.iceTransportPolicy !== 'all'
      || this.sharerIdentity === undefined || this.autoRetryTimer !== undefined
      || (this.state !== 'livekit' && this.state !== 'turn')
      || (this.state === 'turn' && this.session?.rtpVideoEncoder === 'nvenc')
      || (this.session && (this.session.iceRestartRequested || this.isRemoteControlEngaged?.(this.session.pc)))) return;
    const backoffDelay = P2P_AUTO_RETRY_DELAYS_MS[Math.min(this.autoRetryAttempt, P2P_AUTO_RETRY_DELAYS_MS.length - 1)];
    // Early relay media can arrive while STUN/direct candidate checks are
    // still converging. Rebuilding after two seconds destroys those checks
    // and lets the fast relay win the same race again on the replacement PC.
    const delay = this.state === 'turn' ? Math.max(P2P_ICE_NEGOTIATION_MAX_MS, backoffDelay) : backoffDelay;
    this.autoRetryTimer = setTimeout(() => {
      this.autoRetryTimer = undefined;
      if (this.session && this.isRemoteControlEngaged?.(this.session.pc)) return;
      this.autoRetryAttempt = Math.min(this.autoRetryAttempt + 1, P2P_AUTO_RETRY_DELAYS_MS.length - 1);
      this.requestRetry('direct-probe');
      // Signaling or credential refresh may fail without producing an offer.
      // Keep the existing picture and retry even if no state change arrives.
      this.armAutoRetry();
    }, delay);
  }

  private clearAutoRetry(): void {
    if (this.autoRetryTimer === undefined) return;
    clearTimeout(this.autoRetryTimer);
    this.autoRetryTimer = undefined;
  }

  private emit(): void {
    for (const listener of this.listeners) listener(this.state);
  }
}

export function createP2pViewerController(
  signaling: P2pViewerSignaling,
  iceServers: RTCIceServer[],
  dependencies?: P2pViewerControllerDependencies
): P2pViewerController {
  return new P2pViewerController(signaling, iceServers, dependencies);
}
