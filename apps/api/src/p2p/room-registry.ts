import { P2P_CLOSE_PARTICIPANT_SESSION, viewerLinkKey, type P2pPunchGroup, type CloudflareSfuPublication, type P2pServerMessage } from '@meeting/contracts';
import { createPunchCoordinator, type PunchCoordinator, type PunchParticipant, type SyncAudit } from './punch-coordinator.js';
import { RouteHandover } from './route-handover.js';
import type { PunchWitness } from './punch-witness.js';

/**
 * Minimal socket surface used by the registry and signaling sessions.
 * The HTTP route layer adapts the concrete WebSocket library to this
 * interface, keeping all room logic independent of the WS stack.
 */
export interface P2pSocket {
  send(raw: string): void;
  close(code?: number): void;
  on(event: 'message' | 'close' | 'error', listener: (value?: unknown) => void): void;
}

export interface P2pPeer {
  identity: string;
  nickname: string;
}

const NETWORK_RESUME_GRACE_MS = 8_000;

interface P2pRoomParticipant extends PunchParticipant {
  networkResumeId?: string;
  sessionKey?: string;
  routeHandover?: boolean;
  qualityHandover?: boolean;
}

interface P2pRoomEntry extends P2pRoomParticipant {
  nickname: string;
  socket: P2pSocket;
  detached?: { timer: NodeJS.Timeout; until: number; missedPeerDeparture?: true };
}

/**
 * In-memory registry of connected P2P signaling sockets, grouped by meeting
 * slug. Room membership is intentionally not persisted: after a server
 * restart the tables are empty and clients recover the full peer list from
 * the `welcome` message (client-side Task 4).
 */
export class P2pRoomRegistry {
  punch?: PunchCoordinator;
  private readonly screenPublications = new Map<string, CloudflareSfuPublication>();
  private readonly handovers = new Map<string, Map<string, { sharer: string; state: RouteHandover }>>();
  private readonly rooms = new Map<string, Map<string, P2pRoomEntry>>();

  configurePunch(stunUrls: string[], witness?: PunchWitness, audit?: (entry: {
    viewerLinkKey: string; role: 'host' | 'viewer';
    submitted: { ipv4: number; ipv6: number }; verified: { ipv4: number; ipv6: number };
  }) => void, syncAudit?: SyncAudit): void {
    const count = (groups: P2pPunchGroup[]) => ({
      ipv4: groups.filter(g => g.family === 4).length, ipv6: groups.filter(g => g.family === 6).length
    });
    this.punch = createPunchCoordinator(stunUrls, witness, (room, id) => {
      const entry = this.rooms.get(room)?.get(id);
      return entry?.detached ? undefined : entry;
    },
      (room, id, message) => {
        try { return this.sendTo(room, id, message); } catch { return false; }
      }, (_room, binding, role, submitted, verified) => {
        const link = viewerLinkKey(binding.generation);
        if (link) audit?.({ viewerLinkKey: link, role, submitted: count(submitted), verified: count(verified) });
      }, syncAudit);
  }

  handover(slug: string, sharer: string, viewer: string): RouteHandover | undefined {
    const room = this.rooms.get(slug), host = room?.get(sharer), peer = room?.get(viewer);
    if (sharer === viewer || !host?.routeHandover || !peer?.routeHandover
      || host.isActive?.() === false || peer.isActive?.() === false) return;
    let states = this.handovers.get(slug);
    if (!states) this.handovers.set(slug, states = new Map());
    const previous = states.get(viewer);
    if (previous?.sharer === sharer) return previous.state;
    const state = new RouteHandover(!!host.qualityHandover && !!peer.qualityHandover);
    states.set(viewer, { sharer, state });
    return state;
  }

  private clearHandover(slug: string, id: string): void {
    const states = this.handovers.get(slug);
    for (const [viewer, pair] of states ?? []) {
      if (viewer === id || pair.sharer === id) states?.delete(viewer);
    }
    if (states?.size === 0) this.handovers.delete(slug);
  }

  current(slug: string, identity: string, socket: P2pSocket): boolean {
    const entry = this.rooms.get(slug)?.get(identity);
    return entry?.socket === socket && !entry.detached;
  }

  getScreenSfu(slug: string): CloudflareSfuPublication | null {
    return this.screenPublications.get(slug) ?? null;
  }

  setScreenSfu(slug: string, publication: CloudflareSfuPublication | null): void {
    if (publication) this.screenPublications.set(slug, publication);
    else this.screenPublications.delete(slug);
    this.broadcast(slug, { type: 'screen-sfu', publication });
  }

  join(slug: string, identity: string, nickname: string, socket: P2pSocket,
    participant?: P2pRoomParticipant): boolean {
    const previous = this.rooms.get(slug)?.get(identity);
    const canResume = !!(previous && previous.socket !== socket && participant?.networkResumeId
      && participant.networkResumeId === previous.networkResumeId && participant.sessionKey
      && participant.sessionKey === previous.sessionKey && previous.isActive?.() === true
      && participant.isActive?.() === true && this.supportsNetworkResume(slug)
      && (!previous.detached || (!previous.detached.missedPeerDeparture && previous.detached.until > Date.now())));
    if (previous && previous.socket !== socket) {
      if (canResume) {
        if (previous.detached) clearTimeout(previous.detached.timer);
        else this.broadcastPeerNetwork(slug, identity, 'reconnecting');
        this.rooms.get(slug)?.set(identity, { nickname, socket, ...participant });
        try { previous.socket.close(P2P_CLOSE_PARTICIPANT_SESSION); } catch { /* The new socket owns the entry. */ }
        return true;
      }
      this.disconnectParticipant(slug, identity);
    }
    if (!participant?.networkResumeId) this.expireDetached(slug);
    let room = this.rooms.get(slug);
    if (!room) {
      room = new Map();
      this.rooms.set(slug, room);
    }
    room.set(identity, { nickname, socket, ...participant });
    return false;
  }

  private supportsNetworkResume(slug: string): boolean {
    const room = this.rooms.get(slug);
    return !!room && [...room.values()].every(entry => !!entry.networkResumeId);
  }

  detach(slug: string, identity: string, socket: P2pSocket): boolean {
    const entry = this.rooms.get(slug)?.get(identity);
    if (!entry || !this.current(slug, identity, socket) || !entry.networkResumeId
      || !entry.sessionKey || entry.isActive?.() !== true || !this.supportsNetworkResume(slug)) return false;
    const until = Date.now() + NETWORK_RESUME_GRACE_MS;
    const timer = setTimeout(() => {
      if (this.leave(slug, identity, socket)) {
        this.broadcast(slug, { type: 'peer-left', peer: { identity } });
      }
    }, NETWORK_RESUME_GRACE_MS);
    timer.unref();
    entry.detached = { timer, until };
    this.broadcastPeerNetwork(slug, identity, 'reconnecting');
    return true;
  }

  isDetached(slug: string, identity: string): boolean {
    return !!this.rooms.get(slug)?.get(identity)?.detached;
  }

  /** Presence for ICE rate accounting. Delivery rechecks the target's grant. */
  connected(slug: string, identity: string): boolean {
    const entry = this.rooms.get(slug)?.get(identity);
    return !!entry && !entry.detached;
  }

  broadcastPeerNetwork(slug: string, identity: string, state: 'reconnecting' | 'resumed'): void {
    this.broadcast(slug, { type: 'peer-network', peer: { identity }, state }, identity);
  }

  private expireDetached(slug: string): void {
    for (const [identity, entry] of this.rooms.get(slug) ?? []) {
      if (entry.detached) this.disconnectParticipant(slug, identity);
    }
  }

  /**
   * Removes the entry for `identity` only when it still belongs to `socket`.
   * A reconnect with the same identity replaces the entry; the displaced
   * session's close event must not evict the newer connection.
   * Returns true when an entry was removed.
   */
  leave(slug: string, identity: string, socket: P2pSocket): boolean {
    const room = this.rooms.get(slug);
    if (!room) return false;
    const entry = room.get(identity);
    if (!entry || entry.socket !== socket) return false;
    if (entry.detached) clearTimeout(entry.detached.timer);
    room.delete(identity);
    this.clearHandover(slug, identity);
    this.punch?.remove(slug, identity);
    if (room.size === 0) this.rooms.delete(slug);
    return true;
  }

  /** Revokes presence and its peer connections before potentially slow media cleanup. */
  disconnectParticipant(slug: string, identity: string): void {
    const entry = this.rooms.get(slug)?.get(identity);
    if (!entry || !this.leave(slug, identity, entry.socket)) return;
    this.broadcast(slug, { type: 'peer-left', peer: { identity } });
    try { entry.socket.close(P2P_CLOSE_PARTICIPANT_SESSION); } catch { /* Presence was already removed. */ }
  }

  listPeers(slug: string): P2pPeer[] {
    const room = this.rooms.get(slug);
    if (!room) return [];
    return [...room.entries()].filter(([, entry]) => entry.isActive?.() !== false).map(([identity, entry]) => ({
      identity,
      nickname: entry.nickname
    }));
  }

  /** Returns false when the target is not online in the room. */
  sendTo(slug: string, identity: string, message: P2pServerMessage): boolean {
    const entry = this.rooms.get(slug)?.get(identity);
    if (!entry || entry.detached) return false;
    // A punch-stop only retires the already issued binding. Never deliver new
    // negotiation data to a participant whose session has since been revoked.
    if (message.type !== 'punch-stop' && entry.isActive?.() === false) {
      this.disconnectParticipant(slug, identity);
      return false;
    }
    entry.socket.send(JSON.stringify(message));
    return true;
  }

  broadcast(slug: string, message: P2pServerMessage, exceptIdentity?: string): void {
    const room = this.rooms.get(slug);
    if (!room) return;
    const raw = JSON.stringify(message);
    for (const [identity, entry] of room) {
      if (identity === exceptIdentity) continue;
      if (entry.isActive?.() === false) continue;
      if (entry.detached) {
        // The same identity might rejoin before this socket returns. A welcome
        // containing that identity cannot distinguish its old and new media state.
        if (message.type === 'peer-left') entry.detached.missedPeerDeparture = true;
        continue;
      }
      if (message.type === 'peer-network' && !entry.networkResumeId) continue;
      try { entry.socket.send(raw); } catch { /* a stale socket must not block room-wide discovery/cleanup */ }
    }
  }

  /** Retire the old viewer streams without cancelling a replacement publisher. */
  broadcastShareGone(slug: string, reason = 'share released', sharerIdentity?: string): void {
    this.expireDetached(slug);
    this.handovers.delete(slug);
    this.punch?.remove(slug);
    this.broadcast(slug, { type: 'share-gone', reason, sharerIdentity });
  }

  /** Terminates every signaling session for a meeting and forgets the room. */
  closeRoom(slug: string, reason: string): void {
    this.handovers.delete(slug);
    this.punch?.remove(slug);
    this.setScreenSfu(slug, null);
    const room = this.rooms.get(slug);
    if (!room) return;
    // Delete first so synchronous socket close handlers cannot mutate a room
    // that is in the middle of terminal cleanup.
    this.rooms.delete(slug);
    const raw = JSON.stringify({ type: 'share-gone', reason } satisfies P2pServerMessage);
    for (const entry of room.values()) {
      if (entry.detached) {
        clearTimeout(entry.detached.timer);
        continue;
      }
      try { entry.socket.send(raw); } catch { /* continue closing every peer */ }
      try { entry.socket.close(1000); } catch { /* terminal cleanup is best effort per socket */ }
    }
  }
}
