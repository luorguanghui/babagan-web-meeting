import type { ClientHost } from '../client/host-bridge.js';
import { isRelativeInput, isRemotePointerMode, parseRemoteControlMessage, sendRemoteControlMessage, supersedesRemoteHover, REMOTE_MAX_RELATIVE_DELTA, REMOTE_REQUEST_TIMEOUT_MS,
  type RemoteControlMessage, type RemoteEndReason, type RemoteInput, type RemotePointerMode } from './remote-control-protocol.js';

export interface RemoteControlTransport {
  readonly key: object;
  available(): boolean;
  send(message: RemoteControlMessage): boolean;
  subscribe(message: (data: unknown) => void, refresh: () => void): () => void;
  close?(): void;
}

interface HostLink {
  transport: RemoteControlTransport;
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
  relativePointer: boolean;
  pointerMode?: RemotePointerMode;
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
  isEngagedOn = (peer: object): boolean => this.current?.link.transport.key === peer;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };

  setSignalingAvailable(available: boolean): void {
    this.signalingAvailable = available;
    for (const link of this.links) link.refresh();
  }

  attach(identity: string, channel: RTCDataChannel, pc: RTCPeerConnection, track: MediaStreamTrack): () => void {
    let usable = true;
    return this.attachTransport(identity, {
      key: pc,
      available: () => usable && channel.readyState === 'open' && directConnection(pc),
      send: message => sendRemoteControlMessage(channel, message),
      subscribe: (message, refresh) => {
        let iceTransport: RTCIceTransport | undefined;
        const receive = (event: MessageEvent) => message(event.data);
        const changed = () => {
          const ice = pc.sctp?.transport.iceTransport;
          if (iceTransport !== ice) {
            iceTransport?.removeEventListener('selectedcandidatepairchange', changed);
            iceTransport = ice;
            iceTransport?.addEventListener('selectedcandidatepairchange', changed);
          }
          refresh();
        };
        const ended = () => { usable = false; refresh(); };
        channel.addEventListener('message', receive);
        channel.addEventListener('open', changed);
        channel.addEventListener('close', ended);
        channel.addEventListener('error', ended);
        pc.addEventListener('connectionstatechange', changed);
        pc.addEventListener('iceconnectionstatechange', changed);
        changed();
        return () => {
          channel.removeEventListener('message', receive);
          channel.removeEventListener('open', changed);
          channel.removeEventListener('close', ended);
          channel.removeEventListener('error', ended);
          pc.removeEventListener('connectionstatechange', changed);
          pc.removeEventListener('iceconnectionstatechange', changed);
          iceTransport?.removeEventListener('selectedcandidatepairchange', changed);
        };
      },
      close: () => { if (channel.readyState !== 'closed') channel.close(); }
    }, track);
  }

  attachTransport(identity: string, transport: RemoteControlTransport, track: MediaStreamTrack): () => void {
    let advertised: boolean | undefined;
    let disposed = false;
    const link: HostLink = {
      transport,
      isAvailable: () => !disposed && this.signalingAvailable && track.readyState === 'live' && transport.available(),
      refresh: () => {
        const available = link.isAvailable();
        if (!available && this.current?.link === link) this.end(this.current, 'unavailable');
        if (advertised !== available && transport.send({ type: 'availability', available })) advertised = available;
      }
    };
    const receive = (data: unknown) => {
      const message = parseRemoteControlMessage(data);
      if (!message || !('id' in message)) return;
      if (!link.isAvailable()) { link.refresh(); return; }
      if (message.type === 'request') { void this.request(link, identity, message.id); return; }
      const session = this.current;
      if (!session || session.link !== link || session.id !== message.id) return;
      if (message.type === 'cancel') this.end(session, 'ended');
      else if (session.active && (message.type === 'input' || message.type === 'pulse')) {
        if (message.type === 'input' && isRelativeInput(message.event) && !session.relativePointer) return;
        this.enqueue(session, message.type === 'input' ? message.event : null);
      }
    };
    this.links.add(link);
    const unsubscribe = transport.subscribe(receive, link.refresh);
    track.addEventListener('ended', link.refresh);
    link.refresh();
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      this.links.delete(link);
      if (this.current?.link === link) this.end(this.current, 'unavailable');
      unsubscribe();
      track.removeEventListener('ended', link.refresh);
      transport.close?.();
    };
    return dispose;
  }

  stop = (): void => { if (this.current) this.end(this.current, 'ended'); };

  private async request(link: HostLink, identity: string, id: string): Promise<void> {
    const reject = (reason: RemoteEndReason) => link.transport.send({ type: 'ended', id, reason });
    if (this.current) { reject('busy'); return; }
    const nativeHost = this.getNativeHost();
    const nickname = this.getNickname(identity);
    if (!link.isAvailable() || !nativeHost || !nickname) { reject('unavailable'); return; }
    if (Date.now() < this.nextPromptAt) { reject('busy'); return; }
    this.nextPromptAt = Date.now() + 5_000;
    const nativeId = crypto.randomUUID();
    const session: HostSession = {
      id, nativeId, link, nickname, nativeHost, active: false, relativePointer: false, pending: [], pressedButtons: new Set(), draining: false,
      rateWindow: Date.now(), messageCount: 0,
      unsubscribe: nativeHost.subscribe(event => {
        if (event.event === 'remoteControl.stopped' && event.sessionId === nativeId) this.end(session, 'ended', false);
      })
    };
    this.current = session;
    this.updateStatus();
    let allowed = false;
    try {
      const result = await nativeHost.request<{ allowed: boolean; relativePointer?: boolean }>('remoteControl.request', { sessionId: nativeId, nickname }, { timeoutMs: REMOTE_REQUEST_TIMEOUT_MS - 1_000 });
      allowed = result?.allowed === true;
      session.relativePointer = result?.relativePointer === true;
    } catch {
      if (this.current === session) this.end(session, 'unavailable');
      return;
    }
    if (this.current !== session) return;
    if (!allowed) { this.end(session, 'declined', false); return; }
    if (!link.isAvailable() || !link.transport.send({ type: 'granted', id })) {
      this.end(session, 'unavailable');
      return;
    }
    session.active = true;
    session.rateWindow = Date.now();
    if (session.relativePointer) session.relativePointer = link.transport.send({ type: 'relative-pointer', id });
    this.updateStatus();
  }

  private enqueue(session: HostSession, event: RemoteInput | null): void {
    const now = Date.now();
    if (now - session.rateWindow >= 1_000) { session.rateWindow = now; session.messageCount = 0; }
    if (++session.messageCount > 240 || session.pending.length >= 48) {
      this.end(session, 'unavailable');
      return;
    }
    const last = session.pending.at(-1);
    if (event?.kind === 'move-relative' && last?.kind === 'move-relative' && event.dx * last.dx >= 0 && event.dy * last.dy >= 0) {
      const dx = last.dx + event.dx, dy = last.dy + event.dy;
      if (Math.abs(dx) <= REMOTE_MAX_RELATIVE_DELTA && Math.abs(dy) <= REMOTE_MAX_RELATIVE_DELTA) {
        session.pending[session.pending.length - 1] = { kind: 'move-relative', dx, dy };
        return;
      }
    }
    if (event && (event.kind === 'move' || (session.pressedButtons.size === 0 && supersedesRemoteHover(event)))) {
      // Heartbeats renew the lease without ordering cursor positions.
      const lastInput = session.pending.findLastIndex(pending => pending !== null);
      if (session.pending[lastInput]?.kind === 'move') session.pending.splice(lastInput, 1);
    }
    if (event?.kind === 'button' || event?.kind === 'button-relative') {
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
        const result = await nativeHost.request<{ ok: boolean; pointerMode?: RemotePointerMode }>(event ? 'remoteControl.input' : 'remoteControl.pulse', params, { timeoutMs: 1_500 });
        if (this.current !== session) return;
        if (result?.ok !== true || (!event && !link.transport.send({ type: 'ack', id }))) {
          this.end(session, 'unavailable');
          return;
        }
        if (!event && session.relativePointer && isRemotePointerMode(result.pointerMode) && result.pointerMode !== session.pointerMode
          && link.transport.send({ type: 'pointer-mode', id, mode: result.pointerMode })) session.pointerMode = result.pointerMode;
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
    session.link.transport.send({ type: 'ended', id: session.id, reason });
    this.updateStatus();
  }

  private updateStatus(): void {
    this.status = this.current ? { phase: this.current.active ? 'active' : 'requesting', nickname: this.current.nickname } : undefined;
    for (const listener of this.listeners) listener();
  }
}
