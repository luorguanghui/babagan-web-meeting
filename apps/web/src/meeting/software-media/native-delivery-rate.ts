import { softwareBudget } from './protocol.js';

type Budget = ReturnType<typeof softwareBudget>;
export interface DeliverySample {
  at: number; encodedFrames: number; decodedFrames: number; sentBytes: number; receivedBytes: number; droppedFrames: number;
  effectiveVideoBps?: number;
}
interface LocalQueueSample {
  at: number; encodedFrames: number; sentFrames: number; sentBytes: number; bufferedBytes: number; droppedFrames: number;
  effectiveVideoBps?: number;
}

/** Per-viewer feedback. SCTP can accept megabytes that have not reached the receiver. */
export class NativeDeliveryRate {
  budget: Budget;
  recoveryUntil?: number;
  private previous?: DeliverySample;
  private previousLocal?: LocalQueueSample;
  private lastChange = -Infinity;
  private lastProbe = -Infinity;
  private probeDelay = 3000;
  private healthyMs = 0;
  private inRecovery = false;
  private probingStartup = false;
  private measured?: { at: number; viewerDecodedFps: number; viewerReceivedBps: number };

  constructor(private ceiling: Budget) { this.budget = ceiling; }
  resetGeneration(): void {
    this.previous = undefined; this.previousLocal = undefined; this.measured = undefined; this.healthyMs = 0;
  }

  startProbe(viewers: number): void {
    // Two initial 63KB IDRs overwhelmed the shared cold uplink in the relay trace. Divide the
    // initial probe across viewers, without changing frame cadence or dimensions.
    const initial = Math.min(this.ceiling.wireBps, Math.floor(4_000_000 / viewers));
    this.budget = softwareBudget(initial, 1);
    this.probingStartup = true;
  }
  shareUnconfirmedProbe(viewers: number): void {
    if (this.probingStartup && this.lastProbe === -Infinity) this.startProbe(viewers);
  }

  setCeiling(ceiling: Budget): void {
    if (ceiling.wireBps === this.ceiling.wireBps) return;
    const unrestricted = this.budget.videoBps === this.ceiling.videoBps;
    this.ceiling = ceiling;
    if (unrestricted || this.budget.wireBps >= ceiling.wireBps) {
      this.budget = unrestricted ? ceiling : { wireBps: ceiling.wireBps, videoBps: Math.min(ceiling.videoBps, this.budget.videoBps) };
    }
  }

  observe(current: DeliverySample): void {
    const previous = this.previous;
    if (!previous || current.at - previous.at > 3000 || current.sentBytes < previous.sentBytes
      || current.receivedBytes < previous.receivedBytes || current.decodedFrames < previous.decodedFrames) {
      this.previous = current; this.measured = undefined; this.healthyMs = 0; return;
    }
    const elapsed = current.at - previous.at;
    if (elapsed < 800) return;
    this.previous = current;
    const encoded = current.encodedFrames - previous.encodedFrames, decoded = current.decodedFrames - previous.decodedFrames;
    const sent = current.sentBytes - previous.sentBytes, received = current.receivedBytes - previous.receivedBytes;
    const deliveredBps = received * 8000 / elapsed;
    this.measured = { at: current.at, viewerDecodedFps: decoded * 1000 / elapsed, viewerReceivedBps: deliveredBps };
    if (current.effectiveVideoBps !== undefined && current.effectiveVideoBps !== this.budget.videoBps) { this.healthyMs = 0; return; }
    if (encoded * 1000 < 15 * elapsed) { this.healthyMs = 0; return; }
    const missingBytes = sent - received > Math.max(24 * 1024, sent * 0.25);
    const senderDrops = current.droppedFrames > previous.droppedFrames && deliveredBps < this.budget.wireBps * 0.7;
    if (decoded < encoded * 0.8 && (missingBytes || senderDrops)) {
      this.reduce(deliveredBps, current.at);
      return;
    }
    // Probe up only while there is real motion, frames are arriving, and the encoder is using its allocation.
    if (decoded < encoded * 0.85 || deliveredBps < this.budget.videoBps * 0.6) { this.healthyMs = 0; return; }
    this.probe(current.at, elapsed, this.probingStartup ? 2000 : this.probeDelay);
  }

  observeLocal(current: LocalQueueSample): void {
    const previous = this.previousLocal;
    this.previousLocal = current;
    if (!previous || current.sentBytes < previous.sentBytes) return;
    const elapsed = current.at - previous.at;
    if (elapsed < 800 || elapsed > 3000) { this.healthyMs = 0; return; }
    if (current.effectiveVideoBps !== undefined && current.effectiveVideoBps !== this.budget.videoBps) { this.healthyMs = 0; return; }
    const frames = current.encodedFrames - previous.encodedFrames, submitted = current.sentFrames - previous.sentFrames;
    if (frames * 1000 < 15 * elapsed) { this.healthyMs = 0; return; }
    const drain = Math.max(0, current.sentBytes - previous.sentBytes + previous.bufferedBytes - current.bufferedBytes) * 8000 / elapsed;
    // Old viewers cannot report arrival. Only act on observable SCTP queue backlog plus failed submissions.
    const highWater = Math.max(24 * 1024, this.budget.wireBps * 0.1 / 8);
    if (submitted < frames * 0.8 && current.droppedFrames > previous.droppedFrames && current.bufferedBytes >= highWater) {
      this.reduce(drain, current.at); return;
    }
    if (submitted >= frames * 0.9 && current.droppedFrames === previous.droppedFrames
      && current.bufferedBytes < highWater / 2 && drain >= this.budget.videoBps * 0.6) {
      this.probe(current.at, elapsed, Math.max(6000, this.probeDelay));
    } else this.healthyMs = 0;
  }

  private reduce(deliveredBps: number, at: number): void {
    this.healthyMs = 0;
    if (at - this.lastChange < 2000 && this.lastChange !== this.lastProbe) return;
    const floor = Math.min(500_000, this.ceiling.wireBps);
    const next = Math.floor(Math.max(floor, this.budget.wireBps / 4, Math.min(this.budget.wireBps * 0.75, deliveredBps)));
    if (next >= this.budget.wireBps) return;
    this.budget = softwareBudget(next, 1); this.correction(at);
  }
  private probe(at: number, elapsed: number, minimumHealthyMs: number): void {
    this.healthyMs += elapsed;
    if (this.healthyMs < minimumHealthyMs) return;
    this.inRecovery = false;
    if (this.budget.videoBps >= this.ceiling.videoBps) { this.probingStartup = false; return; }
    const factor = this.probingStartup ? 2.25 : 1.7;
    const nextWire = Math.ceil(this.budget.wireBps * factor);
    const budget = nextWire >= this.ceiling.wireBps * 0.9 ? this.ceiling : softwareBudget(nextWire, 1);
    const keyLimited = this.budget.videoBps < softwareBudget(this.budget.wireBps, 1).videoBps;
    this.budget = keyLimited ? { ...budget, videoBps: Math.min(budget.videoBps, Math.ceil(this.budget.videoBps * factor)) } : budget;
    if (this.budget.videoBps >= this.ceiling.videoBps) this.probingStartup = false;
    this.lastChange = this.lastProbe = at; this.healthyMs = 0;
  }
  viewerRates(at: number): { viewerDecodedFps: number; viewerReceivedBps: number } | undefined {
    if (!this.measured || at - this.measured.at >= 3000) return undefined;
    return { viewerDecodedFps: this.measured.viewerDecodedFps, viewerReceivedBps: this.measured.viewerReceivedBps };
  }

  oversizedKey(bytes: number, at: number): void {
    // A frame larger than the pacer's entire deadline can never be transmitted, including retries.
    // Re-encode a smaller IDR at the same resolution, retaining the available pacing bandwidth.
    const limit = this.budget.wireBps * 0.15 / (8 * 1.12);
    if (bytes <= limit || at - this.lastChange < 1000) return;
    const videoBps = Math.max(100_000, Math.floor(this.budget.videoBps * 0.85 * limit / bytes));
    if (videoBps >= this.budget.videoBps) return;
    this.budget = { ...this.budget, videoBps }; this.correction(at);
  }

  private correction(at: number): void {
    if (!this.inRecovery) this.recoveryUntil = at + 3000;
    if (at - this.lastProbe < 2500) this.probeDelay = Math.min(30_000, this.probeDelay * 2);
    this.probingStartup = false; this.healthyMs = 0;
    this.lastChange = at; this.inRecovery = true;
  }
}
