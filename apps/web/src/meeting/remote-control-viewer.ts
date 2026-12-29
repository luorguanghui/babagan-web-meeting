import { REMOTE_MOTION_MESSAGE_LIMIT } from '@meeting/contracts';
import { base64ToBytes, bytesToBase64, isRemoteClipboardText, isRemoteInstantClipboardText, isSafeRemoteFileName, parseRemoteControlMessage,
  sendRemoteControlMessage, supersedesRemoteHover, REMOTE_CHUNK_RAW_BYTES, REMOTE_CLIPBOARD_MAX_BYTES, REMOTE_FILE_MAX_BYTES,
  REMOTE_FILE_MAX_COUNT, REMOTE_IDC_ARROW, REMOTE_IDC_IBEAM, REMOTE_LEASE_TIMEOUT_MS, REMOTE_PULSE_INTERVAL_MS,
  REMOTE_REQUEST_TIMEOUT_MS, type RemoteClipboardDataFormat, type RemoteClipboardFileDescriptor, type RemoteClipboardFormat,
  type RemoteClipboardRequest, type RemoteClipboardResult, type RemoteControlMessage, type RemoteCursorModeMessage,
  type RemoteCursorShape, type RemoteEndReason, type RemoteFileOfferItem, type RemoteFileTransferMode,
  type RemoteInput, type RemoteMotionMessage, type RemotePosition } from './remote-control-protocol.js';

import { RemoteInputTiming, type RemoteInputTimingSnapshot } from './remote-input-timing.js';

const MOTION_SETTLE_MS = 45;
const MOTION_BUFFER_LOW_WATER_BYTES = REMOTE_MOTION_MESSAGE_LIMIT;
const TEXT_FOCUS_MAX_AGE_MS = 750;

export interface RemoteCursorHint {
  cursorType: number;
  shape: RemoteCursorShape;
  x: number;
  y: number;
  locked: boolean;
  recvTsMs: number;
}

export interface RemoteViewerClipboardState {
  autoSync: boolean;
  remoteSeq: number;
  remoteText?: string;
  remoteHtml?: string;
  remoteImageUrl?: string;
  remoteFormats: readonly RemoteClipboardFormat[];
  remoteFiles: readonly RemoteClipboardFileDescriptor[];
  lastUpdatedAt?: number;
}

export interface RemoteFileTransferProgress {
  transferId: string;
  direction: 'upload' | 'download';
  mode: RemoteFileTransferMode | 'pull';
  status: 'offering' | 'transferring' | 'completed' | 'cancelled' | 'failed';
  files: ReadonlyArray<{ name: string; size: number; transferredBytes: number }>;
  totalBytes: number;
  transferredBytes: number;
  savedNames?: readonly string[];
  savedDirectory?: string;
  downloads?: ReadonlyArray<{ name: string; url: string; size: number }>;
  error?: string;
}

interface FileUploadWaiter {
  cancelled: boolean;
  savedDirectory?: string;
  accept?: (msg: Extract<RemoteControlMessage, { type: 'file-accept' }>) => void;
  chunkAck?: (nextOffset: number) => void;
  complete?: (msg: Extract<RemoteControlMessage, { type: 'file-complete' }>) => void;
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return await new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('Unable to read file chunk'));
    reader.readAsArrayBuffer(blob);
  });
}

function cursorTypeFromShape(shape: RemoteCursorShape): number {
  switch (shape) {
    case 'hidden': return -1;
    case 'text': return REMOTE_IDC_IBEAM;
    case 'wait': return 32_514;
    case 'crosshair': return 32_515;
    case 'nwse-resize': return 32_642;
    case 'nesw-resize': return 32_643;
    case 'ew-resize': return 32_644;
    case 'ns-resize': return 32_645;
    case 'move': return 32_646;
    case 'not-allowed': return 32_648;
    case 'hand': return 32_649;
    case 'progress': return 32_650;
    default: return REMOTE_IDC_ARROW;
  }
}

interface ViewerLink {
  channel: ViewerControlChannel;
  motionChannel?: ViewerControlChannel;
  pc: ViewerControlPeer;
  getStream: () => MediaStream | undefined;
  supportsLocalCursor: boolean;
  advertised: boolean;
  dispose: () => void;
}

export interface RemoteControlViewerStatus {
  phase: 'unavailable' | 'ready' | 'requesting' | 'active';
  reason?: RemoteEndReason;
  clipboard?: true;
  clipboardV2?: true;
  fileTransfer?: true;
  cursorHint?: true;
  inputTiming?: RemoteInputTimingSnapshot;
}

export class RemoteControlViewer {
  private readonly listeners = new Set<() => void>();
  private readonly cursorHintListeners = new Set<(hint: RemoteCursorHint) => void>();
  private readonly clipboardListeners = new Set<(state: RemoteViewerClipboardState) => void>();
  private link?: ViewerLink;
  private status?: RemoteControlViewerStatus;
  private id?: string;
  private signalingAvailable = false;
  private timeout?: ReturnType<typeof setTimeout>;
  private pulse?: ReturnType<typeof setInterval>;
  private lastAck = 0;
  private clipboard?: { requestId: string; reading: boolean; resolve: (result?: RemoteClipboardResult) => void; timer: ReturnType<typeof setTimeout> };
  private clipboardSeq = 0;
  private clipboardState: RemoteViewerClipboardState = { autoSync: true, remoteSeq: 0, remoteFormats: [], remoteFiles: [] };
  private localDelayedPayloads = new Map<RemoteClipboardDataFormat, Uint8Array>();
  private clipboardBlockAcks = new Map<string, () => void>();
  private clipboardPulls = new Map<string, {
    format: RemoteClipboardDataFormat;
    totalSize?: number;
    chunks: Map<number, Uint8Array>;
    totalBlocks?: number;
    timer: ReturnType<typeof setTimeout>;
    resolve: (bytes?: Uint8Array) => void;
  }>();
  private fileTransfers: RemoteFileTransferProgress[] = [];
  private fileUploadWaiters = new Map<string, FileUploadWaiter>();
  private fileDownloads = new Map<string, {
    cancelled: boolean;
    files: Array<{ fileIndex: number; name: string; size: number; chunks: Uint8Array[]; received: number }>;
    resolve: (ok: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private cursorHint?: RemoteCursorHint;
  private pendingMove?: Extract<RemoteInput, { kind: 'move' }>;
  private lastFastMove?: Extract<RemoteInput, { kind: 'move' }>;
  private motionSettle?: ReturnType<typeof setTimeout>;
  private motionSequence = 0;
  private dragMotionReady = false;
  private reliableInputs = 0;
  private firstInputReported = false;
  private inputTimingEnabled = false;
  private readonly inputTiming = new RemoteInputTiming();
  private readonly motionTiming = new RemoteInputTiming(512);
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
    onTransportLost?: (peer: ViewerControlPeer) => void;
    onFirstInput?: (stage: 'sent' | 'confirmed') => void;
    onMotionRoundTrip?: (sample: RemoteInputTimingSnapshot) => void;
    /** Personal sessions resume without treating a lost peer as an explicit user stop. */
    preserveSessionOnTransportLoss?: boolean;
  } = {}) {}

  getSnapshot = () => this.status;
  getCursorResetSnapshot = () => this.cursorResetEpoch;
  getCursorHintSnapshot = () => this.cursorHint;
  getClipboardState = () => this.clipboardState;
  getFileTransfers = () => this.fileTransfers;
  getEstimatedRttMs = (): number => {
    const rtt = this.status?.inputTiming?.p90Ms;
    return typeof rtt === 'number' && Number.isFinite(rtt) && rtt > 0 ? rtt : 60;
  };
  onCursorHint = (listener: (hint: RemoteCursorHint) => void): (() => void) => {
    this.cursorHintListeners.add(listener);
    return () => { this.cursorHintListeners.delete(listener); };
  };
  onClipboardRemoteChange = (listener: (state: RemoteViewerClipboardState) => void): (() => void) => {
    this.clipboardListeners.add(listener);
    return () => { this.clipboardListeners.delete(listener); };
  };
  setClipboardAutoSync = (enabled: boolean): void => {
    if (this.clipboardState.autoSync === enabled) return;
    this.clipboardState = { ...this.clipboardState, autoSync: enabled };
    for (const listener of this.listeners) listener();
  };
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
  isActiveOn = (peer: ViewerControlPeer): boolean => this.link?.pc === peer && this.status?.phase === 'active';
  isEngagedOn = (peer: ViewerControlPeer): boolean => this.link?.pc === peer && this.id !== undefined;
  matchesStream(stream: MediaStream | undefined): boolean { return Boolean(stream && stream === this.link?.getStream()); }

  hasOpenChannelFor(stream: MediaStream): boolean {
    return this.matchesStream(stream) && this.link?.channel.readyState === 'open'
      && this.link.pc.connectionState === 'connected';
  }

  setSignalingAvailable(available: boolean): void {
    this.signalingAvailable = available;
    if (!available) this.interrupt();
    else if (!this.id) this.updateIdle(this.status?.reason);
  }

  attach(channel: ViewerControlChannel, pc: ViewerControlPeer, getStream: () => MediaStream | undefined,
    { supportsLocalCursor = false, motionChannel, initialAvailability = false }: {
      supportsLocalCursor?: boolean; motionChannel?: ViewerControlChannel; initialAvailability?: boolean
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
      motionChannel?.removeEventListener('error', closeMotion);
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
      if (this.motionSettle === undefined) this.settleMotion();
      else if (this.pendingMove) this.sendInput(this.pendingMove);
    };
    const flushMotion = () => {
      if (this.link !== link) return;
      const move = this.pendingMove ?? (motionChannel?.readyState === 'closed' ? this.lastFastMove : undefined);
      if (move) this.sendInput(move);
    };
    const closeMotion = () => { motionChannel?.close(); };
    const receive = (event: Event) => {
      if (this.link !== link) return;
      const message = parseRemoteControlMessage((event as MessageEvent).data);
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
      if (message.type === 'cursor-hint' && this.status?.phase === 'active') {
        const hint: RemoteCursorHint = {
          cursorType: message.cursorType,
          shape: message.shape,
          x: message.x,
          y: message.y,
          locked: message.locked === true || message.cursorType === -1,
          recvTsMs: performance.now()
        };
        this.cursorHint = hint;
        for (const listener of this.cursorHintListeners) listener(hint);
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
        const shape = message.type === 'cursor-state' ? message.shape : (message.mode === 'local' ? message.shape : undefined);
        if (shape) {
          const hint: RemoteCursorHint = {
            cursorType: cursorTypeFromShape(shape),
            shape,
            x: this.cursorHint?.x ?? 32_768,
            y: this.cursorHint?.y ?? 32_768,
            locked: shape === 'hidden',
            recvTsMs: performance.now()
          };
          this.cursorHint = hint;
          for (const listener of this.cursorHintListeners) listener(hint);
        }
        return;
      }
      if (message.type === 'ended') this.finish(message.reason, false);
      if (message.type === 'ack' && this.status?.phase === 'active') this.lastAck = Date.now();
      if (message.type === 'input-timing-ready' && this.status?.phase === 'active' && !this.inputTimingEnabled) {
        this.inputTimingEnabled = sendRemoteControlMessage(channel, { type: 'input-timing-on', id: message.id });
      }
      if (message.type === 'input-applied' && this.status?.phase === 'active' && this.inputTimingEnabled) {
        const inputTiming = this.inputTiming.confirm(message.sequence, performance.now());
        if (inputTiming) {
          if (!this.status.inputTiming) this.options.onFirstInput?.('confirmed');
          this.update({ ...this.status, inputTiming });
        }
      }
      if (message.type === 'motion-applied' && this.status?.phase === 'active' && this.inputTimingEnabled) {
        const sample = this.motionTiming.confirm(message.sequence, performance.now());
        if (sample) this.options.onMotionRoundTrip?.(sample);
      }
      if (message.type === 'clipboard-ready' && this.status?.phase === 'active') {
        this.update({ ...this.status, clipboard: true });
      }
      if (message.type === 'features-ready' && this.status?.phase === 'active') {
        this.update({
          ...this.status,
          ...(message.clipboardV2 ? { clipboardV2: true } : {}),
          ...(message.fileTransfer ? { fileTransfer: true } : {}),
          ...(message.cursorHint ? { cursorHint: true } : {})
        });
      }
      if (message.type === 'clipboard-result' && this.clipboard?.requestId === message.requestId) {
        if (!message.ok) this.finishClipboard({ ok: false });
        else if (this.clipboard.reading && message.text !== undefined) this.finishClipboard({ ok: true, text: message.text });
        else if (!this.clipboard.reading && message.text === undefined) this.finishClipboard({ ok: true });
      }
      if (message.type === 'clipboard-text-change' && this.status?.phase === 'active') {
        this.handleRemoteClipboardTextChange(message.seq, message.text);
      }
      if (message.type === 'clipboard-format-list' && this.status?.phase === 'active') {
        this.handleRemoteClipboardFormatList(message.seq, message.formats, message.files);
      }
      if (message.type === 'clipboard-data-ask' && this.status?.phase === 'active') {
        void this.answerClipboardDataAsk(message.requestId, message.format);
      }
      if (message.type === 'clipboard-data-confirm' && this.status?.phase === 'active') {
        this.handleClipboardDataConfirm(message.requestId, message.ok, message.totalSize);
      }
      if (message.type === 'clipboard-data-block' && this.status?.phase === 'active') {
        this.handleClipboardDataBlock(message.requestId, message.blockIndex, message.totalBlocks, message.data);
      }
      if (message.type === 'clipboard-data-block-ack' && this.status?.phase === 'active') {
        const key = `${message.requestId}:${message.blockIndex}`;
        const resolve = this.clipboardBlockAcks.get(key);
        if (resolve) { this.clipboardBlockAcks.delete(key); resolve(); }
      }
      if (message.type === 'file-accept' && this.status?.phase === 'active') {
        const waiter = this.fileUploadWaiters.get(message.transferId);
        if (waiter?.accept) { const fn = waiter.accept; waiter.accept = undefined; fn(message); }
      }
      if (message.type === 'file-chunk-ack' && this.status?.phase === 'active') {
        const waiter = this.fileUploadWaiters.get(message.transferId);
        if (waiter?.chunkAck) { const fn = waiter.chunkAck; waiter.chunkAck = undefined; fn(message.nextOffset); }
      }
      if (message.type === 'file-pull-accept' && this.status?.phase === 'active') {
        this.handleFilePullAccept(message);
      }
      if (message.type === 'file-chunk' && this.status?.phase === 'active') {
        this.handleIncomingFileChunk(message);
      }
      if (message.type === 'file-location' && this.status?.phase === 'active') {
        const waiter = this.fileUploadWaiters.get(message.transferId);
        if (waiter?.complete) waiter.savedDirectory = message.directory;
      }
      if (message.type === 'file-complete' && this.status?.phase === 'active') {
        const waiter = this.fileUploadWaiters.get(message.transferId);
        if (waiter?.complete) { const fn = waiter.complete; waiter.complete = undefined; fn(message); }
        else this.handleIncomingFileComplete(message);
      }
      if (message.type === 'file-cancel' && this.status?.phase === 'active') {
        this.handleRemoteFileCancel(message.transferId, message.reason);
      }
      if (message.type === 'granted' && this.status?.phase === 'requesting') {
        clearTimeout(this.timeout);
        if (!this.available()) { this.interrupt(); return; }
        this.lastAck = Date.now();
        this.update({ phase: 'active' });
        this.pulse = setInterval(() => this.sendPulse(), REMOTE_PULSE_INTERVAL_MS);
        this.sendPulse();
      }
      if (message.type === 'drag-motion-ready' && this.status?.phase === 'active') this.dragMotionReady = true;
    };
    const link: ViewerLink = { channel, motionChannel, pc, getStream, supportsLocalCursor, advertised: initialAvailability, dispose };
    this.link = link;
    channel.bufferedAmountLowThreshold = 0;
    channel.addEventListener('message', receive);
    channel.addEventListener('bufferedamountlow', flushMove);
    channel.addEventListener('close', lost);
    channel.addEventListener('error', lost);
    if (motionChannel) {
      motionChannel.bufferedAmountLowThreshold = MOTION_BUFFER_LOW_WATER_BYTES;
      motionChannel.addEventListener('bufferedamountlow', flushMotion);
      motionChannel.addEventListener('close', flushMotion);
      motionChannel.addEventListener('error', closeMotion);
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
    if (event.kind === 'move' && (this.dragMotionReady || this.pressedButtons.size === 0) && motion?.readyState === 'open') {
      // A native send reply can span multiple pointer updates. Keep a small
      // byte window on the unordered channel before coalescing positions.
      if (motion.bufferedAmount > MOTION_BUFFER_LOW_WATER_BYTES) {
        this.pendingMove = event;
        // A blocked first move has no earlier successful send to arm a
        // fallback. Bound the wait even if more coordinates keep arriving.
        this.scheduleSettle();
        return true;
      }
      const packet: RemoteMotionMessage = { type: 'motion', id, sequence: ++this.motionSequence, after: this.reliableInputs,
        x: event.x, y: event.y };
      try {
        if (this.inputTimingEnabled && this.options.onMotionRoundTrip) this.motionTiming.track(packet.sequence, performance.now());
        motion.send(JSON.stringify(packet));
        this.lastFastMove = event;
        clearTimeout(this.motionSettle);
        this.motionSettle = undefined;
        this.scheduleSettle();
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
    if (event.kind === 'button' || event.kind === 'key' || event.kind === 'text') {
      if (this.inputTimingEnabled) this.inputTiming.track(this.reliableInputs, performance.now());
      if (!this.firstInputReported) {
        this.firstInputReported = true;
        this.options.onFirstInput?.('sent');
      }
    }
    return true;
  }

  private scheduleSettle(): void {
    this.motionSettle ??= setTimeout(() => {
      this.motionSettle = undefined;
      this.settleMotion();
    }, MOTION_SETTLE_MS);
  }

  private settleMotion(): void {
    const { link, id } = this;
    const move = this.pendingMove ?? this.lastFastMove;
    // A lost final position must still reach a resting pointer, once the reliable lane can accept it.
    if (link && id && move && link.channel.bufferedAmount === 0 && this.available()
        && this.sendReliableInput(link, id, move)) this.pendingMove = this.lastFastMove = undefined;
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

  pushClipboardText = (text: string): boolean => {
    const { id, link } = this;
    if (!id || !link || this.status?.phase !== 'active' || !this.available() || !text.length) return false;
    if (this.status.clipboardV2 && isRemoteInstantClipboardText(text)) {
      return sendRemoteControlMessage(link.channel, { type: 'clipboard-text-change', id, seq: ++this.clipboardSeq, text });
    }
    if (this.status.clipboard && isRemoteClipboardText(text)) {
      void this.exchangeClipboard(text);
      return true;
    }
    return false;
  };

  announceLocalClipboard = (payload: { text?: string; html?: string; imagePng?: Uint8Array }): boolean => {
    const { id, link } = this;
    if (!id || !link || this.status?.phase !== 'active' || !this.available()) return false;
    // Track A: plain text <= 8192 chars pushes instantly without waiting for Ctrl+V.
    if (payload.text && !payload.html && !payload.imagePng && isRemoteInstantClipboardText(payload.text) && this.status.clipboardV2) {
      this.localDelayedPayloads.clear();
      this.localDelayedPayloads.set('text/plain', new TextEncoder().encode(payload.text));
      return sendRemoteControlMessage(link.channel, { type: 'clipboard-text-change', id, seq: ++this.clipboardSeq, text: payload.text });
    }
    if (!this.status.clipboardV2) {
      return payload.text ? this.pushClipboardText(payload.text) : false;
    }
    // Track B: delayed rendering — cache bytes locally and send 0-byte format announcement.
    const formats: RemoteClipboardFormat[] = [];
    this.localDelayedPayloads.clear();
    if (payload.imagePng && payload.imagePng.byteLength > 0 && payload.imagePng.byteLength <= REMOTE_CLIPBOARD_MAX_BYTES) {
      this.localDelayedPayloads.set('image/png', payload.imagePng);
      formats.push('image/png');
    }
    if (payload.html && payload.html.length > 0) {
      const encoded = new TextEncoder().encode(payload.html);
      if (encoded.byteLength <= REMOTE_CLIPBOARD_MAX_BYTES) {
        this.localDelayedPayloads.set('text/html', encoded);
        formats.push('text/html');
      }
    }
    if (payload.text && payload.text.length > 0) {
      const encoded = new TextEncoder().encode(payload.text);
      if (encoded.byteLength <= REMOTE_CLIPBOARD_MAX_BYTES) {
        this.localDelayedPayloads.set('text/plain', encoded);
        formats.push('text/plain');
      }
    }
    if (!formats.length) return false;
    return sendRemoteControlMessage(link.channel, { type: 'clipboard-format-list', id, seq: ++this.clipboardSeq, formats });
  };

  pullRemoteClipboardFormat = (format: RemoteClipboardDataFormat): Promise<Uint8Array | undefined> => {
    const { id, link } = this;
    if (!id || !link || this.status?.phase !== 'active' || !this.status.clipboardV2 || !this.available()) {
      return Promise.resolve(undefined);
    }
    const requestId = crypto.randomUUID();
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.clipboardPulls.delete(requestId);
        resolve(undefined);
      }, 10_000);
      this.clipboardPulls.set(requestId, { format, chunks: new Map(), timer, resolve });
      if (!sendRemoteControlMessage(link.channel, { type: 'clipboard-data-ask', id, requestId, format })) {
        clearTimeout(timer);
        this.clipboardPulls.delete(requestId);
        resolve(undefined);
      }
    });
  };

  private handleRemoteClipboardTextChange(seq: number, text: string): void {
    this.revokeRemoteImageUrl();
    this.clipboardState = {
      ...this.clipboardState,
      remoteSeq: seq,
      remoteText: text,
      remoteHtml: undefined,
      remoteImageUrl: undefined,
      remoteFormats: ['text/plain'],
      remoteFiles: [],
      lastUpdatedAt: Date.now()
    };
    this.notifyClipboardState();
  }

  private handleRemoteClipboardFormatList(seq: number, formats: RemoteClipboardFormat[], files?: RemoteClipboardFileDescriptor[]): void {
    this.revokeRemoteImageUrl();
    this.clipboardState = {
      ...this.clipboardState,
      remoteSeq: seq,
      remoteText: formats.includes('text/plain') ? this.clipboardState.remoteText : undefined,
      remoteHtml: undefined,
      remoteImageUrl: undefined,
      remoteFormats: formats,
      remoteFiles: files ?? [],
      lastUpdatedAt: Date.now()
    };
    this.notifyClipboardState();
  }

  private notifyClipboardState(): void {
    for (const listener of this.clipboardListeners) listener(this.clipboardState);
    for (const listener of this.listeners) listener();
  }

  private revokeRemoteImageUrl(): void {
    if (this.clipboardState.remoteImageUrl && typeof URL.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(this.clipboardState.remoteImageUrl); } catch { /* Ignore */ }
    }
  }

  private async answerClipboardDataAsk(requestId: string, format: RemoteClipboardDataFormat): Promise<void> {
    const { id, link } = this;
    if (!id || !link || !this.available()) return;
    const payload = this.localDelayedPayloads.get(format);
    if (!payload || payload.byteLength > REMOTE_CLIPBOARD_MAX_BYTES) {
      sendRemoteControlMessage(link.channel, { type: 'clipboard-data-confirm', id, requestId, ok: false });
      return;
    }
    if (!sendRemoteControlMessage(link.channel, { type: 'clipboard-data-confirm', id, requestId, ok: true, totalSize: payload.byteLength, format })) return;
    if (payload.byteLength === 0) return;
    const totalBlocks = Math.max(1, Math.ceil(payload.byteLength / REMOTE_CHUNK_RAW_BYTES));
    for (let blockIndex = 0; blockIndex < totalBlocks; blockIndex++) {
      if (this.id !== id || this.link !== link || !this.available()) return;
      await this.waitForLowChannelBuffer(link.channel);
      if (this.id !== id || this.link !== link || !this.available()) return;
      const slice = payload.subarray(blockIndex * REMOTE_CHUNK_RAW_BYTES, (blockIndex + 1) * REMOTE_CHUNK_RAW_BYTES);
      const acked = new Promise<boolean>(resolve => {
        const key = `${requestId}:${blockIndex}`;
        const timer = setTimeout(() => { this.clipboardBlockAcks.delete(key); resolve(false); }, 5_000);
        this.clipboardBlockAcks.set(key, () => { clearTimeout(timer); resolve(true); });
      });
      if (!sendRemoteControlMessage(link.channel, {
        type: 'clipboard-data-block', id, requestId, blockIndex, totalBlocks, data: bytesToBase64(slice)
      })) return;
      if (!await acked) return;
    }
  }

  private handleClipboardDataConfirm(requestId: string, ok: boolean, totalSize?: number): void {
    const pending = this.clipboardPulls.get(requestId);
    if (!pending) return;
    if (!ok || totalSize === undefined) {
      clearTimeout(pending.timer);
      this.clipboardPulls.delete(requestId);
      pending.resolve(undefined);
      return;
    }
    pending.totalSize = totalSize;
    if (totalSize === 0) {
      clearTimeout(pending.timer);
      this.clipboardPulls.delete(requestId);
      pending.resolve(new Uint8Array(0));
    }
  }

  private handleClipboardDataBlock(requestId: string, blockIndex: number, totalBlocks: number, data: string): void {
    const pending = this.clipboardPulls.get(requestId);
    const { id, link } = this;
    if (!pending || !id || !link) return;
    try {
      const bytes = base64ToBytes(data);
      pending.chunks.set(blockIndex, bytes);
      pending.totalBlocks = totalBlocks;
      sendRemoteControlMessage(link.channel, { type: 'clipboard-data-block-ack', id, requestId, blockIndex });
      if (pending.chunks.size === totalBlocks) {
        clearTimeout(pending.timer);
        this.clipboardPulls.delete(requestId);
        let totalLen = 0;
        for (let i = 0; i < totalBlocks; i++) totalLen += pending.chunks.get(i)?.byteLength ?? 0;
        const merged = new Uint8Array(totalLen);
        let offset = 0;
        for (let i = 0; i < totalBlocks; i++) {
          const part = pending.chunks.get(i);
          if (part) { merged.set(part, offset); offset += part.byteLength; }
        }
        if (pending.format === 'text/plain') {
          this.clipboardState = { ...this.clipboardState, remoteText: new TextDecoder().decode(merged), lastUpdatedAt: Date.now() };
          this.notifyClipboardState();
        } else if (pending.format === 'text/html') {
          this.clipboardState = { ...this.clipboardState, remoteHtml: new TextDecoder().decode(merged), lastUpdatedAt: Date.now() };
          this.notifyClipboardState();
        } else if (pending.format === 'image/png') {
          this.revokeRemoteImageUrl();
          const url = typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(new Blob([merged], { type: 'image/png' }))
            : `data:image/png;base64,${bytesToBase64(merged)}`;
          this.clipboardState = { ...this.clipboardState, remoteImageUrl: url, lastUpdatedAt: Date.now() };
          this.notifyClipboardState();
        }
        pending.resolve(merged);
      }
    } catch {
      clearTimeout(pending.timer);
      this.clipboardPulls.delete(requestId);
      pending.resolve(undefined);
    }
  }

  private waitForLowChannelBuffer(channel: ViewerControlChannel): Promise<void> {
    if (channel.bufferedAmount === 0 || channel.readyState !== 'open') return Promise.resolve();
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        channel.removeEventListener('bufferedamountlow', done);
        channel.removeEventListener('close', done);
        resolve();
      };
      const timer = setTimeout(done, 120);
      channel.addEventListener('bufferedamountlow', done, { once: true });
      channel.addEventListener('close', done, { once: true });
    });
  }

  private upsertFileTransfer(next: RemoteFileTransferProgress): void {
    const idx = this.fileTransfers.findIndex(item => item.transferId === next.transferId);
    this.fileTransfers = idx >= 0
      ? this.fileTransfers.map((item, i) => i === idx ? next : item)
      : [next, ...this.fileTransfers.slice(0, 15)];
    for (const listener of this.listeners) listener();
  }

  sendFiles = async (files: readonly File[], mode: RemoteFileTransferMode = 'auto-save', dropPoint?: RemotePosition): Promise<boolean> => {
    const { id, link } = this;
    if (!id || !link || this.status?.phase !== 'active' || !this.status.fileTransfer || !this.available()) return false;
    if (!files.length || files.length > REMOTE_FILE_MAX_COUNT) return false;
    const offerItems: RemoteFileOfferItem[] = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (!isSafeRemoteFileName(f.name) || f.size < 0 || f.size > REMOTE_FILE_MAX_BYTES) return false;
      offerItems.push({
        fileIndex: i, name: f.name, size: f.size,
        ...(Number.isInteger(f.lastModified) && f.lastModified >= 0 ? { lastModified: f.lastModified } : {}),
        ...(f.type && f.type.length <= 128 ? { mime: f.type } : {})
      });
    }
    const transferId = crypto.randomUUID();
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    const fileProgress = files.map(f => ({ name: f.name, size: f.size, transferredBytes: 0 }));
    const waiter: FileUploadWaiter = { cancelled: false };
    this.fileUploadWaiters.set(transferId, waiter);
    this.upsertFileTransfer({
      transferId, direction: 'upload', mode, status: 'offering',
      files: fileProgress.map(f => ({ ...f })), totalBytes, transferredBytes: 0
    });
    try {
      const acceptPromise = new Promise<Extract<RemoteControlMessage, { type: 'file-accept' }> | undefined>(resolve => {
        const timer = setTimeout(() => { waiter.accept = undefined; resolve(undefined); }, 10_000);
        waiter.accept = msg => { clearTimeout(timer); resolve(msg); };
      });
      if (!sendRemoteControlMessage(link.channel, {
        type: 'file-offer', id, transferId, mode, files: offerItems,
        ...(dropPoint ? { x: dropPoint.x, y: dropPoint.y } : {})
      })) {
        this.upsertFileTransfer({
          transferId, direction: 'upload', mode, status: 'failed',
          files: fileProgress.map(f => ({ ...f })), totalBytes, transferredBytes: 0, error: 'send-failed'
        });
        return false;
      }
      const accepted = await acceptPromise;
      if (!accepted?.ok || waiter.cancelled || this.id !== id || this.link !== link) {
        this.upsertFileTransfer({
          transferId, direction: 'upload', mode, status: waiter.cancelled ? 'cancelled' : 'failed',
          files: fileProgress.map(f => ({ ...f })), totalBytes, transferredBytes: 0, error: accepted?.reason ?? 'rejected'
        });
        return false;
      }
      const resumeOffsets = accepted.resumeOffsets ?? files.map(() => 0);
      let transferredTotal = 0;
      for (let i = 0; i < files.length; i++) {
        const startOffset = Math.min(files[i].size, Math.max(0, resumeOffsets[i] ?? 0));
        fileProgress[i].transferredBytes = startOffset;
        transferredTotal += startOffset;
      }
      this.upsertFileTransfer({
        transferId, direction: 'upload', mode, status: 'transferring',
        files: fileProgress.map(f => ({ ...f })), totalBytes, transferredBytes: transferredTotal
      });

      for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
        const file = files[fileIndex];
        let offset = fileProgress[fileIndex].transferredBytes;
        while (offset < file.size || (file.size === 0 && offset === 0)) {
          if (waiter.cancelled || this.id !== id || this.link !== link || !this.available()) {
            this.upsertFileTransfer({
              transferId, direction: 'upload', mode, status: waiter.cancelled ? 'cancelled' : 'failed',
              files: fileProgress.map(f => ({ ...f })), totalBytes, transferredBytes: transferredTotal
            });
            return false;
          }
          await this.waitForLowChannelBuffer(link.channel);
          if (waiter.cancelled || this.id !== id || this.link !== link || !this.available()) return false;
          const end = Math.min(file.size, offset + REMOTE_CHUNK_RAW_BYTES);
          const bytes = file.size === 0 ? new Uint8Array(0) : await readBlobBytes(file.slice(offset, end));
          const data = bytesToBase64(bytes);
          const ackPromise = new Promise<number>(resolve => {
            const timer = setTimeout(() => { waiter.chunkAck = undefined; resolve(-1); }, 10_000);
            waiter.chunkAck = next => { clearTimeout(timer); resolve(next); };
          });
          if (!sendRemoteControlMessage(link.channel, { type: 'file-chunk', id, transferId, fileIndex, offset, data })) {
            return false;
          }
          const nextOffset = await ackPromise;
          if (nextOffset < 0 || waiter.cancelled) {
            this.upsertFileTransfer({
              transferId, direction: 'upload', mode, status: waiter.cancelled ? 'cancelled' : 'failed',
              files: fileProgress.map(f => ({ ...f })), totalBytes, transferredBytes: transferredTotal
            });
            return false;
          }
          const delta = Math.max(0, nextOffset - offset);
          offset = nextOffset;
          fileProgress[fileIndex].transferredBytes = offset;
          transferredTotal += delta;
          this.upsertFileTransfer({
            transferId, direction: 'upload', mode, status: 'transferring',
            files: fileProgress.map(f => ({ ...f })), totalBytes, transferredBytes: transferredTotal
          });
          if (file.size === 0) break;
        }
      }

      const completePromise = new Promise<Extract<RemoteControlMessage, { type: 'file-complete' }> | undefined>(resolve => {
        const timer = setTimeout(() => { waiter.complete = undefined; resolve(undefined); }, 15_000);
        waiter.complete = msg => { clearTimeout(timer); resolve(msg); };
      });
      if (!sendRemoteControlMessage(link.channel, {
        type: 'file-complete', id, transferId, ok: true, successCount: files.length, totalCount: files.length
      })) {
        waiter.complete?.({ type: 'file-complete', id, transferId, ok: false, successCount: 0, totalCount: files.length, reason: 'send-failed' });
      }
      const done = await completePromise;
      const ok = !waiter.cancelled && done?.ok === true && done.successCount === files.length && done.totalCount === files.length;
      this.upsertFileTransfer({
        transferId, direction: 'upload', mode, status: waiter.cancelled ? 'cancelled' : ok ? 'completed' : 'failed',
        files: fileProgress.map(f => ({ ...f })), totalBytes, transferredBytes: transferredTotal,
        savedNames: done?.savedNames, savedDirectory: done?.savedNames?.length ? waiter.savedDirectory : undefined,
        error: ok ? undefined : (done?.reason ?? 'finalize-failed')
      });
      return ok;
    } finally {
      this.fileUploadWaiters.delete(transferId);
    }
  };

  downloadClipboardFiles = (fileIndices?: number[]): Promise<boolean> => {
    const { id, link } = this;
    const remoteFiles = this.clipboardState.remoteFiles;
    if (!id || !link || this.status?.phase !== 'active' || !this.status.fileTransfer || !this.available() || !remoteFiles.length) {
      return Promise.resolve(false);
    }
    const indices = fileIndices && fileIndices.length > 0 ? fileIndices : remoteFiles.map(f => f.index);
    const transferId = crypto.randomUUID();
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.fileDownloads.delete(transferId);
        resolve(false);
      }, 60_000);
      this.fileDownloads.set(transferId, { cancelled: false, files: [], resolve, timer });
      const selected = remoteFiles.filter(f => indices.includes(f.index));
      this.upsertFileTransfer({
        transferId, direction: 'download', mode: 'pull', status: 'offering',
        files: selected.map(f => ({ name: f.name, size: f.size, transferredBytes: 0 })),
        totalBytes: selected.reduce((s, f) => s + f.size, 0), transferredBytes: 0
      });
      if (!sendRemoteControlMessage(link.channel, { type: 'file-pull-request', id, transferId, fileIndices: indices })) {
        clearTimeout(timer);
        this.fileDownloads.delete(transferId);
        resolve(false);
      }
    });
  };

  cancelFileTransfer = (transferId: string): void => {
    const { id, link } = this;
    const upload = this.fileUploadWaiters.get(transferId);
    if (upload) {
      upload.cancelled = true;
      upload.accept?.({ type: 'file-accept', id: id ?? '', transferId, ok: false, reason: 'cancelled' });
      upload.chunkAck?.(-1);
      upload.complete?.({ type: 'file-complete', id: id ?? '', transferId, ok: false, successCount: 0, totalCount: 0, reason: 'cancelled' });
    }
    const download = this.fileDownloads.get(transferId);
    if (download) {
      download.cancelled = true;
      clearTimeout(download.timer);
      this.fileDownloads.delete(transferId);
      download.resolve(false);
    }
    const existing = this.fileTransfers.find(t => t.transferId === transferId);
    if (existing && (existing.status === 'offering' || existing.status === 'transferring')) {
      this.upsertFileTransfer({ ...existing, status: 'cancelled' });
    }
    if (id && link && this.available()) {
      sendRemoteControlMessage(link.channel, { type: 'file-cancel', id, transferId, reason: 'user-cancelled' });
    }
  };

  clearFinishedFileTransfers = (): void => {
    for (const item of this.fileTransfers) {
      if (item.status !== 'offering' && item.status !== 'transferring' && item.downloads && typeof URL.revokeObjectURL === 'function') {
        for (const d of item.downloads) { try { URL.revokeObjectURL(d.url); } catch { /* Ignore */ } }
      }
    }
    this.fileTransfers = this.fileTransfers.filter(item => item.status === 'offering' || item.status === 'transferring');
    for (const listener of this.listeners) listener();
  };

  private handleFilePullAccept(message: Extract<RemoteControlMessage, { type: 'file-pull-accept' }>): void {
    const dl = this.fileDownloads.get(message.transferId);
    if (!dl || dl.cancelled) return;
    if (!message.ok || !message.files?.length) {
      clearTimeout(dl.timer);
      this.fileDownloads.delete(message.transferId);
      const existing = this.fileTransfers.find(t => t.transferId === message.transferId);
      if (existing) this.upsertFileTransfer({ ...existing, status: 'failed', error: message.reason ?? 'rejected' });
      dl.resolve(false);
      return;
    }
    dl.files = message.files.map(f => ({ fileIndex: f.fileIndex, name: f.name, size: f.size, chunks: [], received: 0 }));
    this.upsertFileTransfer({
      transferId: message.transferId, direction: 'download', mode: 'pull', status: 'transferring',
      files: dl.files.map(f => ({ name: f.name, size: f.size, transferredBytes: 0 })),
      totalBytes: dl.files.reduce((s, f) => s + f.size, 0), transferredBytes: 0
    });
  }

  private handleIncomingFileChunk(message: Extract<RemoteControlMessage, { type: 'file-chunk' }>): void {
    const dl = this.fileDownloads.get(message.transferId);
    const { id, link } = this;
    if (!dl || dl.cancelled || !id || !link) return;
    const entry = dl.files.find(f => f.fileIndex === message.fileIndex);
    if (!entry || message.offset !== entry.received) {
      this.cancelFileTransfer(message.transferId);
      return;
    }
    try {
      const bytes = base64ToBytes(message.data);
      if (bytes.byteLength > 0) {
        entry.chunks.push(bytes);
        entry.received += bytes.byteLength;
      }
      sendRemoteControlMessage(link.channel, {
        type: 'file-chunk-ack', id, transferId: message.transferId, fileIndex: message.fileIndex, nextOffset: entry.received
      });
      const totalBytes = dl.files.reduce((s, f) => s + f.size, 0);
      const transferredBytes = dl.files.reduce((s, f) => s + f.received, 0);
      this.upsertFileTransfer({
        transferId: message.transferId, direction: 'download', mode: 'pull', status: 'transferring',
        files: dl.files.map(f => ({ name: f.name, size: f.size, transferredBytes: f.received })),
        totalBytes, transferredBytes
      });
    } catch {
      this.cancelFileTransfer(message.transferId);
    }
  }

  private handleIncomingFileComplete(message: Extract<RemoteControlMessage, { type: 'file-complete' }>): void {
    const dl = this.fileDownloads.get(message.transferId);
    if (!dl) return;
    clearTimeout(dl.timer);
    this.fileDownloads.delete(message.transferId);
    const downloads: Array<{ name: string; url: string; size: number }> = [];
    if (message.ok) {
      for (const f of dl.files) {
        const blob = new Blob(f.chunks as BlobPart[]);
        const url = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(blob) : '';
        downloads.push({ name: f.name, url, size: f.received });
      }
    }
    const totalBytes = dl.files.reduce((s, f) => s + f.size, 0);
    const transferredBytes = dl.files.reduce((s, f) => s + f.received, 0);
    this.upsertFileTransfer({
      transferId: message.transferId, direction: 'download', mode: 'pull',
      status: message.ok ? 'completed' : 'failed',
      files: dl.files.map(f => ({ name: f.name, size: f.size, transferredBytes: f.received })),
      totalBytes, transferredBytes, downloads, error: message.ok ? undefined : message.reason
    });
    dl.resolve(message.ok);
  }

  private handleRemoteFileCancel(transferId: string, reason?: string): void {
    const upload = this.fileUploadWaiters.get(transferId);
    if (upload) {
      upload.cancelled = true;
      upload.chunkAck?.(-1);
      upload.accept?.({ type: 'file-accept', id: this.id ?? '', transferId, ok: false, reason });
      upload.complete?.({ type: 'file-complete', id: this.id ?? '', transferId, ok: false, successCount: 0, totalCount: 0, reason });
    }
    const dl = this.fileDownloads.get(transferId);
    if (dl) {
      dl.cancelled = true;
      clearTimeout(dl.timer);
      this.fileDownloads.delete(transferId);
      dl.resolve(false);
    }
    const existing = this.fileTransfers.find(t => t.transferId === transferId);
    if (existing && (existing.status === 'offering' || existing.status === 'transferring')) {
      this.upsertFileTransfer({ ...existing, status: 'cancelled', error: reason });
    }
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
    this.cursorHint = undefined;
    this.localDelayedPayloads.clear();
    for (const resolve of this.clipboardBlockAcks.values()) resolve();
    this.clipboardBlockAcks.clear();
    for (const pull of this.clipboardPulls.values()) { clearTimeout(pull.timer); pull.resolve(undefined); }
    this.clipboardPulls.clear();
    for (const [transferId, upload] of this.fileUploadWaiters) {
      upload.cancelled = true;
      upload.chunkAck?.(-1);
      upload.accept?.({ type: 'file-accept', id: id ?? '', transferId, ok: false, reason: 'ended' });
      upload.complete?.({ type: 'file-complete', id: id ?? '', transferId, ok: false, successCount: 0, totalCount: 0, reason: 'ended' });
    }
    this.fileUploadWaiters.clear();
    for (const dl of this.fileDownloads.values()) { clearTimeout(dl.timer); dl.cancelled = true; dl.resolve(false); }
    this.fileDownloads.clear();
    this.revokeRemoteImageUrl();
    this.clipboardState = { autoSync: this.clipboardState.autoSync, remoteSeq: 0, remoteFormats: [], remoteFiles: [] };
    this.gameCursorOnly = false;
    this.pendingMove = undefined;
    this.lastFastMove = undefined;
    clearTimeout(this.motionSettle);
    this.motionSettle = undefined;
    this.reliableInputs = this.motionSequence = 0;
    this.dragMotionReady = false;
    this.firstInputReported = false;
    this.inputTimingEnabled = false;
    this.inputTiming.reset();
    this.motionTiming.reset();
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
      && this.status?.clipboardV2 === status?.clipboardV2
      && this.status?.fileTransfer === status?.fileTransfer
      && this.status?.cursorHint === status?.cursorHint
      && this.status?.inputTiming === status?.inputTiming) return;
    this.status = status;
    for (const listener of this.listeners) listener();
  }
}
import type { ViewerControlChannel, ViewerControlPeer } from './native-screen-peer.js';
