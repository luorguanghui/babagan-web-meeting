import { PCM_PLAYBACK_WINDOW_MS, PlaybackClock } from './playback-clock.js';
export class ProjectAudioCapture {
  private worker?: Worker;
  private opus?: AudioEncoder;
  private context?: AudioContext;
  private track?: MediaStreamTrack;
  private node?: AudioWorkletNode;
  private pending = 0;
  private closed = false;
  private stopResolve?: () => void;
  constructor(private readonly onPacket: (data: ArrayBuffer, timestampUs: number) => void, private readonly onError: (message: string) => void,
    private readonly options?: { localOpus: boolean }) {}

  // A remote codec download can outlast SFU and TURN negotiation. Use the
  // installed Opus encoder for these links and retain the verified libav
  // worker when the browser lacks the 20 ms, stereo packet format.
  private async localEncoder(): Promise<AudioEncoder | undefined> {
    if (!this.options?.localOpus || typeof AudioEncoder !== 'function' || typeof AudioData !== 'function') return;
    const config: AudioEncoderConfig = { codec: 'opus', numberOfChannels: 2, sampleRate: 48000,
      bitrate: 128000, bitrateMode: 'constant', opus: { frameDuration: 20000 } };
    let encoder: AudioEncoder | undefined;
    try {
      const support = await AudioEncoder.isConfigSupported(config);
      if (!support.supported || this.closed) return;
      encoder = new AudioEncoder({
        output: chunk => {
          if (this.closed || !chunk.byteLength || chunk.byteLength > 4096) return;
          const data = new ArrayBuffer(chunk.byteLength);
          chunk.copyTo(data);
          this.onPacket(data, chunk.timestamp);
        },
        error: () => { if (!this.closed && encoder === this.opus) this.onError('Screen audio encoding failed'); }
      });
      encoder.configure(config);
      return encoder;
    } catch {
      if (encoder && encoder.state !== 'closed') encoder.close();
      return;
    }
  }

  private async startWorker() {
    const worker = new Worker(new URL('./audio-worker.ts', import.meta.url), { type: 'module', name: 'project-share-opus' });
    this.worker = worker;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Project Opus initialization timed out')), 15000);
      worker.onerror = event => { clearTimeout(timeout); reject(new Error(event.message)); this.onError(event.message); };
      worker.onmessage = ({ data }: MessageEvent<{ type: string; data?: ArrayBuffer; timestampUs?: number; message?: string }>) => {
        if (data.type === 'stopped') { this.stopResolve?.(); return; }
        if (this.closed) return;
        if (data.type === 'ready') { clearTimeout(timeout); resolve(); }
        else if (data.type === 'error') { clearTimeout(timeout); reject(new Error(data.message)); this.onError(data.message ?? 'Opus failed'); }
        else if (data.type === 'ack') this.pending = Math.max(0, this.pending - 1);
        else if (data.type === 'audio' && data.data && data.timestampUs !== undefined) this.onPacket(data.data, data.timestampUs);
      };
      worker.postMessage({ type: 'init' });
    });
  }

  async start(original: MediaStreamTrack): Promise<void> {
    this.track = original.clone();
    if (this.options?.localOpus) {
      const encoder = await this.localEncoder();
      if (this.closed) { encoder?.close(); return; }
      this.opus = encoder;
    }
    if (!this.opus) await this.startWorker();
    if (this.closed) return;
    const context = new AudioContext({ sampleRate: 48000 }); this.context = context;
    await context.audioWorklet.addModule(new URL('./audio-capture.worklet.js', import.meta.url));
    if (this.closed) { await context.close(); return; }
    await context.resume();
    // resume() can resolve while currentTime is still zero. Calibrate only
    // once the worklet has processed real samples, avoiding a startup offset.
    let anchor: number | undefined;
    context.onstatechange = () => { anchor = undefined; };
    this.node = new AudioWorkletNode(context, 'project-share-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    this.node.port.onmessage = ({ data }: MessageEvent<{ data: Float32Array<ArrayBuffer>; contextTime: number }>) => {
      if (this.closed || this.pending >= 8) return;
      anchor ??= performance.timeOrigin + performance.now() - context.currentTime * 1000;
      const timestampUs = Math.round((anchor + data.contextTime * 1000) * 1000);
      if (this.opus) {
        if (this.opus.state !== 'configured' || this.opus.encodeQueueSize >= 8) return;
        let frame: AudioData | undefined;
        try {
          frame = new AudioData({ format: 'f32', data: data.data, numberOfChannels: 2, numberOfFrames: 960,
            sampleRate: 48000, timestamp: timestampUs });
          this.opus.encode(frame);
        } catch { this.onError('Screen audio encoding failed'); }
        finally { frame?.close(); }
        return;
      }
      this.pending++;
      this.worker?.postMessage({ type: 'pcm', data: data.data, timestampUs }, [data.data.buffer]);
    };
    const input = context.createMediaStreamSource(new MediaStream([this.track]));
    const silent = context.createGain(); silent.gain.value = 0;
    input.connect(this.node); this.node.connect(silent); silent.connect(context.destination);
  }
  async close(): Promise<void> {
    if (this.closed) return; this.closed = true;
    this.track?.stop(); this.node?.disconnect();
    if (this.opus && this.opus.state !== 'closed') this.opus.close();
    this.opus = undefined;
    if (this.context && this.context.state !== 'closed') await this.context.close();
    if (this.worker) {
      const worker = this.worker;
      await new Promise<void>(resolve => { const timeout = setTimeout(resolve, 1000); this.stopResolve = () => { clearTimeout(timeout); resolve(); }; worker.postMessage({ type: 'stop' }); });
      worker.terminate(); this.worker = undefined;
    }
  }
}
const framesPerMs = 48;
const opusPacketMs = 20;
const minReorderMs = 4;
const maxReorderMs = 16;
interface HeldOpusPacket {
  id: number;
  timestampUs: number;
  data: Uint8Array;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}
export class ProjectAudioPlayback {
  private context?: AudioContext;
  private node?: AudioWorkletNode;
  private decoder?: AudioDecoder;
  private readonly timestamps: Array<{ timestampUs: number; used: number }> = [];
  private lastTimestampUs = -Infinity;
  private anchor?: number;
  private scheduled?: { endTimestampUs: number; endFrame: number };
  private firstScheduledFrame?: number;
  private nextAudioId?: number;
  private heldOpus?: HeldOpusPacket;
  private closed = false;
  track?: MediaStreamTrack;
  constructor(private readonly clock: PlaybackClock, private readonly onError: (message: string) => void) {}
  async initialize(): Promise<void> {
    const config = { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 };
    if (typeof AudioDecoder === 'undefined' || !(await AudioDecoder.isConfigSupported(config)).supported) throw new Error('Shared Opus decoding unavailable');
    const context = new AudioContext({ sampleRate: 48000 }); this.context = context;
    await context.audioWorklet.addModule(new URL('./audio-playback.worklet.js', import.meta.url));
    if (this.closed) { await context.close(); return; }
    this.node = new AudioWorkletNode(context, 'project-share-playback', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
    const destination = context.createMediaStreamDestination(); this.node.connect(destination);
    this.track = destination.stream.getAudioTracks()[0];
    context.onstatechange = () => {
      if (!this.closed && context.state !== 'running') {
        this.anchor = undefined;
        this.clearScheduledAudio();
      }
    };
    void this.resume().catch(() => undefined);
    this.makeDecoder();
  }
  private makeDecoder(): void {
    const decoder = new AudioDecoder({ output: data => {
      try {
        if (this.closed || this.decoder !== decoder || !this.context || !this.node) return;
        if (data.numberOfFrames > 5760 || data.numberOfChannels !== 2) throw new Error('Unexpected shared Opus PCM format');
        const samples = new Float32Array(data.numberOfFrames * 2);
        data.copyTo(samples, { planeIndex: 0, format: 'f32' });
        const now = performance.now(), currentTime = this.context.currentTime;
        const canPlay = this.context.state === 'running' && currentTime > 0 && !this.track?.muted && this.track?.enabled !== false;
        if (canPlay) this.anchor ??= now - currentTime * 1000;
        let offset = 0;
        while (offset < data.numberOfFrames) {
          const packet = this.timestamps[0];
          if (!packet) throw new Error('Shared Opus output has no packet timestamp');
          const frames = Math.min(data.numberOfFrames - offset, 960 - packet.used);
          const timestampUs = packet.timestampUs + packet.used * 1000000 / 48000;
          this.clock.observeAudio(timestampUs, now, canPlay);
          if (canPlay && this.anchor !== undefined && this.clock.isAnchored) {
            const due = this.clock.audioDueAt(timestampUs);
            const clockFrame = Math.round((due - this.anchor) * framesPerMs);
            const currentFrame = Math.round(currentTime * 48_000);
            const latestStart = currentFrame + PCM_PLAYBACK_WINDOW_MS * framesPerMs;
            const nativeTimeline = this.clock.usesAudioTimeline;
            const startFrame = nativeTimeline ? this.nativeStartFrame(timestampUs, clockFrame, currentFrame, latestStart) : clockFrame;
            if (now - due <= PCM_PLAYBACK_WINDOW_MS && (!nativeTimeline || startFrame <= latestStart)) {
              const segment = samples.slice(offset * 2, (offset + frames) * 2);
              this.node.port.postMessage({ samples: segment, startFrame }, [segment.buffer]);
              if (nativeTimeline) {
                this.firstScheduledFrame ??= startFrame;
                this.scheduled = { endTimestampUs: timestampUs + frames * 1000 / framesPerMs, endFrame: startFrame + frames };
                this.clock.anchorAudio(timestampUs, this.anchor + startFrame / framesPerMs, frames / framesPerMs);
              }
            }
          }
          offset += frames; packet.used += frames;
          if (packet.used === 960) this.timestamps.shift();
        }
      } catch (error) { this.timestamps.length = 0; this.onError(String(error));
      } finally { data.close(); }
    }, error: error => this.onError(String(error)) });
    this.decoder = decoder;
    decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 });
  }
  private nativeStartFrame(timestampUs: number, clockFrame: number, currentFrame: number, latestStart: number): number {
    if (this.scheduled) {
      // Keep queued PCM sample-contiguous across clock corrections. A gap in
      // source timestamps must still leave that many samples without sound.
      const gapFrames = Math.round((timestampUs - this.scheduled.endTimestampUs) * framesPerMs / 1000);
      const next = this.scheduled.endFrame + (gapFrames > framesPerMs ? gapFrames : 0);
      if (gapFrames >= -framesPerMs && next >= currentFrame && next <= latestStart) return next;
    }
    // After an underrun, give a live packet one render quantum to reach the worklet.
    return Math.max(clockFrame, currentFrame + 128);
  }
  async resume(): Promise<void> {
    if (!this.context || this.closed || this.context.state === 'running') return;
    this.clearScheduledAudio();
    this.anchor = undefined;
    await this.context.resume();
  }
  packet(data: Uint8Array, timestampUs: number, id?: number): void {
    if (this.closed) return;
    if (id === undefined || !this.clock.usesAudioTimeline) { this.decodePacket(data, timestampUs); return; }
    if (id < (this.nextAudioId ?? 0)) return;
    const held = this.heldOpus;
    if (held) {
      if (id === held.id) return;
      if (id === this.nextAudioId && performance.now() < held.expiresAt) this.decodePacket(data, timestampUs, id);
      this.releaseHeldOpus();
      if (id <= held.id) return;
    }
    const wait = this.nextAudioId !== undefined && id === this.nextAudioId + 1 ? this.reorderWindowMs() : 0;
    if (wait) {
      this.heldOpus = { id, timestampUs, data, expiresAt: performance.now() + wait,
        timer: setTimeout(this.releaseHeldOpus, wait) };
      globalThis.document?.addEventListener('visibilitychange', this.releaseHeldOpus);
      return;
    }
    this.decodePacket(data, timestampUs, id);
  }
  private reorderWindowMs(): number {
    if (this.context?.state !== 'running' || this.track?.muted || this.track?.enabled === false ||
      globalThis.document?.visibilityState === 'hidden' || !this.scheduled || this.firstScheduledFrame === undefined ||
      this.timestamps.length > 6) return 0;
    const cursor = Math.round(this.context.currentTime * 48_000);
    const leadMs = (this.scheduled.endFrame - cursor) / framesPerMs;
    // A missing packet can follow its successor on the unordered channel. Wait
    // briefly only after playback starts and when both packets fit in the PCM queue.
    if (cursor < this.firstScheduledFrame || leadMs < opusPacketMs + minReorderMs ||
      leadMs > PCM_PLAYBACK_WINDOW_MS - 2 * opusPacketMs) return 0;
    // Reserve one packet plus scheduling slack. A short interactive queue
    // can spend less time on reordering than a full meeting queue.
    return Math.min(maxReorderMs, Math.max(minReorderMs, Math.floor(leadMs - opusPacketMs - 10)));
  }
  private readonly releaseHeldOpus = (): void => {
    const held = this.cancelHeldOpus();
    if (held) this.decodePacket(held.data, held.timestampUs, held.id);
  };
  private cancelHeldOpus(): HeldOpusPacket | undefined {
    const held = this.heldOpus;
    if (held) {
      this.heldOpus = undefined;
      clearTimeout(held.timer);
      globalThis.document?.removeEventListener('visibilitychange', this.releaseHeldOpus);
    }
    return held;
  }
  private decodePacket(data: Uint8Array, timestampUs: number, id?: number): void {
    if (id !== undefined) this.nextAudioId = id + 1;
    if (this.closed || !this.decoder || this.decoder.state !== 'configured' || this.decoder.decodeQueueSize >= 8 || this.timestamps.length >= 8 || timestampUs <= this.lastTimestampUs) return;
    this.timestamps.push({ timestampUs, used: 0 });
    try {
      this.decoder.decode(new EncodedAudioChunk({ type: 'key', data, timestamp: timestampUs, duration: opusPacketMs * 1000 }));
      this.lastTimestampUs = timestampUs;
    } catch (error) { this.timestamps.pop(); this.onError(String(error)); }
  }
  private clearScheduledAudio(): void {
    this.cancelHeldOpus();
    this.firstScheduledFrame = undefined;
    this.scheduled = undefined;
    this.clock.clearAudioAnchor();
    this.node?.port.postMessage({ type: 'clear' });
  }
  clear(): void {
    this.clearScheduledAudio(); this.timestamps.length = 0; this.lastTimestampUs = -Infinity;
    this.nextAudioId = undefined;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    if (!this.closed && this.context && this.node) this.makeDecoder();
  }
  get blocked(): boolean { return this.context?.state === 'suspended'; }
  async close(): Promise<void> {
    this.cancelHeldOpus();
    this.closed = true; this.timestamps.length = 0; this.track?.stop(); this.node?.disconnect();
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    if (this.context && this.context.state !== 'closed') await this.context.close();
  }
}
