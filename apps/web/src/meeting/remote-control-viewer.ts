import { isRelativeInput, parseRemoteControlMessage, sendRemoteControlMessage, supersedesRemoteHover, REMOTE_LEASE_TIMEOUT_MS, REMOTE_PULSE_INTERVAL_MS,
  REMOTE_REQUEST_TIMEOUT_MS, type RemoteEndReason, type RemoteInput, type RemotePointerMode } from './remote-control-protocol.js';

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
  relativePointer?: boolean;
  pointerMode?: RemotePointerMode;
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
  private pendingMove?: Extract<RemoteInput, { kind: 'move' }>;
  private readonly pressedButtons = new Set<number>();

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
      channel.removeEventListener('bufferedamountlow', flushMove);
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
    const flushMove = () => {
      if (this.link === link && this.pendingMove && channel.bufferedAmount === 0) this.sendInput(this.pendingMove);
    };
    const receive = (event: MessageEvent) => {
      if (this.link !== link) return;
      const message = parseRemoteControlMessage(event.data);
      if (!message) return;
      if (message.type === 'availability') { link.advertised = message.available; refresh(); return; }
      if (!this.id || message.id !== this.id) return;
      if (message.type === 'ended') this.finish(message.reason, false);
      if (message.type === 'ack' && this.status?.phase === 'active') this.lastAck = Date.now();
      if (message.type === 'relative-pointer' && this.status?.phase === 'active') this.update({ ...this.status, relativePointer: true });
      if (message.type === 'pointer-mode' && this.status?.phase === 'active' && this.status.relativePointer) {
        this.update({ ...this.status, pointerMode: message.mode });
      }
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
    channel.bufferedAmountLowThreshold = 0;
    channel.addEventListener('message', receive);
    channel.addEventListener('bufferedamountlow', flushMove);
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
    const { id, link } = this;
    if (this.status?.phase !== 'active' || !id || !link) return false;
    if (!this.available()) { this.finish('unavailable'); return false; }
    if (isRelativeInput(event) && !this.status.relativePointer) return false;
    const pending = this.pendingMove;
    this.pendingMove = undefined;
    // Accept the latest position locally without queuing old coordinates ahead of clicks and keys.
    if (event.kind === 'move' && link.channel.bufferedAmount > 0) { this.pendingMove = event; return true; }
    if (event.kind !== 'move' && pending && (this.pressedButtons.size > 0 || !supersedesRemoteHover(event))
      && !sendRemoteControlMessage(link.channel, { type: 'input', id, event: pending })) {
      this.finish('unavailable'); return false;
    }
    if (sendRemoteControlMessage(link.channel, { type: 'input', id, event })) {
      if (event.kind === 'button' || event.kind === 'button-relative') {
        if (event.down) this.pressedButtons.add(event.button);
        else this.pressedButtons.delete(event.button);
      } else if (event.kind === 'release') this.pressedButtons.clear();
      return true;
    }
    if (event.kind !== 'move') this.finish('unavailable');
    return false;
  };

  stop = (): void => { if (this.id) this.finish(); };
  discardPendingMove(): void { this.pendingMove = undefined; }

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
    this.pendingMove = undefined;
    this.pressedButtons.clear();
    clearTimeout(this.timeout);
    clearInterval(this.pulse);
    if (notify && id && this.link) sendRemoteControlMessage(this.link.channel, { type: 'cancel', id });
    this.updateIdle(reason);
  }

  private updateIdle(reason?: RemoteEndReason): void {
    this.update(this.link ? { phase: this.available() ? 'ready' : 'unavailable', reason } : undefined);
  }

  private update(status?: RemoteControlViewerStatus): void {
    if (this.status?.phase === status?.phase && this.status?.reason === status?.reason
      && this.status?.relativePointer === status?.relativePointer && this.status?.pointerMode === status?.pointerMode) return;
    this.status = status;
    for (const listener of this.listeners) listener();
  }
}
