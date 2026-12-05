import { isRemoteClipboardText, parseRemoteControlMessage, sendRemoteControlMessage, supersedesRemoteHover, REMOTE_LEASE_TIMEOUT_MS, REMOTE_PULSE_INTERVAL_MS,
  REMOTE_REQUEST_TIMEOUT_MS, type RemoteClipboardRequest, type RemoteClipboardResult, type RemoteCursorModeMessage, type RemoteEndReason,
  type RemoteInput, type RemoteMotionMessage, type RemotePosition } from './remote-control-protocol.js';

import { RemoteInputTiming, type RemoteInputTimingSnapshot } from './remote-input-timing.js';

const MOTION_SETTLE_MS = 80;
const TEXT_FOCUS_MAX_AGE_MS = 750;

interface ViewerLink {
  channel: RTCDataChannel;
  motionChannel?: RTCDataChannel;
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
  inputTiming?: RemoteInputTimingSnapshot;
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
  private lastFastMove?: Extract<RemoteInput, { kind: 'move' }>;
  private motionSettle?: ReturnType<typeof setTimeout>;
  private motionSequence = 0;
  private reliableInputs = 0;
  private inputTimingEnabled = false;
  private readonly inputTiming = new RemoteInputTiming();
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
  private textFocus?: { sequence: number; deadline: number; stream: MediaStream; apply(point: RemotePosition): void };

  constructor(private readonly options: {
    onTransportLost?: (peer: RTCPeerConnection) => void;
    /** Personal sessions resume without treating a lost peer as an explicit user stop. */
    preserveSessionOnTransportLoss?: boolean;
  } = {}) {}

  getSnapshot = () => this.status;
  getCursorResetSnapshot = () => this.cursorResetEpoch;
  getGameCursorOnly = () => this.gameCursorOnly;
  setGameCursorOnly = (enabled: boolean) => {
    if (this.status?.phase !== 'active' || enabled === this.gameCursorOnly) return;
    this.gameCursorOnly = enabled;
    if (enabled) this.cancelTextFocus();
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
    { supportsLocalCursor = false, motionChannel, initialAvailability = false }: {
      supportsLocalCursor?: boolean; motionChannel?: RTCDataChannel; initialAvailability?: boolean
    } = {}): () => void {
    this.link?.dispose();
    const dispose = () => detach(false);
    const lost = () => detach(true);
    const detach = (unexpected: boolean) => {
      if (this.link !== link) return;
      if (this.id && (unexpected || this.options.preserveSessionOnTransportLoss)) this.interrupt();
      else this.finish();
      this.link = undefined;
      this.formerCursorGrant = undefined;
      this.clearCursorReset();
      channel.removeEventListener('message', receive);
      channel.removeEventListener('bufferedamountlow', flushMove);
      channel.removeEventListener('close', lost);
      channel.removeEventListener('error', lost);
      motionChannel?.removeEventListener('bufferedamountlow', flushMotion);
      motionChannel?.removeEventListener('close', flushMotion);
      pc.removeEventListener('connectionstatechange', refresh);
      if (channel.readyState !== 'closed') channel.close();
      if (motionChannel && motionChannel.readyState !== 'closed') motionChannel.close();
      this.update(undefined);
    };
    const refresh = () => {
      if (this.link !== link) return;
      if (!this.available() && this.id) this.interrupt();
      else if (!this.id) this.updateIdle(this.status?.reason);
    };
    const flushMove = () => {
      if (this.link !== link || channel.bufferedAmount !== 0) return;
      if (this.clearedCursorResetEpoch !== undefined) this.acknowledgeCursorReset(this.clearedCursorResetEpoch);
      if (this.pendingMove) this.sendInput(this.pendingMove);
      else if (this.motionSettle === undefined) this.settleMotion();
    };
    const flushMotion = () => {
      if (this.link !== link) return;
      const move = this.pendingMove ?? (motionChannel?.readyState === 'closed' ? this.lastFastMove : undefined);
      if (move) this.sendInput(move);
    };
    const receive = (event: MessageEvent) => {
      if (this.link !== link) return;
      const message = parseRemoteControlMessage(event.data);
      if (!message) return;
      if (message.type === 'availability') {
        link.advertised = message.available;
        if (!message.available && this.id && !this.options.preserveSessionOnTransportLoss
          && pc.connectionState === 'connected' && channel.readyState === 'open') {
          this.finish('unavailable');
        } else refresh();
        return;
      }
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
      if (message.type === 'text-focus') {
        const probe = this.textFocus;
        if (!probe || message.sequence !== probe.sequence) return;
        this.cancelTextFocus();
        if (this.status?.phase === 'active' && this.available() && performance.now() <= probe.deadline
          && probe.stream === link.getStream() && !this.gameCursorOnly && this.getCursorSnapshot() !== 'hidden') {
          probe.apply({ x: message.x, y: message.y });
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
      if (message.type === 'input-timing-ready' && this.status?.phase === 'active' && !this.inputTimingEnabled) {
        this.inputTimingEnabled = sendRemoteControlMessage(channel, { type: 'input-timing-on', id: message.id });
      }
      if (message.type === 'input-applied' && this.status?.phase === 'active' && this.inputTimingEnabled) {
        const inputTiming = this.inputTiming.confirm(message.sequence, performance.now());
        if (inputTiming) this.update({ ...this.status, inputTiming });
      }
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
        if (!this.available()) { this.interrupt(); return; }
        this.lastAck = Date.now();
        this.update({ phase: 'active' });
        this.pulse = setInterval(() => this.sendPulse(), REMOTE_PULSE_INTERVAL_MS);
        this.sendPulse();
      }
    };
    const link: ViewerLink = { channel, motionChannel, pc, getStream, supportsLocalCursor, advertised: initialAvailability, dispose };
    this.link = link;
    channel.bufferedAmountLowThreshold = 0;
    channel.addEventListener('message', receive);
    channel.addEventListener('bufferedamountlow', flushMove);
    channel.addEventListener('close', lost);
    channel.addEventListener('error', lost);
    if (motionChannel) {
      motionChannel.bufferedAmountLowThreshold = 0;
      motionChannel.addEventListener('bufferedamountlow', flushMotion);
      motionChannel.addEventListener('close', flushMotion);
    }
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
    if (!sendRemoteControlMessage(link.channel, { type: 'request', id })) { this.interrupt(); return; }
    this.id = id;
    this.update({ phase: 'requesting' });
    this.timeout = setTimeout(() => {
      if (this.options.preserveSessionOnTransportLoss) this.cancelPendingRequest();
      else this.interrupt('timeout');
    }, REMOTE_REQUEST_TIMEOUT_MS);
  };

  cancelPendingRequest(): void {
    if (this.status?.phase !== 'requesting') return;
    const { id, link } = this;
    const keepVideo = this.options.preserveSessionOnTransportLoss === true;
    this.finish('timeout', !keepVideo);
    if (keepVideo && id && link) sendRemoteControlMessage(link.channel, { type: 'cancel-request', id });
  }

  sendInput = (event: RemoteInput): boolean => {
    this.cancelTextFocus();
    const { id, link } = this;
    if (this.status?.phase !== 'active' || !id || !link) return false;
    if (!this.available()) { this.interrupt(); return false; }
    const pending = this.pendingMove;
    this.pendingMove = undefined;
    const motion = link.motionChannel;
    if (event.kind === 'move' && this.pressedButtons.size === 0 && motion?.readyState === 'open') {
      if (motion.bufferedAmount > 0) { this.pendingMove = event; return true; }
      const packet: RemoteMotionMessage = { type: 'motion', id, sequence: ++this.motionSequence, after: this.reliableInputs,
        x: event.x, y: event.y };
      try {
        motion.send(JSON.stringify(packet));
        this.lastFastMove = event;
        clearTimeout(this.motionSettle);
        this.motionSettle = setTimeout(() => {
          this.motionSettle = undefined;
          this.settleMotion();
        }, MOTION_SETTLE_MS);
        return true;
      } catch { /* An unavailable optional channel falls back to the reliable input path. */ }
    }
    // Accept the latest position locally without queuing old coordinates ahead of clicks and keys.
    if (event.kind === 'move' && link.channel.bufferedAmount > 0) { this.pendingMove = event; return true; }
    const preceding = pending ?? this.lastFastMove;
    this.lastFastMove = undefined;
    clearTimeout(this.motionSettle);
    this.motionSettle = undefined;
    if (event.kind !== 'move' && preceding && (this.pressedButtons.size > 0 || !supersedesRemoteHover(event))
      && !this.sendReliableInput(link, id, preceding)) {
      this.interrupt(); return false;
    }
    if (this.sendReliableInput(link, id, event)) {
      if (event.kind === 'button') {
        if (event.down) this.pressedButtons.add(event.button);
        else this.pressedButtons.delete(event.button);
      } else if (event.kind === 'release') this.pressedButtons.clear();
      return true;
    }
    if (event.kind !== 'move') this.interrupt();
    return false;
  };

  /** Optional host hint tied to the just-sent primary tap. Older peers still receive the complete click. */
  probeTextFocus = (apply: (point: RemotePosition) => void): void => {
    const { id, link, reliableInputs: sequence } = this;
    const stream = link?.getStream();
    if (this.status?.phase !== 'active' || !id || !link || !stream || !sequence || !this.available()
      || this.gameCursorOnly || this.getCursorSnapshot() === 'hidden') return;
    this.textFocus = { sequence, stream, apply, deadline: performance.now() + TEXT_FOCUS_MAX_AGE_MS };
    if (!sendRemoteControlMessage(link.channel, { type: 'text-focus-probe', id, sequence })) this.cancelTextFocus();
  };

  cancelTextFocus = (): void => { this.textFocus = undefined; };

  private sendReliableInput(link: ViewerLink, id: string, event: RemoteInput): boolean {
    if (!sendRemoteControlMessage(link.channel, { type: 'input', id, event })) return false;
    this.reliableInputs++;
    if (this.inputTimingEnabled && (event.kind === 'button' || event.kind === 'key' || event.kind === 'text')) {
      this.inputTiming.track(this.reliableInputs, performance.now());
    }
    return true;
  }

  private settleMotion(): void {
    const { link, id, lastFastMove } = this;
    // A lost final position must still reach a resting pointer, once the reliable lane can accept it.
    if (link && id && lastFastMove && !this.pendingMove && link.channel.bufferedAmount === 0 && this.available()
        && this.sendReliableInput(link, id, lastFastMove)) this.lastFastMove = undefined;
  }

  stop = (): void => { if (this.id) this.finish(); };

  playbackInterrupted = (): void => {
    if (!this.id) return;
    if (this.options.preserveSessionOnTransportLoss) this.interrupt();
    else this.stop();
  };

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
      || !sendRemoteControlMessage(this.link.channel, { type: 'pulse', id: this.id })) this.interrupt();
  }

  private interrupt(reason: RemoteEndReason = 'unavailable'): void {
    const { id, link } = this;
    if (id && link && this.signalingAvailable) this.options.onTransportLost?.(link.pc);
    this.finish(reason, !this.options.preserveSessionOnTransportLoss);
  }

  private finish(reason?: RemoteEndReason, notify = true): void {
    const { id, link } = this;
    if (notify && id && link?.supportsLocalCursor && (this.cursorReady || this.cursorResetEpoch !== undefined)) {
      this.formerCursorGrant = { id, link };
    }
    this.id = undefined;
    this.cancelTextFocus();
    this.finishClipboard();
    this.gameCursorOnly = false;
    this.pendingMove = undefined;
    this.lastFastMove = undefined;
    clearTimeout(this.motionSettle);
    this.motionSettle = undefined;
    this.reliableInputs = this.motionSequence = 0;
    this.inputTimingEnabled = false;
    this.inputTiming.reset();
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
    if (this.status?.phase === status?.phase
      && this.status?.reason === status?.reason
      && this.status?.clipboard === status?.clipboard
      && this.status?.inputTiming === status?.inputTiming) return;
    this.status = status;
    for (const listener of this.listeners) listener();
  }
}
