import type { ClientHost } from '../client/host-bridge.js';
import { parseRemoteControlMessage, sendRemoteControlMessage, supersedesRemoteHover, REMOTE_REQUEST_TIMEOUT_MS,
  type RemoteEndReason, type RemoteInput } from './remote-control-protocol.js';

interface HostLink {
  channel: RTCDataChannel;
  pc: RTCPeerConnection;
  isAvailable: () => boolean;
  refresh: () => void;
}

interface HostSession {
  link: HostLink;
  id: string;
  nativeId: string;
  nickname: string;
  nativeHost: ClientHost;
  unsubscribe: () => void;
  active: boolean;
  pending: Array<RemoteInput | null>;
  pressedButtons: Set<number>;
  draining: boolean;
  rateWindow: number;
  messageCount: number;
}

export interface RemoteControlHostStatus { phase: 'requesting' | 'active'; nickname: string; }

function directConnection(pc: RTCPeerConnection): boolean {
  if (pc.connectionState !== 'connected') return false;
  const pair = pc.sctp?.transport.iceTransport.getSelectedCandidatePair?.();
  return !!pair && [pair.local.type, pair.remote.type].every(type => type === 'host' || type === 'srflx' || type === 'prflx');
}

/** Each grant belongs to a single authenticated attendee's current screen peer connection. */
export class RemoteControlHost {
  private readonly links = new Set<HostLink>();
  private readonly listeners = new Set<() => void>();
  private current?: HostSession;
  private status?: RemoteControlHostStatus;
  private signalingAvailable = false;
  private nextPromptAt = 0;

  constructor(private readonly getNativeHost: () => ClientHost | undefined,
    private readonly getNickname: (identity: string) => string | undefined) {}

  getSnapshot = () => this.status;
  isEngagedOn = (peer: RTCPeerConnection): boolean => this.current?.link.pc === peer;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };

  setSignalingAvailable(available: boolean): void {
    this.signalingAvailable = available;
    for (const link of this.links) link.refresh();
  }

  attach(identity: string, channel: RTCDataChannel, pc: RTCPeerConnection, track: MediaStreamTrack): () => void {
    let advertised: boolean | undefined;
    let iceTransport: RTCIceTransport | undefined;
    let disposed = false;
    const link: HostLink = {
      channel,
      pc,
      isAvailable: () => !disposed && this.signalingAvailable && channel.readyState === 'open'
        && track.readyState === 'live' && directConnection(pc),
      refresh: () => {
        const ice = pc.sctp?.transport.iceTransport;
        if (iceTransport !== ice) {
          iceTransport?.removeEventListener('selectedcandidatepairchange', link.refresh);
          iceTransport = ice;
          iceTransport?.addEventListener('selectedcandidatepairchange', link.refresh);
        }
        const available = link.isAvailable();
        if (!available && this.current?.link === link) this.end(this.current, 'unavailable');
        if (channel.readyState !== 'open' || advertised === available) return;
        if (sendRemoteControlMessage(channel, { type: 'availability', available })) advertised = available;
      }
    };
    const receive = (event: MessageEvent) => {
      const message = parseRemoteControlMessage(event.data);
      if (!message || !('id' in message)) return;
      if (!link.isAvailable()) { link.refresh(); return; }
      if (message.type === 'request') { void this.request(link, identity, message.id); return; }
      const session = this.current;
      if (!session || session.link !== link || session.id !== message.id) return;
      if (message.type === 'cancel') this.end(session, 'ended');
      else if (session.active && (message.type === 'input' || message.type === 'pulse')) {
        this.enqueue(session, message.type === 'input' ? message.event : null);
      }
    };
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      this.links.delete(link);
      if (this.current?.link === link) this.end(this.current, 'unavailable');
      channel.removeEventListener('message', receive);
      channel.removeEventListener('open', link.refresh);
      channel.removeEventListener('close', dispose);
      channel.removeEventListener('error', dispose);
      pc.removeEventListener('connectionstatechange', link.refresh);
      pc.removeEventListener('iceconnectionstatechange', link.refresh);
      track.removeEventListener('ended', link.refresh);
      iceTransport?.removeEventListener('selectedcandidatepairchange', link.refresh);
      if (channel.readyState !== 'closed') channel.close();
    };
    this.links.add(link);
    channel.addEventListener('message', receive);
    channel.addEventListener('open', link.refresh);
    channel.addEventListener('close', dispose);
    channel.addEventListener('error', dispose);
    pc.addEventListener('connectionstatechange', link.refresh);
    pc.addEventListener('iceconnectionstatechange', link.refresh);
    track.addEventListener('ended', link.refresh);
    link.refresh();
    return dispose;
  }

  stop = (): void => { if (this.current) this.end(this.current, 'ended'); };

  private async request(link: HostLink, identity: string, id: string): Promise<void> {
    const reject = (reason: RemoteEndReason) => sendRemoteControlMessage(link.channel, { type: 'ended', id, reason });
    if (this.current) { reject('busy'); return; }
    const nativeHost = this.getNativeHost();
    const nickname = this.getNickname(identity);
    if (!link.isAvailable() || !nativeHost || !nickname) { reject('unavailable'); return; }
    if (Date.now() < this.nextPromptAt) { reject('busy'); return; }
    this.nextPromptAt = Date.now() + 5_000;
    const nativeId = crypto.randomUUID();
    const session: HostSession = {
      id, nativeId, link, nickname, nativeHost, active: false, pending: [], pressedButtons: new Set(), draining: false,
      rateWindow: Date.now(), messageCount: 0,
      unsubscribe: nativeHost.subscribe(event => {
        if (event.event === 'remoteControl.stopped' && event.sessionId === nativeId) this.end(session, 'ended', false);
      })
    };
    this.current = session;
    this.updateStatus();
    let allowed = false;
    try {
      const result = await nativeHost.request<{ allowed: boolean }>('remoteControl.request', { sessionId: nativeId, nickname }, { timeoutMs: REMOTE_REQUEST_TIMEOUT_MS - 1_000 });
      allowed = result?.allowed === true;
    } catch {
      if (this.current === session) this.end(session, 'unavailable');
      return;
    }
    if (this.current !== session) return;
    if (!allowed) { this.end(session, 'declined', false); return; }
    if (!link.isAvailable() || !sendRemoteControlMessage(link.channel, { type: 'granted', id })) {
      this.end(session, 'unavailable');
      return;
    }
    session.active = true;
    session.rateWindow = Date.now();
    this.updateStatus();
  }

  private enqueue(session: HostSession, event: RemoteInput | null): void {
    const now = Date.now();
    if (now - session.rateWindow >= 1_000) { session.rateWindow = now; session.messageCount = 0; }
    if (++session.messageCount > 240 || session.pending.length >= 48) {
      this.end(session, 'unavailable');
      return;
    }
    if (event && (event.kind === 'move' || (session.pressedButtons.size === 0 && supersedesRemoteHover(event)))) {
      // Heartbeats renew the lease without ordering cursor positions.
      const lastInput = session.pending.findLastIndex(pending => pending !== null);
      if (session.pending[lastInput]?.kind === 'move') session.pending.splice(lastInput, 1);
    }
    if (event?.kind === 'button') {
      if (event.down) session.pressedButtons.add(event.button);
      else session.pressedButtons.delete(event.button);
    } else if (event?.kind === 'release') session.pressedButtons.clear();
    session.pending.push(event);
    if (!session.draining) void this.drain(session);
  }

  private async drain(session: HostSession): Promise<void> {
    session.draining = true;
    const { link, nativeHost, nativeId, id } = session;
    try {
      while (this.current === session && session.pending.length) {
        if (!link.isAvailable()) { this.end(session, 'unavailable'); return; }
        const event = session.pending.shift();
        const params = { sessionId: nativeId, ...(event ? { event } : {}) };
        const result = await nativeHost.request<{ ok: boolean }>(event ? 'remoteControl.input' : 'remoteControl.pulse', params, { timeoutMs: 1_500 });
        if (this.current !== session) return;
        if (result?.ok !== true || (!event && !sendRemoteControlMessage(link.channel, { type: 'ack', id }))) {
          this.end(session, 'unavailable');
          return;
        }
      }
    } catch { if (this.current === session) this.end(session, 'unavailable'); }
    finally { session.draining = false; }
  }

  private end(session: HostSession, reason: RemoteEndReason, stopNative = true): void {
    if (this.current !== session) return;
    this.current = undefined;
    session.pending.length = 0;
    session.unsubscribe();
    if (stopNative) void session.nativeHost.request('remoteControl.stop', { sessionId: session.nativeId }, { timeoutMs: 1_500 }).catch(() => undefined);
    sendRemoteControlMessage(session.link.channel, { type: 'ended', id: session.id, reason });
    this.updateStatus();
  }

  private updateStatus(): void {
    this.status = this.current ? { phase: this.current.active ? 'active' : 'requesting', nickname: this.current.nickname } : undefined;
    for (const listener of this.listeners) listener();
  }
}
