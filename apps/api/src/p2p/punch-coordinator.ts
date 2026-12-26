import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { P2P_PUNCH_SYNC_TIMEOUT_MS, supportsPunchPaths, supportsPunchSync, type P2pPunchClientMessage,
  type P2pPunchGroup, type P2pPunchServerMessage, type PunchSyncStep, type PunchSyncResult } from '@meeting/contracts';
import { publicIp, type PunchWitness } from './punch-witness.js';

export interface PunchParticipant {
  observedIp?: string;
  isActive?: () => boolean;
}
interface Binding {
  sharer: string; viewer: string; generation: string; sessionId: string;
}
type SampleAudit = (room: string, binding: Binding, role: 'host' | 'viewer', submitted: P2pPunchGroup[],
  verified: P2pPunchGroup[], stunUrls: readonly string[]) => void;
export type SyncAudit = (room: string, binding: Binding, data: {
  step: PunchSyncStep | 'ready' | 'expired' | 'cancelled' | 'started' | 'send-failed';
  elapsedMs: number; role?: 'host' | 'viewer'; ipv4Pairs?: number; awaiting?: PunchSyncStep;
  hostExits?: number; viewerExits?: number;
} & Partial<Pick<PunchSyncResult, 'outcome' | 'rttMs' | 'delayMs' | 'startMs' | 'round' | 'cooldownMs'>>) => void;
interface Session {
  binding: Binding;
  tokens: Map<string, string>;
  samples: Map<string, P2pPunchGroup[]>;
  timer?: NodeJS.Timeout;
  sync?: { next?: PunchSyncStep; completed?: boolean; started: number; timer?: NodeJS.Timeout; reports?: Set<string> };
}
interface Pair {
  sharer: string;
  generation?: string;
  retired: Set<string>;
  offered: boolean;
  active?: Session;
  supplemental?: Pair;
  family?: 4 | 6;
  syncEnabled?: boolean;
  pathsEnabled?: boolean;
}
export function createPunchCoordinator(stunUrls: string[], witness: PunchWitness | undefined,
  peer: (room: string, id: string) => PunchParticipant | undefined,
  send: (room: string, id: string, message: P2pPunchServerMessage) => boolean, sampleAudit?: SampleAudit,
  syncAudit?: SyncAudit): PunchCoordinator | undefined {
  const urls = [...new Set(stunUrls.filter(url => /^stun:/i.test(url) && url.length <= 512).map(url => url.toLowerCase()))].slice(0, 8);
  return urls.length ? new PunchCoordinator(urls, witness, peer, send, sampleAudit, syncAudit) : undefined;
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
    const hostPort = 'host' in group ? group.samples[0].port : group.family === 4 ? group.proofPort : undefined;
    if (!ip || isIP(ip) !== group.family) continue;
    const receipt = token && witness?.verifies(token, ip, group.proof, hostPort);
    if (ip !== participant?.observedIp && !receipt) continue;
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
    if (samples.length) result.push({ id: group.id, family: group.family, samples,
      ...(receipt && group.family === 4 && group.proofPort && samples.some(s => s.port === group.proofPort)
        && { proofPort: group.proofPort }) });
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
    private readonly sampleAudit?: SampleAudit, private readonly syncAudit?: SyncAudit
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

  offer(room: string, sharer: string, viewer: string, generation: string | undefined, enabled: boolean,
    supplemental = false, ipv6Only = false, sdp = ''): void {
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
      // Only direct handovers can enable punching. Legacy supplemental offers
      // mean IPv4 unless the negotiated IPv6 punch attribute is present.
      pair.supplemental = { sharer, generation, offered: true, retired: pair.retired, family: ipv6Only ? 6 : 4,
        syncEnabled: supportsPunchSync(sdp), pathsEnabled: supportsPunchPaths(sdp) };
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
    pair.family = undefined;
    pair.syncEnabled = enabled && supportsPunchSync(sdp);
    pair.pathsEnabled = enabled && supportsPunchPaths(sdp);
    pair.offered = !!generation && enabled;
  }

  answer(room: string, sharer: string, viewer: string, generation: string | undefined, enabled: boolean, sdp = ''): void {
    const pair = this.lane(room, viewer, generation);
    if (!pair || !pair.offered || pair.sharer !== sharer || !generation || pair.generation !== generation) return;
    pair.offered = false;
    if (!enabled || !this.available(room, sharer) || !this.available(room, viewer)) return;
    pair.syncEnabled = pair.syncEnabled && supportsPunchSync(sdp);
    pair.pathsEnabled = pair.pathsEnabled && supportsPunchPaths(sdp);
    const secret = randomBytes(32).toString('base64url');
    const binding = { sharer, viewer, generation, sessionId: randomUUID() };
    const session: Session = { binding, samples: new Map(), tokens: new Map() };
    pair.active = session;
    session.timer = setTimeout(() => { if (pair.active === session) this.end(room, pair, 'samples-timeout'); }, 30_000);
    session.timer.unref();
    for (const id of [sharer, viewer]) {
      const token = this.witness?.issue();
      if (token) session.tokens.set(id, token);
      const witness = this.witness && token ? { url: pair.family === 6 ? this.witness.ipv6Url : this.witness.url, token,
        ...(pair.pathsEnabled && pair.family !== 6 && this.witness.ipv4Url && { ipv4Url: this.witness.ipv4Url }) } : undefined;
      if (!this.send(room, id, { type: 'punch-start', ...binding, stunUrls: this.stunUrls, secret, ...(witness && { witness }) })) {
        this.end(room, pair, 'peer-left'); break;
      }
    }
  }

  request(room: string, from: string, sharer: string | null, message: P2pPunchClientMessage): void {
    if (!sharer || from === message.to || (from !== sharer && message.to !== sharer)) return;
    const viewer = from === sharer ? message.to : from;
    const pair = this.lane(room, viewer, message.generation);
    const session = pair?.active;
    if (!pair || !session || pair.sharer !== sharer || session.binding.sessionId !== message.sessionId
      || pair.generation !== message.generation) return;
    if (!this.available(room, from) || !this.available(room, message.to)) { this.end(room, pair, 'peer-revoked'); return; }
    if (message.type === 'punch-cancel') { this.end(room, pair, 'peer-cancelled'); return; }
    if (message.type === 'punch-sync-result') {
      const sync = session.sync;
      if (!sync?.reports || sync.reports.has(from) || performance.now() - sync.started > 30_000) return;
      const role = from === sharer ? 'host' : 'viewer';
      const {outcome, rttMs, delayMs, startMs, round, cooldownMs} = message;
      if (outcome !== 'timeout' && (!sync.completed || outcome !== (role === 'host' ? 'initiator' : 'responder'))) return;
      if (outcome === 'initiator' ? rttMs === undefined : rttMs !== undefined || delayMs !== 0) return;
      sync.reports.add(from);
      this.syncAudit?.(room, session.binding, {step: 'started', role, outcome, rttMs, delayMs, startMs, round, cooldownMs,
        elapsedMs: Math.round(performance.now() - sync.started)});
      return;
    }
    if (message.type === 'punch-sync') {
      // Only this binding's sharer can initiate/commit. No caller-supplied
      // timing, addresses or credentials are relayed with these steps.
      const sync = session.sync;
      const expectedSender = message.step === 'accept' ? session.binding.viewer : session.binding.sharer;
      if (!sync || sync.next !== message.step || performance.now() - sync.started >= P2P_PUNCH_SYNC_TIMEOUT_MS
        || from !== expectedSender) return;
      const delivered = this.send(room, message.to, { type: 'punch-sync', ...session.binding, step: message.step });
      this.syncAudit?.(room, session.binding, {step: delivered ? message.step : 'send-failed', role: from === sharer ? 'host' : 'viewer',
        elapsedMs: Math.round(performance.now() - sync.started)});
      if (!delivered) return;
      sync.next = message.step === 'connect' ? 'accept' : message.step === 'accept' ? 'sync' : undefined;
      if (!sync.next) {
        sync.completed = true;
        clearTimeout(sync.timer);
      }
      return;
    }
    if (!session.timer || session.samples.has(from)) return;
    if (!pair.pathsEnabled && message.groups.some(g => 'proofPort' in g)) return;
    const groups = verifiedGroups(message.groups, { participant: this.peer(room, from), token: session.tokens.get(from),
      witness: this.witness, serverCount: this.stunUrls.length })
      .filter(group => !pair.family || (group.family === pair.family && (pair.family === 4 || 'host' in group)));
    this.sampleAudit?.(room, session.binding, from === sharer ? 'host' : 'viewer', message.groups, groups, this.stunUrls);
    if (!groups.length) { this.end(room, pair, 'no-verified-public-address'); return; }
    session.samples.set(from, groups);
    const other = session.samples.get(message.to);
    if (!other) return;
    this.finishSampling(session);
    const families = new Set(groups.filter(g => other.some(o => o.family === g.family)).map(g => g.family));
    if (!families.size) { this.end(room, pair, 'no-common-address-family'); return; }
    if (pair.syncEnabled && families.has(4)) {
      session.sync = { next: 'connect', started: performance.now(), reports: pair.pathsEnabled ? new Set() : undefined };
      const ipv4 = (id: string) => session.samples.get(id)!.filter(g => g.family === 4).map(g => g.samples[0].ip);
      const hostIPs = ipv4(sharer), viewerIPs = ipv4(viewer);
      this.syncAudit?.(room, session.binding, {step: 'ready', elapsedMs: 0,
        ipv4Pairs: hostIPs.length * viewerIPs.length, hostExits: new Set(hostIPs).size, viewerExits: new Set(viewerIPs).size});
      session.sync.timer = setTimeout(() => this.stopSync(room, session, 'expired'), P2P_PUNCH_SYNC_TIMEOUT_MS);
      session.sync.timer.unref();
    }
    for (const [source, target] of [[from, message.to], [message.to, from]]) {
      const verified = session.samples.get(source)!.filter(g => families.has(g.family));
      const localIds = session.samples.get(target)!.filter(g => families.has(g.family)).map(g => g.id);
      if (!this.send(room, target, { type: 'punch-peer', ...session.binding, groups: verified, localIds,
        ...(session.sync && { sync: 1 as const }), ...(session.sync?.reports && { syncReport: 1 as const }) })) {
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
    for (const token of session.tokens.values()) this.witness?.revoke(token);
    session.tokens.clear();
  }
  private stopSync(room: string, session: Session, step: 'expired' | 'cancelled'): void {
    const sync = session.sync;
    if (!sync?.next) return;
    clearTimeout(sync.timer);
    this.syncAudit?.(room, session.binding, {step, awaiting: sync.next, elapsedMs: Math.round(performance.now() - sync.started)});
    sync.next = undefined;
  }
  private end(room: string, pair: Pair, reason: string): void {
    pair.offered = false;
    const session = pair.active;
    if (!session) return;
    pair.active = undefined;
    this.stopSync(room, session, 'cancelled');
    this.finishSampling(session);
    for (const id of [pair.sharer, session.binding.viewer]) this.send(room, id, { type: 'punch-stop', ...session.binding, reason });
  }
}
