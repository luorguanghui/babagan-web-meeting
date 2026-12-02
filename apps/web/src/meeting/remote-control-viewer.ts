import { isRemoteClipboardText, parseRemoteControlMessage, sendRemoteControlMessage, supersedesRemoteHover, REMOTE_LEASE_TIMEOUT_MS, REMOTE_PULSE_INTERVAL_MS,
  REMOTE_REQUEST_TIMEOUT_MS, type RemoteClipboardRequest, type RemoteClipboardResult, type RemoteCursorModeMessage, type RemoteEndReason,
  type RemoteInput } from './remote-control-protocol.js';

interface ViewerLink {
  channel: RTCDataChannel;
  pc: RTCPeerConnection;
  getStream: () => MediaStream | undefined;
  supportsLocalCursor: boolean;
  advertised: boolean;
  dispose: () => void;
}

export interface RemoteControlViewerStatus {
  phase: 'unavailable' | 'ready' | 'requesting' | 'active';
  reason?: RemoteEndReason;
  clipboard?: true;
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
  private clipboard?: { requestId: string; reading: boolean; resolve: (result?: RemoteClipboardResult) => void; timer: ReturnType<typeof setTimeout> };
  private pendingMove?: Extract<RemoteInput, { kind: 'move' }>;
  private readonly pressedButtons = new Set<number>();
  private cursorStream?: MediaStream;
  private cursorEpoch = 0;
  private cursorReady = false;
  private cursorResetEpoch?: number;
  private clearedCursorResetEpoch?: number;
  private formerCursorGrant?: { id: string; link: ViewerLink };
  private cursorMode?: RemoteCursorModeMessage;
  private presentedCursorMode?: RemoteCursorModeMessage;
  private lastVideoRtpTimestamp?: number;
  private gameCursorOnly = false;

  getSnapshot = () => this.status;
  getCursorResetSnapshot = () => this.cursorResetEpoch;
  getGameCursorOnly = () => this.gameCursorOnly;
  setGameCursorOnly = (enabled: boolean) => {
    if (this.status?.phase !== 'active' || enabled === this.gameCursorOnly) return;
    this.gameCursorOnly = enabled;
    for (const listener of this.listeners) listener();
  };
  getCursorSnapshot = () => {
    if (this.status?.phase !== 'active') return undefined;
    if (!this.link?.supportsLocalCursor || this.cursorStream !== this.link.getStream() || this.presentedCursorMode?.mode !== 'local') return 'video';
    return this.gameCursorOnly ? 'hidden' : this.presentedCursorMode.shape;
  };
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  isEngagedOn = (peer: RTCPeerConnection): boolean => this.link?.pc === peer && this.id !== undefined;
  matchesStream(stream: MediaStream | undefined): boolean { return Boolean(stream && stream === this.link?.getStream()); }

  setSignalingAvailable(available: boolean): void {
    this.signalingAvailable = available;
    if (!available) this.finish('unavailable');
    else if (!this.id) this.updateIdle(this.status?.reason);
  }

  attach(channel: RTCDataChannel, pc: RTCPeerConnection, getStream: () => MediaStream | undefined,
    { supportsLocalCursor = false }: { supportsLocalCursor?: boolean } = {}): () => void {
    this.link?.dispose();
    const dispose = () => {
      if (this.link !== link) return;
      this.finish();
      this.link = undefined;
      this.formerCursorGrant = undefined;
      this.clearCursorReset();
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
      if (this.link !== link || channel.bufferedAmount !== 0) return;
      if (this.clearedCursorResetEpoch !== undefined) this.acknowledgeCursorReset(this.clearedCursorResetEpoch);
      if (this.pendingMove) this.sendInput(this.pendingMove);
    };
    const receive = (event: MessageEvent) => {
      if (this.link !== link) return;
      const message = parseRemoteControlMessage(event.data);
      if (!message) return;
      if (message.type === 'availability') { link.advertised = message.available; refresh(); return; }
      const former = this.formerCursorGrant?.link === link && message.id === this.formerCursorGrant.id;
      if (!former && (!this.id || message.id !== this.id)) return;
      if (message.type === 'cursor-reset') {
        if (!link.supportsLocalCursor || (!former && this.status?.phase !== 'active') || message.epoch <= this.cursorEpoch) return;
        this.cursorEpoch = message.epoch;
        this.cursorMode = undefined;
        this.presentedCursorMode = undefined;
        this.cursorResetEpoch = message.epoch;
        this.clearedCursorResetEpoch = undefined;
        for (const listener of this.listeners) listener();
        return;
      }
      if (former) {
        if (message.type === 'ended') {
          this.formerCursorGrant = undefined;
          this.clearCursorReset();
          for (const listener of this.listeners) listener();
        }
        return;
      }
      if (message.type === 'cursor-mode' || message.type === 'cursor-state') {
        if (!link.supportsLocalCursor || this.status?.phase !== 'active') return;
        const stream = link.getStream();
        if (!stream) return;
        this.resetCursorStream(stream);
        const current = this.cursorMode;
        if (message.type === 'cursor-mode' && message.epoch > this.cursorEpoch) {
          this.cursorEpoch = message.epoch;
          this.cursorMode = message;
        }
        if (message.type === 'cursor-state' && current?.mode === 'local' && current.epoch === message.epoch) {
          this.cursorMode = { ...current, shape: message.shape };
        }
        this.updatePresentedCursor();
        return;
      }
      if (message.type === 'ended') this.finish(message.reason, false);
      if (message.type === 'ack' && this.status?.phase === 'active') this.lastAck = Date.now();
      if (message.type === 'clipboard-ready' && this.status?.phase === 'active') {
        this.update({ ...this.status, clipboard: true });
      }
      if (message.type === 'clipboard-result' && this.clipboard?.requestId === message.requestId) {
        if (!message.ok) this.finishClipboard({ ok: false });
        else if (this.clipboard.reading && message.text !== undefined) this.finishClipboard({ ok: true, text: message.text });
        else if (!this.clipboard.reading && message.text === undefined) this.finishClipboard({ ok: true });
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
    const link: ViewerLink = { channel, pc, getStream, supportsLocalCursor, advertised: false, dispose };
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

  observeVideoFrame(stream: HTMLMediaElement['srcObject'], rtpTimestamp: number | undefined): void {
    const { link, id } = this;
    if (!id || !stream || stream !== link?.getStream() || !link.supportsLocalCursor || this.status?.phase !== 'active'
      || rtpTimestamp === undefined || !Number.isInteger(rtpTimestamp) || rtpTimestamp < 0 || rtpTimestamp > 0xffff_ffff) return;
    this.resetCursorStream(stream);
    this.lastVideoRtpTimestamp = rtpTimestamp;
    if (!this.cursorReady) this.cursorReady = sendRemoteControlMessage(link.channel, { type: 'cursor-ready', id });
    this.updatePresentedCursor();
  }

  acknowledgeCursorReset(epoch: number): void {
    const { link, id } = this;
    if (!link?.supportsLocalCursor || epoch !== this.cursorResetEpoch) return;
    const grantId = this.status?.phase === 'active' ? id
      : this.formerCursorGrant?.link === link ? this.formerCursorGrant.id : undefined;
    if (!grantId) return;
    this.clearedCursorResetEpoch = epoch;
    if (sendRemoteControlMessage(link.channel, { type: 'cursor-reset-ack', id: grantId, epoch })) {
      this.cursorResetEpoch = undefined;
      this.clearedCursorResetEpoch = undefined;
      for (const listener of this.listeners) listener();
    }
  }

  private resetCursorStream(stream: MediaStream): void {
    if (stream === this.cursorStream) return;
    const wasLocal = this.presentedCursorMode?.mode === 'local';
    this.cursorStream = stream;
    this.cursorMode = undefined;
    this.presentedCursorMode = undefined;
    this.lastVideoRtpTimestamp = undefined;
    if (wasLocal) for (const listener of this.listeners) listener();
  }

  private updatePresentedCursor(): void {
    const mode = this.cursorMode;
    if (!mode || this.lastVideoRtpTimestamp === undefined || mode === this.presentedCursorMode) return;
    // Compare serial numbers within the same video stream, including RTP timestamp wraparound.
    if (mode.epoch !== this.presentedCursorMode?.epoch && ((this.lastVideoRtpTimestamp - mode.rtpTimestamp) >>> 0) >= 0x8000_0000) return;
    const previous = this.getCursorSnapshot();
    this.presentedCursorMode = mode;
    if (this.getCursorSnapshot() !== previous) for (const listener of this.listeners) listener();
  }

  request = (): void => {
    const link = this.link;
    if (this.id || this.formerCursorGrant || !link || !this.available() || !link.getStream()) return;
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
    const pending = this.pendingMove;
    this.pendingMove = undefined;
    // Accept the latest position locally without queuing old coordinates ahead of clicks and keys.
    if (event.kind === 'move' && link.channel.bufferedAmount > 0) { this.pendingMove = event; return true; }
    if (event.kind !== 'move' && pending && (this.pressedButtons.size > 0 || !supersedesRemoteHover(event))
      && !sendRemoteControlMessage(link.channel, { type: 'input', id, event: pending })) {
      this.finish('unavailable'); return false;
    }
    if (sendRemoteControlMessage(link.channel, { type: 'input', id, event })) {
      if (event.kind === 'button') {
        if (event.down) this.pressedButtons.add(event.button);
        else this.pressedButtons.delete(event.button);
      } else if (event.kind === 'release') this.pressedButtons.clear();
      return true;
    }
    if (event.kind !== 'move') this.finish('unavailable');
    return false;
  };

  stop = (): void => { if (this.id) this.finish(); };

  exchangeClipboard = (text?: string): Promise<RemoteClipboardResult | undefined> => {
    const { id, link } = this;
    if (!id || !link || this.status?.clipboard !== true || !this.available() || this.clipboard
      || (text !== undefined && (!isRemoteClipboardText(text) || !text.length))) return Promise.resolve(undefined);
    const requestId = crypto.randomUUID();
    const request: RemoteClipboardRequest = text === undefined
      ? { type: 'clipboard-read', id, requestId }
      : { type: 'clipboard-write', id, requestId, text };
    return new Promise(resolve => {
      const timer = setTimeout(() => this.finishClipboard(), 3_000);
      this.clipboard = { requestId, resolve, reading: text === undefined, timer };
      if (!sendRemoteControlMessage(link.channel, request)) this.finishClipboard();
    });
  };

  private finishClipboard(result?: RemoteClipboardResult): void {
    const pending = this.clipboard;
    if (!pending) return;
    this.clipboard = undefined;
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  private available(): boolean {
    return this.signalingAvailable && this.link?.advertised === true && this.link.pc.connectionState === 'connected'
      && this.link.channel.readyState === 'open';
  }

  private sendPulse(): void {
    if (!this.link || !this.id || !this.available() || Date.now() - this.lastAck >= REMOTE_LEASE_TIMEOUT_MS
      || !sendRemoteControlMessage(this.link.channel, { type: 'pulse', id: this.id })) this.finish('unavailable');
  }

  private finish(reason?: RemoteEndReason, notify = true): void {
    const { id, link } = this;
    if (notify && id && link?.supportsLocalCursor && (this.cursorReady || this.cursorResetEpoch !== undefined)) {
      this.formerCursorGrant = { id, link };
    }
    this.id = undefined;
    this.finishClipboard();
    this.gameCursorOnly = false;
    this.pendingMove = undefined;
    this.pressedButtons.clear();
    this.cursorStream = undefined;
    this.cursorReady = false;
    if (!this.formerCursorGrant) this.clearCursorReset();
    this.cursorMode = undefined;
    this.presentedCursorMode = undefined;
    this.lastVideoRtpTimestamp = undefined;
    clearTimeout(this.timeout);
    clearInterval(this.pulse);
    this.updateIdle(reason);
    if (notify && id && link) sendRemoteControlMessage(link.channel, { type: 'cancel', id });
  }

  private clearCursorReset(): void {
    this.cursorEpoch = 0;
    this.cursorResetEpoch = undefined;
    this.clearedCursorResetEpoch = undefined;
  }

  private updateIdle(reason?: RemoteEndReason): void {
    this.update(this.link ? { phase: this.available() ? 'ready' : 'unavailable', reason } : undefined);
  }

  private update(status?: RemoteControlViewerStatus): void {
    if (this.status?.phase === status?.phase && this.status?.reason === status?.reason && this.status?.clipboard === status?.clipboard) return;
    this.status = status;
    for (const listener of this.listeners) listener();
  }
}
