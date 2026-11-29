import { CONTROL_LABEL, MEDIA_LABEL, softwareBudget } from './protocol.js';
import { parseControl } from './control.js';
import { ChannelSender } from './channel-sender.js';
import { ProjectCaptureEncoder, type VideoPacket, type ProjectStats } from './encoder.js';
import { NativeNvencEncoder } from './native-nvenc.js';
import { ProjectAudioCapture } from './audio.js';
import { StatsSampler } from './stats-sampler.js';
import type { NativeVideoCodec } from '@meeting/contracts';
import { nvencProtocols } from './video-codecs.js';
export class ProjectPeerSender {
  private readonly control: RTCDataChannel;
  private readonly media: RTCDataChannel;
  private readonly encoder: Pick<ProjectCaptureEncoder, 'stats' | 'start' | 'close' | 'requestKeyframe' | 'setBitrate'>;
  private readyTimeout?: ReturnType<typeof setTimeout>;
  private pacer?: ChannelSender;
  private generation = 1;
  private revision = -1;
  private started = false;
  private closed = false;
  private ready = false;
  private waitingKey = true;
  private startupKey?: { packet: VideoPacket; id: number };
  private frameId = 0;
  private lastKeyRequest = -Infinity;
  private timer?: ReturnType<typeof setInterval>;
  private audio?: ProjectAudioCapture;
  private audioId = 0;
  private closing?: Promise<void>;
  private readonly sampler = new StatsSampler();
  constructor(private readonly deps: { nativeNvenc?: boolean; nativeCodec?: NativeVideoCodec; pc: RTCPeerConnection; stream: MediaStream; options: { codec: string; frameRate: number; maxBitrate: number }; onError: (message: string) => void }) {
    const nativeCodec = deps.nativeCodec ?? 'h264';
    const wasmCodec = deps.options.codec === 'vp8' ? 'vp8' : 'h264';
    if (!deps.nativeNvenc && !['auto', 'h264', 'vp8'].includes(deps.options.codec)) throw new Error('Project encoding supports H264 and VP8 only');
    const codec = deps.nativeNvenc ? nativeCodec : wasmCodec;
    this.control = deps.pc.createDataChannel(CONTROL_LABEL, { ordered: true, ...(deps.nativeNvenc ? { protocol: nvencProtocols[nativeCodec] } : {}) });
    this.media = deps.pc.createDataChannel(MEDIA_LABEL, { ordered: false, maxRetransmits: 0 });
    const budget = softwareBudget(deps.options.maxBitrate, 1);
    this.encoder = deps.nativeNvenc
      ? new NativeNvencEncoder({ bitrate: budget.videoBps, codec: nativeCodec }, packet => this.packet(packet), deps.onError)
      : new ProjectCaptureEncoder({ codec: wasmCodec, frameRate: deps.options.frameRate, bitrate: budget.videoBps,
        threads: Math.min(4, Math.max(1, Math.floor((navigator.hardwareConcurrency || 4) / 2))) }, packet => this.packet(packet), deps.onError);
    if (deps.nativeNvenc) {
      const disconnected = () => { if (!this.closed) deps.onError('Native video data channel closed'); };
      this.control.onclose = disconnected; this.media.onclose = disconnected;
      this.control.onopen = () => this.awaitViewerReady();
      if (this.control.readyState === 'open') this.awaitViewerReady();
    }
    Object.assign(this.encoder.stats, budget);
    this.control.onmessage = event => {
      try {
        const message = parseControl(String(event.data));
        if (message.type === 'hello') {
          if (!message.codecs.includes(codec)) throw new Error('Viewer cannot decode project codec; refresh or choose compatibility/SFU');
          if (deps.stream.getAudioTracks().length && !message.audio) throw new Error('Viewer cannot decode shared sound; choose compatibility/SFU');
          if (!this.started) { this.started = true; void this.begin().catch(error => { if (!this.closed) deps.onError(String(error)); }); }
        } else if (message.type === 'ready' && message.generation === this.generation) {
          clearTimeout(this.readyTimeout);
          this.ready = true;
          const first = this.startupKey;
          this.startupKey = undefined;
          if (first) {
            this.sendVideo(first.packet, first.id);
            this.waitingKey = first.id !== this.frameId - 1;
          }
          if (this.waitingKey) this.requestKey();
        } else if (message.type === 'keyframe' && message.generation === this.generation) this.requestKey();
        else if (message.type === 'error') deps.onError(message.message);
      } catch (error) { deps.onError(String(error)); }
    };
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
    await this.encoder.start(track);
    if (this.closed) return;
    const audioTrack = this.deps.stream.getAudioTracks()[0];
    if (audioTrack) {
      this.audio = new ProjectAudioCapture((data, timestampUs) => {
        if (this.ready && !this.closed) void this.pacer?.send({ kind: 'audio', id: this.audioId++, timestampUs, keyframe: true, data: new Uint8Array(data) });
      }, this.deps.onError);
      await this.audio.start(audioTrack);
    }
    this.timer = setInterval(() => {
      const s = this.encoder.stats;
      if (this.control.readyState === 'open' && s.width) this.control.send(JSON.stringify({ type: 'stats', generation: this.generation,
        rawFrames: s.rawFrames, encodedFrames: s.encodedFrames, encodedBytes: s.encodedBytes, queueDrops: s.queueDrops + s.droppedFrames,
        expiredDrops: s.expiredDrops, encodeMs: s.encodeMs, filter: s.filter, width: s.width, height: s.height }));
    }, 1000);
  }
  private packet(packet: VideoPacket): void {
    if (this.closed || this.control.readyState !== 'open' || this.media.readyState !== 'open') return;
    if (packet.revision !== this.revision) {
      this.revision = packet.revision; this.generation++; this.ready = false; this.waitingKey = true;
      if (this.deps.nativeNvenc) this.awaitViewerReady();
      this.startupKey = undefined;
      this.pacer?.close(); this.pacer = new ChannelSender(this.media, this.generation, () => this.deps.pc.sctp?.maxMessageSize ?? 12288, this.encoder.stats.wireBps);
      this.control.send(JSON.stringify({ type: 'config', generation: this.generation, codec: packet.codec, width: packet.width, height: packet.height, audio: this.deps.stream.getAudioTracks().length > 0 }));
    }
    const id = this.frameId++;
    if (!this.ready) {
      if (this.deps.nativeNvenc && packet.keyframe) this.startupKey = { packet, id };
      return;
    }
    if (this.waitingKey && !packet.keyframe) return;
    if (packet.keyframe) this.waitingKey = false;
    this.sendVideo(packet, id);
  }
  private sendVideo(packet: VideoPacket, id: number): void {
    const generation = this.generation;
    void this.pacer?.send({ kind: 'video', id, timestampUs: packet.timestampUs, keyframe: packet.keyframe, data: new Uint8Array(packet.data) }).then(sent => {
      if (!sent && !this.closed && generation === this.generation) { this.waitingKey = true; this.encoder.stats.droppedFrames++; this.requestKey(); }
    });
  }
  private requestKey(): void {
    if (performance.now() - this.lastKeyRequest < 500) return;
    this.lastKeyRequest = performance.now(); this.encoder.requestKeyframe();
  }
  setBudget(selected: number, viewers: number): void {
    const budget = softwareBudget(selected, viewers);
    if (budget.videoBps === this.encoder.stats.videoBps && budget.wireBps === this.encoder.stats.wireBps) return;
    Object.assign(this.encoder.stats, budget);
    this.encoder.setBitrate(budget.videoBps); this.pacer?.setBitrate(budget.wireBps);
  }
  getStats(): ProjectStats { return this.sampler.sample({ ...this.encoder.stats, sentBytes: this.pacer?.sentBytes ?? 0 }); }
  close(): Promise<void> {
    if (this.closing) return this.closing; this.closed = true;
    clearTimeout(this.readyTimeout);
    if (this.timer) clearInterval(this.timer);
    this.pacer?.close(); this.control.close(); this.media.close();
    this.closing = Promise.all([this.encoder.close(), this.audio?.close()]).then(() => undefined);
    return this.closing;
  }
}
