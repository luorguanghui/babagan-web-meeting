import type { P2pClientMessage, P2pServerMessage } from '@meeting/contracts';
import { P2P_CLOSE_PARTICIPANT_SESSION, parseP2pClientMessage } from '@meeting/contracts';

import { handoverAttempt, handoverParent, turnDescription } from './route-handover.js';
import type { P2pRoomRegistry, P2pSocket } from './room-registry.js';

/**
 * A connection that sends nothing for this long is considered lost.
 *
 * Must stay well above the browser's background-tab timer throttling: Chrome
 * throttles invisible-tab timers to roughly one firing per minute, so a client
 * whose tab is backgrounded can legitimately stay silent for ~60 s. The old
 * 30 s timeout dropped backgrounded meetings every half minute and broke ICE
 * candidate exchange, forcing viewers onto the TURN relay path.
 */
export const P2P_HEARTBEAT_TIMEOUT_MS = 120_000;
/** Control messages per connection; authorized ICE candidates per online peer. */
export const P2P_MESSAGE_RATE_LIMIT = { max: 120, windowMs: 60_000 };
/** The room has at most five participants; churn must not create unbounded buckets. */
const P2P_ICE_PEERS_PER_WINDOW = 4;
/** Application close code for a silent (dead) connection. */
export const P2P_CLOSE_HEARTBEAT_TIMEOUT = 4001;
/** Standard close code for policy violations (rate limit, invalid frames). */
export const P2P_CLOSE_POLICY_VIOLATION = 1008;

/**
 * Forwarded offer/answer/ice/bye envelope: the server injects the sender
 * identity into the client message so the target knows who it is talking to.
 * The contracts P2pServerMessage schema covers control messages and screen
 * transport requests; SDP signaling is passed through as-is with `from` added.
 */
type ForwardedP2pMessage = P2pSignalMessage & { from: string };

/** Client messages that carry a `to` target and are forwarded peer-to-peer. */
type P2pSignalMessage = Extract<P2pClientMessage, { to: string }>;
type P2pDescription = Extract<P2pSignalMessage, { type: 'offer' | 'answer' }>;

/**
 * One P2P signaling connection inside a meeting room. Owns the socket-side
 * concerns (heartbeat, per-connection rate limiting, message parsing and
 * forwarding rules); the route layer owns the WS handshake and adapter.
 *
 * Forwarding rules:
 * - `offer`: only the current `share_identity` may send offers, otherwise the
 *   sender gets `P2P_FORBIDDEN` and the message is dropped.
 * - `answer` / `ice` / `bye`: the target must be the current `share_identity`
 *   (viewer → sharer) or the sender must be the sharer. An offline target
 *   gets `P2P_PEER_NOT_FOUND`.
 */
export class P2pSignalingSession {
  private readonly registry: P2pRoomRegistry;
  private readonly slug: string;
  private readonly identity: string;
  private readonly nickname: string;
  private readonly socket: P2pSocket;
  private readonly getShareIdentity: () => string | null;
  private readonly isSessionActive?: () => boolean;
  private readonly observedIp?: string;
  private readonly networkResumeId?: string;
  private readonly sessionKey?: string;
  private readonly routeHandover: boolean;
  private readonly qualityHandover: boolean;
  private readonly clock: { now(): number };
  private readonly heartbeatTimeoutMs: number;
  private readonly messageRateLimit: { max: number; windowMs: number };
  private readonly onRelayedDescription?: (description: P2pDescription) => void;

  private heartbeatTimer: NodeJS.Timeout | undefined;
  private rateWindowStartedAt: number;
  private rateWindowCount = 0;
  private readonly iceRateWindowCounts = new Map<string, number>();
  private closed = false;

  constructor(dependencies: {
    registry: P2pRoomRegistry;
    slug: string;
    identity: string;
    nickname: string;
    socket: P2pSocket;
    /** Current `meetings.share_identity`, read fresh for every message. */
    getShareIdentity: () => string | null;
    isSessionActive?: () => boolean;
    observedIp?: string;
    networkResumeId?: string;
    sessionKey?: string;
    routeHandover?: boolean;
    qualityHandover?: boolean;
    clock?: { now(): number };
    heartbeatTimeoutMs?: number;
    messageRateLimit?: { max: number; windowMs: number };
    onRelayedDescription?: (description: P2pDescription) => void;
  }) {
    this.registry = dependencies.registry;
    this.slug = dependencies.slug;
    this.identity = dependencies.identity;
    this.nickname = dependencies.nickname;
    this.socket = dependencies.socket;
    this.getShareIdentity = dependencies.getShareIdentity;
    this.isSessionActive = dependencies.isSessionActive;
    this.observedIp = dependencies.observedIp;
    this.networkResumeId = dependencies.networkResumeId;
    this.sessionKey = dependencies.sessionKey;
    this.routeHandover = dependencies.routeHandover ?? false;
    this.qualityHandover = this.routeHandover && dependencies.qualityHandover === true;
    this.clock = dependencies.clock ?? { now: Date.now };
    this.heartbeatTimeoutMs = dependencies.heartbeatTimeoutMs ?? P2P_HEARTBEAT_TIMEOUT_MS;
    this.messageRateLimit = dependencies.messageRateLimit ?? P2P_MESSAGE_RATE_LIMIT;
    this.onRelayedDescription = dependencies.onRelayedDescription;
    this.rateWindowStartedAt = this.clock.now();
  }

  /** Registers the peer in the room, sends `welcome` and announces `peer-joined`. */
  start(): void {
    if (this.isSessionActive?.() === false) { this.close(P2P_CLOSE_PARTICIPANT_SESSION); return; }
    const peerResumed = this.registry.join(this.slug, this.identity, this.nickname, this.socket, {
      observedIp: this.observedIp, isActive: this.isSessionActive, routeHandover: this.routeHandover,
      qualityHandover: this.qualityHandover, networkResumeId: this.networkResumeId, sessionKey: this.sessionKey
    });
    const peers = this.registry.listPeers(this.slug).filter((peer) => peer.identity !== this.identity);
    this.send({
      type: 'welcome',
      ...(peerResumed && { peerResumed: true }),
      ...(this.registry.punch?.available(this.slug, this.identity) && { punch: true }),
      iceRestart: true, routeRetry: true,
      ...(this.routeHandover && { routeHandover: true, directProbe: true }),
      ...(this.qualityHandover && { qualityHandover: true }),
      screenSfu: this.registry.getScreenSfu(this.slug),
      peers
    });
    if (this.networkResumeId) {
      for (const { identity } of peers) {
        if (this.registry.isDetached(this.slug, identity)) {
          this.send({ type: 'peer-network', peer: { identity }, state: 'reconnecting' });
        }
      }
    }
    if (peerResumed) {
      this.registry.broadcastPeerNetwork(this.slug, this.identity, 'resumed');
    } else {
      this.registry.broadcast(this.slug, {
        type: 'peer-joined',
        peer: { identity: this.identity, nickname: this.nickname }
      }, this.identity);
    }
    this.armHeartbeat();
  }

  /** Processes one raw client frame. Any frame counts as activity. */
  handleMessage(raw: string): void {
    if (this.closed || !this.registry.current(this.slug, this.identity, this.socket)) return;
    if (this.isSessionActive?.() === false) { this.close(P2P_CLOSE_PARTICIPANT_SESSION); return; }
    this.resetHeartbeat();

    let message: P2pClientMessage;
    try {
      message = parseP2pClientMessage(JSON.parse(raw));
    } catch {
      this.sendError('INVALID_MESSAGE', 'Invalid P2P message');
      this.close(P2P_CLOSE_POLICY_VIOLATION);
      return;
    }
    if (!this.consumeRateLimit(message)) {
      this.sendError('RATE_LIMITED', 'Too many P2P messages; slow down');
      this.close(P2P_CLOSE_POLICY_VIOLATION);
      return;
    }
    this.dispatch(message);
  }

  /** Disconnects the peer and announces `peer-left`. Idempotent. */
  close(code?: number): void {
    if (this.closed) return;
    this.teardown(code);
    this.socket.close(code);
  }

  /** Cleans up after the socket closed (from either side). Idempotent. */
  teardown(code?: number): void {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeatTimer !== undefined) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if ((code === 1005 || code === 1006 || code === P2P_CLOSE_HEARTBEAT_TIMEOUT)
      && this.registry.detach(this.slug, this.identity, this.socket)) return;
    if (this.registry.leave(this.slug, this.identity, this.socket)) {
      this.registry.broadcast(this.slug, {
        type: 'peer-left',
        peer: { identity: this.identity }
      }, this.identity);
    }
  }

  private dispatch(message: P2pClientMessage): void {
    const target = 'to' in message ? message.to
      : message.type === 'screen-transport' ? this.getShareIdentity() : undefined;
    if (target && this.registry.isDetached(this.slug, target)) {
      this.sendError('P2P_PEER_NOT_FOUND', 'The target peer is not online');
      return;
    }
    switch (message.type) {
      case 'punch-samples':
      case 'punch-sync':
      case 'punch-sync-result':
      case 'punch-cancel':
        this.registry.punch?.request(this.slug, this.identity, this.getShareIdentity(), message);
        return;
      case 'hello':
        if (message.participantIdentity !== this.identity) {
          this.sendError('P2P_FORBIDDEN', 'participantIdentity does not match the authenticated session');
          this.close(P2P_CLOSE_POLICY_VIOLATION);
        }
        return;
      case 'ping':
        this.send({ type: 'pong' });
        return;
      case 'screen-transport': {
        // Route against the current share lock rather than a client-selected target.
        const shareIdentity = this.getShareIdentity();
        if (shareIdentity === null) return;
        if (shareIdentity === this.identity) {
          this.sendError('P2P_FORBIDDEN', 'Only a viewer may request a screen transport');
          return;
        }
        if (message.transport === 'sfu') {
          this.registry.handover(this.slug, shareIdentity, this.identity)?.reset();
          this.registry.punch?.cancelPair(this.slug, shareIdentity, this.identity, 'transport-changed');
        }
        if (!this.registry.sendTo(this.slug, shareIdentity, { ...message, from: this.identity })) {
          this.sendError('P2P_PEER_NOT_FOUND', 'The target peer is not online');
        }
        return;
      }
      case 'direct-probe': {
        if (this.getShareIdentity() !== this.identity || message.to === this.identity) {
          this.sendError('P2P_FORBIDDEN', 'Only the screen sharer may suggest a direct probe');
          return;
        }
        // Only the viewer can prepare or select another route. This hint never resets either lane.
        const state = this.registry.handover(this.slug, this.identity, message.to);
        if (state?.canSuggestDirectProbe(message.generation)) {
          this.registry.sendTo(this.slug, message.to, {
            type: 'direct-probe', from: this.identity, generation: message.generation
          });
        }
        return;
      }
      case 'route-handover': {
        const { to, ...frame } = message;
        if (to !== this.getShareIdentity() || to === this.identity) {
          this.sendError('P2P_FORBIDDEN', 'Only a viewer may request a route handover from the screen sharer');
          return;
        }
        const state = this.registry.handover(this.slug, to, this.identity);
        if (!state?.control(message)) return;
        const delivered = this.registry.sendTo(this.slug, to, { ...frame, from: this.identity });
        if (delivered && message.action === 'select' && !message.keepProbing) {
          this.registry.punch?.select(this.slug, to, this.identity, message.generation);
        }
        return;
      }
      case 'offer': {
        if (this.getShareIdentity() !== this.identity || (message.punch && message.to === this.identity)) {
          this.sendError('P2P_FORBIDDEN', 'Only the current screen sharer may send offers');
          return;
        }
        if (message.punch && (!message.generation || !this.registry.punch?.acceptsDescription(
          this.slug, this.identity, message.to, message.generation, 'offer'))) return;
        const state = this.registry.handover(this.slug, this.identity, message.to);
        const parent = handoverParent(message.sdp), turn = turnDescription(message.sdp);
        if (parent !== undefined ? !state?.offer(message.generation, parent, message.sdp, !!message.punch)
          : handoverAttempt(message.sdp) !== undefined || state?.baseOffer(message.generation, message.sdp) === false) return;
        if (this.forward(message) && (parent === undefined || !turn)) {
          this.registry.punch?.offer(this.slug, this.identity, message.to, message.generation, !!message.punch && !turn,
            parent !== undefined, state?.isIPv6Punch(message.generation), message.sdp);
        }
        return;
      }
      case 'media-ready':
        if (this.getShareIdentity() !== message.to || this.identity === message.to) {
          this.sendError('P2P_FORBIDDEN', 'Only a viewer may confirm media to the screen sharer');
          return;
        }
        if (this.registry.handover(this.slug, message.to, this.identity)?.canRelay(message.generation) !== false) this.forward(message);
        return;
      case 'retry':
        // A viewer asks the current sharer to re-drive a fresh offer for them.
        if (this.getShareIdentity() !== message.to || this.identity === message.to) {
          this.sendError('P2P_FORBIDDEN', 'Only a viewer may request a P2P retry from the screen sharer');
          return;
        }
        if (this.registry.handover(this.slug, message.to, this.identity)?.canRelay(message.iceRestartGeneration) === false) return;
        if ('route' in message && message.route === 'turn') this.registry.punch?.cancelPair(
          this.slug, message.to, this.identity, 'turn-route-requested', message.iceRestartGeneration);
        this.forward(message);
        return;
      case 'answer':
      case 'ice':
      case 'bye': {
        const sharer = this.getShareIdentity();
        if (!this.mayTalkTo(message.to) || (message.type === 'answer'
          && (message.to === this.identity || sharer !== message.to))) {
          this.sendError('P2P_FORBIDDEN', 'P2P signaling is limited to the screen sharer');
          return;
        }
        if (message.type === 'answer' && message.punch && (!message.generation || !this.registry.punch?.acceptsDescription(
          this.slug, message.to, this.identity, message.generation, 'answer'))) return;
        const viewer = sharer === this.identity ? message.to : this.identity;
        const state = sharer ? this.registry.handover(this.slug, sharer, viewer) : undefined;
        if (message.type === 'answer' && sharer === message.to && state?.answer(message.generation, message.sdp, !!message.punch) === false) return;
        if (message.type === 'ice' && state?.allowsIce(message.generation, message.candidate) === false) return;
        if (this.forward(message)) {
          if (message.type === 'answer' && this.getShareIdentity() === message.to) {
            this.registry.punch?.answer(this.slug, message.to, this.identity, message.generation, !!message.punch, message.sdp);
          } else if (message.type === 'bye') {
            state?.reset();
            this.registry.punch?.cancelPair(this.slug, sharer, viewer, 'peer-ended');
          }
        }
        return;
      }
    }
  }

  private mayTalkTo(target: string): boolean {
    const shareIdentity = this.getShareIdentity();
    return shareIdentity === this.identity || shareIdentity === target;
  }

  private forward(message: P2pSignalMessage): boolean {
    // Any optional offer.turnProvider arrives here already validated and is
    // preserved by the object spread; forwarding logic itself stays unchanged.
    const envelope: ForwardedP2pMessage = { ...message, from: this.identity };
    // Forwarded signaling envelopes are not part of the P2pServerMessage
    // schema (the `from` field is server-injected); they are serialized as-is.
    if (!this.registry.sendTo(this.slug, message.to, envelope as unknown as P2pServerMessage)) {
      this.sendError('P2P_PEER_NOT_FOUND', 'The target peer is not online');
      return false;
    }
    if (message.type === 'offer' || message.type === 'answer') this.onRelayedDescription?.(message);
    return true;
  }

  private consumeRateLimit(message: P2pClientMessage): boolean {
    const now = this.clock.now();
    if (now - this.rateWindowStartedAt >= this.messageRateLimit.windowMs) {
      this.rateWindowStartedAt = now;
      this.rateWindowCount = 0;
      this.iceRateWindowCounts.clear();
    }
    // One WebSocket carries candidates from several independent sender PCs.
    // Charging all of them to the control budget disconnects a healthy sharer
    // mid-gathering and broadcasts peer-left to every viewer. Only legitimate,
    // online destinations get a separate bucket; arbitrary identities and
    // unauthorized traffic cannot grow this map or bypass the control limit.
    if (message.type === 'ice' && message.to !== this.identity && this.mayTalkTo(message.to)
      && this.registry.connected(this.slug, message.to)
      && (this.iceRateWindowCounts.has(message.to) || this.iceRateWindowCounts.size < P2P_ICE_PEERS_PER_WINDOW)) {
      const count = (this.iceRateWindowCounts.get(message.to) ?? 0) + 1;
      this.iceRateWindowCounts.set(message.to, count);
      return count <= this.messageRateLimit.max;
    }
    this.rateWindowCount += 1;
    return this.rateWindowCount <= this.messageRateLimit.max;
  }

  private armHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      this.close(P2P_CLOSE_HEARTBEAT_TIMEOUT);
    }, this.heartbeatTimeoutMs);
    this.heartbeatTimer.unref();
  }

  private resetHeartbeat(): void {
    if (this.closed) return;
    this.armHeartbeat();
  }

  private send(message: P2pServerMessage): void {
    this.socket.send(JSON.stringify(message));
  }

  private sendError(code: string, message: string): void {
    this.send({ type: 'error', code, message });
  }
}
