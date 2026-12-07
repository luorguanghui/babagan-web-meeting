import type { PersonalClientMessage, PersonalServerMessage, PersonalSession } from '@meeting/contracts';

import type { ClientHost } from '../client/host-bridge.js';
import { getClientSnapshot } from '../client/client-host.js';
import { isGatherEnd, PunchCoordinator, type PunchHooks, withoutGatherEnd } from '../meeting/p2p-punch.js';

type Description = Extract<PersonalClientMessage, { type: 'offer' | 'answer' }>;
type Ice = Extract<PersonalClientMessage, { type: 'ice' }>;
type Signal = Extract<PersonalServerMessage, { type: 'punch' }>;

/** Adapts the common ICE coordinator to the authenticated personal WebSocket and native bridge. */
export class PersonalPunch {
  readonly coordinator: PunchCoordinator;
  private readonly offeredGenerations = new Set<string>();
  private readonly tickets = new Map<string, string>();

  constructor(
    private readonly sessionId: string,
    private readonly deviceId: string,
    private readonly peerId: string,
    private readonly role: PersonalSession['role'],
    host: ClientHost,
    send: (message: PersonalClientMessage) => boolean
  ) {
    const transport: ClientHost = {
      platform: host.platform,
      subscribe: listener => host.subscribe(listener),
      request: (method, params, options) => {
        const command = params?.command as { id?: string; op?: string } | undefined;
        const ticket = command?.id && this.tickets.get(command.id);
        if (method !== 'p2p.command' || !ticket || !command?.id) {
          return Promise.reject(new Error('Personal traversal ticket is missing or expired'));
        }
        if (command.op === 'stop') this.tickets.delete(command.id);
        return host.request('personal.transport', { sessionId, deviceId, ticket, command }, options);
      }
    };
    this.coordinator = new PunchCoordinator(deviceId, () => transport, message => {
      send({ type: 'punch', sessionId, message });
      if (message.type === 'punch-cancel') this.tickets.delete(message.sessionId);
    }, () => getClientSnapshot().info?.p2pProbeRound === 1, true);
  }

  readonly hooks: PunchHooks = {
    registerPunch: (peer, generation, role, sdp, path, ipv4Only, remoteSdp, retryRound) => {
      if (peer === this.peerId && (role === 'sharer' || this.offeredGenerations.has(generation))) {
        this.coordinator.register(peer, generation, role, sdp, path, ipv4Only, remoteSdp, retryRound);
      }
    },
    releasePunch: (peer, generation, reason) => {
      this.offeredGenerations.delete(generation);
      this.coordinator.release(peer, generation, reason);
    },
    isPunchActive: (peer, generation) => this.coordinator.active(peer, generation),
    ipv4RecoveryUntil: (peer, generation) => this.coordinator.ipv4RecoveryUntil(peer, generation),
    punchRoundWindow: (peer, generation) => this.coordinator.roundWindow(peer, generation),
    supportsNativeProbeRounds: () => getClientSnapshot().info?.p2pProbeRound === 1,
    recordQualityProbe: record => this.coordinator.recordQualityProbe(record),
    nativeDirectPath: (peer, generation, address, port) => this.coordinator.nativeDirectPath(peer, generation, address, port)
  };

  offer(message: Description): void {
    if (message.punch && message.generation) {
      if (this.offeredGenerations.size >= 8) this.offeredGenerations.delete(this.offeredGenerations.values().next().value!);
      this.offeredGenerations.add(message.generation);
    }
  }

  answer(message: Description): boolean {
    if (!message.generation) return true;
    if (message.punch) return this.coordinator.answer(this.peerId, message.generation, message.sdp);
    this.coordinator.release(this.peerId, message.generation);
    return true;
  }

  sendDescription(message: Description, send: (message: Description | Ice) => boolean): void {
    if (!this.coordinator.registered(this.peerId, message.generation)) { send(message); return; }
    const sdp = withoutGatherEnd(message.sdp);
    if (send({ ...message, sdp: this.coordinator.describe(this.peerId, message.generation, message.type, sdp), punch: true })
      && sdp !== message.sdp) {
      this.sendIce({ type: 'ice', sessionId: this.sessionId, generation: message.generation, candidate: null }, send);
    }
  }

  sendIce(message: Ice, send: (message: Ice) => boolean): void {
    if (this.role === 'host' && message.candidate && !isGatherEnd(message.candidate)) {
      this.coordinator.noteLocalIce(this.peerId, message.generation, message.candidate);
    }
    if (isGatherEnd(message.candidate) &&
      this.coordinator.deferEnd(this.peerId, message.generation, () => { send({ ...message, candidate: null }); }, true)) return;
    send(message);
  }

  deferIce(message: Ice, deliver: () => void): boolean {
    return isGatherEnd(message.candidate) && this.coordinator.deferEnd(this.peerId, message.generation, deliver);
  }

  receive(frame: Signal): void {
    if (frame.sessionId !== this.sessionId) return;
    const message = frame.message;
    const expectedSharer = this.role === 'host' ? this.deviceId : this.peerId;
    const expectedViewer = this.role === 'viewer' ? this.deviceId : this.peerId;
    if (message.sharer !== expectedSharer || message.viewer !== expectedViewer) return;
    if (message.type === 'punch-start' && !this.tickets.has(message.sessionId) && this.tickets.size < 2 &&
      this.coordinator.registered(this.peerId, message.generation) &&
      'transportTicket' in frame && typeof frame.transportTicket === 'string') {
      this.tickets.set(message.sessionId, frame.transportTicket);
    }
    if (!this.tickets.has(message.sessionId)) return;
    this.coordinator.receive(message);
    if (message.type === 'punch-stop' && !this.coordinator.registered(this.peerId, message.generation)) {
      this.tickets.delete(message.sessionId);
    }
  }

  probing(): boolean {
    return this.coordinator.active(this.peerId);
  }

  ipv4RecoveryUntil(): number | undefined {
    return this.coordinator.ipv4RecoveryUntil(this.peerId);
  }

  close(): void {
    this.coordinator.close('personal-session-ended');
    this.tickets.clear();
    this.offeredGenerations.clear();
  }
}
