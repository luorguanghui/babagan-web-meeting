import { parseRemoteControlMessage, sendRemoteControlMessage, REMOTE_LEASE_TIMEOUT_MS, REMOTE_PULSE_INTERVAL_MS,
  REMOTE_REQUEST_TIMEOUT_MS, type RemoteEndReason, type RemoteInput } from './remote-control-protocol.js';

interface ViewerLink {
  channel: RTCDataChannel;
  pc: RTCPeerConnection;
  getStream: () => MediaStream | undefined;
  advertised: boolean;
  dispose: () => void;
}

export interface RemoteControlViewerStatus {
  phase: 'unavailable' | 'ready' | 'requesting' | 'active';
  reason?: RemoteEndReason;
}

export class RemoteControlViewer {
  private readonly listeners = new Set<() => void>();
  private link?: ViewerLink;
  private status?: RemoteControlViewerStatus;
  private id?: string;
  private signalingAvailable = false;
  private timeout?: ReturnType<typeof setTimeout>;
  private pulse?: ReturnType<typeof setInterval>;
  private lastAck = 0;

  getSnapshot = () => this.status;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  isEngagedOn = (peer: RTCPeerConnection): boolean => this.link?.pc === peer && this.id !== undefined;
  matchesStream(stream: MediaStream | undefined): boolean { return Boolean(stream && stream === this.link?.getStream()); }

  setSignalingAvailable(available: boolean): void {
    this.signalingAvailable = available;
    if (!available) this.finish('unavailable');
    else if (!this.id) this.updateIdle(this.status?.reason);
  }

  attach(channel: RTCDataChannel, pc: RTCPeerConnection, getStream: () => MediaStream | undefined): () => void {
    this.link?.dispose();
    const dispose = () => {
      if (this.link !== link) return;
      this.finish();
      this.link = undefined;
      channel.removeEventListener('message', receive);
      channel.removeEventListener('close', dispose);
      channel.removeEventListener('error', dispose);
      pc.removeEventListener('connectionstatechange', refresh);
      if (channel.readyState !== 'closed') channel.close();
      this.update(undefined);
    };
    const refresh = () => {
      if (this.link !== link) return;
      if (!this.available() && this.id) this.finish('unavailable');
      else if (!this.id) this.updateIdle(this.status?.reason);
    };
    const receive = (event: MessageEvent) => {
      if (this.link !== link) return;
      const message = parseRemoteControlMessage(event.data);
      if (!message) return;
      if (message.type === 'availability') { link.advertised = message.available; refresh(); return; }
      if (!this.id || message.id !== this.id) return;
      if (message.type === 'ended') this.finish(message.reason, false);
      if (message.type === 'ack' && this.status?.phase === 'active') this.lastAck = Date.now();
      if (message.type === 'granted' && this.status?.phase === 'requesting') {
        clearTimeout(this.timeout);
        if (!this.available()) { this.finish('unavailable'); return; }
        this.lastAck = Date.now();
        this.update({ phase: 'active' });
        this.pulse = setInterval(() => this.sendPulse(), REMOTE_PULSE_INTERVAL_MS);
        this.sendPulse();
      }
    };
    const link: ViewerLink = { channel, pc, getStream, advertised: false, dispose };
    this.link = link;
    channel.addEventListener('message', receive);
    channel.addEventListener('close', dispose);
    channel.addEventListener('error', dispose);
    pc.addEventListener('connectionstatechange', refresh);
    this.updateIdle();
    return dispose;
  }

  request = (): void => {
    const link = this.link;
    if (this.id || !link || !this.available() || !link.getStream()) return;
    const id = crypto.randomUUID();
    if (!sendRemoteControlMessage(link.channel, { type: 'request', id })) { this.updateIdle('unavailable'); return; }
    this.id = id;
    this.update({ phase: 'requesting' });
    this.timeout = setTimeout(() => this.finish('timeout'), REMOTE_REQUEST_TIMEOUT_MS);
  };

  sendInput = (event: RemoteInput): boolean => {
    if (this.status?.phase !== 'active' || !this.id || !this.link) return false;
    if (this.available() && sendRemoteControlMessage(this.link.channel, { type: 'input', id: this.id, event })) return true;
    if (event.kind !== 'move' || !this.available()) this.finish('unavailable');
    return false;
  };

  stop = (): void => { if (this.id) this.finish(); };

  private available(): boolean {
    return this.signalingAvailable && this.link?.advertised === true && this.link.pc.connectionState === 'connected'
      && this.link.channel.readyState === 'open';
  }

  private sendPulse(): void {
    if (!this.link || !this.id || !this.available() || Date.now() - this.lastAck >= REMOTE_LEASE_TIMEOUT_MS
      || !sendRemoteControlMessage(this.link.channel, { type: 'pulse', id: this.id })) this.finish('unavailable');
  }

  private finish(reason?: RemoteEndReason, notify = true): void {
    const id = this.id;
    this.id = undefined;
    clearTimeout(this.timeout);
    clearInterval(this.pulse);
    if (notify && id && this.link) sendRemoteControlMessage(this.link.channel, { type: 'cancel', id });
    this.updateIdle(reason);
  }

  private updateIdle(reason?: RemoteEndReason): void {
    this.update(this.link ? { phase: this.available() ? 'ready' : 'unavailable', reason } : undefined);
  }

  private update(status?: RemoteControlViewerStatus): void {
    if (this.status?.phase === status?.phase && this.status?.reason === status?.reason) return;
    this.status = status;
    for (const listener of this.listeners) listener();
  }
}
