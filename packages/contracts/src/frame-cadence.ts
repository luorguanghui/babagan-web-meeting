import type { ScreenShareFrameCadence } from './screen-share-quality.js';

const WINDOW_MS = 2_000;
const MAX_GAPS = 256;

export class FrameCadence {
  private readonly gaps: { at: number; gapMs: number }[] = [];
  private nextGap = 0;
  private timestamp?: number;

  /** Use a local monotonic clock for the window and frame timestamps in milliseconds for gaps. */
  note(at = performance.now(), timestamp = at, consecutive = true): void {
    if (!Number.isFinite(at) || !Number.isFinite(timestamp)) return;
    const previous = this.timestamp;
    if (consecutive && previous !== undefined && timestamp <= previous) return;
    this.timestamp = timestamp;
    if (!consecutive || previous === undefined) return;
    const gapMs = timestamp - previous;
    if (gapMs > Number.MAX_SAFE_INTEGER) return;
    this.gaps[this.nextGap] = { at, gapMs };
    this.nextGap = (this.nextGap + 1) % MAX_GAPS;
  }

  snapshot(at = performance.now()): ScreenShareFrameCadence | undefined {
    if (!Number.isFinite(at)) return undefined;
    let maxGapMs = 0;
    let gapsOver50Ms = 0;
    for (const gap of this.gaps) {
      if (gap.at > at || gap.at < at - WINDOW_MS) continue;
      maxGapMs = Math.max(maxGapMs, gap.gapMs);
      if (gap.gapMs > 50) gapsOver50Ms++;
    }
    return maxGapMs > 0 ? { maxGapMs, gapsOver50Ms } : undefined;
  }

  reset(): void {
    this.gaps.length = 0;
    this.nextGap = 0;
    this.timestamp = undefined;
  }
}
