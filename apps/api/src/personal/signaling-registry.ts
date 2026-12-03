import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import type { WebSocket } from '@fastify/websocket';
import {
  P2P_MESSAGE_MAX_BYTES, PersonalClientMessageSchema,
  type PersonalClientMessage, type PersonalDevice, type PersonalServerMessage, type VerifyPersonalHost
} from '@meeting/contracts';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import type { FastifyBaseLogger } from 'fastify';

import type { AppConfig } from '../config.js';
import type { AccountSession, PersonalDeviceRecord } from '../repositories/sqlite-account-repository.js';
import { hashSessionToken } from '../security/session-token.js';
import type { AccountService } from '../services/account-service.js';
import { createTurnCredentials, configuredStunUrls } from '../services/turn-credentials.js';

interface Connection {
  socket: WebSocket;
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

interface LiveSession {
  id: string;
  host: Connection;
  viewer: Connection;
  relayOnly: boolean;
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

export class PersonalSignalingRegistry {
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

  attach(socket: WebSocket, auth: AccountSession): void {
    const now = this.accounts.clock.now();
    const connection: Connection = {
      socket, auth, acceptsControl: false,
      helloDeadline: now + messageWindowMs, nextPingAt: now + pingIntervalMs,
      waitingForPong: false, windowStartedAt: now, messageCount: 0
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
    for (const connection of this.sockets) {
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
    const proof = this.currentHostSession(input)?.leaseProof;
    return proof !== undefined && this.matchesProof(proof, input.ticket);
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const connection of this.sockets) {
      this.disconnect(connection);
      connection.socket.terminate();
    }
  }

  private currentHostSession(input: VerifyPersonalHost): LiveSession | undefined {
    const session = this.sessions.get(input.sessionId);
    if (!session || session.host.device?.id !== input.deviceId
      || !this.isBoundToAccount(session.host, input.accountId)
      || !this.isBoundToAccount(session.viewer, input.accountId)) return undefined;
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
    if (previous) this.disconnect(previous, closeCode.replaced, false);
    connection.device = device;
    connection.acceptsControl = device.platform === 'windows' && input.acceptsControl;
    this.devices.set(device.id, connection);
    this.send(connection, { type: 'ready' });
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
    const session: LiveSession = {
      id: sessionId, host, viewer, relayOnly,
      ticket: { hash: Buffer.from(hashSessionToken(rawTicket), 'hex'), expiresAt: now + ticketTtlMs }
    };
    this.sessions.set(sessionId, session);
    host.session = session;
    viewer.session = session;

    const sentHost = this.send(host, {
      type: 'session', sessionId, role: 'host', peer: this.deviceStatus(viewerRecord), relayOnly,
      iceServers: this.iceServers(sessionId, targetId), ticket: rawTicket
    });
    const sentViewer = this.send(viewer, {
      type: 'session', sessionId, role: 'viewer', peer: this.deviceStatus(target), relayOnly,
      iceServers: this.iceServers(sessionId, viewerId)
    });
    if (!sentHost || !sentViewer) this.end(session, 'offline');
  }

  private iceServers(sessionId: string, deviceId: string): Extract<PersonalServerMessage, { type: 'ice-servers' }>['iceServers'] {
    return [
      { urls: configuredStunUrls(this.config) },
      { urls: this.config.p2pTurnUrls, ...createTurnCredentials({
        secret: this.config.p2pTurnSecret, participantIdentity: 'personal-' + sessionId + '-' + deviceId,
        ttlSeconds: this.config.p2pTurnTtlSeconds, nowSeconds: this.accounts.clock.now() / 1_000
      }) }
    ];
  }

  private relay(sender: Connection, message: Exclude<PersonalClientMessage, { type: 'hello' | 'availability' | 'connect' }>): void {
    const session = sender.session;
    if (!session || message.sessionId !== session.id || !sender.device) {
      this.error(sender, 'forbidden');
      return;
    }
    const isHost = session.host === sender;
    const peer = isHost ? session.viewer : session.host;
    if (!this.isLive(peer)) return;

    if (message.type === 'ice-servers') {
      this.send(sender, { type: 'ice-servers', sessionId: session.id, iceServers: this.iceServers(session.id, sender.device.id) });
      return;
    }

    if (message.type === 'end') {
      this.end(session, message.reason);
      return;
    }
    if ((!isHost && (message.type === 'offer' || message.type === 'video-resolution-state'))
      || (isHost && (message.type === 'answer' || message.type === 'media-ready' || message.type === 'retry' || message.type === 'video-resolution'))
      || (session.relayOnly && message.type === 'retry' && 'route' in message && message.route === 'ipv4-direct')) {
      this.error(sender, 'forbidden');
      return;
    }
    this.send(peer, message);
  }

  private end(session: LiveSession, reason: EndReason): void {
    if (!this.sessions.delete(session.id)) return;
    session.ticket?.hash.fill(0);
    session.leaseProof?.fill(0);
    session.ticket = undefined;
    session.leaseProof = undefined;
    for (const connection of [session.host, session.viewer]) {
      connection.session = undefined;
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
    if (!this.sockets.delete(connection)) return;
    const { device, session, socket } = connection;
    if (device) this.devices.delete(device.id);
    if (session) this.end(session, 'offline');
    if (code !== undefined) socket.close(code);
    if (device) {
      try { this.accounts.touchDevice(this.accountId(connection), device.id); }
      catch { this.log.error('Updating personal device presence failed'); }
      if (notify) this.devicesChanged(this.accountId(connection));
    }
  }

  private sweep(): void {
    const now = this.accounts.clock.now();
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
