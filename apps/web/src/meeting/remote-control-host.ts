import type { ClientHost } from '../client/host-bridge.js';
import { parseRemoteControlMessage, sendRemoteControlMessage, supersedesRemoteHover, REMOTE_LEASE_TIMEOUT_MS, REMOTE_REQUEST_TIMEOUT_MS,
  type RemoteControlMessage, type RemoteCursorShape, type RemoteEndReason, type RemoteInput } from './remote-control-protocol.js';

export type RemoteCaptureCursorEvent =
  | { type: 'cursor-mode-applied'; epoch: number; showCursor: false; rtpTimestamp: number; shape: RemoteCursorShape }
  | { type: 'cursor-mode-applied'; epoch: number; showCursor: true; rtpTimestamp: number }
  | { type: 'cursor-shape'; epoch: number; shape: RemoteCursorShape }
  | { type: 'cursor-unavailable'; epoch: number };

export interface RemoteCursorTransport {
  requestMode(showCursor: boolean, epoch: number): boolean;
  subscribe(listener: (event: RemoteCaptureCursorEvent) => void): () => void;
}

export interface RemoteControlTransport {
  readonly key: object;
  available(): boolean;
  send(message: RemoteControlMessage): boolean;
  subscribe(message: (data: unknown) => void, refresh: () => void): () => void;
  readonly cursor?: RemoteCursorTransport;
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
  pending: RemoteInput[];
  pressedButtons: Set<number>;
  draining: boolean;
  pulsePending: boolean;
  cursor?: { phase: 'pending' | 'local' | 'resetting' | 'restoring' | 'video'; epoch: number };
  cursorResetTimer?: ReturnType<typeof setTimeout>;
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
  private nextCursorEpoch = 0;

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
      else if (session.active) {
        if (message.type === 'input' || message.type === 'pulse') this.handleActiveMessage(session, message.type === 'input' ? message.event : undefined);
        else if (message.type === 'cursor-ready') this.startLocalCursor(session);
        else if (message.type === 'cursor-reset-ack') this.restoreAfterCursorReset(session, message.epoch);
      }
    };
    this.links.add(link);
    const unsubscribe = transport.subscribe(receive, link.refresh);
    const unsubscribeCursor = transport.cursor?.subscribe(event => this.handleCapturedCursor(link, event));
    track.addEventListener('ended', link.refresh);
    link.refresh();
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      this.links.delete(link);
      if (this.current?.link === link) this.end(this.current, 'unavailable');
      unsubscribe();
      unsubscribeCursor?.();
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
      id, nativeId, link, nickname, nativeHost, active: false, pending: [], pressedButtons: new Set(),
      draining: false, pulsePending: false,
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
    if (!link.isAvailable() || !link.transport.send({ type: 'granted', id })) {
      this.end(session, 'unavailable');
      return;
    }
    session.active = true;
    session.rateWindow = Date.now();
    this.updateStatus();
  }

  private startLocalCursor(session: HostSession): void {
    const transport = session.link.transport.cursor;
    if (!transport || session.cursor) return;
    const epoch = ++this.nextCursorEpoch;
    session.cursor = { phase: 'pending', epoch };
    if (!transport.requestMode(false, epoch)) session.cursor = { phase: 'video', epoch };
  }

  private handleCapturedCursor(link: HostLink, event: RemoteCaptureCursorEvent): void {
    const session = this.current;
    const cursor = session?.cursor;
    if (!session?.active || session.link !== link || !cursor || cursor.epoch !== event.epoch || !link.isAvailable()) return;
    const { id } = session;
    const { epoch } = cursor;
    let message: RemoteControlMessage | undefined;
    if (event.type === 'cursor-mode-applied') {
      const { rtpTimestamp } = event;
      if (event.showCursor && cursor.phase === 'restoring') {
        cursor.phase = 'video';
        message = { type: 'cursor-mode', mode: 'video', id, epoch, rtpTimestamp };
      } else if (!event.showCursor && cursor.phase === 'pending') {
        cursor.phase = 'local';
        message = { type: 'cursor-mode', mode: 'local', id, epoch, rtpTimestamp, shape: event.shape };
      }
    } else if (event.type === 'cursor-shape' && cursor.phase === 'local') {
      message = { type: 'cursor-state', id, epoch, shape: event.shape };
    } else if (event.type === 'cursor-unavailable') {
      if (cursor.phase === 'pending' || cursor.phase === 'local') this.clearLocalCursor(session);
      else if (cursor.phase === 'restoring') this.end(session, 'unavailable');
    }
    if (message && !link.transport.send(message)) this.end(session, 'unavailable');
  }

  private clearLocalCursor(session: HostSession): void {
    const epoch = ++this.nextCursorEpoch;
    session.cursor = { phase: 'resetting', epoch };
    session.cursorResetTimer = setTimeout(() => this.end(session, 'unavailable'), REMOTE_LEASE_TIMEOUT_MS);
    if (!session.link.transport.send({ type: 'cursor-reset', id: session.id, epoch })) this.end(session, 'unavailable');
  }

  private restoreAfterCursorReset(session: HostSession, epoch: number): void {
    const cursor = session.cursor;
    if (cursor?.phase !== 'resetting' || cursor.epoch !== epoch) return;
    clearTimeout(session.cursorResetTimer);
    cursor.phase = 'restoring';
    if (!session.link.transport.cursor?.requestMode(true, epoch)) this.end(session, 'unavailable');
  }

  private handleActiveMessage(session: HostSession, event?: RemoteInput): void {
    const now = Date.now();
    if (now - session.rateWindow >= 1_000) { session.rateWindow = now; session.messageCount = 0; }
    if (++session.messageCount > 240 || session.pending.length >= 48) {
      this.end(session, 'unavailable');
      return;
    }
    if (!event) {
      if (!session.pulsePending) void this.pulse(session);
      return;
    }
    if ((event.kind === 'move' || (session.pressedButtons.size === 0 && supersedesRemoteHover(event)))
      && session.pending.at(-1)?.kind === 'move') session.pending.pop();
    if (event.kind === 'button') {
      if (event.down) session.pressedButtons.add(event.button);
      else session.pressedButtons.delete(event.button);
    } else if (event.kind === 'release') session.pressedButtons.clear();
    session.pending.push(event);
    if (!session.draining) void this.drain(session);
  }

  private async pulse(session: HostSession): Promise<void> {
    // The native lease is renewed on the owner thread without using the input worker.
    session.pulsePending = true;
    const { link, nativeHost, nativeId, id } = session;
    try {
      const result = await nativeHost.request<{ ok: boolean }>('remoteControl.pulse', { sessionId: nativeId }, { timeoutMs: 1_500 });
      if (this.current !== session) return;
      if (!link.isAvailable() || result?.ok !== true || !link.transport.send({ type: 'ack', id })) {
        this.end(session, 'unavailable');
      }
    } catch { if (this.current === session) this.end(session, 'unavailable'); }
    finally { session.pulsePending = false; }
  }

  private async drain(session: HostSession): Promise<void> {
    session.draining = true;
    const { link, nativeHost, nativeId } = session;
    try {
      while (this.current === session && session.pending.length) {
        if (!link.isAvailable()) { this.end(session, 'unavailable'); return; }
        const event = session.pending.shift();
        const result = await nativeHost.request<{ ok: boolean }>('remoteControl.input', { sessionId: nativeId, event }, { timeoutMs: 1_500 });
        if (this.current !== session) return;
        if (result?.ok !== true) {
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
    clearTimeout(session.cursorResetTimer);
    session.unsubscribe();
    if (stopNative) void session.nativeHost.request('remoteControl.stop', { sessionId: session.nativeId }, { timeoutMs: 1_500 }).catch(() => undefined);
    session.link.transport.send({ type: 'ended', id: session.id, reason });
    if (session.cursor && session.cursor.phase !== 'video') session.link.transport.cursor?.requestMode(true, ++this.nextCursorEpoch);
    this.updateStatus();
  }

  private updateStatus(): void {
    this.status = this.current ? { phase: this.current.active ? 'active' : 'requesting', nickname: this.current.nickname } : undefined;
    for (const listener of this.listeners) listener();
  }
}
