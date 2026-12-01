import {
  P2P_ICE_DISCONNECT_TIMEOUT_MS,
  P2P_ICE_NEGOTIATION_MAX_MS,
  P2P_ICE_NEGOTIATION_TIMEOUT_MS,
  P2P_RTP_STALL_TIMEOUT_MS,
  type P2pTurnProvider
} from '@meeting/contracts';
import { MotionDeliveryWindow } from './motion-delivery.js';
import { ProjectPeerReceiver } from './software-media/peer-receiver.js';
import type { ProjectStats } from './software-media/encoder.js';

import { inspectP2pMediaHealth, type P2pMediaHealth } from './p2p-media-health.js';
import { hasActiveMedia, isNativeLibwebrtcOffer, readRtpVideoEncoder, supportsNativeRtpRetry } from './native-screen-sdp.js';
import {
  belongsToIceGather, deserializeIceCandidate, directIceServers, hasIceDirectOnlySdp, hasIceRestartSdp, hasIpv6FirstSdp,
  iceRestartGeneration, iceUsernameFragments, isRelayIceCandidate, Ipv6FirstTrickle, markIpv6FirstSdp,
  serializeIceCandidate, withDefaultIceMediaLine, withoutRelayIceCandidates
} from './p2p-ice.js';
import { viewerLinkKey, type ScreenQualitySource } from './screen-share-quality.js';
import { iceElapsedMs, incrementIceCounter, type ScreenIceAttemptReason,
  type ScreenIcePolicyReason, type ScreenIceRetryReason } from './screen-ice-diagnostics.js';
import { configureOpusSdp } from './p2p-share-controller.js';
import { advertiseRemoteControl, advertiseRemoteCursor, hasRemoteControl, hasRemoteCursor,
  REMOTE_CONTROL_CHANNEL, REMOTE_CONTROL_CHANNEL_OPTIONS } from './remote-control-protocol.js';
import { CONTROL_LABEL, MEDIA_LABEL } from './software-media/protocol.js';

export type ViewerP2pState = 'idle' | 'negotiating' | 'p2p' | 'turn' | 'livekit';

const P2P_QUALITY_MIN_INTERVAL_PACKETS = 20;
const P2P_QUALITY_LOSS_THRESHOLD = 0.15;
const P2P_QUALITY_BAD_SAMPLE_LIMIT = 8;
const P2P_EARLY_ICE_MAX_CANDIDATES = 32;
const P2P_AUTO_RETRY_DELAYS_MS = [2_000, 30_000, 60_000] as const;
const DIRECT_PROBE_MIN_RTT_GAIN_SECONDS = 0.01;
const DIRECT_PROBE_REQUIRED_RESPONSES = 3;
const DIRECT_PROBE_MAX_RESPONSE_GAP_MS = 4_000;

type CandidateStat = RTCStats & Record<string, unknown>;
const directCandidateTypes = new Set(['host', 'srflx', 'prflx']);

function findFasterDirectPair(report: RTCStatsReport): { key: string; responses: number } | undefined {
  const get = (id: unknown) => typeof id === 'string' ? report.get(id) as CandidateStat | undefined : undefined;
  let videoTransportId: unknown;
  let transport: CandidateStat | undefined;
  const pairs: CandidateStat[] = [];
  report.forEach(entry => {
    const stat = entry as CandidateStat;
    if (stat.type === 'inbound-rtp' && (stat.kind === 'video' || stat.mediaType === 'video')) videoTransportId ??= stat.transportId;
    if (stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string') transport ??= stat;
    if (stat.type === 'candidate-pair' && stat.state === 'succeeded') pairs.push(stat);
  });
  transport = get(videoTransportId) ?? transport;
  const selected = get(transport?.selectedCandidatePairId);
  const selectedRtt = selected?.currentRoundTripTime;
  if (!selected || typeof selectedRtt !== 'number' || !Number.isFinite(selectedRtt)) return;

  const directRoute = (pair: CandidateStat): string | undefined => {
    const local = get(pair.localCandidateId);
    const remote = get(pair.remoteCandidateId);
    if (!local || !remote || typeof local.candidateType !== 'string' || typeof remote.candidateType !== 'string'
      || !directCandidateTypes.has(local.candidateType) || !directCandidateTypes.has(remote.candidateType)
      || local.protocol !== remote.protocol || (local.protocol !== 'udp' && local.protocol !== 'tcp')
      || typeof local.address !== 'string' || !local.address || typeof remote.address !== 'string' || !remote.address) return;
    // New ICE stats IDs or ephemeral ports alone do not show a different route.
    return `${local.protocol}/${local.address}/${remote.address}`;
  };

  const selectedRoute = directRoute(selected);
  if (!selectedRoute) return;
  let best: ReturnType<typeof findFasterDirectPair>;
  let bestRtt = Infinity;
  for (const pair of pairs) {
    const rtt = pair.currentRoundTripTime, responses = pair.responsesReceived;
    if (pair.id === selected.id || pair.transportId !== transport?.id || typeof rtt !== 'number'
      || !Number.isFinite(rtt) || rtt < 0 || rtt > selectedRtt - DIRECT_PROBE_MIN_RTT_GAIN_SECONDS || rtt >= bestRtt
      || typeof responses !== 'number' || !Number.isSafeInteger(responses) || responses < 1) continue;
    const route = directRoute(pair);
    if (!route || route === selectedRoute) continue;
    best = { key: `${selected.id}/${pair.id}`, responses };
    bestRtt = rtt;
  }
  return best;
}

/**
 * Minimal signaling surface the viewer controller needs. `P2pSignalingClient`
 * satisfies it structurally, so tests can inject a fake without a WebSocket.
 */
export interface P2pViewerSignaling {
  sendAnswer(to: string, sdp: string, generation?: string): void;
  sendIce(to: string, candidate: string | null, generation?: string): void;
  sendMediaReady(to: string, generation?: string): void;
  sendRetry(to: string): void;
  sendIceRestart?(to: string, generation: string): boolean;
  resumeConnection?(): void;
  sendBye(to: string, reason?: string): void;
}

export interface P2pViewerControllerDependencies {
  getPlaybackElement?: () => HTMLVideoElement | null;
  attachRemoteControl?: (channel: RTCDataChannel, pc: RTCPeerConnection, getStream: () => MediaStream | undefined,
    options?: { supportsLocalCursor?: boolean }) => () => void;
  isRemoteControlEngaged?: (peer: RTCPeerConnection) => boolean;
  onProjectMediaError?: (message: string) => void;
  /** PC factory; defaults to `window.RTCPeerConnection` with the given ICE servers and policy. */
  createPeerConnection?: (iceServers: RTCIceServer[], iceTransportPolicy?: RTCIceTransportPolicy) => RTCPeerConnection;
  /** ICE policy for the next peer connection. `relay` forces TURN. */
  iceTransportPolicy?: RTCIceTransportPolicy;
  icePolicyReason?: ScreenIcePolicyReason;
  turnProvider?: P2pTurnProvider;
  /** Fired once when the viewer moves to `livekit` (the caller subscribes the LiveKit screen track). */
  onFallback?: () => void;
  /** Requests the LiveKit handover; invoke `complete` only after its first frame is rendered. */
  onFallbackRequested?: (complete: () => void) => void;
  healthSampleIntervalMs?: number;
  now?: () => number;
  scheduleHealthChecks?: (check: () => Promise<void>, intervalMs: number) => () => void;
}

interface ViewerPcSession {
  delivery?: MotionDeliveryWindow;
  deliveryConfirmation?: ReturnType<typeof setTimeout>;
  project?: ProjectPeerReceiver;
  pc: RTCPeerConnection;
  rtpVideoEncoder?: ScreenQualitySource['rtpVideoEncoder'];
  nativeVideoRejected?: boolean;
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
  nativeLibwebrtc?: boolean;
  iceRestartRequested?: boolean;
  expectDirectRestart?: boolean;
  iceDirectOnly?: boolean;
  directProbeEvidence?: { key: string; responses: number; freshResponses: number; lastResponseAt: number };
  iceRestartApplying?: boolean;
  localIceEnded?: boolean;
  restartLocalIceFragments?: Set<string>;
  localIpv6First?: { trickle: Ipv6FirstTrickle; beforeAnswer?: Array<string | null> };
  pcClosed: boolean;
  detachRemoteControl?: () => void;
  queuedCandidates: Array<RTCIceCandidateInit | undefined>;
  mediaTimer?: ReturnType<typeof setTimeout>;
  disconnectTimer?: ReturnType<typeof setTimeout>;
  recoveryTimer?: ReturnType<typeof setTimeout>;
  recoveringPeer?: boolean;
  stream?: MediaStream;
  videoTrack?: MediaStreamTrack;
  stopHealthMonitor?: () => void;
  lastBytesReceived: number;
  lastFramesDecoded: number;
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

/**
 * Viewer-side P2P session controller for the screen share: one `RTCPeerConnection`
 * against the current sharer (`idle -> negotiating -> p2p|turn`). Only an
 * explicit user SFU selection moves the viewer to `livekit`.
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
 * A fresh offer from the same sharer is treated as renegotiation (the sharer
 * re-drives offers after a signaling reconnect): the old session is torn down
 * and rebuilt, never rejected or double-answered.
 */
export class P2pViewerController {
  private readonly onProjectMediaError?: (message: string) => void;
  private readonly getPlaybackElement?: () => HTMLVideoElement | null;
  private readonly attachRemoteControl?: P2pViewerControllerDependencies['attachRemoteControl'];
  private readonly isRemoteControlEngaged?: P2pViewerControllerDependencies['isRemoteControlEngaged'];
  private readonly createPeerConnection: (iceServers: RTCIceServer[]) => RTCPeerConnection;
  private iceTransportPolicy: RTCIceTransportPolicy;
  private readonly relayPolicyReason: ScreenIcePolicyReason;
  private turnProvider: P2pTurnProvider;
  private readonly onFallback?: () => void;
  private readonly onFallbackRequested?: (complete: () => void) => void;
  private readonly healthSampleIntervalMs: number;
  private readonly now: () => number;
  private readonly scheduleHealthChecks: (check: () => Promise<void>, intervalMs: number) => () => void;
  private readonly listeners = new Set<(state: ViewerP2pState) => void>();
  private state: ViewerP2pState = 'idle';
  private sharerIdentity?: string;
  private session?: ViewerPcSession;
  private stream: MediaStream | null = null;
  private earlyIce?: { from: string; generation?: string; candidates: Array<string | null> };
  private lastRecoveryRequestAt?: number;
  private lastIceRetry?: { reason: ScreenIceRetryReason; at: number };
  private autoRetryTimer?: ReturnType<typeof setTimeout>;
  private autoRetryAttempt = 0;
  private directStableSince?: number;
  private explicitSfu = false;
  private closed = false;

  constructor(
    private readonly signaling: P2pViewerSignaling,
    private iceServers: RTCIceServer[],
    dependencies: P2pViewerControllerDependencies = {}
  ) {
    const createPeerConnection = dependencies.createPeerConnection
      ?? ((servers, policy) => new RTCPeerConnection({ iceServers: servers, iceTransportPolicy: policy }));
    this.createPeerConnection = (servers) => createPeerConnection(servers, this.iceTransportPolicy);
    this.iceTransportPolicy = dependencies.iceTransportPolicy ?? 'all';
    this.relayPolicyReason = dependencies.icePolicyReason ?? 'viewer-turn';
    this.turnProvider = dependencies.turnProvider ?? 'coturn';
    this.onFallback = dependencies.onFallback;
    this.onProjectMediaError = dependencies.onProjectMediaError;
    this.getPlaybackElement = dependencies.getPlaybackElement;
    this.attachRemoteControl = dependencies.attachRemoteControl;
    this.isRemoteControlEngaged = dependencies.isRemoteControlEngaged;
    this.onFallbackRequested = dependencies.onFallbackRequested;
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
   * double check). A new offer from the established sharer renegotiates: the
   * previous PC is closed and a fresh session is built on the new SDP.
   */
  async acceptOffer(from: string, sdp: string, generation?: string): Promise<void> {
    if (this.closed) return;
    if (this.sharerIdentity === undefined) this.sharerIdentity = from;
    if (from !== this.sharerIdentity) return;
    if (this.explicitSfu) return;
    if (hasIceRestartSdp(sdp, 'probe')) {
      const session = this.session;
      const directOnly = hasIceDirectOnlySdp(sdp);
      if (session?.iceRestartRequested && (this.state === 'turn' || (session.nativeLibwebrtc && this.state === 'p2p'))
        && Boolean(session.nativeLibwebrtc) === isNativeLibwebrtcOffer(sdp)
        && (!session.expectDirectRestart || directOnly) && (!directOnly || session.nativeLibwebrtc)
        && !this.isRemoteControlEngaged?.(session.pc)
        && this.iceTransportPolicy === 'all' && session.iceTransportPolicy === 'all'
        && session.generation !== undefined && generation === iceRestartGeneration(session.generation)) {
        await this.applyIceRestartOffer(session, sdp, generation);
      }
      return;
    }
    this.clearAutoRetry();
    const attemptReason = this.session === undefined ? 'initial' : 'remote-offer';
    const recoveryReason = this.session?.recoveringPeer ? this.session.recoveryReason : undefined;
    const recoveringPeer = this.session?.recoveringPeer === true;
    const previousStream = this.stream;
    this.teardownSession();
    this.stream = previousStream;
    const session = this.createSession(attemptReason, generation);
    session.rtpVideoEncoder = readRtpVideoEncoder(sdp);
    session.nativeLibwebrtc = isNativeLibwebrtcOffer(sdp);
    session.supportsNativeRtpRetry = session.rtpVideoEncoder === 'nvenc' && supportsNativeRtpRetry(sdp);
    session.supportsIceRestart = hasIceRestartSdp(sdp, '1');
    this.prepareLocalIpv6First(session, sdp);
    session.recoveringPeer = recoveringPeer;
    session.recoveryReason = recoveryReason;
    if (this.earlyIce?.from === from
      && (generation === undefined || this.earlyIce.generation === undefined || this.earlyIce.generation === generation)) {
      session.queuedCandidates.push(...this.earlyIce.candidates.map((candidate) =>
        candidate === null ? undefined : deserializeIceCandidate(candidate)
      ));
    }
    this.earlyIce = undefined;
    this.session = session;
    this.transition('negotiating');
    const supportsLocalCursor = hasRemoteCursor(sdp)
      && typeof HTMLVideoElement !== 'undefined' && typeof HTMLVideoElement.prototype.requestVideoFrameCallback === 'function';
    try {
      if (this.attachRemoteControl && hasRemoteControl(sdp)) {
        let channel: RTCDataChannel | undefined;
        try {
          channel = session.pc.createDataChannel(REMOTE_CONTROL_CHANNEL, REMOTE_CONTROL_CHANNEL_OPTIONS);
          session.detachRemoteControl = supportsLocalCursor
            ? this.attachRemoteControl(channel, session.pc, () => session.stream, { supportsLocalCursor })
            : this.attachRemoteControl(channel, session.pc, () => session.stream);
        } catch { channel?.close(); }
      }
      await session.pc.setRemoteDescription({ type: 'offer', sdp });
      if (!this.ownsSession(session)) return;
      const answer = await session.pc.createAnswer();
      if (!this.ownsSession(session)) return;
      const answerSdp = answer.sdp !== undefined ? configureOpusSdp(answer.sdp) : undefined;
      session.nativeVideoRejected = session.rtpVideoEncoder === 'nvenc' && answerSdp !== undefined
        && /^v=0\r?\n/.test(answerSdp) && !hasActiveMedia(answerSdp, 'video');
      const answerWithSdp = answerSdp !== undefined ? { ...answer, sdp: answerSdp } : answer;
      await session.pc.setLocalDescription(answerWithSdp);
      if (!this.ownsSession(session)) return;
      if (answerWithSdp.sdp === undefined) throw new Error('createAnswer returned no SDP');
      let signaledSdp = answerWithSdp.sdp;
      if (session.detachRemoteControl) {
        signaledSdp = advertiseRemoteControl(signaledSdp);
        if (supportsLocalCursor && !session.nativeVideoRejected) signaledSdp = advertiseRemoteCursor(signaledSdp);
      }
      this.publishAnswer(session, signaledSdp);
      if (session.nativeVideoRejected) { this.closePc(session); return; }
      await this.flushCandidates(session);
      if (!this.ownsSession(session)) return;
      this.armMediaTimer(session);
      this.armHealthMonitor(session);
    } catch {
      if (this.ownsSession(session)) {
        this.clearLocalIpv6First(session);
        this.recoverPeer(session, 'description-error');
      }
    }
  }

  private async applyIceRestartOffer(session: ViewerPcSession, sdp: string, generation: string): Promise<void> {
    if (!this.ownsSession(session) || session.iceRestartApplying) return;
    const { pc } = session;
    const previousGeneration = session.generation;
    const previousLocalIceEnded = session.localIceEnded;
    const previousDirectOnly = session.iceDirectOnly;
    const directOnly = hasIceDirectOnlySdp(sdp);
    session.generation = generation;
    session.localIceEnded = false;
    session.iceDirectOnly = directOnly;
    session.iceRestartApplying = true;
    this.prepareLocalIpv6First(session, sdp);
    try {
      if (directOnly) pc.setConfiguration({ ...pc.getConfiguration?.(), iceServers: directIceServers(this.iceServers), iceTransportPolicy: 'all' });
      await pc.setRemoteDescription({ type: 'offer', sdp: directOnly ? withoutRelayIceCandidates(sdp) : sdp });
      if (!this.ownsSession(session)) return;
      const answer = await pc.createAnswer();
      if (!this.ownsSession(session)) return;
      if (answer.sdp === undefined) throw new Error('ICE restart answer has no SDP');
      const answerSdp = configureOpusSdp(answer.sdp);
      session.restartLocalIceFragments = iceUsernameFragments(answerSdp);
      await pc.setLocalDescription({ type: 'answer', sdp: answerSdp });
      if (!this.ownsSession(session) || this.sharerIdentity === undefined) return;
      this.publishAnswer(session, directOnly ? withoutRelayIceCandidates(answerSdp) : answerSdp);
      session.iceRestartApplying = false;
      await this.flushCandidates(session);
    } catch {
      if (!this.ownsSession(session)) return;
      this.clearLocalIpv6First(session);
      session.generation = previousGeneration;
      session.localIceEnded = previousLocalIceEnded;
      session.iceDirectOnly = previousDirectOnly;
      session.restartLocalIceFragments = undefined;
      session.queuedCandidates.length = 0;
      if (pc.signalingState === 'have-remote-offer') {
        await pc.setRemoteDescription({ type: 'rollback' }).catch(() => undefined);
      }
      if (directOnly && !previousDirectOnly) {
        try { pc.setConfiguration({ ...pc.getConfiguration?.(), iceServers: this.iceServers, iceTransportPolicy: 'all' }); }
        catch { /* The next peer will still use the complete ICE configuration. */ }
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
    const session = this.session;
    if (session === undefined || session.pcClosed) return;
    if ((session.iceRestartRequested || (generation !== undefined && session.generation !== undefined))
      && generation !== session.generation) return;
    const init = candidate === null ? undefined : deserializeIceCandidate(candidate);
    if (session.iceDirectOnly && isRelayIceCandidate(init?.candidate)) return;
    if (session.iceRestartApplying || session.pc.remoteDescription === null) {
      session.queuedCandidates.push(init);
      return;
    }
    await this.applyCandidate(session, init);
  }

  getStream(): MediaStream | null {
    return this.stream;
  }
  getProjectStats(): ProjectStats | undefined { return this.session?.project?.getStats(); }
  resumeProjectAudio(): Promise<void> { return this.session?.project?.resumeAudio() ?? Promise.resolve(); }

  getState(): ViewerP2pState {
    return this.state;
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
    const session = this.session;
    if (session !== undefined && !session.pcClosed) {
      if (this.state !== 'turn') session.turnProvider = turnProvider;
      try {
        session.pc.setConfiguration({
          iceServers: session.iceDirectOnly ? directIceServers(iceServers) : iceServers,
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
    this.iceTransportPolicy = policy;
    this.lastIceRetry = { reason: 'settings', at: this.now() };
    this.explicitSfu = false;
    this.clearAutoRetry();
    if (this.session) {
      this.clearRecoveryTimer(this.session);
      this.session.recoveringPeer = false;
    }
    this.armAutoRetry();
  }

  /** Requests an immediate handover to the LiveKit SFU path. */
  requestSfu(): void {
    if (this.closed) return;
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
        policyReason: session.iceTransportPolicy === 'relay' ? this.relayPolicyReason : 'default',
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
      report, project: session.project?.getStats(), rtpVideoEncoder: session.rtpVideoEncoder
    };
  }

  /** Identity of the current P2P sharer, if a session was ever established. */
  getSharerIdentity(): string | undefined {
    return this.sharerIdentity;
  }

  getTurnProvider(): P2pTurnProvider | undefined {
    return this.state === 'turn' ? this.session?.turnProvider : undefined;
  }

  /**
   * Asks the sharer (via the retry button) to re-drive a fresh offer for this
   * viewer. The sharer rebuilds the session with a new PC and ICE, and this
   * viewer's `acceptOffer` treats the fresh offer as a renegotiation.
   */
  requestRetry(reason: ScreenIceRetryReason = 'manual'): void {
    if (this.closed || this.sharerIdentity === undefined) return;
    this.lastIceRetry = { reason, at: this.now() };
    if (this.iceTransportPolicy === 'all' && !this.explicitSfu) this.signaling.resumeConnection?.();
    const session = this.session;
    const nativeDirectRestart = (reason === 'manual' || reason === 'direct-probe') && this.state === 'p2p'
      && session?.nativeLibwebrtc && session.mediaReadySent
      && (session.pc.iceConnectionState === 'connected' || session.pc.iceConnectionState === 'completed');
    if (nativeDirectRestart && this.isRemoteControlEngaged?.(session.pc)) return;
    if (this.iceTransportPolicy === 'all' && session?.supportsIceRestart && session.generation
      && ((reason === 'direct-probe' && this.state === 'turn') || nativeDirectRestart
        || (reason === 'manual' && this.state === 'turn' && session.nativeLibwebrtc))) {
      if (session.iceRestartRequested || !session.localIceEnded || session.pc.iceGatheringState !== 'complete') return;
      if (this.signaling.sendIceRestart?.(this.sharerIdentity, session.generation)) {
        session.iceRestartRequested = true;
        session.expectDirectRestart = nativeDirectRestart;
        return;
      }
      if (session.nativeLibwebrtc && reason === 'direct-probe') return;
    }
    if (session?.supportsNativeRtpRetry && session.generation
      && this.signaling.sendIceRestart?.(this.sharerIdentity, session.generation)) return;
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
    this.closed = true;
    this.clearAutoRetry();
    this.teardownSession();
    this.sharerIdentity = undefined;
    this.earlyIce = undefined;
    this.transition('idle');
  }

  private createSession(attemptReason: ScreenIceAttemptReason, generation?: string): ViewerPcSession {
    const pc = this.createPeerConnection(this.iceServers);
    const startedAt = this.now();
    const session: ViewerPcSession = {
      pc,
      iceTransportPolicy: this.iceTransportPolicy,
      startedAt,
      attemptReason,
      localCandidateErrors: 0,
      remoteCandidateErrors: 0,
      turnProvider: this.turnProvider,
      generation,
      pcClosed: false,
      queuedCandidates: [],
      lastBytesReceived: 0,
      lastFramesDecoded: 0,
      lastProgressAt: startedAt,
      poorQualitySamples: 0,
      mediaReadySent: false,
      healthSampleTail: Promise.resolve(),
      fallbackPending: false,
      mediaTimerExtended: false
    };
    pc.ontrack = (event) => this.handleTrack(session, event);
    pc.ondatachannel = event => {
      if (!this.ownsSession(session) || (event.channel.label !== CONTROL_LABEL && event.channel.label !== MEDIA_LABEL)) {
        event.channel.close(); return;
      }
      session.project ??= new ProjectPeerReceiver({ pc,
        isRemoteControlEngaged: () => this.isRemoteControlEngaged?.(pc) === true,
        onStream: stream => {
          if (!this.ownsSession(session)) return;
          session.stream = stream; session.videoTrack = stream.getVideoTracks()[0]; this.stream = stream;
          this.emit(); this.armHealthMonitor(session); void this.queueMediaHealthSample(session);
        }, onError: message => {
          if (!this.ownsSession(session)) return;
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
    this.stream = null;
    if (session !== undefined) {
      this.clearMediaTimer(session);
      this.clearDisconnectTimer(session);
      this.clearRecoveryTimer(session);
      this.clearHealthMonitor(session);
      if (session.videoTrack) session.videoTrack.onunmute = null;
      this.closePc(session);
    }
  }

  private ownsSession(session: ViewerPcSession): boolean {
    return this.session === session && !session.pcClosed && !this.closed;
  }

  private handleTrack(session: ViewerPcSession, event: RTCTrackEvent): void {
    if (!this.ownsSession(session)) return;
    const { track } = event;
    if (event.streams.length > 0) {
      session.stream = event.streams[0];
    } else {
      // The sharer adds tracks without explicit streams; assemble our own stream.
      session.stream ??= new MediaStream();
      session.stream.addTrack(track);
    }
    if (this.stream === null || session.mediaReadySent) this.stream = session.stream;
    if (track.kind === 'video') this.watchVideoMedia(session, track);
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
      const health = inspectP2pMediaHealth(report);
      const project = session.project?.getStats();
      if (project) { health.bytesReceived = project.receivedBytes; health.framesDecoded = project.decodedFrames; }
      if (!this.ownsSession(session) || session.fallbackPending) return;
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
      const progressed = health.framesDecoded > session.lastFramesDecoded;
      // Native RTP applies its own congestion control while frames keep decoding.
      // Keep its hard decode-stall and ICE recovery paths active.
      const poorQuality = session.rtpVideoEncoder !== 'nvenc' && this.observeQuality(session, health);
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
      const hasDecodedVideo = project ? project.renderedFrames > 0 : session.videoTrack !== undefined
        && !session.videoTrack.muted
        && health.bytesReceived > 0
        && health.framesDecoded > 0;
      if (this.state === 'negotiating' && hasDecodedVideo) {
        if (session.stream && this.stream !== session.stream) {
          this.stream = session.stream;
          this.emit();
        }
        session.recoveringPeer = false;
        this.clearMediaTimer(session);
        if (!session.mediaReadySent && this.sharerIdentity !== undefined) {
          session.mediaReadySent = true;
          if (session.generation === undefined) this.signaling.sendMediaReady(this.sharerIdentity);
          else this.signaling.sendMediaReady(this.sharerIdentity, session.generation);
        }
        // A relay-only peer connection can prove its path from the policy
        // once real video has decoded, even when mobile WebRTC stats omit the
        // selected candidate-pair metadata.
        if (health.path === 'relay'
          || (health.path === 'unknown' && session.iceTransportPolicy === 'relay')) this.transition('turn');
        else if (health.path === 'direct') this.transition('p2p');
      } else if ((this.state === 'p2p' || this.state === 'turn') && health.path !== 'unknown') {
        const classifiedState: ViewerP2pState = health.path === 'relay' ? 'turn' : 'p2p';
        if (classifiedState !== this.state) this.transition(classifiedState);
      }
      if (poorQuality && this.state === 'p2p') {
        this.recoverPeer(session, 'media-quality');
        return;
      }
      this.observeNativeDirectPath(session, report);
      const stallEligible = this.state === 'p2p' || this.state === 'turn'
        || (this.state === 'negotiating' && session.mediaReadySent);
      if (stallEligible
        && this.now() - session.lastProgressAt >= P2P_RTP_STALL_TIMEOUT_MS) {
        this.recoverPeer(session, 'media-stalled');
      }
    } catch {
      // Once negotiation has completed there is no media timer left. Repeated
      // stats errors must still be covered by the last decoded-frame deadline.
      if (this.hasHealthyIdleNativeSource(session)) session.lastProgressAt = this.now();
      if (session.mediaReadySent && this.now() - session.lastProgressAt >= P2P_RTP_STALL_TIMEOUT_MS) {
        this.recoverPeer(session, 'media-stalled');
      }
    }
  }

  private observeNativeDirectPath(session: ViewerPcSession, report: RTCStatsReport): void {
    const eligible = session.nativeLibwebrtc && session.supportsIceRestart && !session.iceRestartRequested
      && this.state === 'p2p' && this.iceTransportPolicy === 'all' && session.iceTransportPolicy === 'all'
      && session.mediaReadySent && session.localIceEnded && session.pc.iceGatheringState === 'complete'
      && (session.pc.iceConnectionState === 'connected' || session.pc.iceConnectionState === 'completed')
      && !this.isRemoteControlEngaged?.(session.pc);
    const pair = eligible ? findFasterDirectPair(report) : undefined;
    if (!pair) { session.directProbeEvidence = undefined; return; }
    const now = this.now();
    const previous = session.directProbeEvidence;
    const continuous = previous?.key === pair.key && pair.responses >= previous.responses
      && now - previous.lastResponseAt <= DIRECT_PROBE_MAX_RESPONSE_GAP_MS;
    const fresh = continuous && pair.responses > previous.responses;
    session.directProbeEvidence = { ...pair, freshResponses: continuous ? previous.freshResponses + Number(fresh) : 0,
      lastResponseAt: continuous && !fresh ? previous.lastResponseAt : now };
    if (session.directProbeEvidence.freshResponses >= DIRECT_PROBE_REQUIRED_RESPONSES) this.requestRetry('direct-probe');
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
      .catch(() => undefined);
    await session.healthSampleTail;
  }

  private observeQuality(session: ViewerPcSession, health: P2pMediaHealth): boolean {
    const previousReceived = session.lastPacketsReceived;
    const previousLost = session.lastPacketsLost;
    const previousFreezes = session.lastFreezeCount;
    session.lastPacketsReceived = health.packetsReceived;
    session.lastPacketsLost = health.packetsLost;
    session.lastFreezeCount = health.freezeCount;

    // A soft quality retry replaces the peer and ends its remote-control grant.
    // Keep sampling decode progress so actual media loss can still recover.
    if (this.isRemoteControlEngaged?.(session.pc)
      || previousReceived === undefined || previousLost === undefined || previousFreezes === undefined) {
      session.poorQualitySamples = 0;
      return false;
    }

    const received = health.packetsReceived - previousReceived;
    const lost = health.packetsLost - previousLost;
    const freezes = health.freezeCount - previousFreezes;
    if (received < 0 || lost < 0 || freezes < 0) {
      session.poorQualitySamples = 0;
      return false;
    }

    const packetPopulation = received + lost;
    const highLoss = packetPopulation >= P2P_QUALITY_MIN_INTERVAL_PACKETS
      && lost / packetPopulation >= P2P_QUALITY_LOSS_THRESHOLD;
    if (highLoss || freezes > 0) session.poorQualitySamples++;
    else session.poorQualitySamples = 0;
    return session.poorQualitySamples >= P2P_QUALITY_BAD_SAMPLE_LIMIT;
  }

  private handleLocalCandidate(session: ViewerPcSession, event: RTCPeerConnectionIceEvent): void {
    if (session.iceDirectOnly && isRelayIceCandidate(event.candidate?.candidate)) return;
    if (!this.ownsSession(session) || this.sharerIdentity === undefined || session.nativeVideoRejected) return;
    if (session.iceRestartRequested && !belongsToIceGather(session.pc, event, session.restartLocalIceFragments)) return;
    const candidate = event.candidate ? serializeIceCandidate(event.candidate) : null;
    const preferred = session.localIpv6First;
    if (preferred?.beforeAnswer) preferred.beforeAnswer.push(candidate);
    else if (preferred) preferred.trickle.push(candidate);
    else this.publishLocalCandidate(session, candidate);
  }

  private prepareLocalIpv6First(session: ViewerPcSession, offer: string): void {
    this.clearLocalIpv6First(session);
    if (session.iceTransportPolicy !== 'all' || !hasIpv6FirstSdp(offer)) return;
    const generation = session.generation;
    session.localIpv6First = { beforeAnswer: [], trickle: new Ipv6FirstTrickle(candidate => {
      if (session.generation === generation) this.publishLocalCandidate(session, candidate);
    }) };
  }

  private clearLocalIpv6First(session: ViewerPcSession): void {
    session.localIpv6First?.trickle.close();
    session.localIpv6First = undefined;
  }

  private publishAnswer(session: ViewerPcSession, sdp: string): void {
    if (this.sharerIdentity === undefined) return;
    const preferred = session.nativeVideoRejected ? undefined : session.localIpv6First;
    const answer = preferred ? markIpv6FirstSdp(sdp) : sdp;
    if (session.generation === undefined) this.signaling.sendAnswer(this.sharerIdentity, answer);
    else this.signaling.sendAnswer(this.sharerIdentity, answer, session.generation);
    if (preferred?.beforeAnswer) {
      const queued = preferred.beforeAnswer;
      preferred.beforeAnswer = undefined;
      for (const candidate of queued) preferred.trickle.push(candidate);
    }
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
      const iceState = session.pc.iceConnectionState;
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
      if (this.state === 'negotiating' || this.state === 'p2p' || this.state === 'turn') this.recoverPeer(session, 'ice-failed');
    } else if (state === 'closed') {
      this.clearDisconnectTimer(session);
    }
  }

  private recoverPeer(session: ViewerPcSession, reason: ScreenIceRetryReason): void {
    if (!this.ownsSession(session)
      || this.closed
      || (this.state !== 'negotiating' && this.state !== 'p2p' && this.state !== 'turn')) return;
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
    session.pcClosed = true;
    this.clearLocalIpv6First(session);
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
    if (state === 'p2p' || state === 'idle' || state === 'negotiating') this.clearAutoRetry();
    // Preserve backoff across short-lived recoveries to avoid mode flapping.
    this.armAutoRetry();
    this.emit();
  }

  private armAutoRetry(): void {
    if (this.closed || this.explicitSfu || this.iceTransportPolicy !== 'all'
      || this.sharerIdentity === undefined || this.autoRetryTimer !== undefined
      || (this.state !== 'livekit' && this.state !== 'turn')
      || (this.state === 'turn' && this.session?.rtpVideoEncoder === 'nvenc'
        && !(this.session.nativeLibwebrtc && this.session.supportsIceRestart))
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
      this.lastRecoveryRequestAt = this.now();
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
