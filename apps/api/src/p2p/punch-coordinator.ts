import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { P2pClientMessage, P2pPunchGroup, P2pPunchServerMessage } from '@meeting/contracts';
import { publicIp, type PunchWitness } from './punch-witness.js';

export interface PunchParticipant {
  observedIp?: string;
  isActive?: () => boolean;
}
interface Binding {
  sharer: string; viewer: string; generation: string; sessionId: string;
}
type SampleAudit = (room: string, binding: Binding, role: 'host' | 'viewer', submitted: P2pPunchGroup[], verified: P2pPunchGroup[],
  witness: 'primary' | 'alternate' | undefined) => void;
interface Session {
  binding: Binding;
  witness?: PunchWitness;
  tokens: Map<string, string>;
  samples: Map<string, P2pPunchGroup[]>;
  timer?: NodeJS.Timeout;
}
interface Pair {
  sharer: string;
  generation?: string;
  retired: Set<string>;
  offered: boolean;
  active?: Session;
  supplemental?: Pair;
}
type PunchRequest = Extract<P2pClientMessage, { type: 'punch-samples' | 'punch-cancel' }>;
export function createPunchCoordinator(stunUrls: string[], witness: PunchWitness | undefined,
  peer: (room: string, id: string) => PunchParticipant | undefined,
  send: (room: string, id: string, message: P2pPunchServerMessage) => boolean, sampleAudit?: SampleAudit,
  alternateWitness?: PunchWitness): PunchCoordinator | undefined {
  const urls = [...new Set(stunUrls.filter(url => /^stun:/i.test(url) && url.length <= 512).map(url => url.toLowerCase()))].slice(0, 8);
  return urls.length ? new PunchCoordinator(urls, witness, peer, send, sampleAudit, alternateWitness) : undefined;
}
type Evidence = { participant?: PunchParticipant; token?: string; witness?: PunchWitness; serverCount: number };

// Retain fixed-size fingerprints until either socket leaves or the share ends. The room lifetime
// and the existing per-socket SDP rate limit bound the number of entries without a replay gap.
const replayKey = (generation: string) => createHash('sha256').update(generation).digest('base64url').slice(0, 22);

function verifiedGroups(groups: P2pPunchGroup[], { participant, token, witness, serverCount }: Evidence): P2pPunchGroup[] {
  const result: P2pPunchGroup[] = [];
  const ids = new Set<string>();
  for (const group of groups) {
    if (ids.has(group.id)) return [];
    ids.add(group.id);
    const ip = publicIp(group.samples[0]?.ip);
    const hostPort = 'host' in group ? group.samples[0].port : undefined;
    if (!ip || isIP(ip) !== group.family
      || (ip !== participant?.observedIp && !(token && witness?.verifies(token, ip, group.proof, hostPort)))) continue;
    if ('host' in group) {
      result.push({ id: group.id, host: true, family: 6, samples: [{ server: -1, ip, port: group.samples[0].port }] });
      continue;
    }
    const servers = new Set<number>();
    const samples = group.samples.filter(s => {
      if (servers.has(s.server) || s.server >= serverCount || s.port < 1024 || publicIp(s.ip) !== ip) return false;
      servers.add(s.server);
      return true;
    }).map(s => ({ ...s, ip }));
    if (samples.length) result.push({ id: group.id, family: group.family, samples });
  }
  return result;
}

/** Room membership and transport choice stay authoritative until both peers finish this generation. */
export class PunchCoordinator {
  private readonly rooms = new Map<string, Map<string, Pair>>();
  constructor(
    private readonly stunUrls: string[], private readonly witness: PunchWitness | undefined,
    private readonly peer: (room: string, id: string) => PunchParticipant | undefined,
    private readonly send: (room: string, id: string, msg: P2pPunchServerMessage) => boolean,
    private readonly sampleAudit?: SampleAudit,
    private readonly alternateWitness?: PunchWitness
  ) {}

  available(room: string, id: string): boolean {
    const peer = this.peer(room, id);
    return !!peer && peer.isActive?.() !== false && !!(peer.observedIp || this.witness);
  }

  /** Filter enhanced SDP replays before delivery: the receiver may replace its live PC on an offer. */
  acceptsDescription(room: string, sharer: string, viewer: string, generation: string, type: 'offer' | 'answer'): boolean {
    const pair = this.lane(room, viewer, generation);
    if (!pair || pair.sharer !== sharer) return type === 'offer';
    return type === 'offer' ? pair.generation !== generation && !pair.retired.has(replayKey(generation))
      : pair.generation === generation && pair.offered;
  }

  offer(room: string, sharer: string, viewer: string, generation: string | undefined, enabled: boolean, supplemental = false): void {
    if (sharer === viewer || !this.available(room, sharer) || !this.available(room, viewer)) return;
    let pairs = this.rooms.get(room);
    let pair = pairs?.get(viewer);
    if (pair && pair.sharer !== sharer) {
      this.endPair(room, pair, 'share-changed');
      pairs?.delete(viewer); pair = undefined;
    }
    if (!pair) {
      if (!generation || !enabled) return;
      if (!pairs) this.rooms.set(room, pairs = new Map());
      pairs.set(viewer, pair = { sharer, offered: false, retired: new Set() });
    }
    if (generation && pair.retired.has(replayKey(generation))) return;
    if (supplemental) {
      if (!generation || !enabled || pair.generation === generation) return;
      if (pair.supplemental) {
        this.end(room, pair.supplemental, 'generation-changed');
        if (pair.supplemental.generation) pair.retired.add(replayKey(pair.supplemental.generation));
      }
      pair.supplemental = { sharer, generation, offered: true, retired: pair.retired };
      return;
    }
    if (pair.supplemental) {
      this.end(room, pair.supplemental, 'generation-changed');
      if (pair.supplemental.generation) pair.retired.add(replayKey(pair.supplemental.generation));
      pair.supplemental = undefined;
    }
    if (pair.generation === generation) {
      if (!enabled) this.end(room, pair, 'transport-changed');
      return;
    }
    this.end(room, pair, 'generation-changed');
    if (pair.generation) pair.retired.add(replayKey(pair.generation));
    pair.generation = generation;
    pair.offered = !!generation && enabled;
  }

  answer(room: string, sharer: string, viewer: string, generation: string | undefined, enabled: boolean): void {
    const pair = this.lane(room, viewer, generation);
    if (!pair || !pair.offered || pair.sharer !== sharer || !generation || pair.generation !== generation) return;
    pair.offered = false;
    if (!enabled || !this.available(room, sharer) || !this.available(room, viewer)) return;
    const secret = randomBytes(32).toString('base64url');
    const binding = { sharer, viewer, generation, sessionId: randomUUID() };
    // Retry candidates run alongside the selected route. Sample them from a second
    // destination so an endpoint-dependent public address can obtain its own proof.
    const retry = this.rooms.get(room)?.get(viewer)?.supplemental === pair;
    const observer = (retry ? this.alternateWitness : undefined) ?? this.witness;
    const session: Session = { binding, witness: observer, samples: new Map(), tokens: new Map() };
    pair.active = session;
    session.timer = setTimeout(() => { if (pair.active === session) this.end(room, pair, 'samples-timeout'); }, 30_000);
    session.timer.unref();
    for (const id of [sharer, viewer]) {
      const token = observer?.issue();
      if (token) session.tokens.set(id, token);
      const witness = observer && token ? { url: observer.url, token } : undefined;
      if (!this.send(room, id, { type: 'punch-start', ...binding, stunUrls: this.stunUrls, secret, ...(witness && { witness }) })) {
        this.end(room, pair, 'peer-left'); break;
      }
    }
  }

  request(room: string, from: string, sharer: string | null, message: PunchRequest): void {
    if (!sharer || from === message.to || (from !== sharer && message.to !== sharer)) return;
    const viewer = from === sharer ? message.to : from;
    const pair = this.lane(room, viewer, message.generation);
    const session = pair?.active;
    if (!pair || !session || pair.sharer !== sharer || session.binding.sessionId !== message.sessionId
      || pair.generation !== message.generation) return;
    if (!this.available(room, from) || !this.available(room, message.to)) { this.end(room, pair, 'peer-revoked'); return; }
    if (message.type === 'punch-cancel') { this.end(room, pair, 'peer-cancelled'); return; }
    if (!session.timer || session.samples.has(from)) return;
    const groups = verifiedGroups(message.groups, { participant: this.peer(room, from), token: session.tokens.get(from),
      witness: session.witness, serverCount: this.stunUrls.length });
    this.sampleAudit?.(room, session.binding, from === sharer ? 'host' : 'viewer', message.groups, groups,
      session.witness ? (session.witness === this.alternateWitness ? 'alternate' : 'primary') : undefined);
    if (!groups.length) { this.end(room, pair, 'no-verified-public-address'); return; }
    session.samples.set(from, groups);
    const other = session.samples.get(message.to);
    if (!other) return;
    this.finishSampling(session);
    const families = new Set(groups.filter(g => other.some(o => o.family === g.family)).map(g => g.family));
    if (!families.size) { this.end(room, pair, 'no-common-address-family'); return; }
    for (const [source, target] of [[from, message.to], [message.to, from]]) {
      const verified = session.samples.get(source)!.filter(g => families.has(g.family));
      const localIds = session.samples.get(target)!.filter(g => families.has(g.family)).map(g => g.id);
      if (!this.send(room, target, { type: 'punch-peer', ...session.binding, groups: verified, localIds })) {
        this.end(room, pair, 'peer-left'); break;
      }
    }
    session.samples.clear();
  }

  cancelPair(room: string, sharer: string | null, viewer: string, reason: string, generation?: string): void {
    const pair = this.lane(room, viewer, generation);
    if (!pair || pair.sharer !== sharer) return;
    if (!generation) this.endPair(room, pair, reason);
    else if (generation === pair.generation) this.end(room, pair, reason);
  }
  remove(room: string, id?: string, reason = id ? 'peer-left' : 'share-ended'): void {
    const pairs = this.rooms.get(room);
    if (!pairs) return;
    for (const [viewer, pair] of pairs) {
      if (id && viewer !== id && pair.sharer !== id) continue;
      this.endPair(room, pair, reason);
      pairs.delete(viewer);
    }
    if (!pairs.size) this.rooms.delete(room);
  }
  select(room: string, sharer: string, viewer: string, generation: string): void {
    const pairs = this.rooms.get(room);
    const base = pairs?.get(viewer);
    if (!pairs || !base || base.sharer !== sharer) return;
    const alternate = base.supplemental;
    base.supplemental = undefined;
    const selected = base.generation === generation ? base : alternate?.generation === generation ? alternate : undefined;
    for (const lane of [base, alternate]) {
      if (!lane || lane === selected) continue;
      if (lane.generation) base.retired.add(replayKey(lane.generation));
      this.end(room, lane, 'route-selected');
    }
    pairs.set(viewer, selected ?? { sharer, generation, offered: false, retired: base.retired });
  }

  private lane(room: string, viewer: string, generation?: string): Pair | undefined {
    const base = this.rooms.get(room)?.get(viewer);
    return base?.supplemental && base.supplemental.generation === generation ? base.supplemental : base;
  }

  private endPair(room: string, pair: Pair, reason: string): void {
    this.end(room, pair, reason);
    if (pair.supplemental) this.end(room, pair.supplemental, reason);
  }

  private finishSampling(session: Session): void {
    clearTimeout(session.timer);
    session.timer = undefined;
    for (const token of session.tokens.values()) session.witness?.revoke(token);
    session.tokens.clear();
  }
  private end(room: string, pair: Pair, reason: string): void {
    pair.offered = false;
    const session = pair.active;
    if (!session) return;
    pair.active = undefined;
    this.finishSampling(session);
    for (const id of [pair.sharer, session.binding.viewer]) this.send(room, id, { type: 'punch-stop', ...session.binding, reason });
  }
}
