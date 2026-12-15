export const PCM_PLAYBACK_WINDOW_MS = 200;
const pcmAnchorGraceMs = 20;

export class PlaybackClock {
  private sourceUs?: number;
  private receiverMs = 0;
  private windowStartMs = 0;
  private readonly arrivals: number[] = [];
  private calibrated = false;
  private interactive = false;

  setInteractive(active: boolean): void {
    if (active === this.interactive) return;
    this.interactive = active;
    // Keep already queued audio anchored. Calibrate future A/V together.
    this.arrivals.length = 0;
    this.calibrated = false;
  }
  private preferAudio = false;
  private pcm?: { receiverMs: number; expiresAt: number };
  reset(preferAudio = false): void {
    this.sourceUs = undefined; this.arrivals.length = 0; this.calibrated = false;
    this.preferAudio = preferAudio; this.clearAudioAnchor();
  }
  get isAnchored(): boolean { return this.sourceUs !== undefined; }
  get usesAudioTimeline(): boolean { return this.preferAudio; }
  anchor(sourceUs: number, receiverMs: number): void {
    this.expireAudioAnchor(receiverMs);
    if (!this.pcm) this.observe(sourceUs, receiverMs);
  }
  observeAudio(sourceUs: number, receiverMs: number, canPlay: boolean): void {
    if (!this.preferAudio || canPlay) this.observe(sourceUs, receiverMs);
  }
  anchorAudio(sourceUs: number, playbackMs: number, durationMs = 20): void {
    if (!this.preferAudio || this.sourceUs === undefined) return;
    if (!this.pcm) {
      // Start estimating new audio deadlines from audio arrivals alone.
      this.arrivals.length = 0; this.windowStartMs = playbackMs;
    }
    // Video follows the PCM actually queued in the worklet, including any
    // difference between the arrival estimate and the continuous audio phase.
    this.pcm = { receiverMs: playbackMs - this.elapsedMs(sourceUs), expiresAt: playbackMs + durationMs + pcmAnchorGraceMs };
  }
  clearAudioAnchor(): void {
    this.pcm = undefined;
  }
  expireAudioAnchor(nowMs: number): void {
    if (this.pcm && nowMs >= this.pcm.expiresAt) this.clearAudioAnchor();
  }
  private observe(sourceUs: number, receiverMs: number): void {
    if (this.sourceUs === undefined) {
      this.sourceUs = sourceUs; this.receiverMs = receiverMs + 100; this.windowStartMs = receiverMs;
    }
    // Map each decoded packet onto the same sender timeline, independent of device wall clocks.
    const arrival = receiverMs - this.elapsedMs(sourceUs);
    if (this.receiverMs - arrival > 175) {
      // A cached startup IDR can arrive much later than live frames. Both output queues hold ~200ms.
      this.receiverMs = arrival + 100; this.windowStartMs = receiverMs;
      this.arrivals.length = 0; this.calibrated = false;
    }
    if (this.arrivals.length < 128) this.arrivals.push(arrival);
    if (receiverMs - this.windowStartMs < 500 || this.arrivals.length < 8) return;
    this.arrivals.sort((a, b) => a - b);
    // Cover 95% of observed A/V decode arrivals plus one Opus block and one video timer tick.
    // A single stalled packet must not move the clock, including sparse windows with fewer than 20 arrivals.
    const p95 = this.arrivals[Math.min(this.arrivals.length - 2, Math.ceil(this.arrivals.length * 0.95) - 1)];
    const margin = this.interactive ? 30 : this.preferAudio ? 65 : 45;
    const target = Math.min(p95 + margin, this.arrivals[0] + (this.interactive ? 100 : 150));
    const shift = target - this.receiverMs;
    if (!this.calibrated || Math.abs(shift) > 100) this.receiverMs = target;
    else if (Math.abs(shift) > 8) this.receiverMs += Math.max(-3, Math.min(10, shift));
    this.arrivals.length = 0; this.windowStartMs = receiverMs; this.calibrated = true;
  }
  dueAt(sourceUs: number, maxPcmDueAt = Infinity): number {
    const elapsed = this.elapsedMs(sourceUs);
    if (this.pcm) {
      const due = this.pcm.receiverMs + elapsed;
      if (due <= maxPcmDueAt) return due;
    }
    return this.receiverMs + elapsed;
  }
  audioDueAt(sourceUs: number): number {
    return this.receiverMs + this.elapsedMs(sourceUs);
  }
  private elapsedMs(sourceUs: number): number {
    if (this.sourceUs === undefined) throw new Error('Playback clock is not anchored');
    return (sourceUs - this.sourceUs) / 1000;
  }
  isLate(sourceUs: number, nowMs: number): boolean { return nowMs - this.dueAt(sourceUs) > 200; }
}
