import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import type { WebSocket } from '@fastify/websocket';
import {
  P2P_MESSAGE_MAX_BYTES, PersonalClientMessageSchema, personalEncoderErrorReason, rtpLossCountsConsistent,
  type PersonalClientMessage, type PersonalDevice, type PersonalDiagnostics, type PersonalServerMessage, type VerifyPersonalHost,
  type P2pPunchGroup, type P2pPunchServerMessage, type VerifyPersonalTransport
} from '@meeting/contracts';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import type { FastifyBaseLogger } from 'fastify';

import type { AppConfig } from '../config.js';
import { createPunchCoordinator, type PunchCoordinator } from '../p2p/punch-coordinator.js';
import { handoverAttempt, handoverParent, RouteHandover, turnDescription } from '../p2p/route-handover.js';
import { publicIp, type PunchWitness } from '../p2p/punch-witness.js';
import type { AccountSession, PersonalDeviceRecord } from '../repositories/sqlite-account-repository.js';
import { hashSessionToken } from '../security/session-token.js';
import type { AccountService } from '../services/account-service.js';
import { createTurnCredentials, configuredStunUrls } from '../services/turn-credentials.js';

interface Connection {
  socket: WebSocket;
  punchRequested: boolean;
  handoverRequested: boolean;
  qualityHandoverRequested: boolean;
  resumeRequested: boolean;
  diagnosticsRequested: boolean;
  rtpLossRequested: boolean;
  ipv6StatusRequested: boolean;
  nativeStartupErrorsRequested: boolean;
  diagnosticReport?: { sessionId: string; sentAt: number; final: boolean };
  endedDiagnostic?: { sessionId: string; role: 'host' | 'viewer'; until: number };
  detachedUntil?: number;
  observedIp?: string;
  auth: AccountSession;
  device?: PersonalDeviceRecord;
  acceptsControl: boolean;
  session?: LiveSession;
  helloDeadline: number;
  nextPingAt: number;
  waitingForPong: boolean;
  windowStartedAt: number;
  messageCount: number;
}

interface PunchTransport {
  generation: string;
  devices: Map<Connection, { hash?: Buffer; expiresAt: number; verified: boolean }>;
}

interface LiveSession {
  id: string;
  host: Connection;
  viewer: Connection;
  relayOnly: boolean;
  punch: boolean;
  resumable?: true;
  locked?: boolean;
  generation?: string;
  enhancedOffer?: string;
  requestedRoute?: 'turn' | 'ipv4-direct';
  handover?: RouteHandover;
  supplementalEnhanced?: string;
  transports: Map<string, PunchTransport>;
  hostStunRetries?: Map<string, boolean>;
  preferredHostStun?: string;
  ticket?: { hash: Buffer; expiresAt: number };
  leaseProof?: Buffer;
}

type EndReason = Extract<PersonalServerMessage, { type: 'ended' }>['reason'];
type ErrorCode = Extract<PersonalServerMessage, { type: 'error' }>['code'];

const closeCode = { unauthorized: 4003, revoked: 4004, replaced: 4009, invalid: 1008, retryLater: 1013 };
const clientMessage = TypeCompiler.Compile(PersonalClientMessageSchema);
const maxAccountConnections = 32;
const maxConnections = 512;
const messageWindowMs = 10_000;
const maxMessagesPerWindow = 160;
const pingIntervalMs = 15_000;
const ticketTtlMs = 60_000;
const reconnectGraceMs = 20_000;

export class PersonalSignalingRegistry {
  private punch?: PunchCoordinator;
  private readonly sockets = new Set<Connection>();
  private readonly devices = new Map<string, Connection>();
  private readonly sessions = new Map<string, LiveSession>();
  private readonly heartbeat: NodeJS.Timeout;

  constructor(
    private readonly accounts: AccountService,
    private readonly config: AppConfig,
    private readonly log: FastifyBaseLogger
  ) {
    this.heartbeat = setInterval(() => this.sweep(), 5_000);
    this.heartbeat.unref();
  }

  configurePunch(stunUrls: string[], witness?: PunchWitness): void {
    this.punch = createPunchCoordinator(stunUrls, witness, (id, device) => {
      const session = this.sessions.get(id), connection = this.devices.get(device);
      if (!session || session.relayOnly || !connection || !connection.punchRequested || connection.device?.platform === 'browser'
        || (session.host !== connection && session.viewer !== connection)) return;
      return { observedIp: connection.observedIp, isActive: () => this.eligibleDevice(session, connection) };
    }, (id, device, msg) => {
      try { return this.sendPunch(id, device, msg); } catch { return false; }
    }, (sessionId, binding, role, submitted, verified, stunUrls) => {
      const summarize = (groups: P2pPunchGroup[]) => groups.map(group => ({ family: group.family,
        reflectors: [...new Set(group.samples.map(sample => sample.server))],
        ports: new Set(group.samples.map(sample => sample.port)).size }));
      this.log.info({ event: 'personal_punch_samples', sessionId, punchId: binding.sessionId, role,
        submitted: summarize(submitted), verified: summarize(verified) }, 'Personal remote control STUN samples');
      const session = this.sessions.get(sessionId);
      if (role === 'host' && session?.handover) this.noteHostStunAlternatives(session, submitted, verified, stunUrls);
    }, (sessionId, binding, data) => this.log.info({
      event: 'personal_punch_sync', sessionId, punchId: binding.sessionId, ...data
    }, 'Personal DCUtR'));
  }

  private noteHostStunAlternatives(session: LiveSession, submitted: P2pPunchGroup[], verified: P2pPunchGroup[],
    stunUrls: readonly string[]): void {
    const verifiedIpv4 = verified.filter(group => group.family === 4);
    if (!verifiedIpv4.length) return;
    const knownAddresses = new Set(verifiedIpv4.map(group => group.samples[0].ip));
    const knownReflectors = new Set(verifiedIpv4.flatMap(group => group.samples.map(sample => sample.server)));
    const alternateReflectors = new Set<number>();
    const firstByAddress = new Map<string, number>();
    for (const group of submitted) {
      const ip = group.family === 4 && publicIp(group.samples[0]?.ip);
      if (!ip || knownAddresses.has(ip)) continue;
      for (const sample of group.samples) {
        if (!stunUrls[sample.server] || knownReflectors.has(sample.server) || publicIp(sample.ip) !== ip) continue;
        alternateReflectors.add(sample.server);
        firstByAddress.set(ip, Math.min(firstByAddress.get(ip) ?? sample.server, sample.server));
      }
    }
    if (!alternateReflectors.size) return;
    // Spend the limited retries on distinct exits first. Only configured STUN
    // URLs persist for ordinary ICE, never unverified addresses for punching.
    const preferred = new Set(firstByAddress.values());
    const order = [...alternateReflectors].sort((a, b) => Number(preferred.has(b)) - Number(preferred.has(a)) || a - b);
    const previous = session.hostStunRetries;
    const retries = new Map(order.map(index => [stunUrls[index], previous?.get(stunUrls[index]) ?? false]));
    for (const [url, used] of previous ?? []) if (!retries.has(url)) retries.set(url, used);
    session.hostStunRetries = retries;
  }

  attach(socket: WebSocket, auth: AccountSession, punchRequested = false, observedIp?: string,
    handoverRequested = false, qualityHandoverRequested = false, resumeRequested = false, diagnosticsRequested = false,
    rtpLossRequested = false, ipv6StatusRequested = false, nativeStartupErrorsRequested = false): void {
    const now = this.accounts.clock.now();
    const connection: Connection = {
      socket, auth, acceptsControl: false, punchRequested, observedIp, handoverRequested, qualityHandoverRequested, resumeRequested,
      ipv6StatusRequested, nativeStartupErrorsRequested, helloDeadline: now + messageWindowMs, nextPingAt: now + pingIntervalMs,
      waitingForPong: false, windowStartedAt: now, messageCount: 0, diagnosticsRequested, rtpLossRequested
    };
    socket.on('error', () => this.disconnect(connection));
    socket.on('close', () => this.disconnect(connection));
    socket.on('pong', () => { connection.waitingForPong = false; });
    socket.on('message', (raw, binary) => {
      try {
        this.receive(connection, String(raw), binary);
      } catch {
        this.log.error('Personal signaling message handling failed');
        this.disconnect(connection, 1011);
      }
    });

    const accountConnections = [...this.sockets].filter(candidate => this.accountId(candidate) === auth.account.id).length;
    if (this.sockets.size >= maxConnections || accountConnections >= maxAccountConnections) {
      socket.close(closeCode.retryLater);
      return;
    }
    this.sockets.add(connection);
  }

  deviceStatus(device: PersonalDeviceRecord): PersonalDevice {
    const connection = this.devices.get(device.id);
    const online = Boolean(connection && this.isLive(connection));
    return { ...device, online, acceptsControl: online && connection?.acceptsControl === true };
  }

  devicesChanged(accountId: string): void {
    for (const connection of this.devices.values()) {
      if (this.accountId(connection) === accountId && connection.auth.expiresAt > this.accounts.clock.now()) {
        this.send(connection, { type: 'devices-changed' });
      }
    }
  }

  disconnectAccountSession(tokenHash: string): void {
    for (const connection of new Set([...this.sockets, ...this.devices.values()])) {
      if (connection.auth.tokenHash === tokenHash) this.disconnect(connection, closeCode.unauthorized);
    }
  }

  disconnectDevice(accountId: string, deviceId: string): void {
    const connection = this.devices.get(deviceId);
    if (connection && this.accountId(connection) === accountId) this.disconnect(connection, closeCode.revoked);
    else this.devicesChanged(accountId);
  }

  verifyHost(input: VerifyPersonalHost): boolean {
    const session = this.currentHostSession(input);
    if (!session) return false;
    const ticket = session.ticket;
    if (!ticket || ticket.expiresAt <= this.accounts.clock.now()) return false;
    if (!this.matchesProof(ticket.hash, input.ticket)) return false;

    session.leaseProof = ticket.hash;
    session.ticket = undefined;
    return true;
  }

  renewHost(input: VerifyPersonalHost): boolean {
    const proof = this.currentHostSession(input, true)?.leaseProof;
    return proof !== undefined && this.matchesProof(proof, input.ticket);
  }

  private eligibleDevice(session: LiveSession, connection: Connection): boolean {
    const account = this.accountId(session.host);
    return connection.session === session && this.isBoundToAccount(connection, account) && this.accounts.isSessionActive(connection.auth)
      && !!this.accounts.findDevice(account, connection.device!.id);
  }

  verifyTransport(input: VerifyPersonalTransport, caller?: string): boolean {
    const session = this.sessions.get(input.sessionId), transport = session?.transports.get(input.punchId);
    if (!session?.punch || !session.leaseProof || !transport
      || (session.handover?.canRelay(transport.generation) ?? (session.generation === transport.generation)) === false || (caller !== undefined && caller !== this.accountId(session.host))) return false;
    const connection = input.role === 'sharer' ? session.host : session.viewer;
    if (connection.device?.id !== input.deviceId || !this.eligibleDevice(session, session.host) || !this.eligibleDevice(session, session.viewer)) return false;
    const ticket = transport.devices.get(connection);
    if (!ticket?.hash || ticket.expiresAt <= this.accounts.clock.now() || !this.matchesProof(ticket.hash, input.ticket)) return false;
    ticket.hash.fill(0);
    ticket.hash = undefined;
    ticket.verified = true;
    return true;
  }

  private clearTransport(session: LiveSession, id: string): void {
    for (const ticket of session.transports.get(id)?.devices.values() ?? []) ticket.hash?.fill(0);
    session.transports.delete(id);
  }

  private sendPunch(id: string, device: string, message: P2pPunchServerMessage): boolean {
    const session = this.sessions.get(id), connection = this.devices.get(device);
    if (!session?.punch || !connection || connection.session !== session) return false;
    if (message.type === 'punch-start') {
      let transport = session.transports.get(message.sessionId);
      if (!transport) {
        transport = { generation: message.generation, devices: new Map() };
        session.transports.set(message.sessionId, transport);
      }
      const transportTicket = randomBytes(32).toString('base64url');
      transport.devices.set(connection, { hash: Buffer.from(hashSessionToken(transportTicket), 'hex'),
        expiresAt: this.accounts.clock.now() + 30_000, verified: false });
      return this.send(connection, { type: 'punch', sessionId: id, message, transportTicket });
    }
    if (message.type === 'punch-stop') this.clearTransport(session, message.sessionId);
    return this.send(connection, { type: 'punch', sessionId: id, message });
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const connection of new Set([...this.sockets, ...this.devices.values()])) {
      this.disconnect(connection, 1001);
      connection.socket.terminate();
    }
  }

  private currentHostSession(input: VerifyPersonalHost, renewing = false): LiveSession | undefined {
    const session = this.sessions.get(input.sessionId);
    const authorized = (connection: Connection) => this.accounts.isSessionActive(connection.auth)
      && (this.isBoundToAccount(connection, input.accountId)
      || !!(renewing && session?.resumable && connection.detachedUntil && connection.detachedUntil > this.accounts.clock.now()
        && connection.device && this.devices.get(connection.device.id) === connection
        && this.accountId(connection) === input.accountId && this.accounts.findDevice(input.accountId, connection.device.id)));
    if (!session || session.host.device?.id !== input.deviceId
      || ![session.host, session.viewer].every(authorized)) return undefined;
    return session;
  }

  private isBoundToAccount(connection: Connection, accountId: string): boolean {
    return this.accountId(connection) === accountId
      && connection.device !== undefined
      && this.devices.get(connection.device.id) === connection
      && this.isLive(connection);
  }

  private matchesProof(hash: Buffer, raw: string): boolean {
    return timingSafeEqual(hash, Buffer.from(hashSessionToken(raw), 'hex'));
  }

  private receive(connection: Connection, raw: string, binary: boolean): void {
    if (!this.isLive(connection)) return;
    const now = this.accounts.clock.now();
    if (now - connection.windowStartedAt >= messageWindowMs) {
      connection.windowStartedAt = now;
      connection.messageCount = 0;
    }
    if (binary || ++connection.messageCount > maxMessagesPerWindow) {
      this.disconnect(connection, closeCode.invalid);
      return;
    }

    let message: unknown;
    try { message = JSON.parse(raw); }
    catch { this.disconnect(connection, closeCode.invalid); return; }
    if (!clientMessage.Check(message)) {
      this.disconnect(connection, closeCode.invalid);
      return;
    }

    if (!connection.device) {
      if (message.type === 'hello' && now < connection.helloDeadline) this.hello(connection, message);
      else this.disconnect(connection, closeCode.invalid);
      return;
    }

    if (message.type === 'availability') {
      const acceptsControl = connection.device.platform === 'windows' && message.acceptsControl;
      if (connection.acceptsControl !== acceptsControl) {
        connection.acceptsControl = acceptsControl;
        this.devicesChanged(this.accountId(connection));
      }
    } else if (message.type === 'connect') {
      this.connect(connection, message.targetId, message.relayOnly);
    } else if (message.type === 'diagnostics') {
      this.recordDiagnostics(connection, message, now);
    } else if (message.type === 'hello') {
      this.disconnect(connection, closeCode.invalid);
    } else {
      this.relay(connection, message);
    }
  }

  private hello(connection: Connection, input: Extract<PersonalClientMessage, { type: 'hello' }>): void {
    const accountId = this.accountId(connection);
    const device = this.accounts.bindDevice(accountId, input.deviceId, input.key);
    if (!device) {
      this.error(connection, 'forbidden');
      this.disconnect(connection, closeCode.unauthorized);
      return;
    }

    const previous = this.devices.get(device.id);
    const session = previous?.session;
    const canResume = connection.resumeRequested && session?.resumable && session.leaseProof
      && input.resumeSessionId === session.id && previous?.auth.tokenHash === connection.auth.tokenHash
      && (previous.detachedUntil === undefined || previous.detachedUntil > this.accounts.clock.now())
      && this.accounts.isSessionActive(previous.auth);
    if (previous && canResume) {
      this.disconnect(previous);
      previous.socket.close(closeCode.replaced);
      if (session.host === previous) session.host = connection;
      else session.viewer = connection;
      previous.session = undefined;
      connection.session = session;
    } else if (previous) this.disconnect(previous, closeCode.replaced, false);
    connection.device = device;
    connection.acceptsControl = device.platform === 'windows' && input.acceptsControl;
    this.devices.set(device.id, connection);
    this.send(connection, { type: 'ready', ...(canResume && { resumedSessionId: session.id }),
      ...(connection.diagnosticsRequested && { diagnostics: true, ...(connection.rtpLossRequested && { rtpLoss: true }),
        ...(connection.ipv6StatusRequested && { ipv6Status: true }),
        ...(connection.nativeStartupErrorsRequested && { nativeStartupErrors: true }) }) });
    if (canResume && this.sockets.has(session.host) && this.sockets.has(session.viewer)) {
      if (session.locked) this.send(session.viewer, { type: 'desktop-lock', sessionId: session.id, locked: true });
      for (const member of [session.host, session.viewer]) {
        this.send(member, { type: 'session-network', sessionId: session.id, state: 'resumed' });
      }
    }
    this.devicesChanged(accountId);
  }

  private connect(viewer: Connection, targetId: string, relayOnly: boolean): void {
    const accountId = this.accountId(viewer);
    const viewerId = viewer.device?.id;
    const target = this.accounts.findDevice(accountId, targetId);
    if (!viewerId || viewerId === targetId || !target) {
      this.error(viewer, 'forbidden');
      return;
    }
    const host = this.devices.get(targetId);
    if (!host || !this.isLive(host)) {
      this.error(viewer, 'offline');
      return;
    }
    if (target.platform !== 'windows') {
      this.error(viewer, 'unavailable');
      return;
    }
    if (viewer.session || host.session) {
      this.error(viewer, 'busy');
      return;
    }
    if (!host.acceptsControl) {
      this.error(viewer, 'unavailable');
      return;
    }

    const viewerRecord = this.accounts.findDevice(accountId, viewerId);
    if (!viewerRecord) {
      this.error(viewer, 'forbidden');
      return;
    }

    const rawTicket = randomBytes(32).toString('base64url');
    const sessionId = randomUUID();
    const now = this.accounts.clock.now();
    const qualitySupported = host.qualityHandoverRequested && viewer.qualityHandoverRequested;
    const session: LiveSession = {
      id: sessionId, host, viewer, relayOnly, punch: false, transports: new Map(),
      ...(host.resumeRequested && viewer.resumeRequested && { resumable: true as const }),
      handover: !relayOnly && host.handoverRequested && viewer.handoverRequested ? new RouteHandover(qualitySupported) : undefined,
      ticket: { hash: Buffer.from(hashSessionToken(rawTicket), 'hex'), expiresAt: now + ticketTtlMs }
    };
    this.sessions.set(sessionId, session);
    host.session = session;
    viewer.session = session;
    session.punch = !!this.punch?.available(sessionId, targetId) && this.punch.available(sessionId, viewerId);
    const capabilities = { ...(session.punch && { punch: true as const }), ...(session.resumable && { resumable: true as const }),
      ...(session.handover && { routeHandover: true as const,
        ...(qualitySupported && { qualityHandover: true as const }) }) };

    const sentHost = this.send(host, {
      type: 'session', sessionId, role: 'host', peer: this.deviceStatus(viewerRecord), relayOnly, ...capabilities,
      iceServers: this.iceServers(sessionId, targetId), ticket: rawTicket
    });
    const sentViewer = this.send(viewer, {
      type: 'session', sessionId, role: 'viewer', peer: this.deviceStatus(target), relayOnly, ...capabilities,
      iceServers: this.iceServers(sessionId, viewerId)
    });
    if (!sentHost || !sentViewer) this.end(session, 'offline');
  }

  private iceServers(sessionId: string, deviceId: string, preferredStun?: string): Extract<PersonalServerMessage, { type: 'ice-servers' }>['iceServers'] {
    const urls = configuredStunUrls(this.config);
    return [
      { urls: preferredStun ? [...new Set([preferredStun, ...urls])] : urls },
      { urls: this.config.p2pTurnUrls, ...createTurnCredentials({
        secret: this.config.p2pTurnSecret, participantIdentity: 'personal-' + sessionId + '-' + deviceId,
        ttlSeconds: this.config.p2pTurnTtlSeconds, nowSeconds: this.accounts.clock.now() / 1_000
      }) }
    ];
  }

  private recordDiagnostics(connection: Connection, report: PersonalDiagnostics, now: number): void {
    if (!connection.diagnosticsRequested || !connection.device || !this.isBoundToAccount(connection, this.accountId(connection))) return;
    const { sessionId, final } = report;
    const punch = report.punch.map(({ ipv6Status, ...entry }) =>
      connection.ipv6StatusRequested && entry.stage === 'sampling' && ipv6Status ? { ...entry, ipv6Status } : entry);
    const session = connection.session;
    const ended = connection.endedDiagnostic;
    const role = session?.id === sessionId ? (session.host === connection ? 'host' : 'viewer')
      : final && ended?.sessionId === sessionId && now < ended.until ? ended.role : undefined;
    if (!role) return;
    const events = report.events.map(({ reason, ...entry }) => {
      const allowed = entry.event === 'native-encoder-error'
        && personalEncoderErrorReason(reason, role === 'host' && connection.nativeStartupErrorsRequested);
      return allowed ? { ...entry, reason: allowed } : entry;
    });
    const rtpLossWindows = role === 'host' && connection.rtpLossRequested
      ? report.rtpLossWindows?.filter(rtpLossCountsConsistent) : undefined;
    if (!events.length && !punch.length && !rtpLossWindows?.length) return;
    const previous = connection.diagnosticReport;
    if (previous?.sessionId === sessionId && (previous.final || (!final && now - previous.sentAt < 5_000))) return;
    connection.diagnosticReport = { sessionId, sentAt: now, final };
    if (final && ended?.sessionId === sessionId) connection.endedDiagnostic = undefined;
    this.log.info({ event: 'personal_remote_diagnostics', sessionId, role, platform: connection.device.platform,
      deviceSuffix: connection.device.id.slice(-6),
      final, events, punch, ...(rtpLossWindows?.length && { rtpLossWindows }) }, 'Personal remote control diagnostics');
  }

  private relay(sender: Connection, message: Exclude<PersonalClientMessage, { type: 'hello' | 'availability' | 'connect' | 'diagnostics' }>): void {
    const session = sender.session;
    if (!session || message.sessionId !== session.id || !sender.device) {
      this.error(sender, 'forbidden');
      return;
    }
    const isHost = session.host === sender;
    const peer = isHost ? session.viewer : session.host;

    if (message.type === 'end') {
      this.end(session, message.reason);
      return;
    }
    if (message.type === 'desktop-lock') {
      if (!session.resumable || !isHost) { this.error(sender, 'forbidden'); return; }
      session.locked = message.locked;
      this.send(peer, message);
      return;
    }
    if (!this.isLive(peer)) return;

    if (message.type === 'ice-servers') {
      const iceServers = this.iceServers(session.id, sender.device.id, isHost ? session.preferredHostStun : undefined);
      this.send(sender, { type: 'ice-servers', sessionId: session.id, iceServers });
      return;
    }

    if ((!isHost && (message.type === 'offer' || message.type === 'video-resolution-state'))
      || (isHost && (message.type === 'answer' || message.type === 'media-ready' || message.type === 'retry' || message.type === 'video-resolution' || message.type === 'route-handover'))
      || (session.relayOnly && message.type === 'retry' && 'route' in message && message.route === 'ipv4-direct')) {
      this.error(sender, 'forbidden');
      return;
    }
    const sharerId = session.host.device!.id, viewerId = session.viewer.device!.id;
    if (message.type === 'route-handover') {
      if (!this.eligibleDevice(session, sender) || !this.eligibleDevice(session, peer)) {
        this.error(sender, 'forbidden');
        return;
      }
      if (!session.handover?.control(message)) return;
      if (message.action === 'prepare' && message.route === 'ipv4-direct' && !message.qualityProbe && session.hostStunRetries) {
        const alternate = [...session.hostStunRetries].find(([, used]) => !used)?.[0];
        if (alternate !== session.preferredHostStun) {
          session.preferredHostStun = alternate;
          const iceServers = this.iceServers(session.id, sharerId, alternate);
          // Deliver the ICE configuration before the host builds the replacement peer.
          if (!this.send(peer, { type: 'ice-servers', sessionId: session.id, iceServers })) { this.disconnect(peer); return; }
          if (alternate) {
            session.hostStunRetries.set(alternate, true);
            this.log.info({ event: 'personal_ice_stun_retry', sessionId: session.id, reflector: alternate },
              'Personal remote control selected another STUN reflector');
          }
        }
      }
      if (!this.send(peer, message)) { this.disconnect(peer); return; }
      if (message.action === 'select' && !message.keepProbing) {
        this.punch?.select(session.id, sharerId, viewerId, message.generation);
        if (message.generation !== session.generation) {
          session.enhancedOffer = session.supplementalEnhanced === message.generation ? message.generation : undefined;
        }
        session.generation = message.generation;
        session.supplementalEnhanced = undefined;
        session.requestedRoute = undefined;
      }
      return;
    }
    if (message.type === 'punch') {
      const frame = message.message, transport = session.transports.get(frame.sessionId);
      if (!session.punch || frame.to !== peer.device?.id
        || !this.eligibleDevice(session, sender) || !this.eligibleDevice(session, peer)) {
        this.error(sender, 'forbidden'); return;
      }
      // A late native result can arrive after an otherwise healthy call
      // switches routes. It belongs to the retired ICE generation.
      if (!transport || frame.generation !== transport.generation) return;
      if (frame.type !== 'punch-cancel' && (!session.leaseProof || !transport.devices.get(sender)?.verified)) {
        this.error(sender, 'forbidden'); return;
      }
      this.punch?.request(session.id, sender.device.id, sharerId, frame);
      return;
    }
    if (message.type === 'retry' && session.handover?.canRelay(message.iceRestartGeneration) === false) return;
    if (message.type === 'retry' && session.punch) {
      if ('route' in message && message.iceRestartGeneration === session.generation) {
        session.requestedRoute = message.route;
        if (message.route === 'turn') this.punch?.cancelPair(session.id, sharerId, viewerId, 'turn-route-requested', message.iceRestartGeneration);
      } else if (!message.iceRestartGeneration) session.requestedRoute = undefined;
    }
    if (message.type === 'offer' || message.type === 'answer') {
      const state = session.handover, generation = message.generation;
      const parent = message.type === 'offer' ? handoverParent(message.sdp) : undefined;
      const supplemental = parent !== undefined || state?.isSupplemental(generation);
      const turn = turnDescription(message.sdp);
      const canEnhance = message.type === 'offer' || (generation !== undefined
        && (supplemental ? session.supplementalEnhanced : session.enhancedOffer) === generation);
      if (session.punch && message.punch && message.type === 'answer' && !supplemental && generation !== session.generation) return;
      const enabled = !!message.punch && session.punch && !!generation && (supplemental || session.requestedRoute !== 'turn')
        && canEnhance && !turn;
      if (session.punch && canEnhance && message.punch && generation &&
        !this.punch?.acceptsDescription(session.id, sharerId, viewerId, generation, message.type)) return;
      if (message.type === 'offer') {
        if (parent !== undefined ? !state?.offer(generation, parent, message.sdp, !!message.punch)
          : handoverAttempt(message.sdp) !== undefined || state?.baseOffer(generation, message.sdp) === false) return;
      } else if (state?.answer(generation, message.sdp, !!message.punch) === false) return;
      const outgoing = { ...message };
      if (!enabled) delete outgoing.punch;
      if (!this.send(peer, outgoing)) { this.disconnect(peer); return; }
      if (session.punch) {
        if (message.type === 'offer') {
          if (supplemental) session.supplementalEnhanced = enabled ? generation : undefined;
          else {
            session.generation = generation;
            session.enhancedOffer = enabled ? generation : undefined;
            session.supplementalEnhanced = undefined;
          }
          if (!supplemental || enabled) this.punch?.offer(session.id, sharerId, viewerId, generation, enabled,
            supplemental, state?.isIPv6Punch(generation), message.sdp);
        } else this.punch?.answer(session.id, sharerId, viewerId, generation, enabled, message.sdp);
      }
      return;
    }
    if (message.type === 'ice' && session.handover?.allowsIce(message.generation, message.candidate) === false) return;
    if (message.type === 'media-ready' && session.handover?.canRelay(message.generation) === false) return;
    this.send(peer, message);
  }

  private end(session: LiveSession, reason: EndReason): void {
    if (!this.sessions.delete(session.id)) return;
    this.punch?.remove(session.id);
    for (const id of session.transports.keys()) this.clearTransport(session, id);
    session.ticket?.hash.fill(0);
    session.leaseProof?.fill(0);
    session.ticket = undefined;
    session.leaseProof = undefined;
    for (const connection of [session.host, session.viewer]) {
      if (connection.diagnosticsRequested && !(connection.diagnosticReport?.sessionId === session.id && connection.diagnosticReport.final)) {
        connection.endedDiagnostic = { sessionId: session.id, role: session.host === connection ? 'host' : 'viewer',
          until: this.accounts.clock.now() + 30_000 };
      }
      connection.session = undefined;
      if (connection.detachedUntil && connection.device && this.devices.get(connection.device.id) === connection) {
        this.devices.delete(connection.device.id);
      }
      this.send(connection, { type: 'ended', sessionId: session.id, reason });
    }
  }

  private error(connection: Connection, code: ErrorCode): void {
    this.send(connection, { type: 'error', code });
  }

  private accountId(connection: Connection): string {
    return connection.auth.account.id;
  }

  private isLive(connection: Connection): boolean {
    if (!this.sockets.has(connection)) return false;
    const now = this.accounts.clock.now();
    if (connection.auth.expiresAt <= now) {
      this.disconnect(connection, closeCode.unauthorized);
      return false;
    }
    if (connection.waitingForPong && connection.nextPingAt <= now) {
      this.disconnect(connection);
      connection.socket.terminate();
      return false;
    }
    if (connection.socket.readyState !== connection.socket.OPEN) {
      this.disconnect(connection);
      return false;
    }
    return true;
  }

  private send(connection: Connection, message: PersonalServerMessage): boolean {
    const { socket } = connection;
    if (!this.sockets.has(connection) || socket.readyState !== socket.OPEN) return false;
    if (socket.bufferedAmount >= 4 * P2P_MESSAGE_MAX_BYTES) {
      socket.terminate();
      return false;
    }
    socket.send(JSON.stringify(message));
    return true;
  }

  private disconnect(connection: Connection, code?: number, notify = true): void {
    const wasLive = this.sockets.delete(connection);
    if (!wasLive && (code === undefined || !connection.detachedUntil)) return;
    const { device, session, socket } = connection;
    if (wasLive && code === undefined && device && session?.resumable && session.leaseProof
      && this.accounts.isSessionActive(connection.auth)) {
      connection.detachedUntil = this.accounts.clock.now() + reconnectGraceMs;
      this.punch?.remove(session.id, undefined, 'signaling-disconnected');
      for (const id of session.transports.keys()) this.clearTransport(session, id);
      session.handover?.reset();
      session.generation = session.enhancedOffer = session.supplementalEnhanced = session.requestedRoute = undefined;
      const peer = session.host === connection ? session.viewer : session.host;
      this.send(peer, { type: 'session-network', sessionId: session.id, state: 'reconnecting' });
    } else {
      if (device && this.devices.get(device.id) === connection) this.devices.delete(device.id);
      if (session) this.end(session, 'offline');
    }
    if (code !== undefined) socket.close(code);
    if (device) {
      try { this.accounts.touchDevice(this.accountId(connection), device.id); }
      catch { this.log.error('Updating personal device presence failed'); }
      if (notify) this.devicesChanged(this.accountId(connection));
    }
  }

  private sweep(): void {
    const now = this.accounts.clock.now();
    for (const connection of this.devices.values()) {
      if (connection.detachedUntil && (connection.detachedUntil <= now || !this.accounts.isSessionActive(connection.auth))) {
        this.disconnect(connection, 1001);
      }
    }
    for (const connection of this.sockets) {
      if (!this.isLive(connection)) continue;
      if (!connection.device && connection.helloDeadline <= now) {
        this.disconnect(connection, closeCode.invalid);
      } else if (connection.nextPingAt <= now) {
        connection.waitingForPong = true;
        connection.nextPingAt = now + pingIntervalMs;
        connection.socket.ping();
      }
    }
  }
}
