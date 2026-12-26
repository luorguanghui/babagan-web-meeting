import { ipv6SamplingStates, P2P_PUNCH_PATHS_ATTRIBUTE, P2P_PUNCH_SYNC_ATTRIBUTE, P2P_PUNCH_SYNC_MAX_DELAY_MS, P2P_PUNCH_SYNC_TIMEOUT_MS,
  supportsPunchSync, supportsPunchPaths, type PunchSyncResult, type IPv6SamplingState, type P2pPunchClientMessage, type P2pPunchGroup,
  type P2pPunchServerMessage, type PunchSyncStep } from '@meeting/contracts';
import type { ClientHost } from '../client/host-bridge.js';
import { deserializeIceCandidate, iceCandidateMediaIndex, type IPv6RouteCandidates } from './p2p-ice.js';
import { normalizedIpAddress } from './p2p-media-health.js';

const capabilityTimeoutMs = 8_000;
const samplingTimeoutMs = 30_000;
// Keep the playback handover aligned with the worker's probe epoch and cooldown.
const firstRoundMs = 20_000;
const shortCooldownMs = 5_000;
const legacyCooldownMs = 120_000;
const mappingCooldowns = [shortCooldownMs, 8_000, 15_000, legacyCooldownMs];
const preflightMs = 4_000;
const candidateCheckMs = 15_000;
const nativeRoundCapability = 'a=x-babagan-punch-rounds:1';
const nativeRoundAttribute = 'a=x-babagan-punch-round:';
const sdpSessionLines = (sdp: string) => sdp.split(/\r?\nm=/, 1)[0].split(/\r?\n/);
const addSessionAttribute = (sdp: string, attribute: string) =>
  sdp.replace(/(\r?\n)(?=m=)/, newline => newline + attribute + newline);
export const supportsNativeProbeRounds = (sdp: string): boolean => sdpSessionLines(sdp).includes(nativeRoundCapability);

export function isGatherEnd(candidate: string | null): boolean {
  return candidate === null || candidate === '' ||
    (candidate.startsWith('{') && deserializeIceCandidate(candidate).candidate === '');
}

export function withoutGatherEnd(sdp: string): string {
  return sdp.replace(/^a=end-of-candidates\r?(?:\n|$)/gm, '');
}

type Role = 'sharer' | 'viewer';
type PunchPathSnapshot = {
  path: 'direct' | 'relay' | 'unknown';
  ip?: string;
  port?: number;
  video?: number;
  control?: boolean;
  dataVideo?: boolean;
};
export interface PunchPath {
  ipv6Candidates?: IPv6RouteCandidates;
  inspect(): Promise<PunchPathSnapshot>;
  add(candidate: RTCIceCandidateInit): Promise<void> | void;
}
export interface PunchRoundWindow {
  until: number;
  retryAt: number;
}
export type PunchRetryRound = 2 | 3;

export interface PunchHooks {
  registerPunch?(
    peer: string,
    generation: string,
    role: Role,
    sdp: string,
    path: PunchPath,
    ipv4Only: boolean,
    remoteSdp?: string,
    retryRound?: PunchRetryRound
  ): void;
  releasePunch?(peer: string, generation: string, reason?: string): void;
  isPunchActive?(peer: string, generation: string): boolean;
  ipv4RecoveryUntil?(peer: string, generation: string): number | undefined;
  punchRoundWindow?(peer: string, generation: string): PunchRoundWindow | undefined;
  supportsNativeProbeRounds?(): boolean;
  recordQualityProbe?(record: DirectQualityRecord): void;
  nativeDirectPath?(peer: string, generation: string, adapterAddress: string, adapterPort: number):
    { localAddress: string; remoteAddress: string; remotePort: number } | undefined;
}

export function bundleCredentials(sdp: string) {
  const [session, ...sections] = sdp.split(/\r?\nm=/);
  let index = iceCandidateMediaIndex({}, sdp);
  if (index === undefined) {
    // An answer may reject an optional media line and leave it out of BUNDLE.
    const active = sections.map((section, i) => ({section, i})).filter(({section}) =>
      !/^\S+ 0(?:\s|\/)/.test(section) || /^a=bundle-only\r?$/m.test(section));
    const bundle = /^a=group:BUNDLE[ \t]+([^\r\n]+)/m.exec(session)?.[1].trim().split(/[ \t]+/);
    if (active.length === 1) index = active[0].i;
    else if (bundle && active.length && active.every(({section}) => bundle.includes(/^a=mid:(\S+)/m.exec(section)?.[1] ?? ''))) {
      index = active.find(({section}) => /^a=mid:(\S+)/m.exec(section)?.[1] === bundle[0])?.i;
    }
  }
  if (index === undefined) return;
  const media = sections[index];
  if (!media) return;
  const attribute = (name: string) => {
    const pattern = new RegExp('^a=' + name + ':([^\\s]+)\\r?$', 'm');
    return pattern.exec(media)?.[1] ?? pattern.exec(session)?.[1];
  };
  const ufrag = attribute('ice-ufrag'),
    pwd = attribute('ice-pwd');
  if (ufrag && ufrag.length <= 256 && pwd && pwd.length >= 22 && pwd.length <= 256) {
    return { index, mid: attribute('mid'), ufrag, pwd };
  }
}

type Stat = RTCStats & Record<string, unknown>;
export function browserPunchPath(
  pc: Pick<RTCPeerConnection, 'addIceCandidate' | 'getStats'>,
  role: Role,
  control?: () => boolean,
  projectFrames?: () => number | undefined
): PunchPath {
  return {
    add: (candidate) => pc.addIceCandidate(candidate),
    async inspect() {
      const report = await pc.getStats();
      const transports = new Set<string>();
      let video = 0;
      report.forEach((entry: Stat) => {
        if (
          entry.type !== (role === 'viewer' ? 'inbound-rtp' : 'outbound-rtp') ||
          (entry.kind ?? entry.mediaType) !== 'video'
        )
          return;
        if (typeof entry.transportId === 'string') transports.add(entry.transportId);
        const count = role === 'viewer' ? entry.framesDecoded : entry.bytesSent;
        if (typeof count === 'number') video += count;
      });
      if (!transports.size) {
        report.forEach((entry: Stat) => {
          if (entry.type === 'transport' && entry.selectedCandidatePairId) transports.add(entry.id);
        });
      }
      if (transports.size !== 1) return { path: 'unknown' };
      const id = report.get([...transports][0])?.selectedCandidatePairId;
      const pair = report.get(id);
      const local = report.get(pair?.localCandidateId),
        remote = report.get(pair?.remoteCandidateId);
      if (pair?.state !== 'succeeded' || !local || !remote) return { path: 'unknown' };
      if ([local, remote].some((c) => c.candidateType === 'relay')) return { path: 'relay' };
      if (![local, remote].every((c) => ['host', 'srflx', 'prflx'].includes(c.candidateType)))
        return { path: 'unknown' };
      const decoded = projectFrames?.();
      return {
        path: 'direct',
        ip: remote.address ?? remote.ip,
        port: remote.port,
        video: decoded ?? video,
        control: control?.(),
        dataVideo: decoded !== undefined
      };
    }
  };
}

type Stage =
  | 'sampling'
  | 'probing'
  | 'round'
  | 'hit'
  | 'qualified'
  | 'selected'
  | 'media'
  | 'control'
  | 'fallback'
  | 'direct'
  | 'quality-probe'
  | 'quality-keep'
  | 'quality-switch';
export interface PunchRecord {
  at: number;
  id: string;
  peer: string;
  generation: string;
  stage: Stage;
  ipv6Status?: IPv6SamplingState;
  detail?: string;
}
export type DirectQualityRecord = Omit<PunchRecord, 'at' | 'stage'> & {
  stage: Extract<Stage, 'quality-probe' | 'quality-keep' | 'quality-switch'>;
};
type NativeCommand = Record<string, unknown>;
type Credentials = NonNullable<ReturnType<typeof bundleCredentials>>;
const punchKey = (peer: string, generation: string) => JSON.stringify([peer, generation]);
type AdapterEndpoint = { ip: string; port: number; peerIp?: string; peerPort?: number };
type PeerTargets = { groups: P2pPunchGroup[]; localIds: string[] };
interface ProbeSync {
  targets: PeerTargets;
  next: PunchSyncStep | 'waiting';
  startedAt: number;
  timer: ReturnType<typeof setTimeout>;
  report: boolean;
}
interface PunchSession {
  peer: string;
  generation: string;
  role: Role;
  local: Credentials;
  remote?: Credentials;
  ipv4Only: boolean;
  path: PunchPath;
  id?: string;
  probeDeadline?: number;
  roundDeadline: number;
  firstRoundEndsAt?: number;
  cooldownMs: number;
  retryRound?: PunchRetryRound;
  nativeRetryRound?: PunchRetryRound;
  advertisedNativeRounds?: boolean;
  host: ClientHost;
  startup?: ReturnType<typeof setTimeout>;
  poll?: ReturnType<typeof setInterval>;
  pending?: boolean;
  active?: boolean;
  injected?: boolean;
  groupsSent?: boolean;
  groupsReceived?: boolean;
  remoteSync?: boolean;
  remotePaths?: boolean;
  syncResult?: Pick<PunchSyncResult, 'outcome' | 'delayMs' | 'rttMs'> & { startedAt: number };
  nativeDelay?: boolean;
  sync?: ProbeSync;
  responded?: boolean;
  hit?: AdapterEndpoint & { at: number };
  localIce?: Set<string>;
  localIpv6?: Map<string, string>;
  selected?: boolean;
  media?: boolean;
  control?: boolean;
  video?: number;
  wirePackets: number;
  dtlsPackets: number;
  previousWire?: number;
  endOfCandidates?: () => void;
  localEnd?: () => void;
  earlyPeer?: PeerTargets;
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const endpoint = (ip: string, port: number) => (ip.includes(':') ? '[' + ip + ']' : ip) + ':' + port;
function sameAddress(left: string | undefined, right: string): boolean {
  if (left === right) return true;
  if (!left?.includes(':') || !right.includes(':')) return false;
  const literal = (ip: string) => ip.startsWith('[') ? ip : '[' + ip + ']';
  try { return new URL('http://' + literal(left)).hostname === new URL('http://' + literal(right)).hostname; }
  catch { return false; }
}

function localUdpEndpoint(raw: string, ipv4Only: boolean): string | undefined {
  const fields = deserializeIceCandidate(raw).candidate?.split(/\s+/);
  if (!fields?.[0].startsWith('candidate:') || fields[1] !== '1' || fields[2]?.toLowerCase() !== 'udp'
    || fields[6] !== 'typ' || fields[7] !== 'host') return;
  const address = normalizedIpAddress(fields[4]), port = Number(fields[5]);
  if (!address || !Number.isInteger(port) || port < 1024 || port > 65535) return;
  // The private adapter matches this host address against the actual bound
  // socket before passing authenticated incoming checks to the ICE agent.
  if (address.family === 'IPv6' && (ipv4Only || !/^(?:[23][\da-f]{3}|f[cd][\da-f]{2}):/.test(address.ip))) return;
  return endpoint(address.ip, port);
}

/** Owns only the supplementary route of a single meeting socket. The media controllers retain their PC. */
export class PunchCoordinator {
  private entries = new Map<string, PunchSession>();
  private ids = new Map<string, PunchSession>();
  private unsubscribe?: () => void;
  private listeners = new Set<() => void>();
  private records: PunchRecord[] = [];
  constructor(
    private identity: string,
    private host: () => ClientHost | undefined,
    private signal: (message: P2pPunchClientMessage) => void,
    private supportsNativeRounds: () => boolean = () => false,
    private personalTransport = false
  ) {}
  readonly history = () => this.records;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  register(
    peer: string,
    generation: string,
    role: Role,
    sdp: string,
    path: PunchPath,
    ipv4Only: boolean,
    remoteSdp?: string,
    retryRound?: PunchRetryRound
  ) {
    const host = this.host(),
      local = bundleCredentials(sdp);
    if (!host || !local) return;
    this.release(peer, generation);
    const previous = this.matching(peer);
    // One playing route and one replacement can own native UDP sockets.
    for (const stale of previous.slice(0, Math.max(0, previous.length - 1))) this.finish(stale, 'generation-replaced');
    const session: PunchSession = {
      peer,
      generation,
      role,
      local,
      path,
      ipv4Only,
      host,
      roundDeadline: Date.now() + capabilityTimeoutMs,
      cooldownMs: shortCooldownMs,
      retryRound,
      nativeRetryRound: retryRound && remoteSdp && this.supportsNativeRounds()
        && supportsNativeProbeRounds(remoteSdp) ? retryRound : undefined,
      wirePackets: 0,
      dtlsPackets: 0,
      remote: remoteSdp ? bundleCredentials(remoteSdp) : undefined,
      remoteSync: !!remoteSdp && supportsPunchSync(remoteSdp),
      remotePaths: !!remoteSdp && supportsPunchPaths(remoteSdp),
      localIce: this.personalTransport && host.platform === 'windows' && role === 'sharer' ? new Set() : undefined
    };
    this.entries.set(punchKey(peer, generation), session);
    if (session.localIce) {
      const media = sdp.split(/\r?\nm=/)[local.index + 1];
      for (const line of media?.split(/\r?\n/) ?? []) {
        if (line.startsWith('a=candidate:')) this.noteLocalIce(peer, generation, line.slice(2));
      }
    }
    session.startup = setTimeout(() => this.finish(session, 'capability-timeout'), capabilityTimeoutMs);
    this.unsubscribe ??= host.subscribe((message) => {
      if (message.event === 'p2p.event' && record(message.data)) this.native(message.data);
      if (message.event === 'p2p.reset')
        this.reset(message.reason === 'network-changed' ? 'network-changed' : 'transport-closed');
    });
  }

  registered(peer: string, generation?: string) {
    return !!generation && this.entries.has(punchKey(peer, generation));
  }
  active(peer: string, generation?: string) {
    return this.matching(peer, generation).some(session => {
      if (session.media) return false;
      const until = session.hit ? session.hit.at + candidateCheckMs
        : session.probeDeadline ?? (session.ipv4Only ? session.roundDeadline : undefined);
      return until !== undefined && Date.now() < until;
    });
  }

  ipv4RecoveryUntil(peer: string, generation?: string): number | undefined {
    const until = Math.max(0, ...this.matching(peer, generation)
      .map(session => session.media || !session.ipv4Only ? 0 : session.roundDeadline));
    return until > Date.now() ? until : undefined;
  }

  roundWindow(peer: string, generation: string): PunchRoundWindow | undefined {
    const session = this.entries.get(punchKey(peer, generation));
    if (!session) return;
    return {
      until: session.roundDeadline,
      retryAt: (session.firstRoundEndsAt === undefined ? Date.now()
        : Math.max(session.firstRoundEndsAt, session.roundDeadline)) + session.cooldownMs
    };
  }

  nativeDirectPath(peer: string, generation: string, adapterAddress: string, adapterPort: number) {
    const hit = this.entries.get(punchKey(peer, generation))?.hit;
    if (!hit?.peerIp || !hit.peerPort || hit.port !== adapterPort || !sameAddress(adapterAddress, hit.ip)) return;
    return { localAddress: hit.ip, remoteAddress: hit.peerIp, remotePort: hit.peerPort };
  }

  noteLocalIce(peer: string, generation: string | undefined, candidate: string): void {
    if (!generation) return;
    const session = this.entries.get(punchKey(peer, generation));
    const local = session?.localIce;
    if (!local || local.size >= 8 || session.active) return;
    const init = deserializeIceCandidate(candidate);
    if ((init.sdpMid != null && init.sdpMid !== session.local.mid)
      || (init.sdpMLineIndex != null && init.sdpMLineIndex !== session.local.index)) return;
    const address = localUdpEndpoint(candidate, session.ipv4Only);
    if (address) local.add(address);
  }

  answer(peer: string, generation: string, sdp: string) {
    const entry = this.entries.get(punchKey(peer, generation));
    if (entry?.role === 'sharer') {
      if (entry.remote) return false;
      entry.remote = bundleCredentials(sdp);
      entry.remoteSync = supportsPunchSync(sdp);
      entry.remotePaths = supportsPunchPaths(sdp);
      if (entry.ipv4Only && entry.advertisedNativeRounds) {
        entry.nativeRetryRound = ([2, 3] as const).find(round => sdpSessionLines(sdp).includes(nativeRoundAttribute + round));
      }
    }
    return true;
  }

  describe(peer: string, generation: string | undefined, type: 'offer' | 'answer', sdp: string): string {
    const entry = generation && this.entries.get(punchKey(peer, generation));
    if (!entry) return sdp;
    if ((type === 'offer' || entry.remoteSync) && !supportsPunchSync(sdp)) {
      sdp = addSessionAttribute(sdp, P2P_PUNCH_SYNC_ATTRIBUTE);
    }
    if ((type === 'offer' || entry.remotePaths) && !supportsPunchPaths(sdp)) {
      sdp = addSessionAttribute(sdp, P2P_PUNCH_PATHS_ATTRIBUTE);
    }
    if (type === 'offer' && this.supportsNativeRounds()) {
      const offer = addSessionAttribute(sdp, nativeRoundCapability);
      entry.advertisedNativeRounds = offer !== sdp;
      return offer;
    }
    return type === 'answer' && entry.nativeRetryRound
      ? addSessionAttribute(sdp, nativeRoundAttribute + entry.nativeRetryRound) : sdp;
  }
  deferEnd(peer: string, generation: string | undefined, deliver: () => void, local = false) {
    const session = generation && this.entries.get(punchKey(peer, generation));
    if (!session || session.injected) return false;
    if (local) session.localEnd = deliver;
    else session.endOfCandidates = deliver;
    return true;
  }

  receive(message: P2pPunchServerMessage) {
    const peer = this.identity === message.sharer ? message.viewer : message.sharer;
    const session = this.entries.get(punchKey(peer, message.generation));
    if (
      !session ||
      (session.role === 'sharer' ? message.sharer : message.viewer) !== this.identity
    )
      return;
    if (message.type === 'punch-start') {
      if (session.id || this.ids.has(message.sessionId)) return;
      session.id = message.sessionId;
      // Outer bound for legacy workers. Actual retry times follow probe-start.
      session.probeDeadline = Date.now() + 345_000;
      session.roundDeadline = Date.now() + samplingTimeoutMs;
      this.ids.set(session.id, session);
      if (!session.remote) {
        this.finish(session, 'ice-credentials');
        return;
      }
      this.log(session, 'sampling');
      clearTimeout(session.startup);
      // Give ordinary ICE the first opportunity, including a usable global IPv6 host pair.
      session.startup = setTimeout(() => {
        void this.start(session, message);
      }, 600);
    } else if (message.sessionId === session.id) {
      if (message.type === 'punch-stop') {
        if (message.reason !== 'signaling-disconnected' || !session.media) this.finish(session, message.reason, false);
      } else if (message.type === 'punch-sync') {
        this.syncStep(session, message.step);
      } else if (!session.groupsReceived) {
        session.groupsReceived = true;
        const routes = session.path.ipv6Candidates;
        const groups = message.groups.filter(group =>
          !routes || !('host' in group) || routes.allowAddress('remote', group.samples[0].ip));
        const localIds = message.localIds.filter(id => {
          const address = session.localIpv6?.get(id);
          return !routes || !address || routes.allowAddress('local', address);
        });
        // Only use addresses approved by the server. When this generation
        // would repeat the playing path, ordinary ICE may still find another.
        if (!groups.length || !localIds.length) {
          this.finish(session, 'no-alternate-path');
          return;
        }
        const targets = { groups, localIds };
        if (message.sync === 1 && session.remoteSync && session.groupsSent && groups.some(g => g.family === 4)) {
          this.beginSync(session, targets, message.syncReport === 1 && !!session.remotePaths);
        } else this.probe(session, targets);
      }
    }
  }

  private probe(session: PunchSession, targets: PeerTargets, detail?: string, delayMs = 0, rttMs?: number) {
    if (!this.owns(session)) return;
    if (session.sync?.report) {
      const outcome = rttMs !== undefined ? 'initiator' : detail === 'DCUtR sync' ? 'responder' : 'timeout';
      session.syncResult = { outcome, startedAt: session.sync.startedAt, rttMs, delayMs };
    }
    clearTimeout(session.sync?.timer);
    session.sync = undefined;
    const families = [...new Set(targets.groups.map(group => 'IPv' + group.family))].join(' + ');
    this.log(session, 'probing', detail ? families + ' · ' + detail : families);
    if (session.active) this.command(session, { op: 'peer', ...targets, ...(session.nativeDelay && delayMs > 0 && { delayMs }) });
    else session.earlyPeer = targets;
  }

  private sendSync(session: PunchSession, step: PunchSyncStep) {
    if (!session.id) return;
    this.signal({ type: 'punch-sync', sessionId: session.id, generation: session.generation, to: session.peer, step });
  }

  // DCUtR timing over our authenticated signaling relay. Both peers already
  // have verified destinations, so the three control frames carry no IPs.
  private beginSync(session: PunchSession, targets: PeerTargets, report: boolean) {
    const initiator = session.role === 'sharer';
    session.sync = {
      targets, report, next: initiator ? 'accept' : 'connect', startedAt: performance.now(),
      timer: setTimeout(() => this.probe(session, targets, 'DCUtR timeout'), P2P_PUNCH_SYNC_TIMEOUT_MS)
    };
    if (initiator) this.sendSync(session, 'connect');
  }

  private syncStep(session: PunchSession, step: PunchSyncStep) {
    const sync = session.sync;
    if (!sync || step !== sync.next) return;
    const elapsed = performance.now() - sync.startedAt;
    if (elapsed >= P2P_PUNCH_SYNC_TIMEOUT_MS) {
      this.probe(session, sync.targets, 'DCUtR timeout');
    } else if (step === 'connect') {
      sync.next = 'sync';
      this.sendSync(session, 'accept');
    } else if (step === 'sync') {
      this.probe(session, sync.targets, 'DCUtR sync');
    } else {
      sync.next = 'waiting';
      this.sendSync(session, 'sync');
      if (!this.owns(session)) return;
      const delay = Math.max(0, Math.min(Math.round(elapsed / 2), P2P_PUNCH_SYNC_MAX_DELAY_MS,
        Math.floor(P2P_PUNCH_SYNC_TIMEOUT_MS - elapsed)));
      const detail = 'DCUtR RTT ' + Math.round(elapsed) + ' ms · +' + delay + ' ms';
      // Prefer the worker's monotonic timer over throttled background WebViews.
      if (!delay || session.nativeDelay) this.probe(session, sync.targets, detail, delay, Math.round(elapsed));
      else {
        clearTimeout(sync.timer);
        sync.timer = setTimeout(() => this.probe(session, sync.targets, detail, delay, Math.round(elapsed)), delay);
      }
    }
  }

  private async start(session: PunchSession, message: Extract<P2pPunchServerMessage, { type: 'punch-start' }>) {
    const initial = await session.path.inspect().catch((): PunchPathSnapshot => ({ path: 'unknown' }));
    if (!this.owns(session) || !session.remote) return;
    if (initial.path === 'direct') {
      this.log(session, 'direct', normalizedIpAddress(initial.ip)?.family);
      this.finish(session, 'standard-direct', true, false);
      return;
    }
    session.active = true;
    this.command(session, {
      op: 'start',
      role: session.role,
      key: message.secret,
      stun: message.stunUrls,
      witness: message.witness,
      localUfrag: session.local.ufrag,
      ...(session.localIce?.size && { localPwd: session.local.pwd, localIce: [...session.localIce] }),
      remoteUfrag: session.remote.ufrag,
      remotePwd: session.remote.pwd,
      ipv4Only: session.ipv4Only,
      ...(session.nativeRetryRound ? { retryRound: session.nativeRetryRound } : {})
    });
    if (session.earlyPeer) this.command(session, { op: 'peer', ...session.earlyPeer });
    session.poll = setInterval(() => {
      void this.inspect(session);
    }, 500);
  }

  private async inspect(session: PunchSession) {
    if (session.pending) return;
    session.pending = true;
    try {
      const stats = await session.path.inspect();
      if (!this.owns(session)) return;
      const hit = session.hit;
      if (!hit) {
        if (stats.path === 'direct') {
          this.log(session, 'direct', normalizedIpAddress(stats.ip)?.family);
          this.finish(session, 'standard-direct', true, false);
        }
        return;
      }
      // A temporarily unreadable pair is not evidence that the playing adapter was replaced.
      if (session.media && (stats.path === 'unknown' || (stats.path === 'direct' && (!stats.ip || stats.port === undefined)))) return;
      if (stats.path !== 'direct' || !sameAddress(stats.ip, hit.ip) || stats.port !== hit.port) {
        if (session.selected) {
          this.log(session, 'fallback', stats.path === 'relay' ? 'ice-selected-relay' : 'ice-pair-changed');
        }
        session.selected = session.media = session.control = false;
        session.video = undefined;
        session.previousWire = undefined;
        if (
          Date.now() - hit.at > candidateCheckMs &&
          (stats.path === 'relay' ||
            (stats.path === 'direct' && stats.ip && stats.port) ||
            (!session.wirePackets && !session.dtlsPackets))
        )
          this.finish(session, 'candidate-not-selected');
        return;
      }
      if (!session.selected) {
        this.log(session, 'selected', endpoint(hit.ip, hit.port));
        session.selected = true;
      }
      const packets = stats.dataVideo ? session.dtlsPackets : session.wirePackets;
      if (
        !session.media &&
        session.previousWire !== undefined &&
        packets > session.previousWire &&
        session.video !== undefined &&
        stats.video !== undefined &&
        stats.video > session.video
      ) {
        this.log(
          session,
          'media',
          (session.role === 'viewer' ? 'video-decoded' : 'video-sent') +
            ', UDP +' +
            (packets - session.previousWire)
        );
        session.media = true;
      }
      // Compare both counters against selection time. Screen frames and native one-second samples can arrive on different ticks.
      session.video ??= stats.video;
      session.previousWire ??= packets;
      if (stats.control && !session.control && session.media) this.log(session, 'control');
      session.control = stats.control && session.media;
    } catch {
      /* Stats can be temporarily unavailable during nomination. */
    } finally {
      session.pending = false;
    }
  }

  private reportProbeStart(session: PunchSession, cooldownMs?: number) {
    if (!session.syncResult || !session.id) return;
    const { startedAt, ...result } = session.syncResult;
    session.syncResult = undefined;
    const startMs = Math.round(performance.now() - startedAt);
    if (startMs < 0 || startMs > 30_000) return;
    this.signal({ type: 'punch-sync-result', generation: session.generation, sessionId: session.id, to: session.peer,
      ...result, startMs, round: session.nativeRetryRound ?? session.retryRound ?? 1, cooldownMs });
  }

  private native(message: NativeCommand) {
    const session = typeof message.id === 'string' ? this.ids.get(message.id) : undefined;
    if (!session?.id || !session.active || !session.remote) return;
    if (!session.ipv4Only && !session.groupsSent && (message.event === 'samples' || message.event === 'ipv6-status')) {
      const ipv6Status = ipv6SamplingStates.find(state => state === message.ipv6Status);
      if (ipv6Status) {
        this.records = this.records.map(row => row.id === session.id && row.stage === 'sampling'
          ? { ...row, ipv6Status } : row);
        for (const listen of this.listeners) listen();
      }
    }
    switch (message.event) {
      case 'samples':
        if (!session.groupsSent && Array.isArray(message.groups)) {
          session.groupsSent = true;
          session.nativeDelay = message.probeDelay === 1;
          if (session.path.ipv6Candidates) {
            session.localIpv6 = new Map();
            for (const group of message.groups as P2pPunchGroup[]) {
              if (group?.family === 6 && 'host' in group && group.samples?.[0]?.ip) {
                session.localIpv6.set(group.id, group.samples[0].ip);
              }
            }
          }
          this.signal({
            type: 'punch-samples',
            to: session.peer,
            generation: session.generation,
            sessionId: session.id,
            groups: message.groups as P2pPunchGroup[]
          });
        }
        break;
      case 'probe-start': {
        if (message.round === (session.nativeRetryRound ?? 1)) {
          if (session.firstRoundEndsAt === undefined) {
            session.firstRoundEndsAt = Date.now() + firstRoundMs;
            session.roundDeadline = session.firstRoundEndsAt;
          }
          // Only the cone-to-cone branch is known to use the shorter cooldown.
          if (typeof message.cooldownMs === 'number' && mappingCooldowns.includes(message.cooldownMs)) {
            session.cooldownMs = message.cooldownMs;
          } else if (message.family === 4 && message.mode !== 'cone-cross-send' && message.mode !== 'cone-cross-bind') {
            session.cooldownMs = legacyCooldownMs;
          }
        }
        this.reportProbeStart(session, session.cooldownMs);
        const { localSamples, localPorts, peerSamples, peerPorts } = message;
        const round = [message.mode, message.family && 'IPv' + message.family,
          message.round && '#' + (session.nativeRetryRound ?? session.retryRound ?? message.round)].filter(Boolean).join(' ');
        const counts = [localSamples, localPorts, peerSamples, peerPorts].every(n =>
          typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 8);
        this.log(session, 'round', counts ? `${round} · STUN local ${localSamples}/${localPorts}, peer ${peerSamples}/${peerPorts}` : round);
        break;
      }
      case 'probe-hit':
        this.reportProbeStart(session);
        if (!session.responded) {
          session.responded = true;
          session.roundDeadline = Date.now() + preflightMs;
          this.log(
            session,
            'hit',
            typeof message.peerIp === 'string' && typeof message.peerPort === 'number'
              ? endpoint(message.peerIp, message.peerPort)
              : undefined
          );
        }
        break;
      case 'hit': {
        if (
          session.hit ||
          typeof message.ip !== 'string' ||
          !/^[0-9a-f:.]{2,45}$/i.test(message.ip) ||
          typeof message.port !== 'number' ||
          !Number.isInteger(message.port) ||
          message.port < 1 ||
          message.port > 65535
        )
          return;
        const peerIp = typeof message.peerIp === 'string' && /^[0-9a-f:.]{2,45}$/i.test(message.peerIp)
          ? message.peerIp : undefined;
        const peerPort = typeof message.peerPort === 'number' && Number.isInteger(message.peerPort)
          && message.peerPort > 0 && message.peerPort <= 65535 ? message.peerPort : undefined;
        session.hit = { ip: message.ip, port: message.port, at: Date.now(), peerIp, peerPort };
        session.roundDeadline = session.hit.at + candidateCheckMs;
        this.log(
          session,
          session.responded ? 'qualified' : 'hit',
          typeof message.peerIp === 'string' && typeof message.peerPort === 'number'
            ? endpoint(message.peerIp, message.peerPort)
            : undefined
        );
        const candidate = {
          candidate: 'candidate:baba1 1 udp 1677721599 ' + message.ip + ' ' + message.port + ' typ host',
          sdpMid: session.remote.mid,
          sdpMLineIndex: session.remote.index,
          usernameFragment: session.remote.ufrag
        };
        void Promise.resolve()
          .then(() => {
            if (this.owns(session)) return session.path.add(candidate);
          })
          .then(() => {
            if (!this.owns(session)) return;
            session.injected = true;
            session.endOfCandidates?.();
            session.endOfCandidates = undefined;
            session.localEnd?.();
            session.localEnd = undefined;
          })
          .catch(() => this.finish(session, 'candidate-rejected'));
        break;
      }
      case 'media':
        if (
          message.direction !== (session.role === 'viewer' ? 'in' : 'out') ||
          typeof message.packets !== 'number' ||
          !Number.isSafeInteger(message.packets)
        )
          return;
        if (message.kind === 'rtp') session.wirePackets = Math.max(session.wirePackets, message.packets);
        if (message.kind === 'dtls' || message.kind === 'dtls-app')
          session.dtlsPackets = Math.max(session.dtlsPackets, message.packets);
        break;
      case 'closed':
        this.finish(session, typeof message.reason === 'string' ? message.reason : 'transport-closed');
    }
  }

  release(peer: string, generation?: string, reason = 'session-ended') {
    for (const session of this.matching(peer, generation)) this.finish(session, reason);
  }
  pauseSignaling(peer?: string): void {
    const sessions = peer === undefined ? [...this.entries.values()] : this.matching(peer);
    for (const session of sessions) {
      if (!session.media) this.finish(session, 'signaling-disconnected', false);
    }
  }
  reset(reason: string) {
    for (const session of [...this.entries.values()]) this.finish(session, reason);
  }
  close(reason = 'meeting-ended') {
    this.reset(reason);
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private matching(peer: string, generation?: string): PunchSession[] {
    if (generation === undefined) return [...this.entries.values()].filter(session => session.peer === peer);
    const match = this.entries.get(punchKey(peer, generation));
    return match ? [match] : [];
  }

  private owns(session: PunchSession): boolean {
    return this.entries.get(punchKey(session.peer, session.generation)) === session;
  }

  private finish(session: PunchSession, reason: string, notify = true, report = true) {
    if (!this.owns(session)) return;
    this.entries.delete(punchKey(session.peer, session.generation));
    clearTimeout(session.startup);
    clearTimeout(session.sync?.timer);
    session.sync = undefined;
    clearInterval(session.poll);
    if (session.id) {
      this.ids.delete(session.id);
      if (report) this.log(session, 'fallback', reason);
      if (session.active)
        void session.host
          .request('p2p.command', { command: { op: 'stop', id: session.id } })
          .catch(() => undefined);
      if (notify)
        this.signal({
          type: 'punch-cancel',
          to: session.peer,
          sessionId: session.id,
          generation: session.generation
        });
    }
    session.endOfCandidates?.();
    session.localEnd?.();
  }
  private command(session: PunchSession, fields: NativeCommand) {
    void session.host
      .request('p2p.command', { command: { ...fields, id: session.id } })
      .catch(() => this.finish(session, 'bridge-unavailable'));
  }
  private log(session: PunchSession, stage: Stage, detail?: string) {
    if (!session.id) return;
    this.record({ id: session.id, peer: session.peer, generation: session.generation, stage, detail });
  }

  recordQualityProbe(record: DirectQualityRecord): void {
    this.record(record);
  }

  private record(record: Omit<PunchRecord, 'at'>): void {
    this.records = [...this.records.slice(-255), { ...record, at: Date.now(), detail: record.detail?.slice(0, 100) }];
    for (const listen of this.listeners) listen();
  }
}
