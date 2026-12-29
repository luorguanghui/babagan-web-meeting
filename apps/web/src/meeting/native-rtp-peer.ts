import { NATIVE_RTP_PROTOCOL, REMOTE_CONTROL_MESSAGE_LIMIT, REMOTE_MOTION_MESSAGE_LIMIT, ScreenShareRtpPacketizationSchema, ScreenShareRtpRateRecoverySchema,
  type NativeCaptureRawFrameRate, type NativeCaptureVideoHeight, type NativeVideoCodec, type ScreenShareRtpPacketization,
  type ScreenShareRtpRateRecovery, RTP_LOSS_MAX_WINDOWS, RtpLossWindowSchema, rtpLossCountsConsistent,
  type RtpLossWindow, type SecureCaptureDiagnostic } from '@meeting/contracts';
import { Value } from '@sinclair/typebox/value';
import { iceCandidateMediaIndex } from './p2p-ice.js';
import type { RemoteCaptureCursorEvent, RemoteControlTransport } from './remote-control-host.js';
import { hasRemoteCursor, hasRemoteMotion, isRemoteCursorShape } from './remote-control-protocol.js';

const maxAudioBufferedBytes = 4096;
const maxAudioBacklogMs = 60;
const maxControlBufferedBytes = REMOTE_CONTROL_MESSAGE_LIMIT;
const maxSignalBufferedBytes = 65_536;

export interface NativeRtpSocket extends EventTarget {
  readonly readyState: number;
  readonly protocol: string;
  readonly bufferedAmount: number;
  readonly report?: RTCStatsReport;
  readonly limits?: { maxBitrate: number; maxFramerate: number };
  send(message: string | ArrayBuffer): void;
  close(): void;
}

export interface NativeRtpSource {
  readonly codecs: readonly NativeVideoCodec[];
  readonly platform?: 'android';
  readonly texturePreview?: boolean;
  readonly signal: AbortSignal;
  readonly maxVideoHeight?: NativeCaptureVideoHeight;
  readonly hevcDataChannel?: true;
  setRawFrameRate?(rate: NativeCaptureRawFrameRate): Promise<void>;
  /** Opens the authorized raw video only if a browser sender is needed. */
  openBrowserVideo?(): Promise<MediaStreamTrack>;
  open(): NativeRtpSocket;
}

export interface NativeRtpSettings {
  codec: NativeVideoCodec;
  maxBitrate: number;
  maxVideoHeight?: NativeCaptureVideoHeight;
  audio: boolean;
  remoteControl: boolean;
  cloudflareSfu?: boolean;
  /** Only account-owned sessions may use a selected relay for remote input. */
  allowRelayedControl?: boolean;
  hevcDataChannel?: true;
  iceServers: RTCIceServer[];
  iceTransportPolicy: RTCIceTransportPolicy;
}

export interface NativeRtpState {
  connectionState: RTCPeerConnectionState;
  iceConnectionState: RTCIceConnectionState;
  iceGatheringState: RTCIceGatheringState;
  direct: boolean;
  localCandidateType?: RTCIceCandidateType;
  remoteCandidateType?: RTCIceCandidateType;
  selectedAddressFamily?: 'IPv4' | 'IPv6';
  selectedRemoteIp?: string;
  selectedRemotePort?: number;
}

export interface NativeRtpVideoStats {
  at: number;
  audioRedActive?: boolean;
  audioSocketDrops?: number;
  audioInboxDrops?: number;
  capturedFrames?: number;
  encodedFrames?: number;
  encodedBytes?: number;
  encoderBitrateBps?: number;
  congestionEstimateBps?: number;
  rtpPacketization?: ScreenShareRtpPacketization;
  rtpRateRecovery?: ScreenShareRtpRateRecovery;
  secureCapture?: Pick<SecureCaptureDiagnostic, 'backend' | 'transfer' | 'width' | 'height' | 'grabMs' | 'captureToRtpP95Ms'>
    & { active?: boolean; uploadedFrames: number; readFrames?: number };
}

type NativeRtpCandidate = Pick<RTCIceCandidateInit, 'candidate' | 'sdpMLineIndex' | 'sdpMid'>;

export interface NativeRtpEvents {
  offer(sdp: string, sfuKeyframeRefresh?: boolean): void;
  candidate(candidate: NativeRtpCandidate | null): void;
  state(state: NativeRtpState): void;
  error(message: string): void;
  videoProgress?(): void;
  videoStats?(stats: NativeRtpVideoStats): void;
}

const connectionStates = ['new', 'connecting', 'connected', 'disconnected', 'failed', 'closed'] as const;
const iceStates = ['new', 'checking', 'connected', 'completed', 'disconnected', 'failed', 'closed'] as const;
const gatheringStates = ['new', 'gathering', 'complete'] as const;
const candidateTypes = ['host', 'srflx', 'prflx', 'relay'] as const;
const record = (input: unknown): input is Record<string, unknown> => !!input && typeof input === 'object' && !Array.isArray(input);
const member = <T extends string>(input: unknown, values: readonly T[]): T | undefined =>
  values.find(value => value === input);

function readCandidate(value: unknown): NativeRtpCandidate | null | undefined {
  if (value === null) return null;
  if (!record(value) || typeof value.candidate !== 'string' || value.candidate.length > 4096
    || typeof value.sdpMLineIndex !== 'number' || !Number.isInteger(value.sdpMLineIndex)
    || value.sdpMLineIndex < 0 || value.sdpMLineIndex > 65_535) return;
  return { candidate: value.candidate, sdpMLineIndex: value.sdpMLineIndex,
    ...(typeof value.sdpMid === 'string' && value.sdpMid.length <= 256 ? { sdpMid: value.sdpMid } : {}) };
}

function counter(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function readSecureCapture(value: Record<string, unknown>): NativeRtpVideoStats['secureCapture'] {
  const uploadedFrames = counter(value.secureDesktopFrames);
  if (uploadedFrames === undefined) return;
  const milliseconds = (raw: unknown) => typeof raw === 'number' && raw >= 0 && raw <= 60_000 ? raw : undefined;
  const dimension = (raw: unknown) => typeof raw === 'number' && Number.isInteger(raw) && raw > 0 && raw <= 4096 ? raw : undefined;
  return {
    uploadedFrames, readFrames: counter(value.secureFramesRead),
    active: typeof value.secureDesktopActive === 'boolean' ? value.secureDesktopActive : undefined,
    backend: member(value.secureCaptureBackend, ['dxgi', 'dxgi-cached', 'gdi']) ?? 'unknown',
    transfer: member(value.secureCaptureTransfer, ['gpu-shared', 'cpu-pipe']),
    width: dimension(value.secureCaptureWidth), height: dimension(value.secureCaptureHeight),
    grabMs: milliseconds(value.secureCaptureGrabMs), captureToRtpP95Ms: milliseconds(value.captureToRtpP95Ms)
  };
}

function readCaptureCursorEvent(value: Record<string, unknown>): RemoteCaptureCursorEvent | undefined {
  const epoch = counter(value.epoch);
  if (!epoch || epoch > 0x7fff_ffff) return;
  if (value.type === 'cursor-unavailable' || value.type === 'cursor-available') return { type: value.type, epoch };
  if (value.type === 'cursor-shape' && isRemoteCursorShape(value.shape)) return { type: value.type, epoch, shape: value.shape };
  if (value.type !== 'cursor-mode-applied') return;
  const rtpTimestamp = counter(value.rtpTimestamp);
  if (rtpTimestamp === undefined || rtpTimestamp > 0xffff_ffff) return;
  if (value.showCursor === true) return { type: value.type, epoch, showCursor: true, rtpTimestamp };
  if (value.showCursor === false && isRemoteCursorShape(value.shape)) {
    return { type: value.type, epoch, showCursor: false, rtpTimestamp, shape: value.shape };
  }
}

function readRtpPacketization(value: unknown): ScreenShareRtpPacketization | undefined {
  if (!record(value)) return;
  const { mtuBytes, windowMtuBytes, smallSent, smallLost, largeSent, largeLost } = value;
  const aggregate = { mtuBytes, windowMtuBytes, smallSent, smallLost, largeSent, largeLost };
  return Value.Check(ScreenShareRtpPacketizationSchema, aggregate) ? aggregate : undefined;
}

function readRtpRateRecovery(value: unknown): ScreenShareRtpRateRecovery | undefined {
  if (!record(value)) return;
  const report = Value.Clean(ScreenShareRtpRateRecoverySchema, Value.Clone(value));
  return Value.Check(ScreenShareRtpRateRecoverySchema, report) ? report : undefined;
}

export class NativeRtpPeer {
  private readonly socket: NativeRtpSocket;
  private rtpLossWindows: RtpLossWindow[] = [];
  private state?: NativeRtpState;
  private controlOpen = false;
  private closed = false;
  private started = false;
  private remoteSdp?: string;
  private cursorOffered = false;
  private motionOffered = false;
  private videoStats?: NativeRtpVideoStats;
  private readonly pendingAudio: { bytes: ArrayBuffer; timestampUs: number; expires: number }[] = [];
  private audioRetry?: ReturnType<typeof setTimeout>;
  private audioSocketDrops = 0;
  private videoRunningTimeUs?: number;
  private readonly controlListeners = new Set<{ message(data: unknown, lane?: 'motion'): void; refresh(): void }>();
  private readonly cursorListeners = new Set<(event: RemoteCaptureCursorEvent) => void>();

  constructor(private readonly source: NativeRtpSource, private readonly settings: NativeRtpSettings,
    private readonly events: NativeRtpEvents) {
    if (source.signal.aborted) throw new Error('Native capture ended');
    this.socket = source.open();
    this.socket.addEventListener('open', this.open);
    this.socket.addEventListener('message', this.receive);
    this.socket.addEventListener('error', this.interrupted);
    this.socket.addEventListener('close', this.interrupted);
    source.signal.addEventListener('abort', this.interrupted, { once: true });
  }

  readonly control: RemoteControlTransport = {
    key: this,
    supportsMotion: () => this.motionOffered && !!this.remoteSdp && hasRemoteMotion(this.remoteSdp),
    available: () => this.controlOpen && !this.closed && this.state?.connectionState === 'connected'
      && (this.state.iceConnectionState === 'connected' || this.state.iceConnectionState === 'completed')
      && ((this.state.direct && this.state.localCandidateType !== 'relay' && this.state.remoteCandidateType !== 'relay')
        || (this.settings.allowRelayedControl === true && !!this.state.localCandidateType && !!this.state.remoteCandidateType
          && (this.state.localCandidateType === 'relay' || this.state.remoteCandidateType === 'relay'))),
    send: message => this.controlOpen && this.send({ type: 'control', message: JSON.stringify(message) }, maxControlBufferedBytes),
    subscribe: (message, refresh) => {
      const listener = { message, refresh };
      this.controlListeners.add(listener);
      return () => { this.controlListeners.delete(listener); };
    },
    cursor: {
      requestMode: (showCursor, epoch) => this.cursorOffered && !!this.remoteSdp && hasRemoteCursor(this.remoteSdp)
        && (showCursor || this.control.available()) && this.send({ type: 'cursor-mode', showCursor, epoch }),
      subscribe: listener => {
        this.cursorListeners.add(listener);
        return () => { this.cursorListeners.delete(listener); };
      },
      abandon: () => this.fail('Native RTP viewer did not clear the local cursor')
    }
  };

  answer(sdp: string): boolean {
    if (!this.send({ type: 'answer', sdp })) return false;
    this.remoteSdp = sdp;
    return true;
  }

  getVideoStats(): NativeRtpVideoStats | undefined { return this.videoStats; }
  getRtcReport() { return this.source.platform === 'android' ? this.socket.report : undefined; }
  getSenderLimits() { return this.source.platform === 'android' ? this.socket.limits : undefined; }
  getRtpLossWindows(): readonly RtpLossWindow[] { return this.rtpLossWindows; }
  getVideoProgress(): number | undefined {
    if (this.videoRunningTimeUs !== undefined) return this.videoRunningTimeUs;
    const report = this.getRtcReport();
    if (!report) return;
    for (const item of report.values()) {
      if (item.type === 'outbound-rtp' && item.kind === 'video') return counter(item.framesSent);
    }
  }

  candidate(candidate: RTCIceCandidateInit | null, punchAdapter = false): boolean {
    // The browser sends the final null after any per-media empty candidate
    // markers. Browser candidates can identify a media line by MID alone.
    if (candidate === null) return this.send({ type: 'candidate', candidate: null });
    const { candidate: line, sdpMid, usernameFragment } = candidate;
    if (!line) return true;
    // WebView2 serializes missing optional fields as empty strings for candidates
    // created from a native media index. The installed helper needs an omitted MID.
    const sdpMLineIndex = iceCandidateMediaIndex({ ...candidate, sdpMid: sdpMid || undefined }, this.remoteSdp);
    if (sdpMLineIndex === undefined) return true;
    const normalized = { candidate: line, sdpMLineIndex, ...(sdpMid ? { sdpMid } : {}),
      ...(usernameFragment ? { usernameFragment } : {}) };
    return this.send({ type: 'candidate', candidate: normalized, ...(punchAdapter ? { punchAdapter: true } : {}) });
  }
  bitrate(maxBitrate: number): void {
    if (this.settings.maxBitrate === maxBitrate) return;
    this.settings.maxBitrate = maxBitrate;
    if (this.started && !this.send({ type: 'bitrate', maxBitrate })) this.interrupted();
  }

  audio(packet: ArrayBuffer, timestampUs: number): void {
    if (!this.settings.audio || !this.started || this.closed || this.socket.readyState !== 1
      || !Number.isSafeInteger(timestampUs) || timestampUs <= 0
      || packet.byteLength === 0 || packet.byteLength > 4096) return;
    const bytes = new ArrayBuffer(8 + packet.byteLength);
    new DataView(bytes).setBigUint64(0, BigInt(timestampUs));
    new Uint8Array(bytes, 8).set(new Uint8Array(packet));
    if (!this.pendingAudio.length && this.socket.bufferedAmount <= maxAudioBufferedBytes) {
      try { this.socket.send(bytes); } catch { this.interrupted(); }
      return;
    }
    // Local control traffic can briefly fill the WebSocket. Keep at most
    // three Opus packets, before RTP sequencing, without delaying input.
    this.pendingAudio.push({ bytes, timestampUs, expires: performance.now() + maxAudioBacklogMs });
    this.flushAudio();
  }

  private readonly flushAudio = (): void => {
    clearTimeout(this.audioRetry);
    this.audioRetry = undefined;
    if (this.closed || this.socket.readyState !== 1) return;
    const now = performance.now();
    const newest = this.pendingAudio.at(-1)?.timestampUs ?? 0;
    while (this.pendingAudio.length) {
      const packet = this.pendingAudio[0];
      if (this.pendingAudio.length > 3 || packet.expires <= now || newest - packet.timestampUs >= maxAudioBacklogMs * 1000) {
        this.audioSocketDrops++;
      } else if (this.socket.bufferedAmount > maxAudioBufferedBytes) {
        this.audioRetry = setTimeout(this.flushAudio, 5);
        return;
      } else {
        try { this.socket.send(packet.bytes); } catch { this.interrupted(); return; }
      }
      this.pendingAudio.shift();
    }
  };

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.audioRetry);
    this.pendingAudio.length = 0;
    this.source.signal.removeEventListener('abort', this.interrupted);
    this.socket.removeEventListener('open', this.open);
    this.socket.removeEventListener('message', this.receive);
    this.socket.removeEventListener('error', this.interrupted);
    this.socket.removeEventListener('close', this.interrupted);
    this.refreshControl();
    this.controlListeners.clear();
    this.cursorListeners.clear();
    if (this.socket.readyState < 2) this.socket.close();
  }

  waitForClose(): Promise<void> {
    if (this.socket.readyState === 3) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.socket.removeEventListener('close', finish);
        resolve();
      };
      const timer = setTimeout(finish, 1_000);
      this.socket.addEventListener('close', finish);
    });
  }

  private open = (): void => {
    const { codec, maxBitrate, audio, remoteControl, iceServers, iceTransportPolicy, maxVideoHeight, hevcDataChannel } = this.settings;
    if (this.socket.protocol !== NATIVE_RTP_PROTOCOL
      || !this.send({ type: 'start', codec, maxBitrate, audio, remoteControl, iceServers, iceTransportPolicy,
        ...(this.settings.cloudflareSfu ? { cloudflareSfu: true } : {}),
        ...(maxVideoHeight ? { maxVideoHeight } : {}), ...(hevcDataChannel ? { hevcDataChannel } : {}) })) {
      this.interrupted();
      return;
    }
    this.started = true;
  };

  private interrupted = (): void => { this.fail('Native RTP peer disconnected'); };

  private fail(message: string): void {
    if (this.closed) return;
    this.close();
    this.events.error(message);
  }

  private send(message: Record<string, unknown>, bufferLimit = maxSignalBufferedBytes): boolean {
    if (this.closed || this.socket.readyState !== 1 || this.socket.bufferedAmount > bufferLimit) return false;
    try { this.socket.send(JSON.stringify(message)); return true; }
    catch { return false; }
  }

  private refreshControl(): void {
    for (const { refresh } of this.controlListeners) refresh();
  }

  private receive = (event: Event): void => {
    const raw = (event as MessageEvent).data;
    if (typeof raw !== 'string' || raw.length > 131_072 || this.closed) return;
    let message: unknown;
    try { message = JSON.parse(raw); } catch { return; }
    if (!record(message)) return;
    switch (message.type) {
      case 'offer':
        if (typeof message.sdp === 'string' && message.sdp.length > 0 && message.sdp.length <= 65_536) {
          this.cursorOffered = hasRemoteCursor(message.sdp);
          this.motionOffered = hasRemoteMotion(message.sdp);
          if (message.sfuKeyframeRefresh === true) this.events.offer(message.sdp, true);
          else this.events.offer(message.sdp);
        }
        break;
      case 'candidate': {
        const candidate = readCandidate(message.candidate);
        if (candidate !== undefined) this.events.candidate(candidate);
        break;
      }
      case 'state': {
        const connectionState = member(message.connectionState, connectionStates);
        const iceConnectionState = member(message.iceConnectionState, iceStates);
        const iceGatheringState = member(message.iceGatheringState, gatheringStates);
        if (!connectionState || !iceConnectionState || !iceGatheringState) return;
        this.state = { connectionState, iceConnectionState, iceGatheringState, direct: message.direct === true,
          localCandidateType: member(message.localCandidateType, candidateTypes),
          remoteCandidateType: member(message.remoteCandidateType, candidateTypes),
          selectedRemoteIp: typeof message.selectedRemoteIp === 'string' ? message.selectedRemoteIp : undefined,
          selectedRemotePort: counter(message.selectedRemotePort),
          selectedAddressFamily: member(message.selectedAddressFamily, ['IPv4', 'IPv6'] as const) };
        this.refreshControl();
        this.events.state(this.state);
        break;
      }
      case 'video-progress':
        this.videoRunningTimeUs = counter(message.runningTimeUs);
        if (this.videoRunningTimeUs !== undefined) this.events.videoProgress?.();
        break;
      case 'rtp-loss-window': {
        const window = message.window;
        const previous = this.rtpLossWindows.at(-1);
        if (this.settings.remoteControl && Value.Check(RtpLossWindowSchema, window) && rtpLossCountsConsistent(window)
          && (!previous || (window.streamId === previous.streamId && window.startedAt > previous.startedAt))) {
          this.rtpLossWindows = [...this.rtpLossWindows.slice(1 - RTP_LOSS_MAX_WINDOWS), window];
        }
        break;
      }
      case 'gpu-stats': {
        // Keep encoded byte counts separate from on-wire RTP throughput.
        const stats = { capturedFrames: counter(message.capturedFrames), encodedFrames: counter(message.encodedFrames),
          encodedBytes: counter(message.encodedBytes),
          audioRedActive: typeof message.audioRedActive === 'boolean' ? message.audioRedActive : undefined,
          audioInboxDrops: counter(message.audioInboxDrops),
          encoderBitrateBps: counter(message.encoderBitrateBps), congestionEstimateBps: counter(message.congestionEstimateBps),
          rtpPacketization: readRtpPacketization(message.rtpPacketization), rtpRateRecovery: readRtpRateRecovery(message.rtpRateRecovery),
          secureCapture: readSecureCapture(message) };
        if (Object.values(stats).some(value => value !== undefined)) {
          this.videoStats = { at: performance.now(), ...stats,
            ...(this.settings.audio ? { audioSocketDrops: this.audioSocketDrops } : {}) };
          this.events.videoStats?.(this.videoStats);
        }
        break;
      }
      case 'control-state':
        this.controlOpen = this.settings.remoteControl && message.state === 'open';
        this.refreshControl();
        break;
      case 'control':
        if (this.control.available() && typeof message.message === 'string' && message.message.length <= REMOTE_CONTROL_MESSAGE_LIMIT) {
          for (const { message: listener } of this.controlListeners) listener(message.message);
        }
        break;
      case 'control-motion':
        if (this.control.available() && this.control.supportsMotion?.()
            && typeof message.message === 'string' && message.message.length <= REMOTE_MOTION_MESSAGE_LIMIT) {
          for (const { message: listener } of this.controlListeners) listener(message.message, 'motion');
        }
        break;
      case 'cursor-mode-applied':
      case 'cursor-shape':
      case 'cursor-unavailable':
      case 'cursor-available': {
        const cursor = this.cursorOffered && this.remoteSdp && hasRemoteCursor(this.remoteSdp) && readCaptureCursorEvent(message);
        if (cursor) for (const listener of this.cursorListeners) listener(cursor);
        break;
      }
      case 'error':
        this.fail(typeof message.message === 'string' ? message.message.slice(0, 512) : 'Native RTP peer failed');
        break;
    }
  };
}
