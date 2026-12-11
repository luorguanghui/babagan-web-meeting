const MAX_PENDING = 64;
const MAX_SAMPLES = 100;

export interface RemoteInputTimingSnapshot {
  samples: number;
  p90Ms: number;
  p99Ms: number;
}

/** Only sequence numbers and local monotonic times are kept for the active grant. */
export class RemoteInputTiming {
  private readonly sent = new Map<number, number>();
  private readonly samples: number[] = [];
  private lastPublishedAt = -Infinity;

  constructor(private readonly maxPending = MAX_PENDING) {}

  track(sequence: number, at: number): void {
    if (this.sent.size === this.maxPending) {
      const oldest = this.sent.keys().next().value;
      if (oldest !== undefined) this.sent.delete(oldest);
    }
    this.sent.set(sequence, at);
  }

  confirm(sequence: number, at: number): RemoteInputTimingSnapshot | undefined {
    const start = this.sent.get(sequence);
    if (start === undefined) return;
    this.sent.delete(sequence);
    const elapsed = at - start;
    if (elapsed < 0 || elapsed > 10_000) return;
    this.samples.push(elapsed);
    if (this.samples.length > MAX_SAMPLES) this.samples.shift();
    if (at - this.lastPublishedAt < 1000) return;
    this.lastPublishedAt = at;
    const sorted = this.samples.slice().sort((a, b) => a - b);
    const percentile = (quantile: number) => Math.round(sorted[Math.ceil(sorted.length * quantile) - 1]);
    return { samples: sorted.length, p90Ms: percentile(0.9), p99Ms: percentile(0.99) };
  }

  reset(): void {
    this.sent.clear();
    this.samples.length = 0;
    this.lastPublishedAt = -Infinity;
  }
}
