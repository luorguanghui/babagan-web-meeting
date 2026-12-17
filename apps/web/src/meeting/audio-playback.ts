export const maxVoiceGain = 3;

interface Voice {
  identity?: string;
  boost?: ReturnType<typeof createBoost>;
  boostFailed?: boolean;
}

function createBoost(context: AudioContext, input: MediaStream, level: number) {
  // Chromium stops delivering decoded WebRTC samples to Web Audio when
  // nothing plays the original stream. Keep that input completely silent.
  const pull = new Audio();
  pull.muted = true;
  pull.srcObject = input;
  const source = context.createMediaStreamSource(input);
  const gain = context.createGain();
  const output = context.createMediaStreamDestination();
  gain.gain.value = level;
  source.connect(gain).connect(output);
  return { input, pull, source, gain, output };
}

export class AudioPlayback {
  private readonly elements = new Map<HTMLMediaElement, Voice>();
  // Like the master level, these survive replacement tracks and reconnects
  // for the lifetime of this meeting's controller.
  private readonly levels = new Map<string, number>();
  private context?: AudioContext;
  private readonly blockedElements = new Set<HTMLMediaElement>();
  private readonly attempts = new WeakMap<HTMLMediaElement, number>();
  private readonly listeners = new Set<(blocked: boolean, boostLimited: boolean) => void>();
  private blocked = false;
  private boostLimited = false;
  private generation = 0;
  private volume = 1;

  subscribe(listener: (blocked: boolean, boostLimited: boolean) => void): () => void {
    this.listeners.add(listener);
    listener(this.blocked, this.boostLimited);
    return () => this.listeners.delete(listener);
  }

  async add(element: HTMLMediaElement, identity?: string): Promise<void> {
    if (this.elements.has(element)) return;
    const voice = { identity };
    this.elements.set(element, voice);
    this.applyVolume(element, voice);
    await this.tryPlay(element);
  }

  setVolume(volume: number): void {
    if (!Number.isFinite(volume)) return;
    this.volume = Math.min(1, Math.max(0, volume));
    this.refresh();
  }

  participantVolume(identity: string): number {
    return this.levels.get(identity) ?? 1;
  }

  setParticipantVolume(identity: string, value: number): void {
    if (!identity || !Number.isFinite(value)) return;
    if (value === 1) this.levels.delete(identity);
    else this.levels.set(identity, Math.min(maxVoiceGain, Math.max(0, value)));
    this.refresh(identity);
  }

  private refresh(identity?: string): void {
    for (const [element, voice] of this.elements) {
      if (identity !== undefined && voice.identity !== identity) continue;
      const previous = element.srcObject;
      this.applyVolume(element, voice);
      if (previous !== element.srcObject) void this.tryPlay(element).catch(() => undefined);
    }
    this.updateStatus();
  }

  private applyVolume(element: HTMLMediaElement, voice: Voice): void {
    const personal = voice.identity ? this.participantVolume(voice.identity) : 1;
    const level = personal * this.volume;
    if (personal <= 1) voice.boostFailed = false;
    if (personal <= 1 || this.context?.state !== 'running') this.releaseBoost(element, voice);
    // Preserve LiveKit's single output element (and selected speaker). Never
    // play a second copy via AudioContext.destination or boost screen audio.
    if (personal > 1 && !voice.boost && !voice.boostFailed && element.srcObject && globalThis.AudioContext) {
      try {
        if (!this.context) {
          this.context = new AudioContext({ latencyHint: 'interactive' });
          this.context.onstatechange = () => this.refresh();
          if (this.context.state !== 'running') void this.context.resume().catch(() => undefined);
        }
        if (this.context.state === 'running' && element.srcObject instanceof MediaStream) {
          voice.boost = createBoost(this.context, element.srcObject, level);
          element.srcObject = voice.boost.output.stream;
        }
      } catch {
        // A device without Web Audio must still play the original microphone.
        voice.boostFailed = true;
        this.releaseBoost(element, voice);
      }
    }
    if (voice.boost) {
      const { gain, context } = voice.boost.gain;
      gain.setTargetAtTime(level, context.currentTime, 0.008);
      element.volume = level === 0 ? 0 : 1;
    } else element.volume = Math.min(1, level);
  }

  private releaseBoost(element: HTMLMediaElement, voice: Voice): void {
    const boost = voice.boost;
    if (!boost) return;
    voice.boost = undefined;
    if (element.srcObject === boost.output.stream) element.srcObject = boost.input;
    boost.pull.srcObject = null;
    boost.source.disconnect();
    boost.gain.disconnect();
    for (const track of boost.output.stream.getTracks()) track.stop();
  }

  remove(element: HTMLMediaElement): void {
    const voice = this.elements.get(element);
    if (element.srcObject) element.srcObject = null;
    if (voice) this.releaseBoost(element, voice);
    this.elements.delete(element);
    this.blockedElements.delete(element);
    element.remove();
    this.updateStatus();
  }

  async resume(): Promise<void> {
    if (this.context?.state === 'suspended') void this.context.resume().catch(() => undefined);
    await Promise.all([...this.elements.keys()].map((element) => this.tryPlay(element)));
  }

  clear(): void {
    this.generation += 1;
    for (const element of this.elements.keys()) this.remove(element);
    if (this.context) {
      this.context.onstatechange = null;
      void this.context.close().catch(() => undefined);
      this.context = undefined;
    }
    this.blockedElements.clear();
    this.updateStatus();
  }

  private async tryPlay(element: HTMLMediaElement): Promise<void> {
    const generation = this.generation;
    const attempt = (this.attempts.get(element) ?? 0) + 1;
    this.attempts.set(element, attempt);
    try {
      const boost = this.elements.get(element)?.boost;
      if (boost) await Promise.all([boost.pull.play(), element.play()]);
      else await element.play();
      if (!this.ownsAttempt(element, generation, attempt)) return;
      this.blockedElements.delete(element);
      this.updateStatus();
    } catch (reason) {
      if (!this.ownsAttempt(element, generation, attempt)) return;
      if (typeof reason === 'object' && reason !== null && 'name' in reason && reason.name === 'NotAllowedError') {
        this.blockedElements.add(element);
        this.updateStatus();
        return;
      }
      const voice = this.elements.get(element);
      if (voice?.boost) {
        voice.boostFailed = true;
        this.releaseBoost(element, voice);
        this.applyVolume(element, voice);
        this.updateStatus();
        return this.tryPlay(element);
      }
      throw reason;
    }
  }

  private ownsAttempt(element: HTMLMediaElement, generation: number, attempt: number): boolean {
    return this.generation === generation && this.elements.has(element) && this.attempts.get(element) === attempt;
  }

  private updateStatus(): void {
    let blocked = this.blockedElements.size > 0;
    let limited = false;
    for (const voice of this.elements.values()) {
      if (voice.boost || !voice.identity) continue;
      const level = this.participantVolume(voice.identity);
      if (level <= 1) continue;
      if (this.context?.state === 'suspended') blocked = true;
      else if (level * this.volume > 1) limited = true;
    }
    if (this.blocked === blocked && this.boostLimited === limited) return;
    this.blocked = blocked;
    this.boostLimited = limited;
    for (const listener of this.listeners) listener(blocked, limited);
  }
}
