import { P2P_RTP_STALL_TIMEOUT_MS, REMOTE_CONTROL_MESSAGE_LIMIT, REMOTE_MOTION_MESSAGE_LIMIT } from '@meeting/contracts';

import { getClientSnapshot } from '../client/client-host.js';
import type { ClientHost } from '../client/host-bridge.js';
import { hasActiveMedia } from './native-screen-sdp.js';
import { iceCandidateMediaIndex } from './p2p-ice.js';
import { REMOTE_CONTROL_CHANNEL, REMOTE_MOTION_CHANNEL, type RemoteCursorShape, type RemotePosition } from './remote-control-protocol.js';

export type ViewerControlPeer = EventTarget & { readonly connectionState: RTCPeerConnectionState };
export type ViewerControlChannel = EventTarget & {
  readonly readyState: RTCDataChannelState;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: string): void;
  close(): void;
};

export interface NativeSurfaceRect { x: number; y: number; width: number; height: number }
export interface NativeVideoSize { width: number; height: number }
type NativeCursor = RemotePosition & { shape: Exclude<RemoteCursorShape, 'hidden'> };

const nativeStreams = new WeakMap<MediaStream, NativeScreenPeer>();
const supportedCodec = /^a=rtpmap:(\d+) (H264|H265|AV1|VP8|VP9)\/90000\r?$/gim;
const nativeTimeoutMs = 6_000;

export function offersNativeRtpVideo(sdp: string): boolean {
  if (!hasActiveMedia(sdp, 'video', true)) return false;
  const video = sdp.split(/\r?\nm=/).find(part => part.startsWith('video '));
  if (!video || /^a=recvonly\r?$/m.test(video)) return false;
  const payloads = video.split(/\r?\n/, 1)[0].split(/\s+/).slice(3);
  return Array.from(video.matchAll(supportedCodec)).some(([, payload]) => payloads.includes(payload));
}

export function nativeScreenFor(stream?: MediaStream | null): NativeScreenPeer | undefined {
  return stream ? nativeStreams.get(stream) : undefined;
}

export function windowsScreenReceiver(): ClientHost | undefined {
  const { host, info } = getClientSnapshot();
  return host?.platform === 'windows' && info?.nativeScreenReceiver === 1 ? host : undefined;
}

export function windowsSfuReceiver(): ClientHost | undefined {
  return getClientSnapshot().info?.nativeScreenSfuBuffer === 1 ? windowsScreenReceiver() : undefined;
}

export function androidSfuReceiver(): ClientHost | undefined {
  const { host, info } = getClientSnapshot();
  return host?.platform === 'android' && info?.androidSfuReceiver === 1 ? host : undefined;
}

type Reply = { resolve: (result: unknown) => void; reject: (error: Error) => void };

/** Only the two existing peer-negotiated screen-control channels are exposed to the page. */
class NativeControlChannel extends EventTarget implements ViewerControlChannel {
  readyState: RTCDataChannelState = 'connecting';
  bufferedAmountLowThreshold = 0;
  private buffered = 0;
  private queued = 0;

  constructor(private readonly peer: NativeScreenPeer, readonly id: number) { super(); }

  get bufferedAmount(): number { return this.buffered + this.queued; }

  send(data: string): void {
    const size = new TextEncoder().encode(data).byteLength;
    if (this.readyState !== 'open') throw new DOMException('Data channel is closed.', 'InvalidStateError');
    if (data.length > (this.id === 25 ? REMOTE_MOTION_MESSAGE_LIMIT : REMOTE_CONTROL_MESSAGE_LIMIT)) throw new TypeError('Data channel message is too long.');
    if (this.bufferedAmount + size > 256 * 1024) throw new DOMException('Data channel send queue is full.', 'OperationError');
    this.queued += size;
    void this.peer.command({ type: 'data', channel: this.id, data }).then(buffered => {
      this.queued -= size;
      this.update(this.readyState, buffered);
    }, () => {
      this.queued -= size;
      if (this.readyState === 'open') this.dispatchEvent(new Event('error'));
    });
  }

  close(): void {
    if (this.readyState === 'closed') return;
    this.update('closed', 0);
    this.peer.closeChannel(this.id);
  }

  update(state: RTCDataChannelState, buffered: unknown): void {
    const previous = this.readyState;
    if (previous === 'closed') return;
    this.readyState = state;
    if (typeof buffered === 'number' && buffered >= 0) this.buffered = buffered;
    if (previous !== state && (state === 'open' || state === 'closed')) {
      this.dispatchEvent(new Event(state === 'open' ? 'open' : 'close'));
    }
    if (this.bufferedAmount <= this.bufferedAmountLowThreshold) this.dispatchEvent(new Event('bufferedamountlow'));
  }
}

/** The controller still owns ICE generations, retries, authorization and route handover. */
export class NativeScreenPeer extends EventTarget implements ViewerControlPeer {
  readonly id = crypto.randomUUID();
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  iceGatheringState: RTCIceGatheringState = 'new';
  signalingState: RTCSignalingState = 'stable';
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onicecandidate?: (event: { candidate: RTCIceCandidate | null }) => void;
  oniceconnectionstatechange?: () => void;
  size?: NativeVideoSize;
  stream?: MediaStream;
  failed = false;
  private readonly unsubscribe: () => void;
  private readonly started: Promise<void>;
  private channels = new Map<number, NativeControlChannel>();
  private replies = new Map<number, Reply>();
  private nextRequest = 0;
  private pendingSurface?: { selected: boolean; volume: number; rect: NativeSurfaceRect | null; holes: NativeSurfaceRect[] };
  private sendingSurface = false;
  private visible = false;
  private presentation?: { id: string; rendered: number; decoded: number; at: number; since: number };
  private closed = false;
  private channelSetup: Promise<void> = Promise.resolve();

  constructor(private readonly host: ClientHost, private iceServers: RTCIceServer[],
    private readonly policy: RTCIceTransportPolicy, source?: 'cloudflare-sfu') {
    super();
    this.unsubscribe = host.subscribe(event => {
      if (event.event === 'nativeReceiver.event' && event.sessionId === this.id && event.data && typeof event.data === 'object') {
        this.receive(event.data as Record<string, unknown>);
      }
    });
    const ready = new Promise<void>((resolve, reject) => this.replies.set(0, { resolve: () => resolve(), reject }));
    this.started = Promise.all([ready, host.request('nativeReceiver.start', {
      peerId: this.id, policy, iceServers, ...(source === 'cloudflare-sfu' ? { cloudflareSfu: true } : {})
    }, { timeoutMs: nativeTimeoutMs })]).then(() => undefined);
    const timeout = setTimeout(() => this.fail(), nativeTimeoutMs);
    void this.started.then(() => clearTimeout(timeout), () => { clearTimeout(timeout); this.fail(); });
  }

  readonly supportsClockedControl = getClientSnapshot().info?.nativeScreenClockedControl === 1;
  readonly supportsCursor = getClientSnapshot().info?.nativeScreenCursor === 1;
  private cursor: NativeCursor | null = null;
  private sendingCursor = false;

  private receive(message: Record<string, unknown>): void {
    if (this.closed || this.failed) return;
    switch (message.type) {
      case 'ready':
      case 'reply': {
        const id = message.type === 'ready' ? 0 : Number(message.id);
        const reply = this.replies.get(id);
        if (reply) {
          this.replies.delete(id);
          if (message.ok === false) reply.reject(new Error('The native receiver did not accept the command.'));
          else reply.resolve(message.value);
        }
        break;
      }
      case 'error': this.fail(); break;
      case 'state': {
        const previousIce = this.iceConnectionState;
        if (typeof message.gathering === 'string' && this.iceGatheringState !== message.gathering) {
          this.iceGatheringState = message.gathering as RTCIceGatheringState;
          this.dispatchEvent(new Event('icegatheringstatechange'));
        }
        if (typeof message.ice === 'string') this.iceConnectionState = message.ice as RTCIceConnectionState;
        if (typeof message.connection === 'string' && message.connection !== this.connectionState) {
          this.connectionState = message.connection as RTCPeerConnectionState;
          this.dispatchEvent(new Event('connectionstatechange'));
        }
        if (this.iceConnectionState !== previousIce) this.oniceconnectionstatechange?.();
        break;
      }
      case 'candidate': {
        const init = message.candidate;
        const candidate = init && typeof init === 'object' ? new RTCIceCandidate(init as RTCIceCandidateInit) : null;
        this.onicecandidate?.({ candidate });
        break;
      }
      case 'video': {
        if (typeof message.width !== 'number' || typeof message.height !== 'number' || message.width <= 0 || message.height <= 0) break;
        this.size = { width: message.width, height: message.height };
        if (!this.stream) {
          // The stream supplies a stable identity to the existing stage and control logic.
          // The native window owns the video and audio buffers.
          this.stream = new MediaStream();
          nativeStreams.set(this.stream, this);
        }
        this.dispatchEvent(new Event('video'));
        break;
      }
      case 'presented-frame':
        this.dispatchEvent(new MessageEvent('presented-frame', { data: message.rtpTimestamp }));
        break;
      case 'channel':
        if (typeof message.state === 'string') {
          this.channels.get(Number(message.channel))?.update(message.state as RTCDataChannelState, message.buffered);
        }
        break;
      case 'message':
        if (typeof message.data === 'string') {
          this.channels.get(Number(message.channel))?.dispatchEvent(new MessageEvent('message', { data: message.data }));
        }
        break;
    }
  }

  private fail(): void {
    if (this.closed || this.failed) return;
    this.failed = true;
    // A failed HWND can otherwise keep covering the replacement browser video.
    this.releaseReceiver();
    this.connectionState = this.iceConnectionState = 'failed';
    this.rejectReplies();
    for (const channel of this.channels.values()) channel.update('closed', 0);
    this.dispatchEvent(new Event('connectionstatechange'));
    this.oniceconnectionstatechange?.();
  }

  private rejectReplies(): void {
    for (const reply of this.replies.values()) reply.reject(new Error('Native receiver is unavailable.'));
    this.replies.clear();
  }

  async command(command: Record<string, unknown>): Promise<unknown> {
    await this.started;
    if (this.closed || this.failed) throw new Error('Native receiver is unavailable.');
    const id = ++this.nextRequest;
    const result = new Promise<unknown>((resolve, reject) => this.replies.set(id, { resolve, reject }));
    const reject = (error: Error) => this.replies.get(id)?.reject(error);
    const timer = setTimeout(() => this.fail(), nativeTimeoutMs);
    void this.host.request('nativeReceiver.command', { peerId: this.id, command: { ...command, id } },
      { timeoutMs: nativeTimeoutMs }).catch(reject);
    try { return await result; } finally { clearTimeout(timer); this.replies.delete(id); }
  }

  createDataChannel(label: string, options?: RTCDataChannelInit): ViewerControlChannel {
    const id = options?.id;
    if (!options?.negotiated || (id !== 24 || label !== REMOTE_CONTROL_CHANNEL) && (id !== 25 || label !== REMOTE_MOTION_CHANNEL)
      || this.channels.has(id)) throw new Error('Unsupported native data channel.');
    const channel = new NativeControlChannel(this, id);
    this.channels.set(id, channel);
    this.channelSetup = this.channelSetup.then(async () => {
      try { await this.command({ type: 'channel', channel: id }); }
      catch { channel.update('closed', 0); }
    });
    return channel;
  }

  closeChannel(id: number): void { void this.command({ type: 'close-channel', channel: id }).catch(() => undefined); }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    await this.channelSetup;
    if (description.type !== 'offer') throw new Error('Native screen receiver expects an offer.');
    await this.command({ type: 'offer', sdp: description.sdp });
    this.remoteDescription = description;
    this.signalingState = 'have-remote-offer';
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    const sdp = await this.command({ type: 'answer' });
    if (typeof sdp !== 'string') throw new Error('Native receiver returned no SDP.');
    return { type: 'answer', sdp };
  }

  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    await this.command({ type: 'local', sdp: description.sdp });
    this.signalingState = 'stable';
  }

  async addIceCandidate(candidate?: RTCIceCandidateInit | null): Promise<void> {
    if (!candidate?.candidate) {
      await this.command({ type: 'candidate', candidate: null });
      return;
    }
    const sdpMLineIndex = iceCandidateMediaIndex(candidate, this.remoteDescription?.sdp);
    if (sdpMLineIndex === undefined) throw new Error('The native ICE candidate has no media index.');
    await this.command({ type: 'candidate', candidate: { ...candidate, sdpMLineIndex } });
  }

  getConfiguration(): RTCConfiguration { return { iceServers: this.iceServers, iceTransportPolicy: this.policy }; }
  setConfiguration(value: RTCConfiguration): void { this.iceServers = value.iceServers ?? this.iceServers; }

  async getStats(): Promise<RTCStatsReport> {
    const stats = await this.command({ type: 'stats' });
    const entries = new Map<string, RTCStats>();
    if (Array.isArray(stats)) for (const item of stats) {
      if (item && typeof item.id === 'string' && typeof item.type === 'string') entries.set(item.id, item);
    }
    return entries;
  }

  watchPresentedFrames(read: (timestamp: number) => void): () => void {
    if (!this.supportsCursor) return () => undefined;
    const listener = (event: Event) => {
      const stamp: unknown = (event as MessageEvent).data;
      if (typeof stamp === 'number' && Number.isInteger(stamp) && stamp >= 0 && stamp <= 0xffff_ffff) read(stamp);
    };
    this.addEventListener('presented-frame', listener);
    void this.command({ type: 'cursor-tracking', enabled: true }).catch(() => undefined);
    return () => {
      this.removeEventListener('presented-frame', listener);
      this.setCursor(null);
      void this.command({ type: 'cursor-tracking', enabled: false }).catch(() => undefined);
    };
  }

  setCursor(cursor: NativeCursor | null): void {
    if (!this.supportsCursor || this.closed || this.failed ||
      (cursor?.shape === this.cursor?.shape && cursor?.x === this.cursor?.x && cursor?.y === this.cursor?.y)) return;
    this.cursor = cursor;
    if (!this.sendingCursor) void this.sendCursor();
  }

  private async sendCursor(): Promise<void> {
    this.sendingCursor = true;
    try {
      let sent;
      do {
        sent = this.cursor;
        await this.command({ type: 'cursor', cursor: sent });
      } while (sent !== this.cursor);
    } catch { /* The cursor overlay is optional for playback. */ }
    finally { this.sendingCursor = false; }
  }

  setSurface(selected: boolean, volume: number, rect: NativeSurfaceRect | null, holes: NativeSurfaceRect[] = []): void {
    if (this.closed || this.failed) return;
    this.visible = selected && rect !== null;
    if (!this.visible) this.presentation = undefined;
    // Never queue a whole animation behind a slow host. A selection change
    // supersedes any intermediate positions just like a newer rectangle does.
    this.pendingSurface = { selected, volume, rect, holes };
    if (!this.sendingSurface) void this.sendSurface();
  }

  private async sendSurface(): Promise<void> {
    this.sendingSurface = true;
    try {
      await this.started;
      while (this.pendingSurface && !this.failed && !this.closed) {
        const next = this.pendingSurface;
        this.pendingSurface = undefined;
        try {
          await this.host.request('nativeReceiver.surface', { peerId: this.id, ...next }, { timeoutMs: nativeTimeoutMs });
        } catch {
          if (next.selected && next.rect && !this.pendingSurface) this.fail();
        }
      }
    } catch { this.fail(); }
    finally { this.sendingSurface = false; }
  }

  /** Use the existing media health sample. A hidden surface, an idle desktop
   * or a gap in sampling is not evidence of a broken renderer. */
  presentationStalled(report: RTCStatsReport, now: number): boolean {
    const video = Array.from(report.values()).find(stat => stat.type === 'inbound-rtp' && stat.kind === 'video');
    const rendered = video?.framesRendered, decoded = video?.framesDecoded;
    const prior = this.presentation;
    if (!this.visible || document.hidden || !Number.isFinite(rendered) || !Number.isFinite(decoded)) {
      this.presentation = undefined;
      return false;
    }
    const stalled = prior && prior.id === video.id && rendered === prior.rendered && decoded > prior.decoded
      && now >= prior.at && now - prior.at < P2P_RTP_STALL_TIMEOUT_MS;
    const since = stalled ? prior.since : now;
    this.presentation = { id: video.id, rendered, decoded, at: now, since };
    return now - since >= P2P_RTP_STALL_TIMEOUT_MS;
  }

  reportRenderFailure(): void { this.fail(); }

  setInteractivePlayout(enabled: boolean, active: boolean): void {
    if (this.closed || this.failed) return;
    // The host bundled with an older Windows client may not accept this command.
    void this.command({ type: 'interactive-playout', enabled, active }).catch(() => undefined);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.rejectReplies();
    this.connectionState = this.iceConnectionState = this.signalingState = 'closed';
    for (const channel of this.channels.values()) channel.update('closed', 0);
    this.channels.clear();
    this.dispatchEvent(new Event('connectionstatechange'));
    if (!this.failed) this.releaseReceiver();
  }

  private releaseReceiver(): void {
    this.pendingSurface = undefined;
    this.visible = false;
    void this.host.request('nativeReceiver.close', { peerId: this.id }).catch(() => undefined);
  }
}
