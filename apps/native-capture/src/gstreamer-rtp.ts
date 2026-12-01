import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NATIVE_VIDEO_CODECS, P2P_MESSAGE_MAX_BYTES, screenVideoBitrateBudget,
  type NativeCaptureFormat, type NativeCaptureGpuFormat, type NativeVideoCodec } from '@meeting/contracts';
import { WebSocket, type RawData } from 'ws';
import type { CaptureNvencStreams, NativeNvencSubscription } from './nvenc-http.js';
import type { NvencFrame } from './nvenc.js';
import type { SecureCaptureConfig } from './capture.js';
import { readGpuCursorBoundary, startGpuEncodedSource, type GpuCursorBoundary,
  type GpuEncodedSource } from './gpu-encoded-source.js';

const maxPeers = 4;
const maxAudioBytes = 4096;
const maxControlBytes = P2P_MESSAGE_MAX_BYTES;
const maxQueuedControlBytes = 128 * 1024;
const maxEncodedFrameBytes = 2 * 1024 * 1024;
const minimumVideoBitrate = 100_000;
const startTimeoutMs = 8000;
const replacementTimeoutMs = 2000;
const libwebrtcBitrateIncreaseCooldownMs = 2000;
const minNativeVideoRtpTickUs = Math.ceil(1_000_000 / 90_000);
const stillRefreshMs = 2_000;

type Json = Record<string, unknown>;
interface NativeIceServer { urls: string | string[]; username?: string; credential?: string }
interface NativeCandidate { candidate: string; sdpMLineIndex: number; sdpMid?: string | null }
export interface NativeRtpStart {
  type: 'start';
  codec: NativeVideoCodec;
  maxBitrate: number;
  audio: boolean;
  remoteControl: boolean;
  iceServers: NativeIceServer[];
  iceTransportPolicy: 'all' | 'relay';
}
export type NativeRtpCommand = NativeRtpStart | { type: 'answer'; sdp: string }
  | { type: 'candidate'; candidate: NativeCandidate | null } | { type: 'control'; message: string }
  | { type: 'bitrate'; maxBitrate: number } | { type: 'restart-ice'; directOnly?: true }
  | { type: 'cursor-mode'; epoch: number; showCursor: boolean };
type SidecarCommand = Exclude<NativeRtpCommand, NativeRtpStart>;
type RtpFormat = NativeCaptureFormat | NativeCaptureGpuFormat;
interface GpuRtpOptions { monitorHandle: string; secureCapture?: SecureCaptureConfig; cursorSeparationVerified?: boolean }
export interface NativeRtpPeer {
  readonly done: Promise<void>;
  control(command: SidecarCommand): void;
  video(frame: NvencFrame, boundary?: GpuCursorBoundary): void | boolean;
  audio(data: Buffer, timestampUs: number): void;
  stop(): void;
}
export interface NativeRtpRuntime {
  probe(signal: AbortSignal): Promise<{ codecs: readonly NativeVideoCodec[]; gpuCodecs: readonly NativeVideoCodec[] }>;
  start(format: RtpFormat, command: NativeRtpStart, onEvent: (event: Json) => void, gpu?: GpuRtpOptions): NativeRtpPeer;
}

function record(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function boundedText(value: unknown, bytes: number): value is string {
  return typeof value === 'string' && Buffer.byteLength(value) > 0 && Buffer.byteLength(value) <= bytes;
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
    case 'restart-ice':
      if (fields === 1) return { type: 'restart-ice' };
      if (fields === 2 && value.directOnly === true) return { type: 'restart-ice', directOnly: true };
      break;
    case 'cursor-mode':
      if (fields === 3 && cursorEpoch(value.epoch) && typeof value.showCursor === 'boolean') {
        return { type: 'cursor-mode', epoch: value.epoch, showCursor: value.showCursor };
      }
      break;
    case 'start':
      if (fields === 7 && NATIVE_VIDEO_CODECS.some(codec => codec === value.codec) && bitrate(value.maxBitrate)
        && typeof value.audio === 'boolean' && typeof value.remoteControl === 'boolean'
        && (value.iceTransportPolicy === 'all' || value.iceTransportPolicy === 'relay')
        && Array.isArray(value.iceServers) && value.iceServers.length <= 8 && value.iceServers.every(iceServer)) {
        return { type: 'start', codec: value.codec as NativeVideoCodec, maxBitrate: value.maxBitrate, audio: value.audio,
          remoteControl: value.remoteControl, iceServers: value.iceServers, iceTransportPolicy: value.iceTransportPolicy };
      }
      break;
    case 'answer':
      if (fields === 2 && boundedText(value.sdp, maxControlBytes) && /^v=0\r?\n/.test(value.sdp)) return { type: 'answer', sdp: value.sdp };
      break;
    case 'candidate':
      if (fields === 2 && candidate(value.candidate)) return { type: 'candidate', candidate: value.candidate };
      break;
    case 'control':
      if (fields === 2 && boundedText(value.message, 8192)) return { type: 'control', message: value.message };
      break;
    case 'bitrate':
      if (fields === 2 && bitrate(value.maxBitrate)) return { type: 'bitrate', maxBitrate: value.maxBitrate };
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
  activeSince?: number;
  replacement?: EncoderLane;
  bitrateTimer?: ReturnType<typeof setTimeout>;
  stillRefreshTimer?: ReturnType<typeof setInterval>;
  estimate?: number;
  lastKeyframeRequest?: number;
  lastVideoCaptureUs?: number;
  lastVideoAt?: number;
  supportsIceRestart?: boolean;
  supportsCursorSeparation?: boolean;
}
export class CaptureGstreamerRtpSessions {
  private readonly clients = new Set<RtpClient>();
  private readonly peers = new Set<NativeRtpPeer>();
  private closed = false;
  constructor(private readonly runtime: NativeRtpRuntime, private readonly format: RtpFormat,
    private readonly codecs: readonly NativeVideoCodec[],
    private readonly input: { encoders: CaptureNvencStreams } | {
      monitorHandle: string; getSecureCapture?: () => SecureCaptureConfig | undefined; cursorSeparationVerified?: boolean;
    }) {}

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
    if (next.type === 'restart-ice' && !client.supportsIceRestart) return;
    if (next.type === 'cursor-mode' && (!client.supportsCursorSeparation || !client.settings?.remoteControl)) return;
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
    const gpu: GpuRtpOptions | undefined = 'monitorHandle' in this.input
      ? { monitorHandle: this.input.monitorHandle, ...(secureCapture ? { secureCapture }
        : this.input.cursorSeparationVerified ? { cursorSeparationVerified: true } : {}) }
      : undefined;
    const peer = this.runtime.start(this.format, settings, event => {
      if (!this.clients.has(client)) return;
      if (event.type === 'offer') {
        clearTimeout(client.timer);
        const attributes = typeof event.sdp === 'string' ? event.sdp.split(/\r?\n/) : [];
        client.supportsIceRestart = attributes.includes('a=x-babagan-native-libwebrtc:1');
        client.supportsCursorSeparation = !!gpu?.cursorSeparationVerified && attributes.includes('a=x-babagan-remote-cursor:1');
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
    if (!gpu) this.subscribe(client, settings, videoBudget(settings), false);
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
      // An increase restarts the FFmpeg encoder on this path. Let the current
      // encoder settle during libwebrtc's ramp-up while still reacting to loss.
      if (client.supportsIceRestart && target > current && client.activeSince !== undefined
        && performance.now() - client.activeSince < libwebrtcBitrateIncreaseCooldownMs) {
        this.scheduleBitrate(client);
        return;
      }
      this.subscribe(client, client.settings, target, true);
    }, 500);
  }
  private subscribe(client: RtpClient, settings: NativeRtpStart, bitRate: number, replacing: boolean): void {
    if (!('encoders' in this.input)) return;
    const lane: EncoderLane = { bitrate: bitRate };
    if (replacing) {
      client.replacement = lane;
      lane.timeout = setTimeout(() => this.dropEncoder(client, lane), replacementTimeoutMs);
    } else {
      client.active = lane;
      client.activeSince = performance.now();
    }
    const onFailure = () => {
      if (client.replacement === lane) this.dropEncoder(client, lane);
      else if (client.active === lane) this.fail(client, 'The native NVENC input stopped.');
    };
    try {
      lane.subscription = this.input.encoders.subscribe(bitRate, settings.codec, {
        isOpen: () => this.clients.has(client) && (client.active === lane || client.replacement === lane),
        onFrame: frame => {
          const isHandoff = client.replacement === lane;
          if (isHandoff) {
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
            client.activeSince = performance.now();
            old?.subscription?.stop();
          }
          if (client.active === lane) {
            // The first keyframe of a new libwebrtc encoder may come from the
            // final picture sent by the old encoder. Preserve its source time.
            const repeatedPicture = frame.refreshEpoch !== undefined
              || (frame.captureUs === client.lastVideoCaptureUs && !(client.supportsIceRestart && isHandoff));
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
      if (boundedText(value.sdp, maxControlBytes) && /^v=0\r?\n/.test(value.sdp)) return { type: 'offer', sdp: value.sdp };
      break;
    case 'candidate':
      if (candidate(value.candidate)) return { type: 'candidate', candidate: value.candidate };
      break;
    case 'control':
      if (boundedText(value.message, 8192)) return { type: 'control', message: value.message };
      break;
    case 'keyframe':
      return { type: 'keyframe' };
    case 'estimated-bitrate':
      if (typeof value.bitsPerSecond === 'number' && Number.isSafeInteger(value.bitsPerSecond)
        && value.bitsPerSecond > 0 && value.bitsPerSecond <= 1_000_000_000) return value;
      break;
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
  return createProcessRtpRuntime(python, ['-I', '-B', script], env, 'GStreamer');
}

export function createNativeRtpRuntime(env: NodeJS.ProcessEnv = process.env): NativeRtpRuntime | undefined {
  const gstreamer = createGstreamerRtpRuntime(env);
  const executable = env.BABAGAN_LIBWEBRTC_RTP;
  if (!executable) return gstreamer;
  const libwebrtc = createProcessRtpRuntime(executable, [], env, 'libwebrtc');
  const gpuPython = env.BABAGAN_GSTREAMER_PYTHON;
  const gpuScript = env.BABAGAN_GSTREAMER_SCRIPT ?? fileURLToPath(new URL('../gstreamer/sender.py', import.meta.url));
  let nativeCodecs: readonly NativeVideoCodec[] = [];
  let gpuCodecs: readonly NativeVideoCodec[] = [];
  return {
    async probe(signal) {
      const [native, legacy] = await Promise.all([libwebrtc.probe(signal), gstreamer?.probe(signal)]);
      nativeCodecs = native.codecs;
      gpuCodecs = legacy?.gpuCodecs ?? [];
      return { codecs: Array.from(new Set([...nativeCodecs, ...(legacy?.codecs ?? [])])),
        gpuCodecs };
    },
    start(format, command, onEvent, gpu) {
      if (gpu && gpuPython && gstreamer && env.BABAGAN_LIBWEBRTC_GPU !== '0'
        && gpuCodecs.includes(command.codec) && nativeCodecs.includes(command.codec)) {
        return bridgeGpuRtp(gpuPython, gpuScript, env, format, command, onEvent, gpu, libwebrtc, gstreamer);
      }
      const runtime = !gpu && nativeCodecs.includes(command.codec) ? libwebrtc : gstreamer;
      if (!runtime) throw new Error('The requested native RTP codec is unavailable.');
      return runtime.start(format, command, onEvent, gpu);
    }
  };
}

interface ProcessRtpRuntime extends NativeRtpRuntime {
  start(format: RtpFormat, command: NativeRtpStart, onEvent: (event: Json) => void,
    gpu?: GpuRtpOptions, cursorSeparation?: true): NativeRtpPeer;
}

function bridgeGpuRtp(python: string, script: string, env: NodeJS.ProcessEnv,
  format: RtpFormat, options: NativeRtpStart, onEvent: (event: Json) => void, gpu: GpuRtpOptions,
  libwebrtc: ProcessRtpRuntime, fallback: NativeRtpRuntime): NativeRtpPeer {
  const settings = { ...options };
  const { promise: done, resolve: finished } = Promise.withResolvers<void>();
  let encoder: GpuEncodedSource | undefined;
  let transport: NativeRtpPeer | undefined;
  let boundary: GpuCursorBoundary | undefined;
  let closed = false, offered = false, switching = false, legacy = false, direct = false;
  let estimate: number | undefined;
  let appliedRate = settings.maxBitrate;
  let lastKeyframeRequest = -Infinity;
  let bridgeReceivedFrames = 0, bridgeSubmittedFrames = 0, bridgeDroppedFrames = 0;
  const arrivalSamples = env.BABAGAN_GPU_HANDOFF_DIAGNOSTICS === '1'
    ? [] as Array<{ interval: number; age: number; write: number }> : undefined;
  let lastArrival: number | undefined, arrivalIndex = 0;

  const arrivalStats = () => {
    if (!arrivalSamples?.length) return undefined;
    const p95 = (field: 'interval' | 'age' | 'write') => {
      const values = arrivalSamples.map(sample => sample[field]).sort((left, right) => left - right);
      return Math.round(values[Math.ceil(values.length * 0.95) - 1] * 1000) / 1000;
    };
    return { samples: arrivalSamples.length, intervalP95Ms: p95('interval'),
      arrivalAgeP95Ms: p95('age'), writeP95Ms: p95('write') };
  };

  const stop = () => {
    if (closed) return;
    closed = true;
    encoder?.stop();
    transport?.stop();
    void Promise.allSettled([encoder?.done, transport?.done]).then(() => finished());
  };
  const fail = (event: Json) => {
    if (closed || switching) return;
    if (offered || legacy) { stop(); onEvent(event); return; }
    // Before signaling an offer we can safely fall back within the same
    // capture grant. Release NVENC first so a replacement can open it.
    switching = true;
    encoder?.stop();
    transport?.stop();
    void Promise.allSettled([encoder?.done, transport?.done]).then(() => {
      if (closed) return;
      encoder = undefined;
      switching = false;
      legacy = true;
      try {
        transport = fallback.start(format, settings, next => {
          if (closed) return;
          if (next.type === 'error') fail(next);
          else onEvent(next);
        }, gpu);
        void transport.done.then(() => fail({ type: 'error', message: 'Native RTP fallback exited.' }));
      } catch { fail(event); }
    });
  };
  const sendRate = (explicit = false) => {
    const target = Math.min(settings.maxBitrate, estimate ?? settings.maxBitrate);
    if (target === appliedRate || (!explicit && Math.abs(target - appliedRate) < Math.max(100_000, appliedRate * 0.1))) return;
    appliedRate = target;
    encoder?.control({ type: 'bitrate', maxBitrate: target });
  };
  const requestKeyframe = () => {
    const now = performance.now();
    if (now - lastKeyframeRequest < 250) return;
    lastKeyframeRequest = now;
    encoder?.control({ type: 'keyframe' });
  };
  const onTransport = (event: Json) => {
    if (closed || switching) return;
    if (event.type === 'error') { fail(event); return; }
    if (event.type === 'offer') offered = true;
    if (event.type === 'state') {
      const nextDirect = event.direct === true && event.connectionState === 'connected'
        && (event.iceConnectionState === 'connected' || event.iceConnectionState === 'completed');
      if (direct && !nextDirect) {
        boundary = undefined;
        encoder?.control({ type: 'restore-cursor' });
      }
      direct = nextDirect;
    }
    if (event.type === 'keyframe') { requestKeyframe(); return; }
    if (event.type === 'estimated-bitrate' && typeof event.bitsPerSecond === 'number') {
      estimate = Math.max(100_000, Math.floor(event.bitsPerSecond / 100_000) * 100_000);
      sendRate();
      return;
    }
    onEvent(event);
  };
  encoder = startGpuEncodedSource(python, script, env,
    { ...settings, width: format.width, height: format.height, frameRate: format.frameRate, gpu }, maxEncodedFrameBytes, {
      control(event) {
        if (closed || switching) return;
        if (event.type === 'ready' && !transport && typeof event.cursorSeparation === 'boolean') {
          try {
            const cursor = event.cursorSeparation && gpu.cursorSeparationVerified && settings.remoteControl
              && settings.iceTransportPolicy === 'all';
            transport = libwebrtc.start(format, settings, onTransport, undefined, cursor ? true : undefined);
            void transport.done.then(() => fail({ type: 'error', message: 'Native libwebrtc RTP sender exited.' }));
          } catch { fail({ type: 'error', message: 'Native libwebrtc RTP sender could not start.' }); }
          return;
        }
        if (event.type === 'cursor-boundary') {
          if (direct) boundary = readGpuCursorBoundary(event);
          return;
        }
        if (event.type === 'cursor-unavailable' && boundary?.epoch === event.epoch) boundary = undefined;
        if (event.type === 'error') { fail(event); return; }
        if (event.type === 'gpu-stats') {
          onEvent({ ...event, bridgeReceivedFrames, bridgeSubmittedFrames, bridgeDroppedFrames,
            bridgeArrival: arrivalStats() });
        }
        if (event.type === 'cursor-shape' || event.type === 'cursor-unavailable') onEvent(event);
      },
      frame(frame) {
        if (closed || switching || !transport) return;
        bridgeReceivedFrames++;
        const arrival = arrivalSamples ? performance.now() : undefined;
        const marker = boundary && boundary.captureUs <= frame.captureUs ? boundary : undefined;
        if (transport.video(frame, marker)) {
          bridgeSubmittedFrames++;
          if (marker) boundary = undefined;
        } else {
          bridgeDroppedFrames++;
          requestKeyframe();
        }
        if (arrivalSamples && arrival !== undefined) {
          if (lastArrival !== undefined) {
            arrivalSamples[arrivalIndex++ % 240] = { interval: arrival - lastArrival,
              age: performance.timeOrigin + arrival - frame.captureUs / 1000, write: performance.now() - arrival };
          }
          lastArrival = arrival;
        }
      },
      failed: () => fail({ type: 'error', message: 'D3D11 NVENC capture for libwebrtc stopped.' })
    });

  return {
    done, stop,
    control(command) {
      if (closed) return;
      if (command.type === 'bitrate') settings.maxBitrate = command.maxBitrate;
      if (switching) return;
      if (legacy) { transport?.control(command); return; }
      if (command.type === 'cursor-mode') {
        if (direct || command.showCursor) {
          boundary = undefined;
          encoder?.control(command);
        }
        return;
      }
      if (command.type === 'bitrate') sendRate(true);
      transport?.control(command);
    },
    video() {},
    audio: (data, timestampUs) => { if (!closed && !switching) transport?.audio(data, timestampUs); }
  };
}

function createProcessRtpRuntime(executable: string, args: string[], env: NodeJS.ProcessEnv,
  engine: string): ProcessRtpRuntime {
  const unavailable = { codecs: [], gpuCodecs: [] };
  const timestampAdvanceUs = engine === 'libwebrtc' ? minNativeVideoRtpTickUs : 1;
  return {
    probe: signal => new Promise(resolve => {
      if (signal.aborted) { resolve(unavailable); return; }
      execFile(executable, [...args, '--probe'], { env, windowsHide: true, timeout: 12_000, killSignal: 'SIGKILL',
        maxBuffer: 16 * 1024, signal }, (error, stdout) => {
        if (error) { resolve(unavailable); return; }
        try {
          const value: unknown = JSON.parse(stdout);
          const supported = (field: string) => {
            const codecs = record(value) && Array.isArray(value[field]) ? value[field] : [];
            return NATIVE_VIDEO_CODECS.filter(codec => codecs.includes(codec));
          };
          resolve({ codecs: supported('codecs'), gpuCodecs: supported('gpuCodecs') });
        } catch { resolve(unavailable); }
      });
    }),
    start(format, options, onEvent, gpu, cursorSeparation) {
      if (engine === 'libwebrtc' ? Boolean(gpu) : (format.format === 'D3D11') !== Boolean(gpu)) {
        throw new Error('Native RTP video source does not match the capture lease');
      }
      const process = spawn(executable, args, { env, windowsHide: true });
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
        if (!stopped) onEvent({ type: 'error', message: `The native ${engine} RTP sender stopped.` });
        stop();
      };
      const done = new Promise<void>(resolve => process.once('close', () => {
        if (!stopped) onEvent({ type: 'error', message: `The native ${engine} RTP sender exited.` });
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
        ...(gpu ? { gpu } : {}), ...(cursorSeparation ? { cursorSeparation } : {}) })));
      return {
        done, stop,
        control(next) {
          if (stdin.writableLength > maxEncodedFrameBytes + maxQueuedControlBytes - maxControlBytes) { fail(); return; }
          write('J', Buffer.from(JSON.stringify(next)));
        },
        video(frame, boundary) {
          if (gpu || stopped || (waitingKeyframe && !frame.keyframe)) return false;
          if (frame.data.length > maxEncodedFrameBytes || stdin.writableLength > maxQueuedControlBytes) {
            waitingKeyframe = true;
            return false;
          }
          waitingKeyframe = false;
          lastVideoTimestamp = Math.max(lastVideoTimestamp + timestampAdvanceUs, frame.captureUs);
          if (boundary) {
            write('J', Buffer.from(JSON.stringify({ type: 'cursor-boundary', ...boundary, captureUs: lastVideoTimestamp })));
          }
          write(frame.keyframe ? 'K' : 'V', frame.data, lastVideoTimestamp);
          return true;
        },
        audio(data, timestampUs) {
          if (stdin.writableLength <= maxEncodedFrameBytes + maxQueuedControlBytes - maxAudioBytes) write('A', data, timestampUs);
        }
      };
    }
  };
}
