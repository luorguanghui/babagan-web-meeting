import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NATIVE_VIDEO_CODECS, P2P_MESSAGE_MAX_BYTES, REMOTE_CONTROL_MESSAGE_LIMIT, REMOTE_MOTION_MESSAGE_LIMIT, screenVideoBitrateBudget,
  type NativeCaptureFormat, type NativeCaptureGpuFormat, type NativeCaptureVideoHeight, type NativeVideoCodec } from '@meeting/contracts';
import { WebSocket, type RawData } from 'ws';
import type { CaptureNvencStreams, NativeNvencSubscription } from './nvenc-http.js';
import type { NvencFrame } from './nvenc.js';
import type { SecureCaptureConfig } from './capture.js';
import { captureOutputSize } from './gpu-capture.js';

const maxPeers = 4;
const maxAudioBytes = 4096;
const maxControlBytes = P2P_MESSAGE_MAX_BYTES;
const maxQueuedControlBytes = 128 * 1024;
const maxEncodedFrameBytes = 2 * 1024 * 1024;
const minimumVideoBitrate = 100_000;
const startTimeoutMs = 8000;
const replacementTimeoutMs = 2000;
const stillRefreshMs = 2_000;
const hevcStartBitrate = 4_000_000;
const hevcRelayStartBitrate = 2_000_000;
const cursorSeparationAttribute = 'a=x-babagan-remote-cursor:1';

type Json = Record<string, unknown>;
interface NativeIceServer { urls: string | string[]; username?: string; credential?: string }
interface NativeCandidate { candidate: string; sdpMLineIndex: number; sdpMid?: string | null }
export interface NativeRtpStart {
  type: 'start';
  codec: NativeVideoCodec;
  maxBitrate: number;
  audio: boolean;
  remoteControl: boolean;
  cloudflareSfu?: true;
  iceServers: NativeIceServer[];
  iceTransportPolicy: 'all' | 'relay';
  maxVideoHeight?: NativeCaptureVideoHeight;
  hevcDataChannel?: true;
}
export type NativeRtpCommand = NativeRtpStart | { type: 'answer'; sdp: string }
  | { type: 'candidate'; candidate: NativeCandidate | null; punchAdapter?: true } | { type: 'control'; message: string }
  | { type: 'bitrate'; maxBitrate: number }
  | { type: 'cursor-mode'; epoch: number; showCursor: boolean };
type SidecarStart = Omit<NativeRtpStart, 'maxVideoHeight'> & { allowRelayControl?: true };
type SidecarCommand = Exclude<NativeRtpCommand, NativeRtpStart>;
type RtpFormat = NativeCaptureFormat | NativeCaptureGpuFormat;
interface GpuRtpOptions { monitorHandle: string; hdr?: boolean; secureCapture?: SecureCaptureConfig }
export interface NativeRtpPeer {
  readonly done: Promise<void>;
  control(command: SidecarCommand): void;
  video(frame: NvencFrame): void;
  audio(data: Buffer, timestampUs: number): void;
  stop(): void;
}
export interface NativeRtpRuntime {
  probe(signal: AbortSignal): Promise<{ codecs: readonly NativeVideoCodec[]; gpuCodecs: readonly NativeVideoCodec[]; hevcDataChannel?: true }>;
  start(format: RtpFormat, command: SidecarStart, onEvent: (event: Json) => void, gpu?: GpuRtpOptions): NativeRtpPeer;
}

function record(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function boundedText(value: unknown, bytes: number): value is string {
  return typeof value === 'string' && Buffer.byteLength(value) > 0 && Buffer.byteLength(value) <= bytes;
}
function controlMessage(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= REMOTE_CONTROL_MESSAGE_LIMIT;
}
function cursorEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0x7fff_ffff;
}
function candidate(value: unknown): value is NativeCandidate | null {
  return value === null || record(value)
    && (value.candidate === '' || boundedText(value.candidate, 2048) && value.candidate.startsWith('candidate:'))
    && typeof value.sdpMLineIndex === 'number'
    && Number.isInteger(value.sdpMLineIndex) && value.sdpMLineIndex >= 0 && value.sdpMLineIndex <= 31
    && (value.sdpMid == null || boundedText(value.sdpMid, 64));
}
function iceServer(value: unknown): value is NativeIceServer {
  if (!record(value) || Object.keys(value).some(key => !['urls', 'username', 'credential'].includes(key))) return false;
  const urls = Array.isArray(value.urls) ? value.urls : [value.urls];
  return urls.length > 0 && urls.length <= 8 && urls.every(url => boundedText(url, 1024) && /^(?:stuns?|turns?):[^\s]+$/i.test(url))
    && (value.username === undefined || boundedText(value.username, 1024))
    && (value.credential === undefined || boundedText(value.credential, 1024));
}
function bitrate(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 100_000 && value <= 40_000_000;
}
function videoBudget(settings: NativeRtpStart, wireBps = settings.maxBitrate): number {
  return screenVideoBitrateBudget(wireBps, settings.audio ? undefined : 0);
}
function command(value: unknown): NativeRtpCommand | undefined {
  if (!record(value)) return undefined;
  const fields = Object.keys(value).length;
  switch (value.type) {
    case 'start': {
      const maxVideoHeight = value.maxVideoHeight;
      const hevcDataChannel = value.hevcDataChannel;
      if (maxVideoHeight !== undefined && maxVideoHeight !== 1080 && maxVideoHeight !== 2160) break;
      if (hevcDataChannel !== undefined && (hevcDataChannel !== true || value.codec !== 'h265')) break;
      const cloudflareSfu = value.cloudflareSfu;
      if (cloudflareSfu !== undefined && (cloudflareSfu !== true || value.remoteControl || hevcDataChannel
        || value.iceTransportPolicy !== 'all')) break;
      if (fields === 7 + Number(maxVideoHeight !== undefined) + Number(hevcDataChannel !== undefined) + Number(!!cloudflareSfu)
        && NATIVE_VIDEO_CODECS.some(codec => codec === value.codec) && bitrate(value.maxBitrate)
        && typeof value.audio === 'boolean' && typeof value.remoteControl === 'boolean'
        && (value.iceTransportPolicy === 'all' || value.iceTransportPolicy === 'relay')
        && Array.isArray(value.iceServers) && value.iceServers.length <= 8 && value.iceServers.every(iceServer)) {
        return { type: 'start', codec: value.codec as NativeVideoCodec, maxBitrate: value.maxBitrate, audio: value.audio,
          remoteControl: value.remoteControl, iceServers: value.iceServers, iceTransportPolicy: value.iceTransportPolicy,
          ...(cloudflareSfu ? { cloudflareSfu: true } : {}),
          ...(maxVideoHeight === undefined ? {} : { maxVideoHeight }), ...(hevcDataChannel ? { hevcDataChannel } : {}) };
      }
      break;
    }
    case 'answer':
      if (fields === 2 && boundedText(value.sdp, maxControlBytes) && /^v=0\r?\n/.test(value.sdp)) return { type: 'answer', sdp: value.sdp };
      break;
    case 'candidate':
      if (fields === 3 && value.punchAdapter === true && value.candidate !== null && candidate(value.candidate)) {
        return { type: 'candidate', candidate: value.candidate, punchAdapter: true };
      }
      if (fields === 2 && candidate(value.candidate)) return { type: 'candidate', candidate: value.candidate };
      break;
    case 'control':
      if (fields === 2 && controlMessage(value.message)) return { type: 'control', message: value.message };
      break;
    case 'bitrate':
      if (fields === 2 && bitrate(value.maxBitrate)) return { type: 'bitrate', maxBitrate: value.maxBitrate };
      break;
    case 'cursor-mode':
      if (fields === 3 && cursorEpoch(value.epoch) && typeof value.showCursor === 'boolean') {
        return { type: 'cursor-mode', epoch: value.epoch, showCursor: value.showCursor };
      }
      break;
  }
}
function received(data: RawData): Buffer {
  return Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}
function writeEvent(socket: WebSocket, event: Json): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  const json = JSON.stringify(event);
  if (Buffer.byteLength(json) <= maxControlBytes && socket.bufferedAmount <= maxQueuedControlBytes) socket.send(json);
  else socket.close(1011, 'Native RTP signaling did not drain');
}

interface EncoderLane { bitrate: number; subscription?: NativeNvencSubscription; timeout?: ReturnType<typeof setTimeout> }
interface RtpClient {
  socket: WebSocket;
  peer?: NativeRtpPeer;
  timer: ReturnType<typeof setTimeout>;
  settings?: NativeRtpStart;
  audioTimestamp?: number;
  active?: EncoderLane;
  replacement?: EncoderLane;
  bitrateTimer?: ReturnType<typeof setTimeout>;
  stillRefreshTimer?: ReturnType<typeof setInterval>;
  estimate?: number;
  lastKeyframeRequest?: number;
  lastVideoCaptureUs?: number;
  lastVideoAt?: number;
  supportsCursorSeparation?: boolean;
}
export class CaptureGstreamerRtpSessions {
  private readonly clients = new Set<RtpClient>();
  private readonly peers = new Set<NativeRtpPeer>();
  private closed = false;
  constructor(private readonly runtime: NativeRtpRuntime, private readonly format: RtpFormat,
    private readonly codecs: readonly NativeVideoCodec[],
    private readonly input: { allowRelayControl?: boolean } & (
      { encoders: CaptureNvencStreams } | { monitorHandle: string; hdr?: boolean; getSecureCapture?: () => SecureCaptureConfig | undefined }
    )) {}

  get hasRoom(): boolean { return !this.closed && this.clients.size < maxPeers; }
  accept(socket: WebSocket): void {
    if (!this.hasRoom) { socket.close(1013, 'Native RTP is busy'); return; }
    const client: RtpClient = { socket, timer: setTimeout(() => this.fail(client, 'Native RTP offer timed out.'), startTimeoutMs) };
    this.clients.add(client);
    socket.once('close', () => this.remove(client));
    socket.on('error', () => this.fail(client, 'Native RTP signaling interrupted.'));
    socket.on('message', (raw, binary) => {
      if (!this.clients.has(client)) return;
      try { this.message(client, received(raw), binary); }
      catch { this.fail(client, 'Invalid native RTP message.'); }
    });
  }
  async stop(): Promise<void> {
    this.closed = true;
    const closing = Array.from(this.peers, ({ done }) => done);
    for (const client of this.clients) {
      this.remove(client);
      client.socket.terminate();
    }
    await Promise.allSettled(closing);
  }
  private message(client: RtpClient, data: Buffer, binary: boolean): void {
    if (binary) {
      if (!client.settings?.audio || data.length <= 8 || data.length > maxAudioBytes + 8) throw new Error('Invalid audio');
      const timestampUs = Number(data.readBigUInt64BE(0));
      if (!Number.isSafeInteger(timestampUs) || timestampUs <= 0) throw new Error('Invalid audio timestamp');
      if (!client.peer || timestampUs <= (client.audioTimestamp ?? 0)) return;
      client.audioTimestamp = timestampUs;
      client.peer.audio(data.subarray(8), timestampUs);
      return;
    }
    const next = command(JSON.parse(data.toString('utf8')) as unknown);
    if (!next) throw new Error('Invalid control');
    if (next.type === 'start') {
      if (client.settings || !this.codecs.includes(next.codec)) throw new Error('Unavailable encoder');
      if (next.hevcDataChannel && !this.format.hevcDataChannel) throw new Error('Unavailable HEVC data channel');
      if (next.maxVideoHeight !== undefined && (!this.input.allowRelayControl || this.format.format !== 'D3D11'
        || this.format.maxVideoHeight === undefined)) throw new Error('Unauthorized peer resolution');
      if (videoBudget(next) < minimumVideoBitrate) {
        this.fail(client, 'The selected wire bitrate is too low for native RTP.'); return;
      }
      client.settings = next;
      this.startWaitingPeers();
      return;
    }
    if (next.type === 'bitrate' && client.settings) {
      if (videoBudget(client.settings, next.maxBitrate) < minimumVideoBitrate) {
        this.fail(client, 'The selected wire bitrate is too low for native RTP.'); return;
      }
      client.settings.maxBitrate = next.maxBitrate;
      client.peer?.control(next);
      if (client.active) this.scheduleBitrate(client);
      return;
    }
    if (!client.peer || (next.type === 'control' && !client.settings?.remoteControl)) throw new Error('Native RTP has not started');
    if (next.type === 'cursor-mode' && !client.supportsCursorSeparation) return;
    client.peer.control(next);
  }
  private startWaitingPeers(): void {
    for (const client of this.clients) {
      if (this.closed || this.peers.size >= maxPeers) return;
      if (client.settings && !client.peer && client.socket.readyState === WebSocket.OPEN) {
        try { this.startPeer(client, client.settings); }
        catch { this.fail(client, 'Native RTP sender could not start.'); }
      }
    }
  }
  private startPeer(client: RtpClient, settings: NativeRtpStart): void {
    const secureCapture = 'monitorHandle' in this.input ? this.input.getSecureCapture?.() : undefined;
    const gpu = 'monitorHandle' in this.input
      ? { monitorHandle: this.input.monitorHandle, ...(this.input.hdr ? { hdr: true } : {}), ...(secureCapture ? { secureCapture } : {}) }
      : undefined;
    const { maxVideoHeight, ...peerSettings } = settings;
    const size = maxVideoHeight === undefined ? undefined : captureOutputSize(this.format, maxVideoHeight);
    if (maxVideoHeight !== undefined && !size) throw new Error('Unsupported native RTP geometry');
    const format = size ? { ...this.format, ...size } : this.format;
    // The browser start envelope has no field that upgrades an attended capture.
    const sidecarStart: SidecarStart = this.input.allowRelayControl ? { ...peerSettings, allowRelayControl: true } : peerSettings;
    const peer = this.runtime.start(format, sidecarStart, event => {
      if (!this.clients.has(client)) return;
      if (event.type === 'offer') {
        clearTimeout(client.timer);
        client.supportsCursorSeparation = !!gpu && settings.remoteControl
          && typeof event.sdp === 'string' && event.sdp.split(/\r?\n/).includes(cursorSeparationAttribute);
      }
      if (event.type === 'error') {
        this.fail(client, boundedText(event.message, 512) ? event.message : 'Native RTP stopped.');
      } else if (event.type === 'keyframe') {
        if (!gpu) this.replayStillKeyframe(client);
      } else if (event.type === 'estimated-bitrate' && typeof event.bitsPerSecond === 'number') {
        if (!gpu) {
          client.estimate = Math.max(100_000, Math.floor(event.bitsPerSecond / 100_000) * 100_000);
          this.scheduleBitrate(client);
        }
      } else {
        if (!gpu && event.type === 'state') {
          const connected = event.connectionState === 'connected'
            && (event.iceConnectionState === 'connected' || event.iceConnectionState === 'completed');
          this.updateStillRefresh(client, connected);
        }
        writeEvent(client.socket, event);
      }
    }, gpu);
    this.peers.add(peer);
    void peer.done.finally(() => {
      this.peers.delete(peer);
      if (this.clients.has(client)) this.fail(client, 'Native RTP sender exited.');
      // The previous WebSocket can close before its child releases NVENC.
      this.startWaitingPeers();
    }).catch(() => undefined);
    if (!this.clients.has(client)) { peer.stop(); return; }
    client.peer = peer;
    if (!gpu) {
      const startupBudget = settings.hevcDataChannel
        ? Math.min(settings.maxBitrate, settings.iceTransportPolicy === 'relay' ? hevcRelayStartBitrate : hevcStartBitrate)
        : settings.maxBitrate;
      this.subscribe(client, settings, videoBudget(settings, startupBudget), false);
    }
  }
  private bitrateTarget(client: RtpClient): number {
    const settings = client.settings!;
    const wireBps = Math.min(settings.maxBitrate, client.estimate ?? Infinity);
    return Math.max(minimumVideoBitrate, videoBudget(settings, wireBps));
  }
  private scheduleBitrate(client: RtpClient): void {
    client.bitrateTimer ??= setTimeout(() => {
      client.bitrateTimer = undefined;
      if (!this.clients.has(client) || !client.settings || !client.active || client.replacement) return;
      const target = this.bitrateTarget(client);
      const current = client.active.bitrate;
      if (current <= videoBudget(client.settings) && Math.abs(target - current) < current * 0.2) return;
      this.subscribe(client, client.settings, target, true);
    }, 500);
  }
  private subscribe(client: RtpClient, settings: NativeRtpStart, bitRate: number, replacing: boolean): void {
    if (!('encoders' in this.input)) return;
    const lane: EncoderLane = { bitrate: bitRate };
    if (replacing) {
      client.replacement = lane;
      lane.timeout = setTimeout(() => this.dropEncoder(client, lane), replacementTimeoutMs);
    } else client.active = lane;
    const onFailure = () => {
      if (client.replacement === lane) this.dropEncoder(client, lane);
      else if (client.active === lane) this.fail(client, 'The native NVENC input stopped.');
    };
    try {
      lane.subscription = this.input.encoders.subscribe(bitRate, settings.codec, {
        isOpen: () => this.clients.has(client) && (client.active === lane || client.replacement === lane),
        onFrame: frame => {
          if (client.replacement === lane) {
            if (!frame.keyframe || frame.captureUs < (client.lastVideoCaptureUs ?? 0)) return;
            const target = this.bitrateTarget(client);
            if (bitRate > videoBudget(settings) || Math.abs(target - bitRate) >= bitRate * 0.2) {
              this.dropEncoder(client, lane);
              this.scheduleBitrate(client);
              return;
            }
            const old = client.active;
            clearTimeout(lane.timeout);
            client.replacement = undefined; client.active = lane;
            old?.subscription?.stop();
          }
          if (client.active === lane) {
            const repeatedPicture = frame.refreshEpoch !== undefined || frame.captureUs === client.lastVideoCaptureUs;
            client.lastVideoCaptureUs = frame.captureUs;
            client.lastVideoAt = performance.now();
            client.peer?.video(repeatedPicture ? { ...frame, captureUs: Date.now() * 1000 } : frame);
          }
        },
        onError: onFailure,
        onClose: onFailure
      });
      if (!this.clients.has(client) || (client.active !== lane && client.replacement !== lane)) lane.subscription.stop();
    } catch { onFailure(); }
  }
  private dropEncoder(client: RtpClient, lane: EncoderLane): void {
    if (client.replacement === lane) client.replacement = undefined;
    clearTimeout(lane.timeout);
    lane.subscription?.stop();
  }
  private updateStillRefresh(client: RtpClient, connected: boolean): void {
    if (!connected) {
      clearInterval(client.stillRefreshTimer);
      client.stillRefreshTimer = undefined;
      return;
    }
    client.stillRefreshTimer ??= setInterval(() => {
      if (client.lastVideoAt !== undefined && performance.now() - client.lastVideoAt >= stillRefreshMs) {
        client.active?.subscription?.refreshStillFrame();
      }
    }, stillRefreshMs / 2).unref();
  }
  private replayStillKeyframe(client: RtpClient): void {
    const now = performance.now();
    if (now - (client.lastKeyframeRequest ?? -Infinity) < 500) return;
    client.lastKeyframeRequest = now;
    const still = client.active?.subscription?.currentKey();
    // Motion gets the existing encoder's next periodic IDR. An idle
    // screen can replay only the independently decodable current picture.
    if (still) client.peer?.video({ ...still, captureUs: Date.now() * 1000 });
  }
  private remove(client: RtpClient): void {
    if (!this.clients.delete(client)) return;
    clearTimeout(client.timer);
    clearTimeout(client.bitrateTimer);
    clearInterval(client.stillRefreshTimer);
    if (client.replacement) this.dropEncoder(client, client.replacement);
    client.active?.subscription?.stop();
    client.peer?.stop();
  }
  private fail(client: RtpClient, message: string): void {
    if (!this.clients.has(client)) return;
    writeEvent(client.socket, { type: 'error', message });
    this.remove(client);
    client.socket.close(1011, 'Native RTP session ended');
  }
}

function sidecarEvent(raw: Buffer): Json | undefined {
  const value: unknown = JSON.parse(raw.toString('utf8'));
  if (!record(value)) return;
  switch (value.type) {
    case 'offer':
      if (boundedText(value.sdp, maxControlBytes) && /^v=0\r?\n/.test(value.sdp)) return {
        type: 'offer', sdp: value.sdp, ...(value.sfuKeyframeRefresh === true && { sfuKeyframeRefresh: true })
      };
      break;
    case 'candidate':
      if (candidate(value.candidate)) return { type: 'candidate', candidate: value.candidate };
      break;
    case 'control':
      if (controlMessage(value.message)) return { type: 'control', message: value.message };
      break;
    case 'control-motion':
      if (boundedText(value.message, REMOTE_MOTION_MESSAGE_LIMIT)) return { type: 'control-motion', message: value.message };
      break;
    case 'keyframe':
      return { type: 'keyframe' };
    case 'estimated-bitrate':
      if (typeof value.bitsPerSecond === 'number' && Number.isSafeInteger(value.bitsPerSecond)
        && value.bitsPerSecond > 0 && value.bitsPerSecond <= 1_000_000_000) return value;
      break;
    case 'video-progress':
      if (typeof value.runningTimeUs === 'number' && Number.isSafeInteger(value.runningTimeUs) && value.runningTimeUs >= 0) {
        return { type: 'video-progress', runningTimeUs: value.runningTimeUs };
      }
      break;
    case 'rtp-loss-window':
    case 'gpu-stats':
      // The isolated, bundled sidecar is the producer. The stdout line and
      // WebSocket event are already size-bounded by the generic IPC framing.
      return value;
    case 'control-state':
      if (value.state === 'connecting' || value.state === 'open' || value.state === 'closing' || value.state === 'closed') return value;
      break;
    case 'cursor-mode-applied':
      if (cursorEpoch(value.epoch) && typeof value.showCursor === 'boolean' && typeof value.rtpTimestamp === 'number'
        && Number.isInteger(value.rtpTimestamp) && value.rtpTimestamp >= 0 && value.rtpTimestamp <= 0xffff_ffff
        && (value.showCursor || boundedText(value.shape, 32))) return value;
      break;
    case 'cursor-shape':
      if (cursorEpoch(value.epoch) && boundedText(value.shape, 32)) return value;
      break;
    case 'cursor-unavailable':
    case 'cursor-available':
      if (cursorEpoch(value.epoch)) return value;
      break;
    case 'state':
      if (boundedText(value.connectionState, 32) && boundedText(value.iceConnectionState, 32)
        && boundedText(value.iceGatheringState, 32) && typeof value.direct === 'boolean') return value;
      break;
    case 'error':
      if (boundedText(value.message, 512)) return { type: 'error', message: value.message };
      break;
  }
}

export function createGstreamerRtpRuntime(env: NodeJS.ProcessEnv = process.env): NativeRtpRuntime | undefined {
  const python = env.BABAGAN_GSTREAMER_PYTHON;
  if (!python) return undefined;
  const script = env.BABAGAN_GSTREAMER_SCRIPT ?? fileURLToPath(new URL('../gstreamer/sender.py', import.meta.url));
  const args = ['-I', '-B', script];
  const unavailable = { codecs: [], gpuCodecs: [] };
  return {
    probe: signal => new Promise(resolve => {
      if (signal.aborted) { resolve(unavailable); return; }
      execFile(python, [...args, '--probe'], { env, windowsHide: true, timeout: 12_000, killSignal: 'SIGKILL',
        maxBuffer: 16 * 1024, signal }, (error, stdout) => {
        if (error) { resolve(unavailable); return; }
        try {
          const value: unknown = JSON.parse(stdout);
          const supported = (field: string) => {
            const codecs = record(value) && Array.isArray(value[field]) ? value[field] : [];
            return NATIVE_VIDEO_CODECS.filter(codec => codecs.includes(codec));
          };
          resolve({ codecs: supported('codecs'), gpuCodecs: supported('gpuCodecs'),
            ...(record(value) && value.hevcDataChannel === true ? { hevcDataChannel: true } : {}) });
        } catch { resolve(unavailable); }
      });
    }),
    start(format, options, onEvent, gpu) {
      if ((format.format === 'D3D11') !== Boolean(gpu)) throw new Error('Native RTP video source does not match the capture lease');
      const process = spawn(python, args, { env, windowsHide: true });
      const { stdin, stdout, stderr } = process;
      let pendingLine: Buffer = Buffer.alloc(0);
      let stopped = false, waitingKeyframe = true, lastVideoTimestamp = 0;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        stdin.destroy();
        process.kill();
        killTimer = setTimeout(() => process.kill('SIGKILL'), 1000);
        killTimer.unref();
      };
      const fail = () => {
        if (!stopped) onEvent({ type: 'error', message: 'The native GStreamer RTP sender stopped.' });
        stop();
      };
      const done = new Promise<void>(resolve => process.once('close', () => {
        if (!stopped) onEvent({ type: 'error', message: 'The native GStreamer RTP sender exited.' });
        stopped = true; clearTimeout(killTimer); resolve();
      }));
      process.on('error', fail);
      stdin.on('error', fail);
      stdout.on('error', fail);
      stderr.resume();

      const write = (tag: string, data: Buffer, timestampUs?: number) => {
        if (stopped) return;
        const header = Buffer.allocUnsafe(timestampUs === undefined ? 5 : 13);
        header.writeUInt32BE(header.length - 4 + data.length, 0);
        header.write(tag, 4, 1, 'ascii');
        if (timestampUs !== undefined) header.writeBigUInt64BE(BigInt(timestampUs), 5);
        stdin.cork();
        try { stdin.write(header); stdin.write(data); }
        finally { stdin.uncork(); }
      };
      stdout.on('data', (chunk: Buffer) => {
        for (let offset = 0; offset < chunk.length && !stopped;) {
          const newline = chunk.indexOf(10, offset);
          const end = newline < 0 ? chunk.length : newline;
          if (pendingLine.length + end - offset > maxControlBytes) { fail(); return; }
          const piece = chunk.subarray(offset, end);
          pendingLine = pendingLine.length ? Buffer.concat([pendingLine, piece]) : piece;
          if (newline < 0) break;
          try {
            const event = sidecarEvent(pendingLine);
            if (!event) { fail(); return; }
            onEvent(event);
          } catch { fail(); return; }
          pendingLine = Buffer.alloc(0);
          offset = end + 1;
        }
      });
      write('J', Buffer.from(JSON.stringify({ ...options, width: format.width, height: format.height, frameRate: format.frameRate,
        ...(gpu ? { gpu } : {}) })));
      return {
        done, stop,
        control(next) {
          if (stdin.writableLength > maxEncodedFrameBytes + maxQueuedControlBytes - maxControlBytes) { fail(); return; }
          write('J', Buffer.from(JSON.stringify(next)));
        },
        video(frame) {
          if (gpu || stopped || (waitingKeyframe && !frame.keyframe)) return;
          if (frame.data.length > maxEncodedFrameBytes || stdin.writableLength > maxQueuedControlBytes) {
            waitingKeyframe = true;
            return;
          }
          waitingKeyframe = false;
          lastVideoTimestamp = Math.max(lastVideoTimestamp + 1, frame.captureUs);
          write(frame.keyframe ? 'K' : 'V', frame.data, lastVideoTimestamp);
        },
        audio(data, timestampUs) {
          if (stdin.writableLength <= maxEncodedFrameBytes + maxQueuedControlBytes - maxAudioBytes) write('A', data, timestampUs);
        }
      };
    }
  };
}
