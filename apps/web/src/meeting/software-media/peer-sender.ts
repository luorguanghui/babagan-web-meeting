import { CONTROL_LABEL, MEDIA_LABEL, MEDIA_DEADLINE_MS, MAX_QUEUED_VIDEO_FRAMES,
  NATIVE_KEYFRAME_DEADLINE_MS, NATIVE_KEYFRAME_RECOVERY_PROTOCOL, framedMediaBytes, softwareBudget } from './protocol.js';
import { parseControl } from './control.js';
import { ChannelSender, fitsMediaDeadline } from './channel-sender.js';
import { ProjectCaptureEncoder, type VideoPacket, type ProjectStats } from './encoder.js';
import { NativeNvencEncoder } from './native-nvenc.js';
import { ProjectAudioCapture } from './audio.js';
import { StatsSampler } from './stats-sampler.js';
import type { NativeVideoCodec } from '@meeting/contracts';
import { nvencProtocols } from './video-codecs.js';
import { NativeDeliveryRate } from './native-delivery-rate.js';
import { FrameCadence } from './frame-cadence.js';
export class ProjectPeerSender {
  private readonly control: RTCDataChannel;
  private readonly media: RTCDataChannel;
  private readonly encoder: Pick<ProjectCaptureEncoder, 'stats' | 'start' | 'close' | 'requestKeyframe' | 'setBitrate'>
    & Partial<Pick<NativeNvencEncoder, 'effectiveBitrate' | 'getCadence'>>;
  private readyTimeout?: ReturnType<typeof setTimeout>;
  private pacer?: ChannelSender;
  private generation = 1;
  private revision = -1;
  private started = false;
  private closed = false;
  private ready = false;
  private decoderReady = false;
  private keyframeRecovery = false;
  private waitingKey = true;
  private readonly startupFrames: Array<{ packet: VideoPacket; id: number }> = [];
  private frameId = 0;
  private latestSubmittedKey = -1;
  private currentStaticKey?: { id: number; packet: VideoPacket };
  private sentFrames = 0;
  private readonly deliveryRate?: NativeDeliveryRate;
  private receiverSupportsFeedback = false;
  private lastKeyRequest = -Infinity;
  private keyframeRequests = 0;
  private repairSuppressed = 0;
  private retiredResentFragments = 0;
  private timer?: ReturnType<typeof setInterval>;
  private audio?: ProjectAudioCapture;
  private audioId = 0;
  private closing?: Promise<void>;
  private readonly sampler = new StatsSampler();
  private readonly submittedCadence = new FrameCadence();
  constructor(private readonly deps: { nativeNvenc?: boolean; nativeCodec?: NativeVideoCodec; pc: RTCPeerConnection; stream: MediaStream; options: { codec: string; frameRate: number; maxBitrate: number }; onError: (message: string) => void }) {
    const nativeCodec = deps.nativeCodec ?? 'h264';
    const wasmCodec = deps.options.codec === 'vp8' ? 'vp8' : 'h264';
    if (!deps.nativeNvenc && !['auto', 'h264', 'vp8'].includes(deps.options.codec)) throw new Error('Project encoding supports H264 and VP8 only');
    const codec = deps.nativeNvenc ? nativeCodec : wasmCodec;
    this.control = deps.pc.createDataChannel(CONTROL_LABEL, { ordered: true, ...(deps.nativeNvenc ? { protocol: nvencProtocols[nativeCodec] } : {}) });
    this.media = deps.pc.createDataChannel(MEDIA_LABEL, { ordered: false,
      ...(deps.nativeNvenc ? { maxPacketLifeTime: MEDIA_DEADLINE_MS, protocol: NATIVE_KEYFRAME_RECOVERY_PROTOCOL } : { maxRetransmits: 0 }) });
    const budget = softwareBudget(deps.options.maxBitrate, 1);
    if (deps.nativeNvenc) this.deliveryRate = new NativeDeliveryRate(budget);
    this.encoder = deps.nativeNvenc
      ? new NativeNvencEncoder({ bitrate: budget.videoBps, codec: nativeCodec,
        canUpgradeAtKeyframe: bytes => this.ready && this.pacer?.canUpgradeAtKeyframe(bytes, 1000 / deps.options.frameRate) === true
      }, packet => this.packet(packet), deps.onError)
      : new ProjectCaptureEncoder({ codec: wasmCodec, frameRate: deps.options.frameRate, bitrate: budget.videoBps,
        threads: Math.min(4, Math.max(1, Math.floor((navigator.hardwareConcurrency || 4) / 2))) }, packet => this.packet(packet), deps.onError);
    if (deps.nativeNvenc) {
      const disconnected = () => { if (!this.closed) deps.onError('Native video data channel closed'); };
      this.control.onclose = disconnected; this.media.onclose = disconnected;
      this.control.onopen = () => this.awaitViewerReady();
      if (this.control.readyState === 'open') this.awaitViewerReady();
    }
    Object.assign(this.encoder.stats, budget);
    this.media.onopen = () => this.startDelivery();
    this.control.onmessage = event => {
      try {
        const message = parseControl(String(event.data));
        if (message.type === 'hello') {
          if (!message.codecs.includes(codec)) throw new Error('Viewer cannot decode project codec; refresh or choose compatibility/SFU');
          if (deps.stream.getAudioTracks().length && !message.audio) throw new Error('Viewer cannot decode shared sound; choose compatibility/SFU');
          if (!this.started) { this.started = true; void this.begin().catch(error => { if (!this.closed) deps.onError(String(error)); }); }
        } else if (message.type === 'ready' && message.generation === this.generation && !this.decoderReady) {
          this.keyframeRecovery = Boolean(deps.nativeNvenc && message.keyframeRecovery);
          if (this.keyframeRecovery) this.pacer?.enableKeyframeRecovery(this.deps.stream.getAudioTracks().length > 0);
          this.decoderReady = true; this.startDelivery();
        } else if (message.type === 'feedback' && message.generation === 0 && !this.started) {
          this.receiverSupportsFeedback = true;
        } else if (message.type === 'feedback' && message.generation === this.generation && this.ready && this.deliveryRate) {
          this.receiverSupportsFeedback = true;
          this.deliveryRate.observe({ at: performance.now(), encodedFrames: this.encoder.stats.encodedFrames, decodedFrames: message.decodedFrames,
            sentBytes: this.pacer?.sentBytes ?? 0, receivedBytes: message.receivedBytes, droppedFrames: this.encoder.stats.droppedFrames,
            effectiveVideoBps: this.encoder.effectiveBitrate, bufferedBytes: this.media.bufferedAmount, encodedBytes: this.encoder.stats.encodedBytes,
            pressure: this.keyframeRecovery ? message.pressure : undefined });
          this.applyBudget(this.deliveryRate.budget);
        } else if (message.type === 'keyframe-repair' && message.generation === this.generation && this.ready && this.keyframeRecovery) {
          void this.pacer?.repairKeyframe(message.id, message.missing,
            () => this.deliveryRate?.canRepair(performance.now(), this.media.bufferedAmount) === true).then(sent => {
            if (!sent && !this.closed && message.generation === this.generation) this.repairSuppressed++;
          });
        } else if (message.type === 'keyframe' && message.generation === this.generation && this.ready) this.requestKey();
        else if (message.type === 'error') deps.onError(message.message);
      } catch (error) { deps.onError(String(error)); }
    };
  }
  private startDelivery(): void {
    if (this.closed || this.ready || !this.decoderReady || this.media.readyState !== 'open') return;
    clearTimeout(this.readyTimeout);
    this.ready = true;
    const startup = this.startupFrames.splice(0);
    if (startup.length) {
      const window = this.keyframeRecovery ? NATIVE_KEYFRAME_DEADLINE_MS : MEDIA_DEADLINE_MS;
      const maxMessageSize = this.mediaMessageSize();
      const bytes = startup.reduce((total, { packet }) => total + (this.keyframeRecovery
        ? framedMediaBytes(packet.data.byteLength, maxMessageSize, true) : packet.data.byteLength), 0);
      this.waitingKey = startup.at(-1)!.id !== this.frameId - 1
        || (startup.length > 1 && !fitsMediaDeadline(bytes, this.encoder.stats.wireBps, window));
      for (const item of this.waitingKey ? startup.slice(0, 1) : startup) this.sendVideo(item.packet, item.id);
    }
    if (this.waitingKey) this.requestKey();
  }
  private awaitViewerReady(): void {
    clearTimeout(this.readyTimeout);
    this.readyTimeout = setTimeout(() => {
      if (!this.closed && !this.ready) this.deps.onError('Native video decoder handshake timed out');
    }, 8000);
  }
  private async begin(): Promise<void> {
    const track = this.deps.stream.getVideoTracks()[0];
    if (!track) throw new Error('No shared video track');
    if (this.closed) return;
    if (this.receiverSupportsFeedback && this.deliveryRate) {
      this.deliveryRate.startProbe();
      this.applyBudget(this.deliveryRate.budget);
    }
    await this.encoder.start(track);
    if (this.closed) return;
    this.timer = setInterval(() => {
      const s = this.encoder.stats;
      if (!this.receiverSupportsFeedback && this.deliveryRate && this.ready && this.pacer) {
        this.deliveryRate.observeLocal({ at: performance.now(), encodedFrames: s.encodedFrames, sentFrames: this.sentFrames,
          sentBytes: this.pacer.sentBytes, bufferedBytes: this.media.bufferedAmount, droppedFrames: s.droppedFrames,
          effectiveVideoBps: this.encoder.effectiveBitrate });
        this.applyBudget(this.deliveryRate.budget);
      }
      if (this.control.readyState === 'open' && s.width) this.control.send(JSON.stringify({ type: 'stats', generation: this.generation,
        rawFrames: s.rawFrames, encodedFrames: s.encodedFrames, encodedBytes: s.encodedBytes, queueDrops: s.queueDrops + s.droppedFrames,
        expiredDrops: s.expiredDrops, encodeMs: s.encodeMs, filter: s.filter, width: s.width, height: s.height }));
    }, 1000);
    const audioTrack = this.deps.stream.getAudioTracks()[0];
    if (audioTrack) {
      this.audio = new ProjectAudioCapture((data, timestampUs) => {
        if (this.ready && !this.closed) void this.pacer?.send({ kind: 'audio', id: this.audioId++, timestampUs, keyframe: true, data: new Uint8Array(data) });
      }, this.deps.onError);
      await this.audio.start(audioTrack);
    }
  }
  private packet(packet: VideoPacket): void {
    if (this.closed || this.control.readyState !== 'open') return;
    this.currentStaticKey = undefined;
    if (packet.revision !== this.revision) {
      this.revision = packet.revision; this.generation++; this.ready = false; this.decoderReady = false; this.waitingKey = true;
      this.keyframeRecovery = false;
      this.deliveryRate?.resetGeneration();
      if (this.deps.nativeNvenc) this.awaitViewerReady();
      this.startupFrames.length = 0;
      this.retiredResentFragments += this.pacer?.resentFragments ?? 0;
      this.pacer?.close(); this.pacer = new ChannelSender(this.media, this.generation, () => this.mediaMessageSize(), this.encoder.stats.wireBps);
      this.pacer.setQueueWireBps(this.deliveryRate?.queueWireBps ?? this.encoder.stats.wireBps);
      this.control.send(JSON.stringify({ type: 'config', generation: this.generation, codec: packet.codec, width: packet.width, height: packet.height, audio: this.deps.stream.getAudioTracks().length > 0 }));
    }
    const id = this.frameId++;
    if (!this.ready) {
      if (this.deps.nativeNvenc) this.bufferStartupFrame(packet, id);
      return;
    }
    if (this.waitingKey && !packet.keyframe) return;
    if (packet.keyframe) this.waitingKey = false;
    this.sendVideo(packet, id);
  }
  private bufferStartupFrame(packet: VideoPacket, id: number): void {
    if (packet.keyframe) {
      this.startupFrames.length = 0; this.startupFrames.push({ packet, id }); return;
    }
    const first = this.startupFrames[0], last = this.startupFrames.at(-1);
    if (!first || !last || last.id !== id - 1 || this.startupFrames.length >= MAX_QUEUED_VIDEO_FRAMES
      || packet.timestampUs - first.packet.timestampUs > MEDIA_DEADLINE_MS * 1000) return;
    const bytes = this.startupFrames.reduce((sum, item) => sum + item.packet.data.byteLength, packet.data.byteLength);
    // Keep a bounded candidate until ready confirms which media window the viewer can use.
    if (fitsMediaDeadline(bytes, this.encoder.stats.wireBps, NATIVE_KEYFRAME_DEADLINE_MS)) this.startupFrames.push({ packet, id });
  }
  private mediaMessageSize(): number {
    const sctp = this.deps.pc.sctp;
    const maximum = sctp?.maxMessageSize || 12_288;
    if (!this.deps.nativeNvenc || this.deps.nativeCodec !== 'h265') return maximum;
    const pair = sctp?.transport?.iceTransport?.getSelectedCandidatePair?.();
    // On the observed TURN path, losing one SCTP chunk could discard an
    // entire 12 KiB user message and all its otherwise received bytes.
    return pair?.local.type === 'relay' || pair?.remote.type === 'relay'
      ? Math.min(maximum, 4 * 1024) : maximum;
  }
  private sendVideo(packet: VideoPacket, id: number): void {
    const generation = this.generation;
    if (packet.keyframe) {
      this.latestSubmittedKey = id;
      if (this.deliveryRate) {
        this.deliveryRate.oversizedKey(packet.data.byteLength, performance.now(), {
          maxMessageSize: this.mediaMessageSize(), bufferedBytes: this.media.bufferedAmount, keyframeRecovery: this.keyframeRecovery
        });
        this.applyBudget(this.deliveryRate.budget);
      }
    }
    void this.pacer?.send({ kind: 'video', id, timestampUs: packet.timestampUs, keyframe: packet.keyframe, data: new Uint8Array(packet.data) }).then(sent => {
      if (sent && !this.closed && generation === this.generation) {
        this.sentFrames++;
        if (this.deps.nativeNvenc) this.submittedCadence.note();
        if (this.deps.nativeNvenc && packet.keyframe && id === this.frameId - 1) this.currentStaticKey = { packet, id };
      }
      if (!sent && !this.closed && generation === this.generation) {
        this.encoder.stats.droppedFrames++;
        if (id >= this.latestSubmittedKey) {
          this.waitingKey = true;
          this.requestKey();
        }
      }
    });
  }
  private requestKey(): void {
    if (performance.now() - this.lastKeyRequest < 500) return;
    this.lastKeyRequest = performance.now();
    this.keyframeRequests++;
    const still = this.currentStaticKey;
    // An idle screen has no new dependencies. A fresh transport ID also recovers a reassembly/dedup loss.
    if (still && this.ready && still.id === this.frameId - 1) {
      this.currentStaticKey = undefined; this.waitingKey = false;
      this.sendVideo(still.packet, this.frameId++); return;
    }
    this.encoder.requestKeyframe();
  }
  setBudget(selected: number, viewers: number): void {
    const ceiling = softwareBudget(selected, viewers);
    this.deliveryRate?.setCeiling(ceiling);
    this.applyBudget(this.deliveryRate?.budget ?? ceiling);
  }
  private applyBudget(budget: ReturnType<typeof softwareBudget>): void {
    this.pacer?.setQueueWireBps(this.deliveryRate?.queueWireBps ?? budget.wireBps);
    if (budget.videoBps === this.encoder.stats.videoBps && budget.wireBps === this.encoder.stats.wireBps) return;
    Object.assign(this.encoder.stats, budget);
    this.encoder.stats.nativeRateRecoveryUntil = this.deliveryRate?.recoveryUntil;
    this.encoder.setBitrate(budget.videoBps); this.pacer?.setBitrate(budget.wireBps);
  }
  getStats(): ProjectStats {
    const now = performance.now();
    return this.sampler.sample({ ...this.encoder.stats, ...this.deliveryRate?.viewerRates(now),
      nativeEffectiveVideoBps: this.encoder.effectiveBitrate,
      keyframeRequests: this.keyframeRequests, mediaBufferedBytes: this.media.bufferedAmount, sentFrames: this.sentFrames, sentBytes: this.pacer?.sentBytes ?? 0,
      nativeCadence: this.deps.nativeNvenc ? { ...this.encoder.getCadence?.(now),
        dispatched: this.pacer?.dispatchCadence(now), submitted: this.submittedCadence.snapshot(now) } : undefined,
      keyframeRepair: this.keyframeRecovery ? { resentFragments: this.retiredResentFragments + (this.pacer?.resentFragments ?? 0),
        suppressed: this.repairSuppressed } : undefined });
  }
  close(): Promise<void> {
    if (this.closing) return this.closing; this.closed = true;
    this.currentStaticKey = undefined;
    this.startupFrames.length = 0;
    clearTimeout(this.readyTimeout);
    if (this.timer) clearInterval(this.timer);
    this.pacer?.close(); this.control.close(); this.media.close();
    this.closing = Promise.all([this.encoder.close(), this.audio?.close()]).then(() => undefined);
    return this.closing;
  }
}
