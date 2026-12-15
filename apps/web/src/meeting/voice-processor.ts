import { Track, TrackEvent, type AudioProcessorOptions, type LocalAudioTrack, type TrackProcessor } from 'livekit-client';
import modelUrl from '@shiguredo/rnnoise-wasm/dist/rnnoise.wasm?url';

const registrations = new WeakMap<AudioContext, Promise<void>>();
const installing = new WeakSet<LocalAudioTrack>();
let compiled: Promise<WebAssembly.Module> | undefined;

async function loadModel() {
  const response = await fetch(modelUrl, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('Voice model unavailable');
  return WebAssembly.compile(await response.arrayBuffer());
}

// LiveKit creates the capture track before assigning the room's AudioContext.
// Attach after publication so a slow or unsupported worklet cannot block unmute.
export async function enhanceMicrophone(track: LocalAudioTrack, current: () => boolean) {
  if (!globalThis.AudioWorkletNode || !globalThis.WebAssembly || !track.setProcessor
    || track.getProcessor?.() || installing.has(track)) return;
  installing.add(track);
  let processor: VoiceProcessor | undefined;
  try {
    compiled ??= loadModel().catch(error => { compiled = undefined; throw error; });
    const module = await compiled;
    if (!current() || track.isMuted || track.getProcessor?.() || track.mediaStreamTrack.readyState !== 'live') return;
    processor = new VoiceProcessor(module, track);
    await track.setProcessor(processor);
    if (!current()) await processor.destroy();
  } catch {
    if (processor && track.getProcessor?.() === processor) await track.stopProcessor().catch(() => undefined);
    await processor?.destroy();
  } finally {
    installing.delete(track);
  }
}

export class VoiceProcessor implements TrackProcessor<Track.Kind.Audio, AudioProcessorOptions> {
  readonly name = 'meeting-microphone';
  processedTrack?: MediaStreamTrack;
  private context?: AudioContext;
  private disconnect?: () => void;
  private revision = 0;

  constructor(private readonly module: WebAssembly.Module, private readonly local: LocalAudioTrack) {}

  async init({audioContext, track}: AudioProcessorOptions): Promise<void> {
    if (audioContext?.sampleRate !== 48_000 || !audioContext.audioWorklet || audioContext.state !== 'running') {
      throw new Error('Native microphone processing required');
    }
    this.context = audioContext;
    const revision = ++this.revision;
    let ready = registrations.get(audioContext);
    if (!ready) {
      ready = audioContext.audioWorklet.addModule(new URL('./voice-cleanup.worklet.js', import.meta.url))
        .catch(error => { registrations.delete(audioContext); throw error; });
      registrations.set(audioContext, ready);
    }
    await ready;
    if (revision !== this.revision || track.readyState !== 'live' || audioContext.state !== 'running') {
      throw new Error('Microphone changed during initialization');
    }

    const source = audioContext.createMediaStreamSource(new MediaStream([track]));
    const node = new AudioWorkletNode(audioContext, this.name, {
      processorOptions: {module: this.module}, channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1]
    });
    const destination = audioContext.createMediaStreamDestination();
    destination.channelCount = 1;
    const output = destination.stream.getAudioTracks()[0];
    const mute = () => { output.enabled = false; };
    const unmute = () => { output.enabled = true; };
    const recover = () => {
      if (audioContext.state !== 'running' && this.local.getProcessor() === this) {
        void this.local.stopProcessor().catch(() => undefined);
      }
    };
    this.disconnect = () => {
      this.local.off(TrackEvent.Muted, mute);
      this.local.off(TrackEvent.Unmuted, unmute);
      audioContext.removeEventListener('statechange', recover);
      node.onprocessorerror = null;
      source.disconnect();
      node.disconnect();
      node.port.postMessage('dispose');
      node.port.close();
      output.stop();
    };
    try {
      node.onprocessorerror = () => {
        source.disconnect();
        node.disconnect();
        source.connect(destination);
      };
      source.connect(node);
      node.connect(destination);
      this.local.on(TrackEvent.Muted, mute);
      this.local.on(TrackEvent.Unmuted, unmute);
      audioContext.addEventListener('statechange', recover);
      output.enabled = !this.local.isMuted;
      this.processedTrack = output;
    } catch (error) {
      await this.destroy();
      throw error;
    }
  }

  // SDK device replacement can omit audioContext; keep the room's original one.
  async restart(options: Pick<AudioProcessorOptions,'track'|'kind'> & Partial<AudioProcessorOptions>) {
    const context = options.audioContext ?? this.context;
    await this.destroy();
    if (!context) return;
    try { await this.init({...options, audioContext: context}); }
    catch { /* An undefined processedTrack makes LiveKit use the new microphone. */ }
  }

  async destroy() {
    this.revision++;
    this.disconnect?.();
    this.disconnect = undefined;
    this.processedTrack = undefined;
  }
}
