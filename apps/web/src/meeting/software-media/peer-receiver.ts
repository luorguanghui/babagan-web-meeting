import { CONTROL_LABEL, MEDIA_LABEL, MEDIA_DEADLINE_MS, MAX_QUEUED_VIDEO_FRAMES, NATIVE_KEYFRAME_RECOVERY_PROTOCOL,
  FrameAssembler, type EncodedFrame } from './protocol.js';
import { parseControl, type ControlMessage } from './control.js';
import { emptyStats, type ProjectStats } from './encoder.js';
import { NATIVE_DELIVERY_FALLBACK } from '../motion-delivery.js';
import { PCM_PLAYBACK_WINDOW_MS, PlaybackClock } from './playback-clock.js';
import { changeScreenTrack } from '../screen-stream.js';
import { ProjectAudioPlayback } from './audio.js';
import { StatsSampler } from './stats-sampler.js';
import { decoderCodecName, nvencProtocols, protocolCodec, type ProjectVideoCodecName } from './video-codecs.js';
import { NativeLinkPressure } from './native-link-pressure.js';
import { FrameCadence, markNativePlaybackStream } from './frame-cadence.js';
const nativeStatsFreshMs = 2500;
const decodeQueueThreshold = 6;
const stalledDecodeQueueMs = 500;
const maxNativeVideoPlayoutMs = 150;
const maxDisplayFrames = 12;
interface DisplayFrame {
  frame: VideoFrame;
  decodedAt: number;
}
export class ProjectPeerReceiver {
  private control?: RTCDataChannel;
  private media?: RTCDataChannel;
  private assembler?: FrameAssembler;
  private configReady = false;
  private keyframeRecovery = false;
  private readonly linkPressure = new NativeLinkPressure();
  private reportedRandomLoss = false;
  private repairRequests = 0;
  private retiredCompletedAfterRepair = 0;
  private observedVideoLoss = 0;
  private nextFeedbackAt = Infinity;
  private firstKeyDue = Infinity;
  private nativeEncoderReport?: { at: number; decoded: number; quiet: boolean; awaitingOutput: boolean };
  private generation = -1;
  private decoder?: VideoDecoder;
  private config?: VideoDecoderConfig;
  private closed = false;
  private waitingKey = true;
  private decodeErrors = 0;
  private decodeTimer?: ReturnType<typeof setTimeout>;
  private decodeSaturatedAt?: number;
  private rebuiltStalledDecoder = false;
  private fallbackTimer?: ReturnType<typeof setTimeout>;
  private expectedId?: number;
  private discardedFrom?: number;
  private readonly pending = new Map<number, { frame: EncodedFrame; arrived: number }>();
  private readonly display: DisplayFrame[] = [];
  private displayTimer?: ReturnType<typeof setTimeout>;
  private readonly clock = new PlaybackClock();
  private syncAudio = false;
  private canvas?: HTMLCanvasElement;
  private stream?: MediaStream;
  private readonly channelStart = performance.now();
  private lastRequest = -Infinity;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly stats = emptyStats();
  private audio?: ProjectAudioPlayback;
  private audioInitialization?: Promise<void>;
  private readonly sampler = new StatsSampler();
  private readonly cadence = { receiveStart: new FrameCadence(), received: new FrameCadence(),
    decoded: new FrameCadence(), drawn: new FrameCadence() };
  constructor(private readonly deps: { pc: RTCPeerConnection; onStream: (stream: MediaStream) => void;
    onError: (message: string) => void; isRemoteControlEngaged?: () => boolean }) {
    deps.pc.ondatachannel = event => this.acceptChannel(event.channel);
    this.timer = setInterval(() => this.tick(), 10);
  }
  acceptChannel(channel: RTCDataChannel): void {
    if (this.closed) { channel.close(); return; }
    if (channel.label === CONTROL_LABEL && !this.control) {
      this.control = channel;
      const native = protocolCodec(channel.protocol);
      if (native) this.stats.implementation = nvencProtocols[native];
      channel.onmessage = event => { void this.controlMessage(String(event.data)).catch(error => this.fail(String(error))); };
      let helloStarted = false;
      const hello = async () => {
        if (helloStarted || this.closed) return;
        helloStarted = true;
        const codecs: ProjectVideoCodecName[] = [];
        if (typeof VideoDecoder !== 'undefined') {
          if (native) {
            // The subprotocol chooses one format. Only the config message contains the encoder's actual
            // profile, level and dimensions. Validate that config before sending ready.
            codecs.push(native);
          } else {
            const probes: [ProjectVideoCodecName, string][] = [['h264', 'avc1.42c02a'], ['vp8', 'vp8']];
            const supported = await Promise.all(probes.map(async ([name, codec]) => {
              try { return (await VideoDecoder.isConfigSupported({ codec })).supported ? name : undefined; }
              catch { return undefined; }
            }));
            for (const name of supported) if (name) codecs.push(name);
          }
        }
        if (!this.closed && channel.readyState === 'open') {
          // Let a feedback-aware publisher probe this path at startup. Older publishers ignore feedback.
          if (native && codecs.length) channel.send(JSON.stringify({ type: 'feedback', generation: 0, decodedFrames: 0, receivedBytes: 0 }));
          channel.send(JSON.stringify({ type: 'hello', version: 1, codecs, audio: typeof AudioDecoder !== 'undefined' }));
        }
      };
      channel.onopen = () => { void hello().catch(error => this.fail(String(error))); };
      if (channel.readyState === 'open') void hello().catch(error => this.fail(String(error)));
    } else if (channel.label === MEDIA_LABEL && !this.media) {
      this.media = channel; channel.binaryType = 'arraybuffer';
      channel.onmessage = event => {
        if (this.closed || !(event.data instanceof ArrayBuffer) || !this.assembler) return;
        this.stats.receivedBytes += event.data.byteLength;
        try {
          const now = performance.now();
          const frame = this.assembler.push(event.data, now);
          if (frame?.kind === 'video') {
            if (this.stats.implementation) this.cadence.received.note(now);
            this.video(frame);
          } else if (frame?.kind === 'audio') this.audio?.packet(frame.data, frame.timestampUs, frame.id);
        } catch { this.requestKey(); }
      };
      this.acknowledgeConfig();
    } else channel.close();
  }
  private fail(message: string): void {
    if (this.closed || this.fallbackTimer !== undefined) return;
    if (this.stats.implementation && this.control?.readyState === 'open') {
      // The publisher owns codec fallback. Give its reliable error message time to reach it before viewer teardown.
      this.fallbackTimer = setTimeout(() => { if (!this.closed) this.deps.onError(message); }, 5000);
      try { this.control.send(JSON.stringify({ type: 'error', message: message.slice(0, 512) || 'Native video decode failed' })); return; }
      catch { clearTimeout(this.fallbackTimer); }
    }
    this.deps.onError(message);
  }
  private async controlMessage(raw: string): Promise<void> {
    if (this.closed || this.fallbackTimer !== undefined) return;
    const message = parseControl(raw);
    if (message.type === 'error') throw new Error(message.message);
    if (message.type === 'stats' && message.generation === this.generation) {
      if (this.stats.implementation) {
        const previous = this.nativeEncoderReport;
        const quiet = message.encodedFrames === this.stats.encodedFrames;
        const decoded = this.stats.decodedFrames;
        this.nativeEncoderReport = { at: performance.now(), decoded, quiet: !!previous && quiet,
          awaitingOutput: !!previous && (!quiet || previous.awaitingOutput) && decoded === previous.decoded };
      }
      Object.assign(this.stats, { rawFrames: message.rawFrames, encodedFrames: message.encodedFrames, encodedBytes: message.encodedBytes,
        queueDrops: message.queueDrops, expiredDrops: message.expiredDrops, encodeMs: message.encodeMs, filter: message.filter });
    }
    if (message.type !== 'config') return;
    const name = decoderCodecName(message.codec)!;
    const native = protocolCodec(this.control?.protocol ?? '');
    if (native ? name !== native : name !== 'vp8' && name !== 'h264') throw new Error('Video codec differs from negotiated channel');
    this.generation = message.generation;
    this.nativeEncoderReport = undefined;
    this.nextFeedbackAt = Infinity;
    this.firstKeyDue = Infinity;
    this.clearVideo(); this.clock.reset(Boolean(native && message.audio));
    this.syncAudio = message.audio;
    this.retiredCompletedAfterRepair += this.assembler?.completedAfterRepair ?? 0;
    this.assembler?.clear(); this.assembler = undefined;
    this.configReady = false;
    this.keyframeRecovery = false;
    this.reportedRandomLoss = false;
    this.linkPressure.reset();
    this.observedVideoLoss = 0;
    const config = { codec: message.codec, codedWidth: message.width, codedHeight: message.height, optimizeForLatency: true };
    const support = await VideoDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
    if (this.closed || this.generation !== message.generation) return;
    if (!support.supported) throw new Error('Project codec decoding unsupported; select compatibility/SFU');
    this.config = config; this.makeDecoder();
    if (message.audio) {
      if (!this.audio) { this.audio = new ProjectAudioPlayback(this.clock, this.deps.onError); this.audioInitialization = this.audio.initialize(); }
      await this.audioInitialization;
      if (this.closed || this.generation !== message.generation) return;
      if (this.stream && this.audio.track && !this.stream.getAudioTracks().includes(this.audio.track)) {
        changeScreenTrack(this.stream, 'addTrack', this.audio.track); this.deps.onStream(this.stream);
      }
    }
    this.audio?.clear();
    this.stats.codec = name; this.stats.width = message.width; this.stats.height = message.height;
    this.configReady = true;
    this.acknowledgeConfig();
  }
  private acknowledgeConfig(): void {
    const native = this.stats.implementation;
    // A native sender waits for ready and an open media channel. Identify the media protocol before acknowledging.
    if (!this.configReady || this.control?.readyState !== 'open' || (native && !this.media)) return;
    this.configReady = false;
    this.keyframeRecovery = Boolean(native && this.media?.protocol === NATIVE_KEYFRAME_RECOVERY_PROTOCOL);
    this.assembler = new FrameAssembler(this.generation, this.keyframeRecovery, native ? {
      onBurst: burst => this.linkPressure.record(burst), onVideoStart: at => this.cadence.receiveStart.note(at)
    } : undefined);
    const ready: ControlMessage = { type: 'ready', generation: this.generation,
      ...(this.keyframeRecovery ? { keyframeRecovery: true } : {}) };
    this.control.send(JSON.stringify(ready));
    if (native) {
      this.nextFeedbackAt = performance.now(); this.firstKeyDue = this.nextFeedbackAt + 500;
    }
  }
  private makeDecoder(): void {
    this.decodeSaturatedAt = undefined;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    const generation = this.generation;
    const decoder = new VideoDecoder({ output: frame => {
      if (this.closed || this.fallbackTimer !== undefined || generation !== this.generation || this.decoder !== decoder) { frame.close(); return; }
      if (frame.displayWidth > 3840 || frame.displayHeight > 2160) { frame.close(); this.requestKey(); return; }
      const now = performance.now();
      this.stats.firstDecodeAfterChannelMs ??= Math.round(now - this.channelStart);
      this.stats.decodedFrames++;
      if (this.stats.implementation) this.cadence.decoded.note(now);
      this.decodeErrors = 0;
      this.decodeSaturatedAt = undefined;
      this.rebuiltStalledDecoder = false;
      clearTimeout(this.decodeTimer); this.decodeTimer = undefined;
      if (!this.syncAudio) { this.present(frame); return; }
      this.clock.anchor(frame.timestamp, now);
      if (this.display.length >= maxDisplayFrames) {
        this.display.shift()!.frame.close();
        this.stats.droppedFrames++;
      }
      this.display.push({ frame, decodedAt: now });
      this.scheduleDisplay();
    }, error: () => { if (!this.closed && this.decoder === decoder && generation === this.generation) this.decodeFailed(); } });
    this.decoder = decoder; decoder.configure(this.config!);
    decoder.ondequeue = () => {
      if (this.closed || this.decoder !== decoder) return;
      this.decodeSaturatedAt = undefined;
      this.drainVideo();
    };
  }
  private video(frame: EncodedFrame): void {
    if (!this.decoder || !this.config || this.fallbackTimer !== undefined) return;
    if (this.expectedId !== undefined && frame.id < this.expectedId) return;
    const now = performance.now();
    this.observeDecodeSaturation(now);
    if (frame.keyframe) {
      this.firstKeyDue = Infinity;
      // A valid IDR starts its own reference chain. Keep the configured
      // hardware decoder when only transport dependencies were lost.
      const stalled = !this.rebuiltStalledDecoder && this.decodeSaturatedAt !== undefined
        && now - this.decodeSaturatedAt > stalledDecodeQueueMs;
      const needsDecoder = this.decoder.state === 'closed'
        || stalled || (this.waitingKey && (!this.stats.implementation || this.decodeErrors > 0));
      if (needsDecoder) {
        // Only actual decoder output clears the existing no-output deadline.
        if (stalled) this.rebuiltStalledDecoder = true;
        try { this.makeDecoder(); } catch { this.decodeFailed(); return; }
      }
      this.assembler?.discardVideoBefore(frame.id);
      for (const id of this.pending.keys()) if (id < frame.id) this.pending.delete(id);
      if (this.discardedFrom !== undefined && frame.id >= this.discardedFrom) this.discardedFrom = undefined;
      this.waitingKey = false; this.expectedId = frame.id;
    }
    if (this.discardedFrom !== undefined && frame.id >= this.discardedFrom) return;
    const expected = frame.id === this.expectedId;
    const nativeDecoderBusy = this.keyframeRecovery && this.decoder.decodeQueueSize > decodeQueueThreshold;
    if (this.pending.size >= MAX_QUEUED_VIDEO_FRAMES && (!expected || nativeDecoderBusy)) {
      if (!expected && !this.hasLiveExpectedFrame(now)) { this.requestKey(); return; }
      const farthest = Math.max(frame.id, ...this.pending.keys());
      this.discardPendingFrom(farthest);
      if (frame.id === farthest) return;
    }
    this.pending.set(frame.id, { frame, arrived: now });
    this.drainVideo();
  }
  private drainVideo(): void {
    if (!this.decoder || this.waitingKey || this.fallbackTimer !== undefined) return;
    while (this.decoder.decodeQueueSize <= decodeQueueThreshold && this.expectedId !== undefined && this.pending.has(this.expectedId)) {
      const { frame: current, arrived } = this.pending.get(this.expectedId)!;
      if (this.keyframeRecovery && performance.now() - arrived > MEDIA_DEADLINE_MS) { this.requestKey(); return; }
      this.pending.delete(this.expectedId); this.expectedId++;
      if (this.stats.implementation) this.decodeTimer ??= setTimeout(() => this.fail('Native video decoder produced no output'), 4000);
      try { this.decoder.decode(new EncodedVideoChunk({ type: current.keyframe ? 'key' : 'delta', timestamp: current.timestampUs, data: current.data })); }
      catch { this.decodeFailed(); break; }
    }
    this.observeDecodeSaturation(performance.now());
    if (this.keyframeRecovery && !this.waitingKey && this.expectedId !== undefined
      && (this.expectedId === this.discardedFrom || this.assembler?.wasVideoDropped(this.expectedId))) {
      this.requestKey();
    }
  }
  private observeDecodeSaturation(now: number): void {
    if (this.stats.implementation && (this.decoder?.decodeQueueSize ?? 0) > decodeQueueThreshold) {
      this.decodeSaturatedAt ??= now;
    } else {
      this.decodeSaturatedAt = undefined;
    }
  }
  private hasLiveExpectedFrame(now: number): boolean {
    if (!this.keyframeRecovery || this.waitingKey || this.expectedId === undefined) return false;
    const expected = this.pending.get(this.expectedId);
    return expected ? now - expected.arrived <= MEDIA_DEADLINE_MS : this.assembler?.hasVideoAssembly(this.expectedId) === true;
  }

  private discardPendingFrom(id: number): void {
    this.discardedFrom = Math.min(id, this.discardedFrom ?? id);
    for (const pendingId of this.pending.keys()) if (pendingId >= this.discardedFrom) this.pending.delete(pendingId);
    this.sendKeyRequest();
  }

  private decodeFailed(): void {
    if (this.stats.implementation && ++this.decodeErrors >= 2) { this.fail('Native video decoder rejected successive keyframes'); return; }
    this.requestKey();
  }
  private tick(): void {
    this.clock.setInteractive(this.deps.isRemoteControlEngaged?.() === true);
    if (this.closed) return;
    const now = performance.now();
    if (now >= this.firstKeyDue) {
      this.firstKeyDue = now + 500;
      // Losing the whole first IDR leaves no incomplete frame for the assembler to expire.
      if (this.waitingKey && !this.assembler?.pendingFrames && !this.pending.size) this.requestKey();
    }
    if (this.assembler) {
      this.assembler.expire(now);
      if (this.assembler.lostVideoFrames !== this.observedVideoLoss) {
        this.observedVideoLoss = this.assembler.lostVideoFrames;
        const expected = this.expectedId;
        if (this.assembler.highestLostVideoId >= (expected ?? 0)) {
          // Request recovery early while still decoding the intact prefix of this GOP.
          if (this.hasLiveExpectedFrame(now)) this.sendKeyRequest();
          else this.requestKey();
        }
      }
    }
    if (this.control?.readyState === 'open') {
      if (now >= this.nextFeedbackAt) {
        this.nextFeedbackAt = now + 500;
        const pressure = this.keyframeRecovery ? this.linkPressure.current(now).kind : undefined;
        this.reportedRandomLoss = pressure === 'random-loss';
        const feedback: ControlMessage = { type: 'feedback', generation: this.generation,
          decodedFrames: this.stats.decodedFrames, receivedBytes: this.stats.receivedBytes, pressure };
        this.control.send(JSON.stringify(feedback));
      }
      if (this.reportedRandomLoss && this.fallbackTimer === undefined) {
        const repair = this.assembler?.takeKeyframeRepair(now);
        if (repair) {
          const request: ControlMessage = { type: 'keyframe-repair', generation: this.generation, ...repair };
          this.control.send(JSON.stringify(request));
          this.repairRequests++;
        }
      }
    }
    let firstExpired = Infinity;
    for (const [id, { arrived }] of this.pending) {
      if (now - arrived > MEDIA_DEADLINE_MS) firstExpired = Math.min(firstExpired, id);
    }
    if (firstExpired !== Infinity) {
      if (this.hasLiveExpectedFrame(now)) this.discardPendingFrom(firstExpired);
      else this.requestKey();
    } else if (this.discardedFrom !== undefined && !this.pending.size && !this.hasLiveExpectedFrame(now)) {
      this.requestKey();
    }
    this.presentDue(now);
  }
  private displayDueAt({ frame, decodedAt }: DisplayFrame): number {
    if (!this.stats.implementation) return this.clock.dueAt(frame.timestamp);
    // Beyond the worklet horizon the PCM phase is only a far-future projection.
    // Fall back to observed arrivals and keep the display queue within its lifetime.
    const due = this.clock.dueAt(frame.timestamp, decodedAt + PCM_PLAYBACK_WINDOW_MS);
    // An active PCM anchor is the actual playback deadline, even in control.
    return Math.min(due, decodedAt + (this.syncAudio ? PCM_PLAYBACK_WINDOW_MS : maxNativeVideoPlayoutMs));
  }
  private scheduleDisplay(): void {
    if (this.displayTimer !== undefined || !this.display.length) return;
    const delay = this.displayDueAt(this.display[0]) - performance.now();
    this.displayTimer = setTimeout(() => {
      this.displayTimer = undefined;
      this.presentDue(performance.now());
    }, Math.max(0, Math.ceil(delay)));
  }
  private presentDue(now: number): void {
    this.clock.expireAudioAnchor(now);
    while (this.display.length) {
      // Reevaluate queued frames after fresh audio or video evidence adjusts the common clock.
      const due = this.displayDueAt(this.display[0]);
      if (due > now) break;
      const { frame } = this.display.shift()!;
      // When video really arrives far behind audio, discard superseded pictures but keep the latest due update visible.
      if (now - due > 200 && this.display.length && this.displayDueAt(this.display[0]) <= now) {
        frame.close(); this.stats.droppedFrames++; continue;
      }
      this.present(frame);
    }
    this.scheduleDisplay();
  }
  private present(frame: VideoFrame): void {
    try {
      this.canvas ??= document.createElement('canvas');
      if (this.canvas.width !== frame.displayWidth) this.canvas.width = frame.displayWidth;
      if (this.canvas.height !== frame.displayHeight) this.canvas.height = frame.displayHeight;
      this.canvas.getContext('2d')?.drawImage(frame, 0, 0);
      if (!this.stream) {
        this.stream = this.canvas.captureStream(0);
        if (this.stats.implementation) markNativePlaybackStream(this.stream);
        if (this.syncAudio && this.audio?.track) this.stream.addTrack(this.audio.track);
        this.deps.onStream(this.stream);
      }
      (this.stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack).requestFrame();
      this.stats.renderedFrames++;
      if (this.stats.implementation) this.cadence.drawn.note();
    } finally { frame.close(); }
  }
  private requestKey(): void {
    this.pending.clear(); this.waitingKey = true; this.discardedFrom = undefined;
    this.sendKeyRequest();
  }
  private sendKeyRequest(): void {
    if (performance.now() - this.lastRequest < 500 || this.control?.readyState !== 'open') return;
    this.lastRequest = performance.now();
    this.stats.keyframeRequests = (this.stats.keyframeRequests ?? 0) + 1;
    const message: ControlMessage = { type: 'keyframe', generation: this.generation };
    this.control.send(JSON.stringify(message));
  }
  private clearVideo(): void {
    clearTimeout(this.displayTimer); this.displayTimer = undefined;
    for (const { frame } of this.display.splice(0)) frame.close();
    clearTimeout(this.decodeTimer); this.decodeTimer = undefined; this.decodeErrors = 0;
    this.decodeSaturatedAt = undefined; this.rebuiltStalledDecoder = false;
    this.pending.clear(); this.waitingKey = true; this.expectedId = undefined; this.discardedFrom = undefined;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = undefined;
  }
  isNativeVideoIdle(): boolean {
    const report = this.nativeEncoderReport;
    // DXGI emits no duplicate pictures on a still desktop. A recurring
    // encoder report can distinguish that from a dead media/control path.
    return !!report?.quiet && (!report.awaitingOutput || this.stats.decodedFrames > report.decoded)
      && performance.now() - report.at < nativeStatsFreshMs && this.control?.readyState === 'open'
      && this.media?.readyState === 'open' && this.decoder?.state === 'configured' && !this.waitingKey
      && this.stats.decodedFrames > 0 && this.decodeTimer === undefined && this.fallbackTimer === undefined
      && !this.pending.size && !this.assembler?.pendingFrames && !this.display.length;
  }
  requestVideoTrack(): void {
    if (!this.closed && this.control?.readyState === 'open') {
      this.control.send(JSON.stringify({ type: 'error', message: NATIVE_DELIVERY_FALLBACK }));
    }
  }
  getStats(): ProjectStats {
    const now = performance.now();
    const pressure = this.keyframeRecovery ? this.linkPressure.current(now) : undefined;
    return this.sampler.sample({ ...this.stats, audioBlocked: this.audio?.blocked,
      receiveGeneration: this.generation >= 0 ? this.generation : undefined,
      nativeCadence: this.stats.implementation ? { receiveStart: this.cadence.receiveStart.snapshot(now), received: this.cadence.received.snapshot(now),
        decoded: this.cadence.decoded.snapshot(now), drawn: this.cadence.drawn.snapshot(now) } : undefined,
      keyframeRepair: pressure ? { requested: this.repairRequests,
        completedAfterRequest: this.retiredCompletedAfterRepair + (this.assembler?.completedAfterRepair ?? 0),
        pressure: pressure.kind, correlation: pressure.correlation } : undefined });
  }
  resumeAudio(): Promise<void> { return this.audio?.resume() ?? Promise.resolve(); }
  async close(): Promise<void> {
    this.closed = true; clearInterval(this.timer); clearTimeout(this.fallbackTimer); this.clearVideo(); this.assembler?.clear();
    this.control?.close(); this.media?.close(); this.stream?.getTracks().forEach(track => track.stop());
    await this.audio?.close();
  }
}
