import { P2P_CLOSE_PARTICIPANT_SESSION, type CloudflareSfuPublication, type P2pServerMessage } from '@meeting/contracts';
import { createPunchCoordinator, type PunchCoordinator, type PunchParticipant } from './punch-coordinator.js';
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

interface P2pRoomEntry extends PunchParticipant {
  nickname: string;
  socket: P2pSocket;
  routeHandover?: boolean;
  qualityHandover?: boolean;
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

  configurePunch(stunUrls: string[], witness?: PunchWitness): void {
    this.punch = createPunchCoordinator(stunUrls, witness, (room, id) => this.rooms.get(room)?.get(id),
      (room, id, message) => {
        try { return this.sendTo(room, id, message); } catch { return false; }
      });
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
    return this.rooms.get(slug)?.get(identity)?.socket === socket;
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
    participant?: PunchParticipant & { routeHandover?: boolean; qualityHandover?: boolean }): void {
    const previous = this.rooms.get(slug)?.get(identity);
    if (previous && previous.socket !== socket) this.disconnectParticipant(slug, identity);
    let room = this.rooms.get(slug);
    if (!room) {
      room = new Map();
      this.rooms.set(slug, room);
    }
    room.set(identity, { nickname, socket, ...participant });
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
    return [...room.entries()].map(([identity, entry]) => ({
      identity,
      nickname: entry.nickname
    }));
  }

  /** Returns false when the target is not online in the room. */
  sendTo(slug: string, identity: string, message: P2pServerMessage): boolean {
    const entry = this.rooms.get(slug)?.get(identity);
    if (!entry) return false;
    entry.socket.send(JSON.stringify(message));
    return true;
  }

  broadcast(slug: string, message: P2pServerMessage, exceptIdentity?: string): void {
    const room = this.rooms.get(slug);
    if (!room) return;
    const raw = JSON.stringify(message);
    for (const [identity, entry] of room) {
      if (identity === exceptIdentity) continue;
      try { entry.socket.send(raw); } catch { /* a stale socket must not block room-wide discovery/cleanup */ }
    }
  }

  /** Notifies every connected peer that the shared screen lock is gone. */
  broadcastShareGone(slug: string, reason = 'share released'): void {
    this.handovers.delete(slug);
    this.punch?.remove(slug);
    this.broadcast(slug, { type: 'share-gone', reason });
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
      try { entry.socket.send(raw); } catch { /* continue closing every peer */ }
      try { entry.socket.close(1000); } catch { /* terminal cleanup is best effort per socket */ }
    }
  }
}
