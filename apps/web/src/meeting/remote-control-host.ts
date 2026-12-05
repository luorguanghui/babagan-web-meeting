import type { ClientHost } from '../client/host-bridge.js';
import { isRemoteClipboardText, isRemotePosition, parseRemoteControlMessage, parseRemoteMotionMessage, sendRemoteControlMessage, supersedesRemoteHover,
  REMOTE_LEASE_TIMEOUT_MS, REMOTE_REQUEST_TIMEOUT_MS, type RemoteClipboardRequest, type RemoteClipboardResult,
  type RemoteControlMessage, type RemoteCursorShape, type RemoteEndReason, type RemoteInput, type RemoteMotionMessage,
  type RemotePosition } from './remote-control-protocol.js';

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

interface HostSession {
  link: HostLink;
  id: string;
  nativeId: string;
  nickname: string;
  nativeHost: ClientHost;
  unsubscribe: () => void;
  active: boolean;
  pending: (RemoteInput | TextFocusProbe)[];
  reliableInputs: number;
  reportInputTiming?: boolean;
  inputTimingOffered?: boolean;
  lastInputTimingAt?: number;
  primaryPress?: RemotePosition;
  textFocusClick?: { point: RemotePosition; receivedAt: number };
  textFocusPending?: true;
  latestMotionSequence: number;
  pendingMotion?: RemoteMotionMessage;
  pressedButtons: Set<number>;
  draining: boolean;
  pulsePending: boolean;
  clipboardSupported: boolean;
  clipboardPending: boolean;
  clipboardWindow: number;
  clipboardCount: number;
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
    private readonly onTransportLost?: (reason: HostControlLoss) => void) {}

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
      id, nativeId, link, nickname, nativeHost, active: false, pending: [], pressedButtons: new Set(), draining: false, pulsePending: false,
      reliableInputs: 0, latestMotionSequence: 0,
      clipboardSupported: false, clipboardPending: false, clipboardWindow: Date.now(), clipboardCount: 0,
      rateWindow: Date.now(), messageCount: 0,
      unsubscribe: nativeHost.subscribe(event => {
        if (event.event !== 'remoteControl.stopped' || event.sessionId !== nativeId) return;
        if (event.recoverable === true && this.onTransportLost) this.interrupt(session);
        else this.end(session, 'ended', false);
      })
    };
    this.current = session;
    this.updateStatus();
    let allowed = false;
    let retryable = false;
    try {
      const result = await nativeHost.request<{ allowed: boolean; clipboard?: boolean; retryable?: boolean }>('remoteControl.request',
        { sessionId: nativeId, nickname }, { timeoutMs: REMOTE_REQUEST_TIMEOUT_MS - 1_000 });
      allowed = result?.allowed === true;
      retryable = result?.retryable === true;
      session.clipboardSupported = result?.clipboard === true;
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
    if (session.clipboardSupported) link.transport.send({ type: 'clipboard-ready', id });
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
    if (this.current === session && motion.after === session.reliableInputs && session.pressedButtons.size === 0) {
      this.enqueue(session, { kind: 'move', x: motion.x, y: motion.y });
    }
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
    const { link, nativeHost, nativeId } = session;
    const inputUnavailable = () => this.interrupt(session, undefined, link.isAvailable() ? 'input-unavailable' : 'transport');
    try {
      while (this.current === session && session.pending.length) {
        if (!link.isAvailable()) { this.interrupt(session); return; }
        const event = session.pending.shift()!;
        if (event.kind === 'text-focus-probe') { void this.probeTextFocus(session, event); continue; }
        const result = await nativeHost.request<{ ok: boolean }>('remoteControl.input', { sessionId: nativeId, event }, { timeoutMs: 1_500 });
        if (this.current !== session) return;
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
