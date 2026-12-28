import { P2P_CLOSE_PARTICIPANT_SESSION, P2P_TURN_PROVIDERS, CloudflareSfuPublicationSchema, P2pHandoverSchema, P2pServerMessageSchema,
  type CloudflareSfuPublication, type P2pClientMessage, type P2pHandover, type P2pPunchServerMessage, type P2pRecoveryRoute, type P2pTurnProvider } from '@meeting/contracts';
import { Value } from '@sinclair/typebox/value';
import { deserializeIceCandidate } from './p2p-ice.js';
import { getClientSnapshot } from '../client/client-host.js';
import { isGatherEnd, PunchCoordinator, type PunchHooks, withoutGatherEnd } from './p2p-punch.js';

/** Interval at which the client pings the server to keep the connection alive. */
export const P2P_HEARTBEAT_INTERVAL_MS = 25_000;
const REMOTE_SIGNALING_PROBE_INTERVAL_MS = 2_000;
const REMOTE_SIGNALING_TIMEOUT_MS = 6_000;
/** A stalled HTTP upgrade or missing welcome must not disable P2P forever. */
export const P2P_CONNECT_TIMEOUT_MS = 10_000;
/** First reconnect delay; doubles on every consecutive failure. */
export const P2P_RECONNECT_BACKOFF_BASE_MS = 1_000;
/** Ceiling for the exponential reconnect backoff. */
export const P2P_RECONNECT_BACKOFF_MAX_MS = 30_000;
/**
 * Consecutive failed connections before the client gives up. Chrome surfaces
 * an HTTP 401 handshake rejection as a generic 1006 close, so the client
 * cannot tell "session revoked" from a transient network drop; five straight
 * failures mean the session is gone (expired or revoked), and retrying
 * forever would only fan a 401 storm against the server. A `welcome` resets
 * the counter.
 */
export const P2P_MAX_CONSECUTIVE_RECONNECTS = 5;
/** Maximum application signaling messages retained across a temporary socket outage. */
const P2P_OUTBOUND_QUEUE_MAX_MESSAGES = 96;

type QueuedP2pMessage = Extract<P2pClientMessage, { to: string } | { type: 'screen-transport' }>;

function iceRouteKey(message: QueuedP2pMessage): string | undefined {
  if (message.type !== 'ice' || message.candidate === null) return;
  const init = deserializeIceCandidate(message.candidate);
  const parts = init.candidate?.trim().split(/\s+/);
  if (!parts?.[0].startsWith('candidate:') || parts.length < 8 || parts[6] !== 'typ') return;
  const [, component, transport, , address, , , type] = parts;
  const family = address.includes(':') ? 'ipv6' : /^(?:\d+\.){3}\d+$/.test(address) ? 'ipv4' : 'name';
  return JSON.stringify([message.to, message.generation, init.sdpMid ?? init.sdpMLineIndex,
    component, transport.toLowerCase(), family, type]);
}

export interface Peer {
  identity: string;
  nickname: string;
}

export interface P2pSignalingEvents {
  onHostChanged?(): void;
  onChatChanged?(): void;
  onScreenSfu?(publication: CloudflareSfuPublication | null): void;
  onWelcome(peers: Peer[]): void;
  onDisconnected?(): void;
  onPeerJoined(peer: Peer): void;
  onPeerLeft(peer: { identity: string }): void;
  onPeerNetwork?(identity: string, state: 'reconnecting' | 'resumed'): void;
  onOffer(from: string, sdp: string, generation?: string, turnProvider?: P2pTurnProvider): void;
  onAnswer(from: string, sdp: string, generation?: string): void;
  onIce(from: string, candidate: string | null, generation?: string): void;
  onMediaReady(from: string, generation?: string): void;
  /** A viewer asked the sharer to re-drive a fresh offer for them. */
  onRetry(from: string, iceRestartGeneration?: string, route?: P2pRecoveryRoute): void;
  onHandover?(from: string, handover: P2pHandover): void;
  onDirectProbe?(from: string, generation: string): void;
  /** A viewer requested a transport for the current screen share. */
  onScreenTransport?(from: string, transport: 'peer' | 'sfu'): void;
  onBye(from: string, reason?: string): void;
  onShareGone(sharerIdentity?: string): void;
  onError(code: string): void;
}

/** Minimal WebSocket surface the signaling client needs (real or fake). */
export interface P2pWebSocket {
  send(data: string): void;
  close(code?: number): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onopen: (() => void) | null;
  onclose: ((event: { code?: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface P2pSignalingDependencies {
  /** Socket factory; defaults to the browser `WebSocket` (same-origin cookies are sent automatically). */
  createWebSocket?: (url: string) => P2pWebSocket;
  /** Page origin; defaults to `window.location`. */
  location?: { protocol: string; host: string };
  heartbeatIntervalMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  maxReconnectAttempts?: number;
  /**
   * Registers a `visibilitychange` listener (defaults to `document`). The
   * client pings on every visibility change so a tab that comes back from the
   * background immediately refreshes the server-side heartbeat timer instead
   * of waiting for the throttled interval.
   */
  addVisibilityListener?: (listener: () => void) => () => void;
}

export function buildP2pSignalingUrl(slug: string, pageLocation: { protocol: string; host: string }): string {
  const scheme = pageLocation.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${pageLocation.host}/api/v1/meetings/${encodeURIComponent(slug)}/p2p`;
}

/**
 * Client for the meeting P2P signaling WebSocket.
 *
 * The server forwards offer/answer/ice/bye as envelopes with an injected
 * `from` field (`{...msg, from}`); every incoming frame has `from` stripped
 * before it is dispatched to the matching event callback. `welcome` carries
 * the full peer roster and is delivered on every (re)connect, so a reconnected
 * client restores its view of the room without replaying individual events.
 */
export class P2pSignalingClient {
  readonly punch: PunchCoordinator;
  private punchSupported = false;
  private punchedOffer?: {peer:string;generation:string};
  private readonly enhancedOffers = new Set<string>();
  readonly registerPunch: NonNullable<PunchHooks['registerPunch']> = (peer,generation,role,sdp,path,ipv4Only,remoteSdp,retryRound) => {
    if (this.ready && this.punchSupported && (role === 'sharer' ||
      this.enhancedOffers.has(JSON.stringify([peer, generation])))) {
      this.punch.register(peer,generation,role,sdp,path,ipv4Only,remoteSdp,retryRound);
    }
  };
  releasePunch(peer: string, generation: string, reason?: string) { this.punch.release(peer, generation, reason); }
  isPunchActive(peer: string, generation: string) { return this.punch.active(peer,generation); }
  ipv4RecoveryUntil(peer: string, generation: string) { return this.punch.ipv4RecoveryUntil(peer, generation); }
  punchRoundWindow(peer: string, generation: string) { return this.punch.roundWindow(peer, generation); }
  supportsNativeProbeRounds() { return getClientSnapshot().info?.p2pProbeRound === 1; }
  recordQualityProbe(record: Parameters<PunchCoordinator['recordQualityProbe']>[0]): void {
    this.punch.recordQualityProbe(record);
  }
  nativeDirectPath(peer: string, generation: string, address: string, port: number) {
    return this.punch.nativeDirectPath(peer, generation, address, port);
  }
  private readonly createWebSocket: (url: string) => P2pWebSocket;
  private readonly pageLocation: { protocol: string; host: string };
  private readonly heartbeatIntervalMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly removeVisibilityListener: () => void;

  private readonly networkResumeId = globalThis.crypto?.randomUUID?.();
  private socket?: P2pWebSocket;
  private socketOpen = false;
  private ready = false;
  private iceRestartSupported = false;
  private routeRetrySupported = false;
  private handoverSupported = false;
  private directProbeSupported = false;
  private qualityHandoverSupported = false;
  private closed = false;
  private connectPromise?: Promise<void>;
  private resolveConnect?: () => void;
  private rejectConnect?: (reason: Error) => void;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private stopRemoteProbe?: () => void;
  private lastPongAt = 0;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  /** Consecutive failed connections since the last `welcome`; reset on success. */
  private backoff = 0;
  private readonly outboundQueue: QueuedP2pMessage[] = [];

  constructor(
    private readonly slug: string,
    private readonly identity: string,
    private readonly events: P2pSignalingEvents,
    dependencies: P2pSignalingDependencies = {}
  ) {
    this.punch = new PunchCoordinator(identity,() => {
      const {host,info} = getClientSnapshot();
      return info?.p2pTransport === 1 ? host : undefined;
    }, message => { if (this.ready) this.sendEphemeral(message); }, () => getClientSnapshot().info?.p2pProbeRound === 1);
    this.createWebSocket = dependencies.createWebSocket
      ?? ((url) => new WebSocket(url) as unknown as P2pWebSocket);
    this.pageLocation = dependencies.location ?? window.location;
    this.heartbeatIntervalMs = dependencies.heartbeatIntervalMs ?? P2P_HEARTBEAT_INTERVAL_MS;
    this.backoffBaseMs = dependencies.backoffBaseMs ?? P2P_RECONNECT_BACKOFF_BASE_MS;
    this.backoffMaxMs = dependencies.backoffMaxMs ?? P2P_RECONNECT_BACKOFF_MAX_MS;
    this.maxReconnectAttempts = dependencies.maxReconnectAttempts ?? P2P_MAX_CONSECUTIVE_RECONNECTS;
    const addVisibilityListener = dependencies.addVisibilityListener ?? ((listener: () => void) => {
      document.addEventListener('visibilitychange', listener);
      return () => document.removeEventListener('visibilitychange', listener);
    });
    // A backgrounded tab throttles the 25 s heartbeat to ~60 s; pinging on
    // visibility changes keeps the server-side timer fresh when the tab
    // returns (and again right before it is throttled).
    this.removeVisibilityListener = addVisibilityListener(() => this.sendEphemeral({ type: 'ping' }));
  }

  /**
   * Opens the first connection and resolves once the server has welcomed the
   * client. Subsequent reconnects happen automatically; this method only
   * resolves the initial handshake.
   */
  connect(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.socket) return this.connectPromise ?? Promise.resolve();
    this.cancelReconnect();
    const promise = new Promise<void>((resolve, reject) => {
      this.resolveConnect = resolve;
      this.rejectConnect = reject;
    });
    this.connectPromise = promise;
    try {
      this.openSocket();
    } catch (error) {
      this.rejectPendingConnect(error instanceof Error ? error : new Error('Failed to open the P2P signaling socket'));
      this.scheduleReconnect();
    }
    return promise;
  }

  sendOffer(to: string, sdp: string, generation?: string, turnProvider?: P2pTurnProvider): void {
    this.sendDescription(buildOfferMessage(to, sdp, generation, turnProvider));
  }

  sendAnswer(to: string, sdp: string, generation?: string): void {
    this.sendDescription(generation === undefined ? { type: 'answer', to, sdp } : { type: 'answer', to, sdp, generation });
  }

  private sendDescription(message: Extract<QueuedP2pMessage, {type: 'offer' | 'answer'}>): void {
    if (!this.punch.registered(message.to, message.generation)) { this.sendOrQueue(message); return; }
    // A pre-gathered description may declare the bundle complete before the native candidate arrives.
    const sdp = withoutGatherEnd(message.sdp);
    this.sendOrQueue({...message, sdp: this.punch.describe(message.to, message.generation, message.type, sdp), punch: true});
    if (sdp !== message.sdp) this.sendIce(message.to, null, message.generation);
  }

  sendIce(to: string, candidate: string | null, generation?: string): void {
    if (isGatherEnd(candidate) && this.punch.deferEnd(to,generation,() => {
      if (this.ready) this.sendEphemeral({type:'ice',to,candidate:null,generation});
    },true)) return;
    this.sendOrQueue(generation === undefined ? { type: 'ice', to, candidate } : { type: 'ice', to, candidate, generation });
  }

  sendMediaReady(to: string, generation?: string): void {
    this.sendOrQueue(generation === undefined ? { type: 'media-ready', to } : { type: 'media-ready', to, generation });
  }

  supportsIceRestart(): boolean {
    return this.iceRestartSupported;
  }

  sendIceRestart(to: string, generation: string): boolean {
    if (!this.iceRestartSupported || this.closed) return false;
    this.sendOrQueue({ type: 'retry', to, iceRestartGeneration: generation });
    return true;
  }

  supportsRouteRetry(): boolean { return this.routeRetrySupported; }

  supportsHandover(): boolean { return this.handoverSupported; }

  sendDirectProbe(to: string, generation: string): void {
    if (this.ready && this.directProbeSupported) this.sendEphemeral({ type: 'direct-probe', to, generation });
  }

  supportsQualityHandover(): boolean { return this.qualityHandoverSupported; }

  sendHandover(to: string, handover: P2pHandover): boolean {
    if (!this.ready || !this.handoverSupported || this.closed) return false;
    if (handover.action === 'prepare' && (handover.qualityProbe || handover.nativeOnly || handover.route === 'ipv6-direct')
      && !this.qualityHandoverSupported) return false;
    this.sendEphemeral({ type: 'route-handover', to, ...handover });
    return this.ready;
  }

  sendRouteRetry(to: string, generation: string, route: P2pRecoveryRoute): boolean {
    if (!this.ready || !this.routeRetrySupported || this.closed) return false;
    this.sendOrQueue({ type: 'retry', to, iceRestartGeneration: generation, route });
    return true;
  }

  sendRetry(to: string): void {
    this.sendOrQueue({ type: 'retry', to });
  }

  sendScreenTransport(transport: 'peer' | 'sfu'): void {
    this.sendOrQueue({ type: 'screen-transport', transport });
  }

  retryConnection(): void {
    // A deliberate user retry can resume after the bounded automatic attempts.
    if (!this.closed && this.socket === undefined) {
      this.backoff = 0;
      void this.connect().catch(() => undefined);
    }
  }

  sendBye(to: string, reason?: string): void {
    this.sendOrQueue(reason === undefined ? { type: 'bye', to } : { type: 'bye', to, reason });
  }

  /** A direct screen connection can outlive the meeting socket. Probe it while control is requested or granted. */
  watchRemoteLiveness(): () => void {
    this.stopRemoteProbe?.();
    if (this.closed) return () => undefined;
    const startedAt = Date.now();
    const probe = () => {
      if (!this.ready || !this.socket) return;
      if (Date.now() - Math.max(startedAt, this.lastPongAt) >= REMOTE_SIGNALING_TIMEOUT_MS) {
        const socket = this.socket;
        this.markDisconnected();
        socket.close();
        return;
      }
      this.sendEphemeral({ type: 'ping' });
    };
    const timer = setInterval(probe, REMOTE_SIGNALING_PROBE_INTERVAL_MS);
    const stop = () => { clearInterval(timer); if (this.stopRemoteProbe === stop) this.stopRemoteProbe = undefined; };
    this.stopRemoteProbe = stop;
    probe();
    return stop;
  }

  /** Terminates the client: closes the socket and stops any reconnect attempt. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.socketOpen = false;
    this.punch.close();
    this.outboundQueue.length = 0;
    this.removeVisibilityListener();
    this.cancelReconnect();
    this.disarmConnectTimeout();
    this.disarmHeartbeat();
    this.stopRemoteProbe?.();
    if (this.socket) {
      const socket = this.socket;
      this.socket = undefined;
      socket.close(1000);
    }
    this.rejectPendingConnect(new Error('P2P signaling client closed'));
  }

  private openSocket(): void {
    const resume = this.networkResumeId ? '&network-resume=' + this.networkResumeId : '';
    const socket = this.createWebSocket(buildP2pSignalingUrl(this.slug, this.pageLocation) + '?handover=1&quality-handover=1' + resume);
    this.socket = socket;
    socket.onopen = () => {
      if (!this.ownsSocket(socket)) return;
      this.socketOpen = true;
      this.sendEphemeral({ type: 'hello', participantIdentity: this.identity });
      this.armHeartbeat();
    };
    socket.onmessage = (event) => {
      if (!this.ownsSocket(socket)) return;
      this.handleMessage(event.data);
    };
    socket.onerror = () => {
      // The close event always follows an error; reconnecting is handled there.
    };
    socket.onclose = ({ code }) => {
      if (!this.ownsSocket(socket)) return;
      this.disarmConnectTimeout();
      this.socket = undefined;
      this.socketOpen = false;
      this.markDisconnected();
      this.disarmHeartbeat();
      this.rejectPendingConnect(new Error('P2P signaling connection failed before the server welcome'));
      if (code === P2P_CLOSE_PARTICIPANT_SESSION) { this.close(); return; }
      if (this.closed) return;
      this.scheduleReconnect();
    };
    this.connectTimer = setTimeout(() => {
      if (!this.ownsSocket(socket) || this.ready) return;
      this.connectTimer = undefined;
      this.socket = undefined;
      this.socketOpen = false;
      this.ready = false;
      this.disarmHeartbeat();
      this.rejectPendingConnect(new Error('P2P signaling connection timed out before the server welcome'));
      // Do not depend on close arriving across the same broken network path.
      try { socket.close(); } catch { /* the replacement owns recovery */ }
      this.scheduleReconnect();
    }, P2P_CONNECT_TIMEOUT_MS);
  }

  private ownsSocket(socket: P2pWebSocket): boolean {
    return this.socket === socket;
  }

  private handleMessage(data: unknown): void {
    let raw: unknown;
    try {
      raw = JSON.parse(String(data));
    } catch {
      return;
    }
    if (typeof raw !== 'object' || raw === null) return;
    const message = raw as Record<string, unknown>;
    // Forwarded offer/answer/ice/bye arrive as `{...msg, from}` envelopes.
    const from = typeof message.from === 'string' ? message.from : undefined;
    switch (message.type) {
      case 'welcome': {
        this.disarmConnectTimeout();
        const peers = message.peers;
        this.backoff = 0;
        this.ready = true;
        this.iceRestartSupported = message.iceRestart === true;
        this.routeRetrySupported = message.routeRetry === true;
        this.handoverSupported = message.routeHandover === true;
        this.directProbeSupported = this.handoverSupported && message.directProbe === true;
        this.qualityHandoverSupported = this.handoverSupported && message.qualityHandover === true;
        this.punchSupported = message.punch === true;
        this.lastPongAt = Date.now();
        this.flushOutboundQueue();
        if (message.screenSfu === null || Value.Check(CloudflareSfuPublicationSchema, message.screenSfu)) this.events.onScreenSfu?.(message.screenSfu as CloudflareSfuPublication | null);
        this.events.onWelcome(Array.isArray(peers) ? peers.filter(isPeer) : []);
        if (!this.ready) this.events.onDisconnected?.();
        this.resolvePendingConnect();
        break;
      }
      case 'peer-joined': {
        const peer = message.peer;
        if (isPeer(peer)) this.events.onPeerJoined(peer);
        break;
      }
      case 'host-changed':
        if (this.ready && Object.keys(message).length === 1) this.events.onHostChanged?.();
        break;
      case 'chat-changed':
        if (this.ready && Object.keys(message).length === 1) this.events.onChatChanged?.();
        break;
      case 'screen-sfu':
        if (Object.keys(message).length === 2 && (message.publication === null || Value.Check(CloudflareSfuPublicationSchema, message.publication))) this.events.onScreenSfu?.(message.publication as CloudflareSfuPublication | null);
        break;
      case 'peer-network': {
        const peer = message.peer;
        if (!this.ready || !isIdentity(peer) || (message.state !== 'reconnecting' && message.state !== 'resumed')) break;
        if (message.state === 'reconnecting') this.punch.pauseSignaling(peer.identity);
        this.events.onPeerNetwork?.(peer.identity, message.state);
        break;
      }
      case 'peer-left': {
        const peer = message.peer;
        if (isIdentity(peer)) this.punch.release(peer.identity);
        if (isIdentity(peer) && peer.identity === this.punchedOffer?.peer) {
          this.punchedOffer = undefined;
          this.enhancedOffers.clear();
        }
        if (isIdentity(peer)) this.events.onPeerLeft({ identity: peer.identity });
        break;
      }
      case 'pong':
        this.lastPongAt = Date.now();
        break;
      case 'share-gone':
        this.punchedOffer = undefined;
        this.enhancedOffers.clear();
        this.punch.reset('share-ended');
        this.events.onShareGone(typeof message.sharerIdentity === 'string' ? message.sharerIdentity : undefined);
        break;
      case 'error':
        if (typeof message.code === 'string') this.events.onError(message.code);
        break;
      case 'offer':
        if (from !== undefined && typeof message.sdp === 'string') {
          if (this.punchSupported && message.punch === true && typeof message.generation === 'string') {
            const key = JSON.stringify([from, message.generation]);
            if (this.enhancedOffers.has(key)) break;
            if (this.enhancedOffers.size >= 256) this.enhancedOffers.delete(this.enhancedOffers.values().next().value!);
            this.enhancedOffers.add(key);
          }
          this.punchedOffer = message.punch === true && typeof message.generation === 'string' ? {peer:from,generation:message.generation} : undefined;
          const turnProvider = isP2pTurnProvider(message.turnProvider) ? message.turnProvider : undefined;
          if (typeof message.generation === 'string') {
            if (turnProvider === undefined) this.events.onOffer(from, message.sdp, message.generation);
            else this.events.onOffer(from, message.sdp, message.generation, turnProvider);
          } else if (turnProvider === undefined) {
            this.events.onOffer(from, message.sdp);
          } else {
            this.events.onOffer(from, message.sdp, undefined, turnProvider);
          }
        }
        break;
      case 'answer':
        if (from !== undefined && typeof message.sdp === 'string') {
          if (typeof message.generation === 'string') {
            if (message.punch === true) {
              if (!this.punch.answer(from, message.generation, message.sdp)) break;
            }
            else this.punch.release(from,message.generation);
          }
          if (typeof message.generation === 'string') this.events.onAnswer(from, message.sdp, message.generation);
          else this.events.onAnswer(from, message.sdp);
        }
        break;
      case 'ice': {
        const candidate = message.candidate;
        if (from !== undefined && (typeof candidate === 'string' || candidate === null)) {
          const gen = typeof message.generation === 'string' ? message.generation : undefined;
          if (gen && isGatherEnd(candidate) && this.punch.deferEnd(from,gen,() => this.events.onIce(from,null,gen))) break;
          if (typeof message.generation === 'string') this.events.onIce(from, candidate, message.generation);
          else this.events.onIce(from, candidate);
        }
        break;
      }
      case 'media-ready':
        if (from !== undefined) {
          if (typeof message.generation === 'string') this.events.onMediaReady(from, message.generation);
          else this.events.onMediaReady(from);
        }
        break;
      case 'direct-probe':
        if (this.ready && this.directProbeSupported && from && typeof message.generation === 'string' && message.generation) {
          this.events.onDirectProbe?.(from, message.generation);
        }
        break;
      case 'route-handover': {
        if (!this.ready || !this.handoverSupported || from === undefined) break;
        const handover = message.action === 'prepare'
          ? { action: message.action, generation: message.generation, route: message.route,
              ...(message.attemptId === undefined ? {} : { attemptId: message.attemptId }),
              ...(message.qualityProbe === undefined ? {} : { qualityProbe: message.qualityProbe }),
              ...(message.nativeOnly === undefined ? {} : { nativeOnly: message.nativeOnly }) }
          : { action: message.action, generation: message.generation,
              ...(message.keepProbing === undefined ? {} : { keepProbing: message.keepProbing }) };
        if (Value.Check(P2pHandoverSchema, handover)) this.events.onHandover?.(from, handover as P2pHandover);
        break;
      }
      case 'retry':
        if (from !== undefined) {
          if ((message.route === 'ipv4-direct' || message.route === 'turn') && typeof message.iceRestartGeneration === 'string')
            this.events.onRetry(from, message.iceRestartGeneration, message.route);
          else if (typeof message.iceRestartGeneration === 'string') this.events.onRetry(from, message.iceRestartGeneration);
          else this.events.onRetry(from);
        }
        break;
      case 'screen-transport':
        if (from !== undefined && from.length > 0 && from.length <= 256
          && (message.transport === 'peer' || message.transport === 'sfu')
          && Object.keys(message).length === 3) {
          this.events.onScreenTransport?.(from, message.transport);
        }
        break;
      case 'bye':
        if (from !== undefined) {
          this.punch.release(from);
          this.events.onBye(from, typeof message.reason === 'string' ? message.reason : undefined);
        }
        break;
      case 'punch-start':
      case 'punch-peer':
      case 'punch-sync':
      case 'punch-stop':
        if (this.punchSupported && this.ready && Value.Check(P2pServerMessageSchema,message)) {
          this.punch.receive(message as P2pPunchServerMessage);
        }
        break;
      default:
        break;
    }
  }

  private sendOrQueue(message: QueuedP2pMessage): void {
    if (this.closed) return;
    if (this.ready && this.socket !== undefined) {
      try {
        this.socket.send(JSON.stringify(message));
        return;
      } catch {
        this.markDisconnected();
      }
    }
    if (this.outboundQueue.length >= P2P_OUTBOUND_QUEUE_MAX_MESSAGES) {
      const removableIce = this.removableIceIndex(message);
      if (removableIce >= 0) this.outboundQueue.splice(removableIce, 1);
      else this.outboundQueue.shift();
    }
    this.outboundQueue.push(message);
  }

  private removableIceIndex(incoming: QueuedP2pMessage): number {
    const routes = new Set<string>();
    const incomingRoute = iceRouteKey(incoming);
    if (incomingRoute !== undefined) routes.add(incomingRoute);
    let oldestIce = -1;
    let oldestRedundantIce = -1;
    // Keep a candidate for each address family, protocol and type if space
    // allows. Preserve the original signaling order for the retained messages.
    for (let index = this.outboundQueue.length - 1; index >= 0; index--) {
      const queued = this.outboundQueue[index];
      if (queued.type !== 'ice' || queued.candidate === null) continue;
      oldestIce = index;
      const route = iceRouteKey(queued);
      if (route === undefined || routes.has(route)) oldestRedundantIce = index;
      else routes.add(route);
    }
    return oldestRedundantIce >= 0 ? oldestRedundantIce : oldestIce;
  }

  private sendEphemeral(message: P2pClientMessage): void {
    if (this.closed || !this.socketOpen || this.socket === undefined) return;
    try {
      this.socket.send(JSON.stringify(message));
    } catch {
      this.markDisconnected();
      // The close event owns reconnect scheduling; heartbeat frames are not replayed.
    }
  }

  private flushOutboundQueue(): void {
    while (this.ready && this.socket !== undefined && this.outboundQueue.length > 0) {
      let message = this.outboundQueue[0];
      if ((message.type === 'offer' || message.type === 'answer') && message.punch
        && (!this.punchSupported || !this.punch.registered(message.to,message.generation))) {
        message = { ...message };
        delete message.punch;
      }
      if ('route' in message && !this.routeRetrySupported) { this.outboundQueue.shift(); continue; }
      if (message.type === 'retry' && message.iceRestartGeneration !== undefined && !this.iceRestartSupported) {
        this.outboundQueue.shift();
        continue;
      }
      try {
        this.socket.send(JSON.stringify(message));
        this.outboundQueue.shift();
      } catch {
        this.markDisconnected();
      }
    }
  }

  private markDisconnected(): void {
    if (!this.ready) return;
    this.ready = false;
    this.punchSupported = false;
    this.handoverSupported = false;
    this.directProbeSupported = false;
    this.qualityHandoverSupported = false;
    this.punchedOffer = undefined;
    this.enhancedOffers.clear();
    this.punch.pauseSignaling();
    this.events.onDisconnected?.();
  }

  private armHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.closed) return;
      this.sendEphemeral({ type: 'ping' });
    }, this.heartbeatIntervalMs);
  }

  private disarmHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  /** One recovery probe, paced by the media controller, after fast retries stop. */
  resumeConnection(): void {
    if (this.closed || this.socket !== undefined || this.reconnectTimer !== undefined
      || this.backoff < this.maxReconnectAttempts) return;
    // Preserve the exhausted budget: a failed probe must not start another
    // burst of fast reconnects. The next media retry will probe again.
    void this.connect().catch(() => undefined);
  }

  private disarmConnectTimeout(): void {
    if (this.connectTimer !== undefined) clearTimeout(this.connectTimer);
    this.connectTimer = undefined;
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== undefined) return;
    // `backoff` counts consecutive failures since the last welcome; beyond the
    // cap the session is effectively gone and retrying would only hammer the
    // server with 401s forever.
    if (this.backoff >= this.maxReconnectAttempts) return;
    const delay = Math.min(this.backoffBaseMs * (2 ** this.backoff), this.backoffMaxMs);
    this.backoff += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed) return;
      this.openSocket();
    }, delay);
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private resolvePendingConnect(): void {
    if (this.resolveConnect === undefined) return;
    const resolve = this.resolveConnect;
    this.resolveConnect = undefined;
    this.rejectConnect = undefined;
    resolve();
  }

  private rejectPendingConnect(reason: Error): void {
    if (this.rejectConnect === undefined) return;
    const reject = this.rejectConnect;
    this.resolveConnect = undefined;
    this.rejectConnect = undefined;
    reject(reason);
  }
}

function isPeer(value: unknown): value is Peer {
  if (typeof value !== 'object' || value === null) return false;
  const peer = value as Record<string, unknown>;
  return typeof peer.identity === 'string' && typeof peer.nickname === 'string';
}

function isIdentity(value: unknown): value is { identity: string } {
  if (typeof value !== 'object' || value === null) return false;
  return typeof (value as Record<string, unknown>).identity === 'string';
}

export function createP2pSignalingClient(
  slug: string,
  identity: string,
  events: P2pSignalingEvents,
  dependencies?: P2pSignalingDependencies
): P2pSignalingClient {
  return new P2pSignalingClient(slug, identity, events, dependencies);
}

function buildOfferMessage(
  to: string,
  sdp: string,
  generation?: string,
  turnProvider?: P2pTurnProvider
): Extract<QueuedP2pMessage,{type:'offer'}> {
  const base = generation === undefined
    ? { type: 'offer', to, sdp } as const
    : { type: 'offer', to, sdp, generation } as const;
  return turnProvider === undefined ? base : { ...base, turnProvider };
}

function isP2pTurnProvider(value: unknown): value is P2pTurnProvider {
  return typeof value === 'string' && (P2P_TURN_PROVIDERS as readonly string[]).includes(value);
}
