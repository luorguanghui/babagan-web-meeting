import type { PersonalClientMessage, PersonalServerMessage, PersonalSession } from '@meeting/contracts';

import type { ClientHost } from '../client/host-bridge.js';
import { isGatherEnd, PunchCoordinator, type PunchHooks, withoutGatherEnd } from '../meeting/p2p-punch.js';

type Description = Extract<PersonalClientMessage, { type: 'offer' | 'answer' }>;
type Ice = Extract<PersonalClientMessage, { type: 'ice' }>;
type Signal = Extract<PersonalServerMessage, { type: 'punch' }>;

/** Adapts the common ICE coordinator to the authenticated personal WebSocket and native bridge. */
export class PersonalPunch {
  readonly coordinator: PunchCoordinator;
  private offerGeneration?: string;
  private ticket?: { id: string; value: string };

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
        const ticket = this.ticket;
        if (method !== 'p2p.command' || !ticket || command?.id !== ticket.id) {
          return Promise.reject(new Error('Personal traversal ticket is missing or expired'));
        }
        if (command.op === 'stop') this.ticket = undefined;
        return host.request('personal.transport', { sessionId, deviceId, ticket: ticket.value, command }, options);
      }
    };
    this.coordinator = new PunchCoordinator(deviceId, () => transport, message => {
      send({ type: 'punch', sessionId, message });
      if (message.type === 'punch-cancel' && this.ticket?.id === message.sessionId) this.ticket = undefined;
    });
  }

  readonly hooks: PunchHooks = {
    registerPunch: (peer, generation, role, sdp, path, ipv4Only, remoteSdp) => {
      if (peer === this.peerId && (role === 'sharer' || generation === this.offerGeneration)) {
        this.coordinator.register(peer, generation, role, sdp, path, ipv4Only, remoteSdp);
      }
    },
    releasePunch: (peer, generation, reason) => this.coordinator.release(peer, generation, reason),
    isPunchActive: (peer, generation) => this.coordinator.active(peer, generation)
  };

  offer(message: Description): void {
    this.offerGeneration = message.punch ? message.generation : undefined;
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
    if (send({ ...message, sdp, punch: true }) && sdp !== message.sdp) {
      this.sendIce({ type: 'ice', sessionId: this.sessionId, generation: message.generation, candidate: null }, send);
    }
  }

  sendIce(message: Ice, send: (message: Ice) => boolean): void {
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
    if (message.type === 'punch-start' && !this.ticket && this.coordinator.registered(this.peerId, message.generation) &&
      'transportTicket' in frame && typeof frame.transportTicket === 'string') {
      this.ticket = { id: message.sessionId, value: frame.transportTicket };
    }
    if (message.sessionId !== this.ticket?.id) return;
    this.coordinator.receive(message);
    if (message.type === 'punch-stop') this.ticket = undefined;
  }

  probing(): boolean {
    return this.coordinator.active(this.peerId);
  }

  close(): void {
    this.coordinator.close('personal-session-ended');
    this.ticket = undefined;
  }
}
