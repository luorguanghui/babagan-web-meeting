import {
  NATIVE_VIDEO_CODECS,
  type NativeVideoCodec,
  P2P_ICE_DISCONNECT_TIMEOUT_MS,
  P2P_ICE_NEGOTIATION_MAX_MS,
  P2P_ICE_NEGOTIATION_PROGRESS_TIMEOUT_MS,
  P2P_ICE_NEGOTIATION_TIMEOUT_MS,
  P2P_TOTAL_UPLINK_BUDGET_BPS,
  type P2pTurnProvider,
  type ScreenShareCodec
} from '@meeting/contracts';
import { Type } from '@sinclair/typebox';

import { apiRequest } from '../api/client.js';
import { applyBrowserVideoCodecPreference, setScreenVideoEncoding, type NativeAutoCodecSelection } from './browser-video-encoding.js';
import { withNativeScreenBitrateHints } from './native-screen-sdp.js';
import { computeResolutionScale } from './screen-resolution.js';
export { computeResolutionScale } from './screen-resolution.js';
import {
  belongsToIceGather,
  iceConfigurationExpiresSoon,
  iceRestartGeneration,
  iceUsernameFragments,
  markIceRestartSdp,
  normalizeP2pIceServerConfiguration,
  type P2pIceServerConfiguration
} from './p2p-ice.js';
import {
  inspectP2pMediaHealth,
  inspectSenderVideoStats,
  type SenderVideoStats
} from './p2p-media-health.js';
import type { Peer } from './p2p-signaling.js';
import { advertiseRemoteControl, hasRemoteControl, REMOTE_CONTROL_CHANNEL, REMOTE_CONTROL_CHANNEL_OPTIONS } from './remote-control-protocol.js';
import type { ScreenEncodingEngine } from './screen-share.js';
import { MotionDeliveryWindow, NATIVE_DELIVERY_FALLBACK } from './motion-delivery.js';
import { getNativeNvencSource, readNativeDeliveryCounters } from './native-capture.js';
import { ProjectPeerSender } from './software-media/peer-sender.js';
import type { ProjectStats } from './software-media/encoder.js';
import { readScreenSenderEncoding, viewerLinkKey, type ScreenQualitySource } from './screen-share-quality.js';
import { iceElapsedMs, incrementIceCounter, type ScreenIceAttemptReason,
  type ScreenIcePolicyReason, type ScreenIceRetryReason } from './screen-ice-diagnostics.js';

export type ViewerSessionState = 'negotiating' | 'p2p' | 'turn' | 'livekit-fallback' | 'closed';

/** Lower bound used only when the selected aggregate budget can afford it. */
export const P2P_VIEWER_BITRATE_FLOOR = 1_000_000;


/** Allow an in-place write to settle before one bounded encoder re-drive. */
const P2P_RESOLUTION_RECOVERY_SAMPLES = 5;
const P2P_RESOLUTION_RECOVERY_RETRY_MS = 30_000;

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
  getProjectMediaErrors?(): ReadonlyMap<string, string>;
  start(stream: MediaStream, options: P2pShareOptions, viewers: Peer[], recoverNegotiating?: boolean): Promise<void>;
  handleAnswer(from: string, sdp: string, generation?: string): Promise<void>;
  handleIce(from: string, candidate: string | null, generation?: string): Promise<void>;
  handleMediaReady(from: string, generation?: string): void;
  handleViewerLeft(identity: string): void;
  /** A viewer asked (via the retry button) for a fresh offer: rebuild their session. */
  handleRetry(from: string, restartGeneration?: string): void;
  /** The sharer asked to re-drive every viewer: fresh sessions for the whole roster. */
  retryAll(viewers: Peer[]): Promise<void>;
  stop(): Promise<void>;   // 关闭全部 PC，广播 bye
  setExternalRawVideoDemand?(required: boolean): Promise<void>;
  getViewerStates(): ReadonlyMap<string, ViewerSessionState>;
  getViewerTurnProviders?(): ReadonlyMap<string, P2pTurnProvider>;
  getEncodingDiagnostics?(sampled?: readonly ScreenQualitySource[]): ReadonlyMap<string, P2pEncodingDiagnostics>;

  refreshIceServers?(configuration: P2pIceServerConfiguration): void;
  getStatsReports(): Promise<RTCStatsReport[]>;
  getQualitySources?(): Promise<ScreenQualitySource[]>;
  subscribe(listener: (states: ReadonlyMap<string, ViewerSessionState>) => void): () => void;
}

export interface P2pEncodingDiagnostics {
  recoveredDelivery?: boolean;
  deliveryBottleneck?: 'sender' | 'viewer';
  project?: ProjectStats;
  profileTargetBitrateBps: number;
  transportBitrateCapBps: number;
  scaleResolutionDownBy: number;
  provider?: P2pTurnProvider;
}

/**
 * Minimal signaling surface the controller needs. `P2pSignalingClient` satisfies
 * it structurally, so tests can inject a fake without a WebSocket.
 */
export interface P2pShareSignaling {
  supportsIceRestart?(): boolean;
  sendOffer(to: string, sdp: string, generation?: string, turnProvider?: P2pTurnProvider): void;
  sendIce(to: string, candidate: string | null, generation?: string): void;
  sendBye(to: string, reason?: string): void;
}

export interface P2pShareControllerDependencies {
  attachRemoteControl?: (identity: string, channel: RTCDataChannel, pc: RTCPeerConnection, track: MediaStreamTrack) => () => void;
  isRemoteControlEngaged?: (peer: RTCPeerConnection) => boolean;
  createProjectSender?: (options: ConstructorParameters<typeof ProjectPeerSender>[0]) => Pick<ProjectPeerSender, 'setBudget' | 'getStats' | 'close'>;
  onProjectMediaError?: (message: string) => void;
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

/**
 * Serializes an ICE candidate for the signaling wire. The contracts schema only
 * allows `string | null`, so candidates travel as JSON-encoded `RTCIceCandidateInit`
 * (preserves `sdpMid`/`sdpMLineIndex`, which matters with two m-lines on one PC).
 * Task 6 should reuse this helper so both sides agree on the wire format.
 */
export function serializeIceCandidate(candidate: RTCIceCandidate): string {
  return JSON.stringify(candidate.toJSON());
}

/** Inverse of {@link serializeIceCandidate}; tolerates bare candidate strings too. */
export function deserializeIceCandidate(raw: string): RTCIceCandidateInit {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && typeof (parsed as { candidate?: unknown }).candidate === 'string') {
      return parsed as RTCIceCandidateInit;
    }
  } catch {
    // Not JSON; fall through to the bare-candidate form.
  }
  return { candidate: raw };
}

function nativeFailureReason(message: string): NonNullable<ScreenQualitySource['nativeFailure']> {
  if (message.includes('Native NVENC loopback stream interrupted')) return 'loopback-interrupted';
  if (message.includes('Native video decoder produced no output')) return 'decoder-no-output';
  if (/Native video decoder rejected|codec decoding unsupported/.test(message)) return 'decoder-rejected';
  if (message.includes('Native video data channel closed')) return 'channel-closed';
  if (message.includes('Native video decoder handshake timed out')) return 'handshake-timeout';
  return 'other';
}

const ICE_RESTART_MAX_QUEUED_CANDIDATES = 120;

interface IceRestartAttempt {
  previousGeneration: string;
  timer?: ReturnType<typeof setTimeout>;
  answering?: boolean;
}

interface ViewerSession {
  iceRestartAttempt?: IceRestartAttempt;
  iceRestartAttempted?: boolean;
  localIceEnded?: boolean;
  restartLocalIceFragments?: Set<string>;
  ignoreLateIceCandidates?: boolean;
  delivery?: MotionDeliveryWindow;
  nativeCodec?: NativeVideoCodec;
  deliveryRecoveryPending?: boolean;
  project?: Pick<ProjectPeerSender, 'setBudget' | 'getStats' | 'close'>;
  projectClose?: Promise<void>;
  projectError?: string;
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
  codecSelection?: NativeAutoCodecSelection;
  options: P2pShareOptions;
  state: ViewerSessionState;
  queuedCandidates?: Array<RTCIceCandidateInit | undefined>;
  queuedLocalCandidates: Array<string | null>;
  pendingOffer: boolean;
  offerSent: boolean;
  pcClosed: boolean;
  remoteControl?: { channel: RTCDataChannel; track: MediaStreamTrack; detach?: () => void };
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

class P2pShareControllerImpl implements P2pShareController {
  private readonly createPeerConnection: (iceServers: RTCIceServer[]) => RTCPeerConnection;
  private readonly fetchIceServers: () => Promise<RTCIceServer[] | P2pIceServerConfiguration>;
  private readonly scheduleTransportChecks: (check: () => Promise<void>, intervalMs: number) => () => void;
  private readonly nowMs: () => number;
  private readonly sessions = new Map<string, ViewerSession>();
  private readonly rtpRecoveryViewers = new Map<string, { bottleneck: 'sender' | 'viewer'; codec: NativeVideoCodec }>();
  private readonly failedNativeCodecs = new Map<string, { codecs: Set<NativeVideoCodec>; reason: NonNullable<ScreenQualitySource['nativeFailure']> }>();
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
    this.activeStream = stream;
    this.activeOptions = options;
    const roster = this.pendingRoster = new Set(viewers.map(viewer => viewer.identity));
    const iceConfiguration = await this.resolveIceServers(recoverNegotiating);
    if (this.pendingRoster !== roster) return;
    this.pendingRoster = undefined;
    const sessionsToEstablish: ViewerSession[] = [];
    for (const viewer of viewers) {
      if (!roster.has(viewer.identity)) continue;
      const existing = this.sessions.get(viewer.identity);
      // A viewer that left and rejoined starts a fresh session; p2p/fallback sessions keep running.
      if (existing && existing.state !== 'closed'
        && !(recoverNegotiating && existing.state === 'negotiating')) continue;
      if (existing) this.closeSession(existing);
      this.pendingRetryTokens.delete(viewer.identity);
      const session = this.createSession(viewer.identity, stream, options, iceConfiguration);
      sessionsToEstablish.push(session);
    }
    this.emit();
    await this.rebalanceBitrates();
    const establishes = sessionsToEstablish.map((session) => this.establishSession(session));
    // Existing negotiations are not re-offered here. The signaling client
    // retains their offer/candidates across a temporary socket outage; making
    // another offer on the same PC would mix two trickle-ICE transactions.
    await Promise.all(establishes);
  }

  async handleAnswer(from: string, sdp: string, generation?: string): Promise<void> {
    const session = this.sessions.get(from);
    if (session?.iceRestartAttempt) {
      if (generation === session.generation && session.offerSent) {
        await this.applyIceRestartAnswer(session, sdp, session.iceRestartAttempt);
      }
      return;
    }
    if (!session || session.state !== 'negotiating') return;
    if (generation !== undefined && generation !== session.generation) return;
    try {
      await session.pc.setRemoteDescription({ type: 'answer', sdp: session.options.nativeCapture
        ? withNativeScreenBitrateHints(sdp, session.options.maxBitrate) : sdp });
      const control = session.remoteControl;
      if (!session.pcClosed && control && !control.detach) {
        if (hasRemoteControl(sdp)) {
          try { control.detach = this.deps.attachRemoteControl?.(from, control.channel, session.pc, control.track); }
          catch { control.channel.close(); }
        } else control.channel.close();
      }
      if (session.codecSelection) await this.applySenderParameters(session);
      await this.flushCandidates(session);
    } catch {
      this.fallback(session, 'description-error');
    }
  }

  async handleIce(from: string, candidate: string | null, generation?: string): Promise<void> {
    const session = this.sessions.get(from);
    if (!session || (session.state !== 'negotiating' && session.state !== 'p2p' && session.state !== 'turn')) return;
    if ((session.iceRestartAttempted || generation !== undefined) && generation !== session.generation) return;
    const init = candidate === null ? undefined : deserializeIceCandidate(candidate);
    if (session.queuedCandidates !== undefined) {
      if (session.iceRestartAttempt && session.queuedCandidates.length >= ICE_RESTART_MAX_QUEUED_CANDIDATES) return;
      session.queuedCandidates.push(init);
    } else {
      await this.applyCandidate(session, init);
    }
  }

  handleMediaReady(from: string, generation?: string): void {
    const session = this.sessions.get(from);
    if (!session || session.state !== 'negotiating') return;
    if (generation !== undefined && generation !== session.generation) return;
    session.mediaReadyReceived = true;
    this.confirmMediaReady(session);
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
    this.pendingRoster?.delete(identity);
    this.rtpRecoveryViewers.delete(identity);
    this.diagnosticKeys.delete(identity);
    this.failedNativeCodecs.delete(identity);
    this.pendingRetryTokens.delete(identity);
    const session = this.sessions.get(identity);
    if (!session) return;
    if (session.state !== 'closed') {
      this.clearTimers(session);
      this.closePc(session);
      this.transition(session, 'closed');
      if (this.allViewersClosed()) this.deps.onAllViewersClosed?.();
    }
  }

  handleRetry(from: string, restartGeneration?: string): void {
    if (this.activeStream === undefined || this.activeOptions === undefined) return;
    const existing = this.sessions.get(from);
    if (restartGeneration !== undefined) {
      if (existing?.generation === restartGeneration) void this.restartActiveIce(existing);
      return;
    }
    const recoveringTurn = existing?.state === 'turn' || existing?.recoveringTurn === true;
    // Keep media, candidate checks and transport monitoring alive while the
    // credential API is in flight. A failed refresh must not close the only
    // working connection; retryViewer replaces it once credentials are ready.
    const retryToken = ++this.nextRetryToken;
    this.pendingRetryTokens.set(from, retryToken);
    // A fresh PC and offer: the viewer rebuilds its session on the new offer,
    // so stale candidates from a failed attempt can never poison the retry.
    void this.retryViewer(from, retryToken, recoveringTurn);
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
      this.deps.signaling.sendOffer(session.identity, markIceRestartSdp(sdp, 'probe'), session.generation, session.turnProvider);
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

  private async retryViewer(from: string, retryToken: number, recoveringTurn: boolean): Promise<void> {
    const previous = this.sessions.get(from);
    const iceConfiguration = await this.resolveIceServers(true).catch(() => undefined);
    if (this.pendingRetryTokens.get(from) !== retryToken) return;
    this.pendingRetryTokens.delete(from);
    // The share may have stopped while the credentials were in flight.
    if (iceConfiguration === undefined || this.activeStream === undefined || this.activeOptions === undefined) return;
    const current = this.sessions.get(from);
    // Another recovery may have replaced the connection while this request
    // waited. Do not tear down the newer negotiation or healthy media.
    if (current !== previous) return;
    if (current) this.closeSession(current);
    const session = this.createSession(from, this.activeStream, this.activeOptions, iceConfiguration, 'viewer-request');
    session.recoveringTurn = recoveringTurn;

    this.emit();
    await this.rebalanceBitrates();
    await this.establishSession(session);
  }

  async retryAll(viewers: Peer[]): Promise<void> {
    const stream = this.activeStream;
    const options = this.activeOptions;
    if (stream === undefined || options === undefined) return;
    this.pendingRetryTokens.clear();
    const roster = this.pendingRoster = new Set(viewers.map(viewer => viewer.identity));
    const iceConfiguration = await this.resolveIceServers(true);
    if (this.pendingRoster !== roster) return;
    this.pendingRoster = undefined;
    for (const session of this.sessions.values()) {
      if (session.state !== 'closed') {
        this.clearTimers(session);
        this.closePc(session);
      }
    }
    this.sessions.clear();
    const sessionsToEstablish: ViewerSession[] = [];
    for (const viewer of viewers) {
      if (!roster.has(viewer.identity)) continue;
      const session = this.createSession(viewer.identity, stream, options, iceConfiguration, 'manual');
      sessionsToEstablish.push(session);
    }

    this.emit();
    await this.rebalanceBitrates();
    const establishes = sessionsToEstablish.map((session) => this.establishSession(session));
    await Promise.all(establishes);
  }

  async stop(): Promise<void> {
    const restoreRawRate = this.setExternalRawVideoDemand(true);
    if (this.iceRefreshTimer !== undefined) clearTimeout(this.iceRefreshTimer);
    this.iceRefreshTimer = undefined;
    this.activeStream = undefined;
    this.activeOptions = undefined;
    this.pendingRoster = undefined;
    this.rtpRecoveryViewers.clear();
    this.diagnosticKeys.clear();
    this.failedNativeCodecs.clear();

    this.pendingRetryTokens.clear();
    for (const session of this.sessions.values()) {
      if (session.state !== 'closed') this.deps.signaling.sendBye(session.identity);
      // Mark the session closed synchronously *before* `pc.close()`: a pending
      // establishSession/handleAnswer may otherwise reject from the close and
      // fall back after stop() has already cleared the map (phantom fallback).
      session.state = 'closed';
      this.closeSession(session);
    }
    const projectClosures = [...this.sessions.values()].map(session => session.projectClose);
    this.sessions.clear();
    this.emit();
    await Promise.all([restoreRawRate, ...projectClosures]);
  }

  getViewerStates(): ReadonlyMap<string, ViewerSessionState> {
    const snapshot = new Map<string, ViewerSessionState>();
    for (const [identity, session] of this.sessions) snapshot.set(identity, session.state);
    return snapshot;
  }
  getProjectMediaErrors(): ReadonlyMap<string, string> {
    return new Map([...this.sessions].filter(([, session]) => session.projectError).map(([identity, session]) => [identity, session.projectError!]));
  }

  getViewerTurnProviders(): ReadonlyMap<string, P2pTurnProvider> {
    const snapshot = new Map<string, P2pTurnProvider>();
    for (const [identity, session] of this.sessions) {
      if (session.state === 'turn') snapshot.set(identity, session.turnProvider);
    }
    return snapshot;
  }

  getEncodingDiagnostics(sampled?: readonly ScreenQualitySource[]): ReadonlyMap<string, P2pEncodingDiagnostics> {
    const snapshot = new Map<string, P2pEncodingDiagnostics>();
    for (const [identity, session] of this.sessions) {
      if (session.pcClosed || session.state === 'closed' || session.state === 'livekit-fallback') continue;
      const sourceScale = computeResolutionScale(session.videoSender?.track?.getSettings?.() ?? {}) ?? 1;
      const project = sampled?.find(source => source.key === session.pc)?.project ?? session.project?.getStats();
      snapshot.set(identity, {
        ...(this.rtpRecoveryViewers.has(identity) ? { recoveredDelivery: true, deliveryBottleneck: this.rtpRecoveryViewers.get(identity)?.bottleneck } : {}),
        ...(project ? { project } : {}),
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
        session.pc.setConfiguration({ iceServers: configuration.iceServers });
      } catch {
        // A session may be closing while credentials refresh; its next retry
        // will use the refreshed configuration.
      }
    }
    this.armIceRefresh(configuration);

  }

  async getStatsReports(): Promise<RTCStatsReport[]> {
    const active = [...this.sessions.values()].filter((session) => !session.pcClosed);
    return Promise.all(active.map((session) => session.pc.getStats()));
  }

  async getQualitySources(): Promise<ScreenQualitySource[]> {
    const active = [...this.sessions.values()].filter(session => !session.pcClosed
      && session.state !== 'closed' && session.state !== 'livekit-fallback');
    return Promise.all(active.map(async session => {
      const report = await session.pc.getStats().catch(() => undefined);
      const now = this.nowMs();
      const requestedPolicy = this.deps.iceTransportPolicy ?? 'all';
      const lastRetry = session.lastIceRetry;
      const recovery = this.rtpRecoveryViewers.get(session.identity);
      const bottleneck = recovery?.bottleneck;
      const rejected = this.failedNativeCodecs.get(session.identity);
      const nativeFallback: ScreenQualitySource['nativeFallback'] = bottleneck === 'sender' ? 'sender-delivery'
        : bottleneck === 'viewer' ? 'viewer-playback'
        : !session.project && rejected?.codecs.size ? 'codec-options-exhausted' : undefined;
      return {
        previousNativeCodec: recovery?.codec, nativeFailure: rejected?.reason,
        rejectedNativeCodecs: rejected?.codecs.size ? [...rejected.codecs] : undefined,
        requestedEngine: session.options.encodingEngine, requestedCodec: session.options.codec,
        viewerLinkKey: viewerLinkKey(session.generation), nativeFallback, userCapBps: this.activeOptions?.maxBitrate,
        key: session.pc,
        transport: session.state === 'p2p' || session.state === 'turn' ? session.state : 'negotiating',
        turnProvider: session.state === 'turn' ? session.turnProvider : undefined,
        ice: {
          requestedPolicy,
          appliedPolicy: session.pc.getConfiguration?.().iceTransportPolicy ?? requestedPolicy,
          policyReason: this.deps.icePolicyReason ?? 'default',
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
        encoding: readScreenSenderEncoding(session.videoSender),
        project: session.project?.getStats()
      };
    }));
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

  private createSession(
    identity: string,
    stream: MediaStream,
    options: P2pShareOptions,
    iceConfiguration: P2pIceServerConfiguration,
    attemptReason: ScreenIceAttemptReason = 'initial'
  ): ViewerSession {
    const pc = this.createPeerConnection(iceConfiguration.iceServers);
    const key = this.diagnosticKeys.get(identity) ?? crypto.randomUUID().replaceAll('-', '');
    this.diagnosticKeys.set(identity, key);
    const session: ViewerSession = {
      identity,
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
    const source = stream.getVideoTracks()[0];
    const preferHevc = options.encodingEngine === 'native-hevc-first';
    const nativeSource = source && options.nativeCapture && (options.encodingEngine === 'native-auto' || preferHevc)
      ? getNativeNvencSource(source) : undefined;
    const candidates: readonly NativeVideoCodec[] = preferHevc ? ['h265', 'av1', 'h264'] : NATIVE_VIDEO_CODECS;
    const nativeCodec = nativeSource && !this.rtpRecoveryViewers.has(identity) ? candidates.find(codec =>
      (options.codec === 'auto' || options.codec === codec) && nativeSource.codecs.includes(codec)
      && !this.failedNativeCodecs.get(identity)?.codecs.has(codec)) : undefined;
    if (options.encodingEngine === 'project' || nativeCodec) {
      const factory = this.deps.createProjectSender ?? (settings => new ProjectPeerSender(settings));
      if (nativeCodec) { session.nativeCodec = nativeCodec; session.delivery = new MotionDeliveryWindow(); }
      session.project = factory({ pc, stream, options, nativeNvenc: !!nativeCodec, nativeCodec, onError: message => {
        if (session.pcClosed || this.sessions.get(identity) !== session) return;
        if (nativeCodec && message === NATIVE_DELIVERY_FALLBACK) {
          void this.recoverDelivery(session, 'viewer');
          return;
        }
        if (nativeCodec) {
          const codecs = this.failedNativeCodecs.get(identity)?.codecs ?? new Set<NativeVideoCodec>();
          codecs.add(nativeCodec);
          this.failedNativeCodecs.set(identity, { codecs, reason: nativeFailureReason(message) });
          this.closeSession(session);
          const replacement = this.createSession(identity, stream, options, iceConfiguration, 'encoder-recovery');
          this.emit();
          void this.rebalanceBitrates().then(() => this.establishSession(replacement));
          return;
        }
        session.projectError = message; this.clearTimers(session); this.closePc(session); session.state = 'closed';
        this.deps.signaling.sendBye(identity, message.slice(0, 512)); this.emit(); this.deps.onProjectMediaError?.(message);
      } });
    } else for (const track of stream.getVideoTracks().slice(0, 1)) {
      // A transceiver (not `addTrack`) so we can set codec preferences before
      // the offer is created; the bitrate/frame-rate cap is applied later via
      // `setParameters` so a failure there stays best-effort.
      const transceiver = pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
      session.videoTransceiver = transceiver;
      session.videoSender = transceiver.sender;
    }
    for (const track of session.project ? [] : stream.getAudioTracks().slice(0, 1)) {
      track.contentHint = 'music';
      pc.addTrack(track, stream);
    }
    if (options.nativeCapture && this.deps.attachRemoteControl) {
      const track = stream.getVideoTracks()[0];
      if (track?.getSettings?.().displaySurface === 'monitor') {
        try {
          const channel = pc.createDataChannel(REMOTE_CONTROL_CHANNEL, REMOTE_CONTROL_CHANNEL_OPTIONS);
          session.remoteControl = { channel, track };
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
    this.sessions.set(identity, session);
    return session;
  }

  private async establishSession(session: ViewerSession): Promise<void> {
    session.pendingOffer = true;
    this.clearNegotiationTimer(session);
    try {
      if (!session.nativeCodec) {
        await this.updateNativePreviewRate();
        if (session.pcClosed || this.sessions.get(session.identity) !== session) return;
      }
      if (session.videoTransceiver) {
        session.codecSelection = await applyBrowserVideoCodecPreference(session.videoTransceiver, session.options,
          session.options.encodingPreference ?? 'hardware', session.videoSender?.track?.getSettings?.() ?? {}, 'p2p');
      }
      if (session.pcClosed || this.sessions.get(session.identity) !== session) return;
      if (session.videoSender) {
        await this.applySenderParameters(session);
      }
      if (session.pcClosed || this.sessions.get(session.identity) !== session) return;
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
      if (session.pcClosed || this.sessions.get(session.identity) !== session) return;
      if (offerWithSdp.sdp === undefined) throw new Error('createOffer returned no SDP');
      let signaledSdp = session.remoteControl ? advertiseRemoteControl(offerWithSdp.sdp) : offerWithSdp.sdp;
      if (typeof session.pc.restartIce === 'function' && this.deps.signaling.supportsIceRestart?.()) {
        signaledSdp = markIceRestartSdp(signaledSdp, '1');
      }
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
    if (session.state === 'closed' || session.state === 'livekit-fallback' || session.ignoreLateIceCandidates) return;
    if (session.iceRestartAttempted && !belongsToIceGather(session.pc, event, session.restartLocalIceFragments)) return;
    if (!event.candidate) session.localIceEnded = true;
    const candidate = event.candidate ? serializeIceCandidate(event.candidate) : null;
    if (!session.offerSent) {
      session.queuedLocalCandidates.push(candidate);
      return;
    }
    this.deps.signaling.sendIce(session.identity, candidate, session.generation);
  }

  private flushLocalCandidates(session: ViewerSession): void {
    const queued = session.queuedLocalCandidates.splice(0);
    for (const candidate of queued) this.deps.signaling.sendIce(session.identity, candidate, session.generation);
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
      session.negotiationStartedAt + P2P_ICE_NEGOTIATION_MAX_MS,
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
    if (this.sessions.get(session.identity) !== session || session.state !== 'negotiating' || session.mediaReadyConfirmed) return;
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
      if (this.sessions.get(session.identity) !== session || session.pcClosed) return;
      const health = inspectP2pMediaHealth(report);
      if ((session.state === 'negotiating' || session.state === 'p2p' || session.state === 'turn')
        && health.path !== 'unknown') {
        const classifiedState: ViewerSessionState = health.path === 'relay' ? 'turn' : 'p2p';
        if (classifiedState !== session.state) this.transition(session, classifiedState);
      }
      const sender = inspectSenderVideoStats(report);
      this.syncSessionProviderFromStats(session, sender);
      if (session.project) {
        const track = this.activeStream?.getVideoTracks()[0];
        if (session.delivery && track && session.mediaReadyConfirmed) {
          const sample = await readNativeDeliveryCounters(track);
          if (this.sessions.get(session.identity) !== session || session.pcClosed) return;
          const sent = session.project.getStats().sentFrames;
          if (sample && sent !== undefined && session.delivery.sample(sample.at, sample.counters.capturedFrames, sent)) {
            void this.recoverDelivery(session, 'sender');
          }
        }
        return;
      }
      await this.adaptEncodingPressure(session, sender);
    } catch {
      // Candidate-pair stats may be briefly unavailable after media-ready.
      // The usable session remains active and later UI stats can classify it.
    }
  }

  private async recoverDelivery(session: ViewerSession, bottleneck: 'sender' | 'viewer'): Promise<void> {
    const eligible = () => !session.pcClosed && this.sessions.get(session.identity) === session
      && !this.deps.isRemoteControlEngaged?.(session.pc)
      && !(performance.now() < (session.project?.getStats().nativeRateRecoveryUntil ?? 0));
    if (!session.delivery || !session.nativeCodec || session.deliveryRecoveryPending || !eligible()) return;
    session.deliveryRecoveryPending = true;
    if (bottleneck === 'sender' && session.delivery.sourceFps >= 20) {
      // The bad windows can include a cold uplink which has just recovered. Check frames actually
      // submitted now before replacing the connection. The viewer confirms its own display separately.
      const before = session.project?.getStats().sentFrames;
      const start = performance.now(), healthyFps = Math.min(session.options.frameRate, session.delivery.sourceFps) * 0.8;
      await new Promise(resolve => setTimeout(resolve, 450));
      const after = session.project?.getStats().sentFrames;
      const elapsed = (performance.now() - start) / 1000;
      if (!eligible() || elapsed > 1 || (before !== undefined && after !== undefined && after - before >= Math.floor(healthyFps * elapsed))) {
        session.delivery.reset(); session.deliveryRecoveryPending = false; return;
      }
    }
    // Keep the current stream live while refreshing credentials. A later health check can retry.
    const configuration = await this.resolveIceServers().catch(() => undefined);
    session.deliveryRecoveryPending = false;
    if (!configuration || !this.activeStream || !this.activeOptions || !eligible()) return;
    this.rtpRecoveryViewers.set(session.identity, { bottleneck, codec: session.nativeCodec });
    let next: ViewerSession;
    try { next = this.createSession(session.identity, this.activeStream, this.activeOptions, configuration, 'encoder-recovery'); }
    catch { this.rtpRecoveryViewers.delete(session.identity); return; }
    this.closeSession(session);
    this.emit();
    await this.rebalanceBitrates();
    await this.establishSession(next);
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
      const sourceScale = computeResolutionScale(session.videoSender?.track?.getSettings?.() ?? {}) ?? 1;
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
    const sourceScale = computeResolutionScale(session.videoSender?.track?.getSettings?.() ?? {}) ?? 1;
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
    const minimumSourceShortSide = Math.min(direct ? 1080 : 720, Math.min(sourceWidth, sourceHeight));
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
      if (!configuration || this.sessions.get(session.identity) !== session || session.pcClosed
        || session.state !== 'p2p' || !this.activeStream || !this.activeOptions
        || this.deps.isRemoteControlEngaged?.(session.pc)) return;
      const latestReport = await session.pc.getStats();
      if (inspectP2pMediaHealth(latestReport).path !== 'direct') return;
      const latest = inspectSenderVideoStats(latestReport);
      if (!this.hasCollapsedResolution(session, latest) || !this.directOutputCanRecover(session, latest)) return;
      if (this.sessions.get(session.identity) !== session || session.pcClosed || session.state !== 'p2p'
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
      if (session.project && !session.pcClosed) {
        const viewers = [...this.sessions.values()].filter(item => !item.pcClosed && item.state !== 'closed' && item.state !== 'livekit-fallback').length;
        session.project.setBudget(session.options.maxBitrate, Math.max(1, viewers)); return;
      }
      if (session.videoSender === undefined || session.pcClosed) return;
      try {
        const { options } = session;
        const scale = computeResolutionScale(session.videoSender.track?.getSettings?.() ?? {}) ?? 1;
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
    const active = [...this.sessions.values()].filter((session) => !session.pcClosed
      && (session.state === 'negotiating' || session.state === 'p2p' || session.state === 'turn'));
    if (active.length === 0) return;
    const budgeted = active;
    const fairShare = Math.floor(P2P_TOTAL_UPLINK_BUDGET_BPS / Math.max(1, budgeted.length));
    const perViewer = Math.min(selected.maxBitrate, fairShare);
    const maxBitrate = selected.maxBitrate >= P2P_VIEWER_BITRATE_FLOOR * Math.max(1, budgeted.length)
      ? Math.max(P2P_VIEWER_BITRATE_FLOOR, perViewer)
      : perViewer;
    await Promise.all([
      ...budgeted.map(async (session) => {
        session.options = { ...selected, maxBitrate };
        await this.applySenderParameters(session);
      }),
    ]);
  }

  private async applyCandidate(session: ViewerSession, init: RTCIceCandidateInit | undefined): Promise<void> {
    try {
      if (init === undefined) {
        await session.pc.addIceCandidate(undefined); // end-of-candidates (candidate: null on the wire)
      } else {
        await session.pc.addIceCandidate(init);
      }
    } catch {
      // Stale or un-matchable candidates are common with trickle ICE; ignore per candidate.
      if (init?.candidate) session.remoteCandidateErrors = incrementIceCounter(session.remoteCandidateErrors);
    }
  }

  private fallback(session: ViewerSession, reason: ScreenIceRetryReason): void {
    if (session.pcClosed || session.state === 'closed' || session.state === 'livekit-fallback') return;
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
    this.closePc(session);
    this.transition(session, 'livekit-fallback');
    this.deps.onViewerFallback?.(session.identity);
  }

  private async recoverTurnSession(session: ViewerSession, reason: ScreenIceRetryReason): Promise<void> {
    const ownsRecoveringSession = () => this.sessions.get(session.identity) === session && !session.pcClosed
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

  private closePc(session: ViewerSession): void {
    if (session.pcClosed) return;
    session.pcClosed = true;
    clearTimeout(session.iceRestartAttempt?.timer);
    session.remoteControl?.detach?.();
    session.projectClose = session.project?.close();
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
    this.emit();
    void this.rebalanceBitrates();

  }


  private allViewersClosed(): boolean {
    return this.sessions.size > 0 && [...this.sessions.values()].every((session) => session.state === 'closed');
  }

  async setExternalRawVideoDemand(required: boolean): Promise<void> {
    this.externalRawVideoDemand = required;
    await this.updateNativePreviewRate();
  }

  private updateNativePreviewRate(): Promise<void> | undefined {
    const track = this.activeStream?.getVideoTracks()[0];
    const source = track && getNativeNvencSource(track);
    if (!source?.setRawFrameRate) return;
    const active = [...this.sessions.values()].filter(session => !session.pcClosed
      && session.state !== 'closed' && session.state !== 'livekit-fallback');
    const previewOnly = !this.externalRawVideoDemand
      && active.some(session => session.nativeCodec && session.mediaReadyConfirmed)
      && active.every(session => session.nativeCodec);
    return source.setRawFrameRate(previewOnly ? 15 : 'full');
  }

  private emit(): void {
    void this.updateNativePreviewRate();
    const snapshot = this.getViewerStates();
    for (const listener of this.listeners) listener(snapshot);
  }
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
