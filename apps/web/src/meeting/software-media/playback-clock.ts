export class PlaybackClock {
  private sourceUs?: number;
  private receiverMs = 0;
  private windowStartMs = 0;
  private readonly arrivals: number[] = [];
  private calibrated = false;
  reset(): void {
    this.sourceUs = undefined; this.arrivals.length = 0; this.calibrated = false;
  }
  anchor(sourceUs: number, receiverMs: number): void {
    if (this.sourceUs === undefined) {
      this.sourceUs = sourceUs; this.receiverMs = receiverMs + 100; this.windowStartMs = receiverMs;
    }
    // Map each decoded packet onto the same sender timeline, independent of device wall clocks.
    const arrival = receiverMs - (sourceUs - this.sourceUs) / 1000;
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
    const target = Math.min(p95 + 30, this.arrivals[0] + 150);
    const shift = target - this.receiverMs;
    if (!this.calibrated || Math.abs(shift) > 100) this.receiverMs = target;
    else if (Math.abs(shift) > 8) this.receiverMs += Math.max(-3, Math.min(10, shift));
    this.arrivals.length = 0; this.windowStartMs = receiverMs; this.calibrated = true;
  }
  dueAt(sourceUs: number): number {
    if (this.sourceUs === undefined) throw new Error('Playback clock is not anchored');
    return this.receiverMs + (sourceUs - this.sourceUs) / 1000;
  }
  isLate(sourceUs: number, nowMs: number): boolean { return nowMs - this.dueAt(sourceUs) > 200; }
}
