import type { MotionApplyDiagnostic } from '@meeting/contracts';
import type { ClientHost } from '../client/host-bridge.js';
import { base64ToBytes, bytesToBase64, isRemoteClipboardText, isRemoteCursorShape, isRemoteInstantClipboardText, isRemotePosition, isRemoteSaveDirectory, isSafeRemoteFileName,
  isValidRemoteCursorType, parseRemoteControlMessage, parseRemoteMotionMessage, sendRemoteControlMessage, supersedesRemoteHover,
  REMOTE_CHUNK_RAW_BYTES, REMOTE_CLIPBOARD_MAX_BYTES, REMOTE_LEASE_TIMEOUT_MS, REMOTE_REQUEST_TIMEOUT_MS,
  type RemoteClipboardDataFormat, type RemoteClipboardFileDescriptor, type RemoteClipboardFormat, type RemoteClipboardRequest,
  type RemoteClipboardResult, type RemoteControlMessage, type RemoteCursorShape, type RemoteEndReason, type RemoteFileOfferItem,
  type RemoteInput, type RemoteMotionMessage, type RemotePosition } from './remote-control-protocol.js';

export type RemoteCaptureCursorEvent =
  | { type: 'cursor-mode-applied'; epoch: number; showCursor: false; rtpTimestamp: number; shape: RemoteCursorShape }
  | { type: 'cursor-mode-applied'; epoch: number; showCursor: true; rtpTimestamp: number }
  | { type: 'cursor-shape'; epoch: number; shape: RemoteCursorShape }
  | { type: 'cursor-unavailable' | 'cursor-available'; epoch: number };

export interface RemoteCursorTransport {
  requestMode(showCursor: boolean, epoch: number): boolean;
  subscribe(listener: (event: RemoteCaptureCursorEvent) => void): () => void;
  abandon(): void;
}

export interface RemoteControlTransport {
  readonly key: object;
  available(): boolean;
  supportsMotion?(): boolean;
  send(message: RemoteControlMessage): boolean;
  subscribe(message: (data: unknown, lane?: 'motion') => void, refresh: () => void): () => void;
  readonly cursor?: RemoteCursorTransport;
  close?(): void;
}

interface HostLink {
  identity: string;
  transport: RemoteControlTransport;
  isAvailable: () => boolean;
  canClearCursor: () => boolean;
  refresh: () => void;
  cursorCleanup?: { id: string; epoch: number; reason: RemoteEndReason; timer: ReturnType<typeof setTimeout> };
}

type TextFocusProbe = { kind: 'text-focus-probe'; sequence: number; point: RemotePosition };
const MAX_PENDING_MOTION_REPLIES = 3;

interface HostSession {
  link: HostLink;
  id: string;
  nativeId: string;
  nickname: string;
  nativeHost: ClientHost;
  unsubscribe: () => void;
  active: boolean;
  pending: (RemoteInput | TextFocusProbe)[];
  motionReplies: Set<Promise<void>>;
  reliableInputs: number;
  reportInputTiming?: boolean;
  inputTimingOffered?: boolean;
  lastInputTimingAt?: number;
  lastMotionDiagnosticAt?: number;
  primaryPress?: RemotePosition;
  textFocusClick?: { point: RemotePosition; receivedAt: number };
  textFocusPending?: true;
  latestMotionSequence: number;
  pendingMotion?: RemoteMotionMessage;
  pressedButtons: Set<number>;
  draining: boolean;
  pulsePending: boolean;
  clipboardSupported: boolean;
  clipboardV2Supported: boolean;
  fileTransferSupported: boolean;
  cursorHintSupported: boolean;
  clipboardPending: boolean;
  clipboardWindow: number;
  clipboardCount: number;
  clipboardBlockAcks: Map<string, () => void>;
  activePulls: Map<string, { cancelled: boolean; ackWaiter?: (nextOffset: number) => void }>;
  cursor?: { phase: 'pending' | 'local' | 'resetting' | 'restoring' | 'video'; epoch: number };
  cursorResetTimer?: ReturnType<typeof setTimeout>;
  rateWindow: number;
  messageCount: number;
}

export interface RemoteControlHostStatus { phase: 'requesting' | 'active'; nickname: string; }

function eligibleConnection(pc: RTCPeerConnection, allowRelay: boolean): boolean {
  if (pc.connectionState !== 'connected') return false;
  const pair = pc.sctp?.transport.iceTransport.getSelectedCandidatePair?.();
  return !!pair && [pair.local.type, pair.remote.type].every(type => type === 'host' || type === 'srflx'
    || type === 'prflx' || (allowRelay && type === 'relay'));
}

/** Each grant belongs to a single authenticated attendee's current screen peer connection. */
type HostControlLoss = 'transport' | 'preview-ended' | 'input-unavailable' | 'request-cancelled';

export class RemoteControlHost {
  private readonly inputTimingSequences = new WeakMap<RemoteInput, number>();
  private readonly fastMotionInputs = new WeakMap<RemoteInput, number>();
  private readonly motionQueuedAt = new WeakMap<RemoteInput, number>();
  private readonly links = new Set<HostLink>();
  private readonly unavailablePeers = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private current?: HostSession;
  private status?: RemoteControlHostStatus;
  private signalingAvailable = false;
  private nextPromptAt = 0;
  private nextCursorEpoch = 0;

  constructor(private readonly getNativeHost: () => ClientHost | undefined,
    private readonly getNickname: (identity: string) => string | undefined,
    private readonly allowRelay = false,
    private readonly onTransportLost?: (reason: HostControlLoss) => void,
    private readonly onMotionApply?: (sample: MotionApplyDiagnostic) => void) {}

  getSnapshot = () => this.status;
  isEngagedOn = (peer: object): boolean => this.current?.link.transport.key === peer;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };

  setSignalingAvailable(available: boolean): void {
    this.signalingAvailable = available;
    for (const link of this.links) link.refresh();
  }

  setPeerSignalingAvailable(identity: string, available: boolean): void {
    if (available) this.unavailablePeers.delete(identity);
    else this.unavailablePeers.add(identity);
    for (const link of this.links) {
      if (link.identity === identity) link.refresh();
    }
  }

  attach(identity: string, channel: RTCDataChannel, pc: RTCPeerConnection, track: MediaStreamTrack, motion?: RTCDataChannel): () => void {
    let usable = true;
    return this.attachTransport(identity, {
      key: pc,
      available: () => usable && channel.readyState === 'open' && eligibleConnection(pc, this.allowRelay),
      supportsMotion: () => motion !== undefined && motion.readyState !== 'closed',
      send: message => sendRemoteControlMessage(channel, message),
      subscribe: (message, refresh) => {
        let iceTransport: RTCIceTransport | undefined;
        const receive = (event: MessageEvent) => message(event.data);
        const receiveMotion = (event: MessageEvent) => message(event.data, 'motion');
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
        motion?.addEventListener('message', receiveMotion);
        channel.addEventListener('open', changed);
        channel.addEventListener('close', ended);
        channel.addEventListener('error', ended);
        pc.addEventListener('connectionstatechange', changed);
        pc.addEventListener('iceconnectionstatechange', changed);
        changed();
        return () => {
          channel.removeEventListener('message', receive);
          motion?.removeEventListener('message', receiveMotion);
          channel.removeEventListener('open', changed);
          channel.removeEventListener('close', ended);
          channel.removeEventListener('error', ended);
          pc.removeEventListener('connectionstatechange', changed);
          pc.removeEventListener('iceconnectionstatechange', changed);
          iceTransport?.removeEventListener('selectedcandidatepairchange', changed);
        };
      },
      close: () => {
        if (channel.readyState !== 'closed') channel.close();
        if (motion && motion.readyState !== 'closed') motion.close();
      }
    }, track);
  }

  attachTransport(identity: string, transport: RemoteControlTransport, track: MediaStreamTrack): () => void {
    let advertised: boolean | undefined;
    let disposed = false;
    const canClearCursor = () => !disposed && track.readyState === 'live' && transport.available();
    const stopUnavailable = () => {
      const current = this.current;
      if (!current || current.link !== link) return;
      if (track.readyState === 'live') this.interrupt(current);
      else if (this.allowRelay) this.interrupt(current, undefined, 'preview-ended');
      else this.end(current, 'unavailable');
    };
    const link: HostLink = {
      identity,
      transport,
      isAvailable: () => this.signalingAvailable && !this.unavailablePeers.has(identity) && canClearCursor(),
      canClearCursor,
      refresh: () => {
        const available = link.isAvailable();
        if (!available) stopUnavailable();
        if (link.cursorCleanup && !link.canClearCursor()) this.finishCursorCleanup(link, false);
        if (advertised !== available && transport.send({ type: 'availability', available })) advertised = available;
      }
    };
    const receive = (data: unknown, lane?: 'motion') => {
      if (lane === 'motion') {
        const motion = parseRemoteMotionMessage(data);
        const session = this.current;
        if (motion && session?.active && session.link === link && session.id === motion.id && link.isAvailable()) {
          this.handleMotion(session, motion);
        }
        return;
      }
      const message = parseRemoteControlMessage(data);
      if (!message || !('id' in message)) return;
      const cleanup = link.cursorCleanup;
      if (message.type === 'cursor-reset-ack' && cleanup?.id === message.id && cleanup.epoch === message.epoch) {
        this.finishCursorCleanup(link, true);
        return;
      }
      if (!link.isAvailable()) { link.refresh(); return; }
      if (message.type === 'request') { void this.request(link, identity, message.id); return; }
      const session = this.current;
      if (!session || session.link !== link || session.id !== message.id) return;
      if (message.type === 'cancel') this.end(session, 'ended');
      else if (message.type === 'cancel-request' && this.allowRelay) this.interrupt(session, undefined, 'request-cancelled');
      else if (session.active) {
        if (message.type === 'input' || message.type === 'pulse') {
          if (!this.acceptInputMessage(session)) return;
          if (message.type === 'input') {
            session.reliableInputs++;
            const press = session.primaryPress, event = message.event;
            session.textFocusClick = undefined;
            session.primaryPress = undefined;
            if (event.kind === 'button' && event.button === 0) {
              if (event.down) session.primaryPress = { x: event.x, y: event.y };
              else if (press?.x === event.x && press.y === event.y) {
                session.textFocusClick = { point: press, receivedAt: performance.now() };
              }
            }
            if (session.reportInputTiming && (event.kind === 'button' || event.kind === 'key' || event.kind === 'text')) {
              this.inputTimingSequences.set(event, session.reliableInputs);
            }
            this.enqueue(session, message.event);
            const pending = session.pendingMotion;
            if (pending && pending.after <= session.reliableInputs) {
              session.pendingMotion = undefined;
              this.applyMotion(session, pending);
            }
          } else void this.pulse(session);
        }
        else if (message.type === 'input-timing-on') session.reportInputTiming = true;
        else if (message.type === 'text-focus-probe') this.enqueueTextFocus(session, message.sequence);
        else if (message.type === 'clipboard-read' || message.type === 'clipboard-write') void this.exchangeClipboard(session, message);
        else if (message.type === 'clipboard-text-change') void this.handleClipboardTextChange(session, message.text);
        else if (message.type === 'clipboard-format-list') void this.handleClipboardFormatList(session, message.formats);
        else if (message.type === 'clipboard-data-ask') void this.handleClipboardDataAsk(session, message.requestId, message.format);
        else if (message.type === 'clipboard-data-confirm') void this.handleClipboardDataConfirm(session, message.requestId, message.ok, message.totalSize);
        else if (message.type === 'clipboard-data-block') void this.handleClipboardDataBlock(session, message.requestId, message.blockIndex, message.totalBlocks, message.data);
        else if (message.type === 'clipboard-data-block-ack') this.resolveClipboardBlockAck(session, message.requestId, message.blockIndex);
        else if (message.type === 'file-offer') void this.handleFileOffer(session, message);
        else if (message.type === 'file-chunk') void this.handleFileChunk(session, message);
        else if (message.type === 'file-chunk-ack') this.resolvePullChunkAck(session, message.transferId, message.nextOffset);
        else if (message.type === 'file-complete') void this.handleFileComplete(session, message.transferId);
        else if (message.type === 'file-cancel') void this.handleFileCancel(session, message.transferId);
        else if (message.type === 'file-pull-request') void this.handleFilePullRequest(session, message.transferId, message.fileIndices);
        else if (message.type === 'cursor-ready' && !session.cursor) this.startLocalCursor(session);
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
      stopUnavailable();
      clearTimeout(link.cursorCleanup?.timer);
      link.cursorCleanup = undefined;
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
    if (this.current || link.cursorCleanup) { reject('busy'); return; }
    const nativeHost = this.getNativeHost();
    const nickname = this.getNickname(identity);
    if (!link.isAvailable() || !nativeHost || !nickname) { reject('unavailable'); return; }
    if (Date.now() < this.nextPromptAt) { reject('busy'); return; }
    this.nextPromptAt = Date.now() + 5_000;
    const nativeId = crypto.randomUUID();
    const session: HostSession = {
      id, nativeId, link, nickname, nativeHost, active: false, pending: [], pressedButtons: new Set(),
      motionReplies: new Set(), draining: false, pulsePending: false,
      reliableInputs: 0, latestMotionSequence: 0,
      clipboardSupported: false, clipboardV2Supported: false, fileTransferSupported: false, cursorHintSupported: false,
      clipboardPending: false, clipboardWindow: Date.now(), clipboardCount: 0,
      clipboardBlockAcks: new Map(), activePulls: new Map(),
      rateWindow: Date.now(), messageCount: 0,
      unsubscribe: nativeHost.subscribe(event => {
        if (event.sessionId !== nativeId) return;
        if (event.event === 'remoteControl.stopped') {
          if (event.recoverable === true && this.onTransportLost) this.interrupt(session);
          else this.end(session, 'ended', false);
          return;
        }
        if (this.current !== session || !session.active || !link.isAvailable()) return;
        if (event.event === 'remoteControl.cursor') {
          this.forwardCursorHint(session, event);
        } else if (event.event === 'remoteControl.clipboardChanged') {
          this.forwardClipboardChanged(session, event);
        } else if (event.event === 'remoteControl.clipboardRenderRequest') {
          this.forwardClipboardRenderRequest(session, event);
        }
      })
    };
    this.current = session;
    this.updateStatus();
    let allowed = false;
    let retryable = false;
    try {
      const result = await nativeHost.request<{
        allowed: boolean; clipboard?: boolean; clipboardV2?: boolean; fileTransfer?: boolean; cursorHint?: boolean; retryable?: boolean;
      }>('remoteControl.request',
        { sessionId: nativeId, nickname }, { timeoutMs: REMOTE_REQUEST_TIMEOUT_MS - 1_000 });
      allowed = result?.allowed === true;
      retryable = result?.retryable === true;
      session.clipboardSupported = result?.clipboard === true;
      session.clipboardV2Supported = result?.clipboardV2 === true;
      session.fileTransferSupported = result?.fileTransfer === true;
      session.cursorHintSupported = result?.cursorHint === true;
    } catch {
      if (this.current === session) this.interrupt(session);
      return;
    }
    if (this.current !== session) return;
    if (!allowed) { this.end(session, retryable ? 'busy' : 'declined', false); return; }
    if (!link.isAvailable() || !link.transport.send({ type: 'granted', id })) {
      this.interrupt(session);
      return;
    }
    session.active = true;
    session.rateWindow = Date.now();
    if (link.transport.supportsMotion?.()) link.transport.send({ type: 'drag-motion-ready', id });
    if (session.clipboardSupported) link.transport.send({ type: 'clipboard-ready', id });
    if (session.clipboardV2Supported || session.fileTransferSupported || session.cursorHintSupported) {
      link.transport.send({
        type: 'features-ready', id,
        ...(session.clipboardV2Supported ? { clipboardV2: true } : {}),
        ...(session.fileTransferSupported ? { fileTransfer: true } : {}),
        ...(session.cursorHintSupported ? { cursorHint: true } : {})
      });
    }
    this.updateStatus();
  }

  private async exchangeClipboard(session: HostSession, message: RemoteClipboardRequest): Promise<void> {
    if (!session.clipboardSupported) return;
    const { id, nativeId: sessionId, link, nativeHost } = session;
    const reply = (result: RemoteClipboardResult) =>
      link.transport.send({ type: 'clipboard-result', id, requestId: message.requestId, ...result });
    const now = Date.now();
    if (now - session.clipboardWindow >= 1_000) { session.clipboardWindow = now; session.clipboardCount = 0; }
    if (session.clipboardPending || session.clipboardCount >= 4) { reply({ ok: false }); return; }
    session.clipboardCount++;
    session.clipboardPending = true;
    let response: RemoteClipboardResult = { ok: false };
    try {
      const writing = message.type === 'clipboard-write';
      const result = await nativeHost.request<{ ok: boolean; text?: unknown }>(writing ? 'remoteControl.clipboardWrite' : 'remoteControl.clipboardRead',
        writing ? { sessionId, text: message.text } : { sessionId }, { timeoutMs: 1_500 });
      if (result?.ok === true) {
        if (writing) response = { ok: true };
        else if (isRemoteClipboardText(result.text)) response = { ok: true, text: result.text };
      }
    } catch { /* Clipboard access can fail while the input grant is still valid. */ }
    finally { session.clipboardPending = false; }
    if (this.current === session && link.isAvailable()) reply(response);
  }

  private forwardCursorHint(session: HostSession, event: Record<string, unknown>): void {
    const { cursorType, shape, x, y, locked } = event;
    if (!isValidRemoteCursorType(cursorType) || !isRemoteCursorShape(shape) || !isRemotePosition({ x, y })) return;
    session.link.transport.send({
      type: 'cursor-hint', id: session.id, cursorType, shape, x: x as number, y: y as number,
      ...(locked === true ? { locked: true } : {})
    });
  }

  private forwardClipboardChanged(session: HostSession, event: Record<string, unknown>): void {
    if (!session.clipboardV2Supported) return;
    const seq = typeof event.seq === 'number' && Number.isInteger(event.seq) && event.seq > 0 ? event.seq : 1;
    if (event.mode === 'text' && isRemoteInstantClipboardText(event.text) && event.text.length > 0) {
      session.link.transport.send({ type: 'clipboard-text-change', id: session.id, seq, text: event.text });
      return;
    }
    if (event.mode === 'formats' && Array.isArray(event.formats)) {
      const formats = event.formats.filter((f): f is RemoteClipboardFormat =>
        f === 'text/plain' || f === 'text/html' || f === 'image/png' || f === 'files');
      if (!formats.length) return;
      let files: RemoteClipboardFileDescriptor[] | undefined;
      if (Array.isArray(event.files) && event.files.length > 0) {
        const parsed: RemoteClipboardFileDescriptor[] = [];
        for (const item of event.files) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, unknown>;
            if (typeof rec.index === 'number' && isSafeRemoteFileName(rec.name) && typeof rec.size === 'number' && rec.size >= 0) {
              parsed.push({
                index: rec.index, name: rec.name, size: rec.size,
                ...(typeof rec.lastModified === 'number' && rec.lastModified >= 0 ? { lastModified: rec.lastModified } : {})
              });
            }
          }
        }
        if (parsed.length) files = parsed;
      }
      session.link.transport.send({ type: 'clipboard-format-list', id: session.id, seq, formats, ...(files ? { files } : {}) });
    }
  }

  private forwardClipboardRenderRequest(session: HostSession, event: Record<string, unknown>): void {
    if (!session.clipboardV2Supported) return;
    const { requestId, format } = event;
    if (typeof requestId !== 'string' || (format !== 'text/plain' && format !== 'text/html' && format !== 'image/png')) return;
    session.link.transport.send({ type: 'clipboard-data-ask', id: session.id, requestId, format });
  }

  private async handleClipboardTextChange(session: HostSession, text: string): Promise<void> {
    if (!session.clipboardSupported || !text.length) return;
    try {
      await session.nativeHost.request('remoteControl.clipboardWrite', { sessionId: session.nativeId, text }, { timeoutMs: 2_000 });
    } catch { /* Non-fatal clipboard write failure keeps input active. */ }
  }

  private async handleClipboardFormatList(session: HostSession, formats: RemoteClipboardFormat[]): Promise<void> {
    if (!session.clipboardV2Supported) return;
    try {
      await session.nativeHost.request('remoteControl.clipboardSyncFormats', { sessionId: session.nativeId, formats }, { timeoutMs: 2_000 });
    } catch { /* Non-fatal. */ }
  }

  private async handleClipboardDataConfirm(session: HostSession, requestId: string, ok: boolean, totalSize?: number): Promise<void> {
    if (!session.clipboardV2Supported) return;
    if (!ok || totalSize === 0) {
      await session.nativeHost.request('remoteControl.clipboardRenderData',
        { sessionId: session.nativeId, requestId, ok, data: '', final: true }, { timeoutMs: 2_000 }).catch(() => undefined);
    }
  }

  private async handleClipboardDataBlock(session: HostSession, requestId: string, blockIndex: number, totalBlocks: number, data: string): Promise<void> {
    if (!session.clipboardV2Supported) return;
    try {
      await session.nativeHost.request('remoteControl.clipboardRenderData',
        { sessionId: session.nativeId, requestId, ok: true, data, final: blockIndex === totalBlocks - 1 }, { timeoutMs: 2_000 });
      if (this.current === session && session.link.isAvailable()) {
        session.link.transport.send({ type: 'clipboard-data-block-ack', id: session.id, requestId, blockIndex });
      }
    } catch { /* Non-fatal. */ }
  }

  private resolveClipboardBlockAck(session: HostSession, requestId: string, blockIndex: number): void {
    const key = `${requestId}:${blockIndex}`;
    const resolve = session.clipboardBlockAcks.get(key);
    if (!resolve) return;
    session.clipboardBlockAcks.delete(key);
    resolve();
  }

  private waitClipboardBlockAck(session: HostSession, requestId: string, blockIndex: number): Promise<boolean> {
    return new Promise(resolve => {
      const key = `${requestId}:${blockIndex}`;
      const timer = setTimeout(() => { session.clipboardBlockAcks.delete(key); resolve(false); }, 5_000);
      session.clipboardBlockAcks.set(key, () => { clearTimeout(timer); resolve(true); });
    });
  }

  private async handleClipboardDataAsk(session: HostSession, requestId: string, format: RemoteClipboardDataFormat): Promise<void> {
    const { id, nativeId: sessionId, link, nativeHost } = session;
    if (!session.clipboardV2Supported) {
      link.transport.send({ type: 'clipboard-data-confirm', id, requestId, ok: false });
      return;
    }
    try {
      const result = await nativeHost.request<{ ok: boolean; totalSize?: number; data?: string; token?: string }>(
        'remoteControl.clipboardReadFormat', { sessionId, format }, { timeoutMs: 3_000 });
      if (this.current !== session || !link.isAvailable()) return;
      if (!result?.ok || typeof result.totalSize !== 'number' || result.totalSize > REMOTE_CLIPBOARD_MAX_BYTES) {
        link.transport.send({ type: 'clipboard-data-confirm', id, requestId, ok: false });
        return;
      }
      link.transport.send({ type: 'clipboard-data-confirm', id, requestId, ok: true, totalSize: result.totalSize, format });
      if (result.totalSize === 0) return;
      if (typeof result.data === 'string') {
        const bytes = base64ToBytes(result.data);
        const totalBlocks = Math.max(1, Math.ceil(bytes.length / REMOTE_CHUNK_RAW_BYTES));
        for (let blockIndex = 0; blockIndex < totalBlocks; blockIndex++) {
          if (this.current !== session || !link.isAvailable()) return;
          const slice = bytes.subarray(blockIndex * REMOTE_CHUNK_RAW_BYTES, (blockIndex + 1) * REMOTE_CHUNK_RAW_BYTES);
          const acked = this.waitClipboardBlockAck(session, requestId, blockIndex);
          if (!link.transport.send({ type: 'clipboard-data-block', id, requestId, blockIndex, totalBlocks, data: bytesToBase64(slice) })) return;
          if (!await acked) return;
        }
        return;
      }
      if (typeof result.token === 'string') {
        const totalBlocks = Math.max(1, Math.ceil(result.totalSize / REMOTE_CHUNK_RAW_BYTES));
        for (let blockIndex = 0; blockIndex < totalBlocks; blockIndex++) {
          if (this.current !== session || !link.isAvailable()) return;
          const chunk = await nativeHost.request<{ ok: boolean; data?: string; done?: boolean }>(
            'remoteControl.clipboardReadChunk',
            { sessionId, token: result.token, offset: blockIndex * REMOTE_CHUNK_RAW_BYTES, length: REMOTE_CHUNK_RAW_BYTES },
            { timeoutMs: 3_000 });
          if (this.current !== session || !link.isAvailable() || !chunk?.ok || typeof chunk.data !== 'string') return;
          const acked = this.waitClipboardBlockAck(session, requestId, blockIndex);
          if (!link.transport.send({ type: 'clipboard-data-block', id, requestId, blockIndex, totalBlocks, data: chunk.data })) return;
          if (!await acked) return;
        }
      }
    } catch {
      if (this.current === session && link.isAvailable()) {
        link.transport.send({ type: 'clipboard-data-confirm', id, requestId, ok: false });
      }
    }
  }

  private async handleFileOffer(session: HostSession, message: Extract<RemoteControlMessage, { type: 'file-offer' }>): Promise<void> {
    const { id, nativeId: sessionId, link, nativeHost } = session;
    if (!session.fileTransferSupported) {
      link.transport.send({ type: 'file-accept', id, transferId: message.transferId, ok: false, reason: 'unsupported' });
      return;
    }
    try {
      const res = await nativeHost.request<{ ok: boolean; resumeOffsets?: number[]; reason?: string }>(
        'remoteControl.fileOffer',
        {
          sessionId, transferId: message.transferId, mode: message.mode, files: message.files,
          ...(message.x !== undefined && message.y !== undefined ? { x: message.x, y: message.y } : {})
        },
        { timeoutMs: 5_000 });
      if (this.current !== session || !link.isAvailable()) return;
      link.transport.send({
        type: 'file-accept', id, transferId: message.transferId, ok: res?.ok === true,
        ...(Array.isArray(res?.resumeOffsets) ? { resumeOffsets: res.resumeOffsets } : {}),
        ...(typeof res?.reason === 'string' ? { reason: res.reason } : {})
      });
    } catch {
      if (this.current === session && link.isAvailable()) {
        link.transport.send({ type: 'file-accept', id, transferId: message.transferId, ok: false, reason: 'host-error' });
      }
    }
  }

  private async handleFileChunk(session: HostSession, message: Extract<RemoteControlMessage, { type: 'file-chunk' }>): Promise<void> {
    const { id, nativeId: sessionId, link, nativeHost } = session;
    if (!session.fileTransferSupported) return;
    try {
      const res = await nativeHost.request<{ ok: boolean; nextOffset?: number; reason?: string }>(
        'remoteControl.fileChunk',
        { sessionId, transferId: message.transferId, fileIndex: message.fileIndex, offset: message.offset, data: message.data },
        { timeoutMs: 5_000 });
      if (this.current !== session || !link.isAvailable()) return;
      if (res?.ok === true && typeof res.nextOffset === 'number') {
        link.transport.send({ type: 'file-chunk-ack', id, transferId: message.transferId, fileIndex: message.fileIndex, nextOffset: res.nextOffset });
      } else {
        link.transport.send({ type: 'file-cancel', id, transferId: message.transferId, reason: res?.reason ?? 'write-failed' });
      }
    } catch {
      if (this.current === session && link.isAvailable()) {
        link.transport.send({ type: 'file-cancel', id, transferId: message.transferId, reason: 'host-error' });
      }
    }
  }

  private async handleFileComplete(session: HostSession, transferId: string): Promise<void> {
    const { id, nativeId: sessionId, link, nativeHost } = session;
    if (!session.fileTransferSupported) return;
    try {
      const res = await nativeHost.request<{
        ok: boolean; successCount?: number; totalCount?: number; savedNames?: string[]; savedDirectory?: string; reason?: string;
      }>('remoteControl.fileComplete', { sessionId, transferId }, { timeoutMs: 10_000 });
      if (this.current !== session || !link.isAvailable()) return;
      // Keep the established completion acknowledgement readable by older viewers.
      if (isRemoteSaveDirectory(res?.savedDirectory)) {
        link.transport.send({ type: 'file-location', id, transferId, directory: res.savedDirectory });
      }
      link.transport.send({
        type: 'file-complete', id, transferId,
        ok: res?.ok === true,
        successCount: typeof res?.successCount === 'number' ? res.successCount : 0,
        totalCount: typeof res?.totalCount === 'number' ? res.totalCount : 0,
        ...(Array.isArray(res?.savedNames) ? { savedNames: res.savedNames } : {}),
        ...(typeof res?.reason === 'string' ? { reason: res.reason } : {})
      });
    } catch {
      if (this.current === session && link.isAvailable()) {
        link.transport.send({ type: 'file-complete', id, transferId, ok: false, successCount: 0, totalCount: 0, reason: 'host-error' });
      }
    }
  }

  private async handleFileCancel(session: HostSession, transferId: string): Promise<void> {
    const pull = session.activePulls.get(transferId);
    if (pull) {
      pull.cancelled = true;
      pull.ackWaiter?.(-1);
      session.activePulls.delete(transferId);
    }
    if (!session.fileTransferSupported) return;
    await session.nativeHost.request('remoteControl.fileCancel', { sessionId: session.nativeId, transferId }, { timeoutMs: 2_000 }).catch(() => undefined);
  }

  private resolvePullChunkAck(session: HostSession, transferId: string, nextOffset: number): void {
    const pull = session.activePulls.get(transferId);
    if (!pull?.ackWaiter) return;
    const waiter = pull.ackWaiter;
    pull.ackWaiter = undefined;
    waiter(nextOffset);
  }

  private async handleFilePullRequest(session: HostSession, transferId: string, fileIndices: number[]): Promise<void> {
    const { id, nativeId: sessionId, link, nativeHost } = session;
    if (!session.fileTransferSupported) {
      link.transport.send({ type: 'file-pull-accept', id, transferId, ok: false, reason: 'unsupported' });
      return;
    }
    const pullState: { cancelled: boolean; ackWaiter?: (nextOffset: number) => void } = { cancelled: false };
    session.activePulls.set(transferId, pullState);
    try {
      const opened = await nativeHost.request<{ ok: boolean; files?: RemoteFileOfferItem[]; reason?: string }>(
        'remoteControl.filePullOpen', { sessionId, transferId, fileIndices }, { timeoutMs: 5_000 });
      if (this.current !== session || !link.isAvailable() || pullState.cancelled) return;
      if (!opened?.ok || !Array.isArray(opened.files) || opened.files.length === 0) {
        link.transport.send({ type: 'file-pull-accept', id, transferId, ok: false, reason: opened?.reason ?? 'unavailable' });
        return;
      }
      link.transport.send({ type: 'file-pull-accept', id, transferId, ok: true, files: opened.files });
      let completedCount = 0;
      for (const file of opened.files) {
        let offset = 0;
        while (offset < file.size || (file.size === 0 && offset === 0)) {
          if (this.current !== session || !link.isAvailable() || pullState.cancelled) return;
          const chunk = await nativeHost.request<{ ok: boolean; data?: string; offset?: number; eof?: boolean; reason?: string }>(
            'remoteControl.filePullChunk',
            { sessionId, transferId, fileIndex: file.fileIndex, offset, length: REMOTE_CHUNK_RAW_BYTES },
            { timeoutMs: 5_000 });
          if (this.current !== session || !link.isAvailable() || pullState.cancelled) return;
          if (!chunk?.ok || typeof chunk.data !== 'string') {
            link.transport.send({ type: 'file-cancel', id, transferId, reason: chunk?.reason ?? 'read-failed' });
            return;
          }
          const acked = new Promise<number>(resolve => {
            const timer = setTimeout(() => {
              if (pullState.ackWaiter) { pullState.ackWaiter = undefined; resolve(-1); }
            }, 10_000);
            pullState.ackWaiter = next => { clearTimeout(timer); resolve(next); };
          });
          if (!link.transport.send({ type: 'file-chunk', id, transferId, fileIndex: file.fileIndex, offset, data: chunk.data })) return;
          const nextOffset = await acked;
          if (nextOffset < 0 || pullState.cancelled || this.current !== session) return;
          if (file.size === 0) break;
          if (nextOffset <= offset) return;
          offset = nextOffset;
          if (chunk.eof) break;
        }
        completedCount++;
      }
      if (this.current === session && link.isAvailable() && !pullState.cancelled) {
        link.transport.send({
          type: 'file-complete', id, transferId, ok: true,
          successCount: completedCount, totalCount: opened.files.length
        });
      }
    } catch {
      if (this.current === session && link.isAvailable() && !pullState.cancelled) {
        link.transport.send({ type: 'file-cancel', id, transferId, reason: 'host-error' });
      }
    } finally {
      session.activePulls.delete(transferId);
      await nativeHost.request('remoteControl.filePullClose', { sessionId, transferId }, { timeoutMs: 2_000 }).catch(() => undefined);
    }
  }

  private startLocalCursor(session: HostSession): void {
    const transport = session.link.transport.cursor;
    if (!transport) return;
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
      else if (cursor.phase === 'restoring') this.interrupt(session, 'reset-failed');
    } else if (event.type === 'cursor-available' && cursor.phase === 'video') {
      this.startLocalCursor(session);
    }
    if (message && !link.transport.send(message)) this.interrupt(session);
  }

  private clearLocalCursor(session: HostSession): void {
    const epoch = ++this.nextCursorEpoch;
    session.cursor = { phase: 'resetting', epoch };
    session.cursorResetTimer = setTimeout(() => this.interrupt(session, 'reset-failed'), REMOTE_LEASE_TIMEOUT_MS);
    if (!session.link.transport.send({ type: 'cursor-reset', id: session.id, epoch })) this.interrupt(session, 'reset-failed');
  }

  private restoreAfterCursorReset(session: HostSession, epoch: number): void {
    const cursor = session.cursor;
    if (cursor?.phase !== 'resetting' || cursor.epoch !== epoch) return;
    clearTimeout(session.cursorResetTimer);
    cursor.phase = 'restoring';
    if (!session.link.transport.cursor?.requestMode(true, epoch)) this.interrupt(session, 'reset-failed');
  }

  private finishCursorCleanup(link: HostLink, acknowledged: boolean): void {
    const cleanup = link.cursorCleanup;
    if (!cleanup) return;
    clearTimeout(cleanup.timer);
    link.cursorCleanup = undefined;
    link.transport.send({ type: 'ended', id: cleanup.id, reason: cleanup.reason });
    if (!acknowledged || !link.canClearCursor() || !link.transport.cursor?.requestMode(true, cleanup.epoch)) {
      link.transport.cursor?.abandon();
    }
  }

  private acceptInputMessage(session: HostSession): boolean {
    const now = Date.now();
    if (now - session.rateWindow >= 1_000) { session.rateWindow = now; session.messageCount = 0; }
    if (++session.messageCount <= 240) return true;
    this.end(session, 'unavailable');
    return false;
  }

  private handleMotion(session: HostSession, motion: RemoteMotionMessage): void {
    if (!this.acceptInputMessage(session) || motion.after < session.reliableInputs
        || motion.sequence <= session.latestMotionSequence) return;
    session.latestMotionSequence = motion.sequence;
    // An unordered position can overtake its preceding click or key event.
    session.pendingMotion = motion.after > session.reliableInputs ? motion : undefined;
    if (!session.pendingMotion) this.applyMotion(session, motion);
  }

  private applyMotion(session: HostSession, motion: RemoteMotionMessage): void {
    if (this.current !== session || motion.after !== session.reliableInputs) return;
    if (session.pressedButtons.has(0)) session.primaryPress = undefined;
    const event: RemoteInput = { kind: 'move', x: motion.x, y: motion.y };
    this.fastMotionInputs.set(event, motion.sequence);
    this.enqueue(session, event);
  }

  private async pulse(session: HostSession): Promise<void> {
    if (session.pulsePending) return;
    session.pulsePending = true;
    const { link, nativeHost, nativeId, id } = session;
    try {
      const result = await nativeHost.request<{ ok: boolean }>('remoteControl.pulse', { sessionId: nativeId }, { timeoutMs: 1_500 });
      if (this.current === session) {
        if (result?.ok !== true || !link.transport.send({ type: 'ack', id })) this.interrupt(session);
        else if (!session.inputTimingOffered) {
          session.inputTimingOffered = true;
          try { link.transport.send({ type: 'input-timing-ready', id }); } catch { /* Optional diagnostics. */ }
        }
      }
    } catch { if (this.current === session) this.interrupt(session); }
    finally { session.pulsePending = false; }
  }

  private enqueue(session: HostSession, event: RemoteInput): void {
    if (session.pending.at(-1)?.kind === 'move'
      && (event.kind === 'move' || (session.pressedButtons.size === 0 && supersedesRemoteHover(event)))) session.pending.pop();
    if (session.pending.length >= 48) {
      this.end(session, 'unavailable');
      return;
    }
    if (event.kind === 'button') {
      if (event.down) session.pressedButtons.add(event.button);
      else session.pressedButtons.delete(event.button);
    } else if (event.kind === 'release') session.pressedButtons.clear();
    if (this.onMotionApply && event.kind === 'move') this.motionQueuedAt.set(event, performance.now());
    session.pending.push(event);
    if (!session.draining) void this.drain(session);
  }

  private enqueueTextFocus(session: HostSession, sequence: number): void {
    const click = session.textFocusClick;
    if (!click || sequence !== session.reliableInputs) return;
    session.textFocusClick = undefined;
    if (performance.now() - click.receivedAt > 750 || session.textFocusPending
      || session.pending.length >= 48 || !this.acceptInputMessage(session)) return;
    session.textFocusPending = true;
    session.pending.push({ kind: 'text-focus-probe', sequence, point: click.point });
    if (!session.draining) void this.drain(session);
  }

  private async probeTextFocus(session: HostSession, { sequence, point }: TextFocusProbe): Promise<void> {
    const { link, nativeHost, nativeId, id } = session;
    try {
      const result = await nativeHost.request<{ focus?: unknown }>('remoteControl.textFocus',
        { sessionId: nativeId, ...point }, { timeoutMs: 500 });
      if (this.current === session && link.isAvailable() && isRemotePosition(result?.focus)) {
        link.transport.send({ type: 'text-focus', id, sequence, x: result.focus.x, y: result.focus.y });
      }
    } catch { /* Older clients or controls without known edit focus keep manual keyboard access. */ }
    finally { session.textFocusPending = undefined; }
  }

  private async drain(session: HostSession): Promise<void> {
    session.draining = true;
    const { link, nativeHost, nativeId, motionReplies } = session;
    const inputUnavailable = () => this.interrupt(session, undefined, link.isAvailable() ? 'input-unavailable' : 'transport');
    const submit = async (event: RemoteInput) => {
      const startedAt = performance.now();
      const queuedAt = this.motionQueuedAt.get(event);
      const reportMotion = (accepted: boolean) => {
        const now = performance.now();
        if (queuedAt === undefined || this.current !== session ||
          (accepted && now - (session.lastMotionDiagnosticAt ?? -Infinity) < 5_000)) return;
        session.lastMotionDiagnosticAt = now;
        try {
          this.onMotionApply?.({ queueMs: Math.round(startedAt - queuedAt), nativeMs: Math.round(now - startedAt), accepted });
          const sequence = this.fastMotionInputs.get(event);
          if (accepted && sequence !== undefined && session.reportInputTiming)
            link.transport.send({ type: 'motion-applied', id: session.id, sequence });
        } catch { /* Diagnostics cannot interrupt input. */ }
      };
      try {
        const result = await nativeHost.request<{ ok: boolean }>('remoteControl.input', { sessionId: nativeId, event }, { timeoutMs: 1_500 });
        if (this.current !== session) return;
        reportMotion(result?.ok === true);
        if (result?.ok !== true) {
          inputUnavailable();
          return;
        }
        const sequence = this.inputTimingSequences.get(event);
        if (sequence !== undefined && performance.now() - (session.lastInputTimingAt ?? -Infinity) >= 100) {
          session.lastInputTimingAt = performance.now();
          try { link.transport.send({ type: 'input-applied', id: session.id, sequence }); }
          catch { /* Input has already been applied. */ }
        }
      } catch {
        reportMotion(false);
        if (this.current === session) inputUnavailable();
      }
    };
    try {
      while (this.current === session) {
        const event = session.pending[0];
        if (!event) return;
        const fastMotion = event.kind === 'move' && this.fastMotionInputs.has(event);
        // Windows serializes injection. A few motion requests may be awaiting
        // replies, but ordered input waits for those submissions to finish.
        if (motionReplies.size > 0 && (!fastMotion || motionReplies.size >= MAX_PENDING_MOTION_REPLIES)) {
          await Promise.race(motionReplies);
          continue;
        }
        if (!link.isAvailable()) { this.interrupt(session); return; }
        session.pending.shift();
        if (event.kind === 'text-focus-probe') { void this.probeTextFocus(session, event); continue; }
        if (fastMotion) {
          const reply = submit(event).finally(() => motionReplies.delete(reply));
          motionReplies.add(reply);
        } else await submit(event);
      }
    } catch { if (this.current === session) inputUnavailable(); }
    finally { session.draining = false; }
  }

  private interrupt(session: HostSession, cursorEnd?: 'reset-failed',
    reason: HostControlLoss = 'transport'): void {
    if (this.current !== session) return;
    if (this.signalingAvailable && this.onTransportLost) {
      this.nextPromptAt = 0;
      this.onTransportLost(reason);
    }
    this.end(session, 'unavailable', true, cursorEnd);
  }

  private end(session: HostSession, reason: RemoteEndReason, stopNative = true,
    cursorEnd?: 'reset-failed'): void {
    if (this.current !== session) return;
    this.current = undefined;
    session.pending.length = 0;
    for (const resolve of session.clipboardBlockAcks.values()) resolve();
    session.clipboardBlockAcks.clear();
    for (const pull of session.activePulls.values()) {
      pull.cancelled = true;
      pull.ackWaiter?.(-1);
    }
    session.activePulls.clear();
    clearTimeout(session.cursorResetTimer);
    session.unsubscribe();
    if (stopNative) void session.nativeHost.request('remoteControl.stop', { sessionId: session.nativeId }, { timeoutMs: 1_500 }).catch(() => undefined);
    const { cursor, id, link } = session;
    const cursorMayBeLocal = cursor?.phase === 'local' || cursor?.phase === 'resetting';
    if (!cursorEnd && cursorMayBeLocal && link.canClearCursor()) {
      // Native input is already revoked. Keep the former grant only to clear its rendered cursor.
      const epoch = cursor.phase === 'resetting' ? cursor.epoch : ++this.nextCursorEpoch;
      const timer = setTimeout(() => this.finishCursorCleanup(link, false), REMOTE_LEASE_TIMEOUT_MS);
      link.cursorCleanup = { id, epoch, reason, timer };
      if (cursor.phase === 'local' && !link.transport.send({ type: 'cursor-reset', id, epoch })) this.finishCursorCleanup(link, false);
    } else {
      link.transport.send({ type: 'ended', id, reason });
      if (cursorEnd === 'reset-failed' || cursorMayBeLocal) link.transport.cursor?.abandon();
      else if (cursor && cursor.phase !== 'video') link.transport.cursor?.requestMode(true, ++this.nextCursorEpoch);
    }
    this.updateStatus();
  }

  private updateStatus(): void {
    this.status = this.current ? { phase: this.current.active ? 'active' : 'requesting', nickname: this.current.nickname } : undefined;
    for (const listener of this.listeners) listener();
  }
}
