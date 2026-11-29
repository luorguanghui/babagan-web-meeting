import { framedMediaBytes, MEDIA_DEADLINE_MS, NATIVE_KEYFRAME_DEADLINE_MS, softwareBudget } from './protocol.js';
import { minimumMediaWireBps } from './channel-sender.js';
import type { LinkPressureKind } from './native-link-pressure.js';

type Budget = ReturnType<typeof softwareBudget>;
export interface DeliverySample {
  at: number; encodedFrames: number; decodedFrames: number; sentBytes: number; receivedBytes: number; droppedFrames: number;
  effectiveVideoBps?: number; bufferedBytes?: number; encodedBytes?: number;
  pressure?: LinkPressureKind;
}
interface LocalQueueSample {
  at: number; encodedFrames: number; sentFrames: number; sentBytes: number; bufferedBytes: number; droppedFrames: number;
  effectiveVideoBps?: number;
}
const queueHighWater = (wireBps: number) => Math.max(24 * 1024, wireBps * 0.1 / 8);

/** Per-viewer feedback. SCTP can accept megabytes that have not reached the receiver. */
export class NativeDeliveryRate {
  budget: Budget;
  recoveryUntil?: number;
  private previous?: DeliverySample;
  private previousLocal?: LocalQueueSample;
  private lastChange = -Infinity;
  private lastProbe = -Infinity;
  private videoProbe?: { bitrate: number; effectiveAt?: number };
  private lastKeyProbe = -Infinity;
  private probeDelay = 3000;
  private healthyMs = 0;
  private healthyPeakEncodedBps = 0;
  private localPressureMs = 0;
  private inRecovery = false;
  private probingStartup = false;
  private repairEligibleAt = -Infinity;
  private measured?: { at: number; viewerDecodedFps: number; viewerReceivedBps: number };

  constructor(private ceiling: Budget) { this.budget = ceiling; }
  resetGeneration(): void {
    this.previous = undefined; this.previousLocal = undefined; this.measured = undefined; this.resetHealthyInterval();
    this.localPressureMs = 0;
    this.repairEligibleAt = -Infinity;
  }

  startProbe(): void {
    const initial = Math.min(this.ceiling.wireBps, 8_000_000);
    this.budget = softwareBudget(initial, 1);
    this.probingStartup = true;
  }

  setCeiling(ceiling: Budget): void {
    if (ceiling.wireBps === this.ceiling.wireBps) return;
    const unrestricted = this.budget.videoBps === this.ceiling.videoBps;
    this.ceiling = ceiling;
    this.resetHealthyInterval();
    this.localPressureMs = 0;
    if (unrestricted || this.budget.wireBps >= ceiling.wireBps) {
      this.budget = unrestricted ? ceiling : { wireBps: ceiling.wireBps, videoBps: Math.min(ceiling.videoBps, this.budget.videoBps) };
    }
    if (this.videoProbe && this.videoProbe.bitrate !== this.budget.videoBps) this.videoProbe = undefined;
  }

  observe(current: DeliverySample): void {
    this.recordEffectiveProbe(current);
    const previous = this.previous;
    if (current.pressure !== 'random-loss') this.repairEligibleAt = -Infinity;
    if (!previous || current.at - previous.at > 3000 || current.sentBytes < previous.sentBytes
      || current.receivedBytes < previous.receivedBytes || current.decodedFrames < previous.decodedFrames) {
      this.repairEligibleAt = -Infinity;
      this.previous = current; this.measured = undefined; this.resetHealthyInterval(); this.localPressureMs = 0; return;
    }
    const elapsed = current.at - previous.at;
    if (elapsed < 800) return;
    this.previous = current;
    const encoded = current.encodedFrames - previous.encodedFrames, decoded = current.decodedFrames - previous.decodedFrames;
    const sent = current.sentBytes - previous.sentBytes, received = current.receivedBytes - previous.receivedBytes;
    const deliveredBps = received * 8000 / elapsed;
    const highWater = queueHighWater(this.budget.wireBps);
    const buffered = current.bufferedBytes ?? 0;
    this.repairEligibleAt = current.pressure === 'random-loss' && sent >= 24 * 1024 && received >= sent * 0.9 && buffered < highWater / 2
      ? current.at : -Infinity;
    this.measured = { at: current.at, viewerDecodedFps: decoded * 1000 / elapsed, viewerReceivedBps: deliveredBps };
    if ((current.effectiveVideoBps ?? 0) > this.budget.videoBps || encoded * 1000 < 15 * elapsed) {
      this.resetHealthyInterval(); this.localPressureMs = 0; return;
    }
    const missingBytes = sent - received > Math.max(24 * 1024, sent * 0.25);
    const senderDrops = current.droppedFrames > previous.droppedFrames;
    const encodedBytes = current.encodedBytes !== undefined && previous.encodedBytes !== undefined
      ? current.encodedBytes - previous.encodedBytes : 0;
    const sameEncoderRate = current.effectiveVideoBps === this.budget.videoBps
      && current.effectiveVideoBps === previous.effectiveVideoBps;
    const encodedBps = sameEncoderRate && encodedBytes > 0 ? encodedBytes * 8000 / elapsed : undefined;
    const queueStalled = senderDrops && deliveredBps < this.budget.wireBps * 0.7
      && buffered >= highWater && (previous.bufferedBytes ?? 0) >= highWater;
    if (decoded < encoded * 0.8 && (missingBytes || queueStalled)) {
      this.localPressureMs = 0;
      this.reduce(deliveredBps, current.at);
      return;
    }
    // A failed upgrade may deliberately leave a lower-rate encoder running.
    // Its link feedback remains valid, but it cannot certify the requested encoder rate.
    if (current.effectiveVideoBps !== undefined && current.effectiveVideoBps !== this.budget.videoBps) {
      this.resetHealthyInterval(); this.localPressureMs = 0; return;
    }
    // When the channel delivers what we submit, low throughput after a local drop
    // can be caused by our own pacing. Reducing the wire budget makes that drop
    // more likely and can make every subsequent keyframe too large.
    const localDeadlineLoss = senderDrops && decoded < encoded * 0.85;
    const encoderOverrun = this.budget.wireBps === this.ceiling.wireBps
      && (encodedBps ?? 0) > this.ceiling.videoBps && decoded < encoded * 0.95;
    if ((localDeadlineLoss || encoderOverrun) && sent > 0 && received >= sent * 0.9 && buffered < highWater / 2) {
      this.localPressureMs += elapsed;
      if (current.at - this.lastChange >= 1000 && this.budget.wireBps < this.ceiling.wireBps) {
        this.raisePacing(this.budget.wireBps * 1.5, current.at);
      } else if (this.localPressureMs >= 1600 && this.budget.wireBps === this.ceiling.wireBps
        && current.at - this.lastChange >= 2000) {
        this.reduceVideo(this.budget.videoBps * 0.8, current.at);
        this.localPressureMs = 0;
      }
      this.resetHealthyInterval();
      return;
    }
    this.localPressureMs = 0;
    // Probe up only while there is real motion, frames are arriving, and the encoder is using its allocation.
    if (decoded < encoded * 0.85 || deliveredBps < this.budget.videoBps * 0.6) { this.resetHealthyInterval(); return; }
    if (current.encodedBytes !== undefined && encodedBps === undefined) {
      this.resetHealthyInterval(); return;
    }
    this.probe(current.at, elapsed, this.probingStartup ? 2000 : this.probeDelay, encodedBps);
  }

  observeLocal(current: LocalQueueSample): void {
    this.recordEffectiveProbe(current);
    const previous = this.previousLocal;
    this.previousLocal = current;
    if (!previous || current.sentBytes < previous.sentBytes) return;
    const elapsed = current.at - previous.at;
    if (elapsed < 800 || elapsed > 3000) { this.resetHealthyInterval(); return; }
    if ((current.effectiveVideoBps ?? 0) > this.budget.videoBps) { this.resetHealthyInterval(); return; }
    const frames = current.encodedFrames - previous.encodedFrames, submitted = current.sentFrames - previous.sentFrames;
    if (frames * 1000 < 15 * elapsed) { this.resetHealthyInterval(); return; }
    const drain = Math.max(0, current.sentBytes - previous.sentBytes + previous.bufferedBytes - current.bufferedBytes) * 8000 / elapsed;
    // Old viewers cannot report arrival. Only act on observable SCTP queue backlog plus failed submissions.
    const highWater = queueHighWater(this.budget.wireBps);
    if (submitted < frames * 0.8 && current.droppedFrames > previous.droppedFrames && current.bufferedBytes >= highWater) {
      this.reduce(drain, current.at); return;
    }
    if ((current.effectiveVideoBps === undefined || current.effectiveVideoBps === this.budget.videoBps)
      && submitted >= frames * 0.9 && current.droppedFrames === previous.droppedFrames
      && current.bufferedBytes < highWater / 2 && drain >= this.budget.videoBps * 0.6) {
      this.probe(current.at, elapsed, Math.max(6000, this.probeDelay));
    } else this.resetHealthyInterval();
  }

  private reduce(deliveredBps: number, at: number): void {
    this.resetHealthyInterval();
    if (at - this.lastChange < 2000 && this.lastChange !== this.lastProbe) return;
    const floor = Math.min(500_000, this.ceiling.wireBps);
    const next = Math.floor(Math.max(floor, this.budget.wireBps / 4, Math.min(this.budget.wireBps * 0.75, deliveredBps)));
    if (next >= this.budget.wireBps) return;
    const budget = softwareBudget(next, 1);
    this.budget = { ...budget, videoBps: Math.min(budget.videoBps, this.budget.videoBps) };
    this.correction(at);
  }
  private probe(at: number, elapsed: number, minimumHealthyMs: number, encodedBps = Infinity): void {
    this.healthyMs += elapsed;
    this.healthyPeakEncodedBps = Math.max(this.healthyPeakEncodedBps, encodedBps);
    if (this.healthyMs < minimumHealthyMs) return;
    this.inRecovery = false;
    const peakEncodedBps = this.healthyPeakEncodedBps;
    this.resetHealthyInterval();
    if (this.budget.videoBps >= this.ceiling.videoBps) { this.probingStartup = false; return; }
    const factor = this.probingStartup ? 2.25 : 1.7;
    const nextWire = Math.ceil(this.budget.wireBps * factor);
    const budget = nextWire >= this.ceiling.wireBps * 0.9 ? this.ceiling : softwareBudget(nextWire, 1);
    const keyLimited = this.budget.videoBps < softwareBudget(this.budget.wireBps, 1).videoBps;
    let videoBps = keyLimited ? Math.min(budget.videoBps, Math.ceil(this.budget.videoBps * factor)) : budget.videoBps;
    if (budget.wireBps === this.ceiling.wireBps && Number.isFinite(peakEncodedBps)) {
      // A recovered decoder cadence alone does not show that more encoded bytes will fit.
      const measuredHeadroom = this.ceiling.videoBps * 0.95 / peakEncodedBps;
      const allowsFullStartup = this.probingStartup && this.budget.videoBps * measuredHeadroom >= this.ceiling.videoBps;
      const maxGrowth = this.budget.videoBps >= this.ceiling.videoBps * 0.75 && !allowsFullStartup ? 1.15 : factor;
      const growth = Math.min(maxGrowth, measuredHeadroom);
      const safeVideoBps = growth >= 1.08 ? Math.floor(this.budget.videoBps * growth) : this.budget.videoBps;
      videoBps = Math.min(videoBps, safeVideoBps);
    }
    if (videoBps === this.budget.videoBps && budget.wireBps === this.budget.wireBps) return;
    if (videoBps > this.budget.videoBps) this.videoProbe = { bitrate: videoBps };
    this.budget = { wireBps: budget.wireBps, videoBps };
    if (this.budget.videoBps >= this.ceiling.videoBps) this.probingStartup = false;
    this.lastChange = this.lastProbe = at;
  }
  viewerRates(at: number): { viewerDecodedFps: number; viewerReceivedBps: number } | undefined {
    if (!this.measured || at - this.measured.at >= 3000) return undefined;
    return { viewerDecodedFps: this.measured.viewerDecodedFps, viewerReceivedBps: this.measured.viewerReceivedBps };
  }

  canRepair(at: number, bufferedBytes: number): boolean {
    return at - this.repairEligibleAt <= 1500 && bufferedBytes < queueHighWater(this.budget.wireBps) / 2;
  }

  oversizedKey(bytes: number, at: number, { maxMessageSize = 0, bufferedBytes = 0, keyframeRecovery = false } = {}): void {
    const deadline = keyframeRecovery ? NATIVE_KEYFRAME_DEADLINE_MS : MEDIA_DEADLINE_MS;
    const minimumWireBps = minimumMediaWireBps(framedMediaBytes(bytes, maxMessageSize, keyframeRecovery), deadline);
    if (minimumWireBps <= this.budget.wireBps) return;
    // An already encoded keyframe can restart delivery if the configured cap
    // can carry it. Leave room for framing and existing pacing work.
    if (minimumWireBps <= this.ceiling.wireBps) {
      if (bufferedBytes < queueHighWater(this.budget.wireBps) / 2 && at - this.lastKeyProbe >= 2000) {
        this.lastKeyProbe = at;
        this.raisePacing(minimumWireBps * 1.25, at);
      }
      return;
    }
    if (at - this.lastChange < 1000) return;
    this.reduceVideo(this.budget.videoBps * 0.85 * this.ceiling.wireBps / minimumWireBps, at);
  }

  private reduceVideo(targetBps: number, at: number): void {
    const videoBps = Math.max(100_000, Math.floor(targetBps));
    if (videoBps >= this.budget.videoBps) return;
    this.budget = { ...this.budget, videoBps }; this.correction(at);
  }

  private raisePacing(wireBps: number, at: number): void {
    const next = Math.min(this.ceiling.wireBps, Math.ceil(wireBps));
    if (next <= this.budget.wireBps) return;
    this.budget = { ...this.budget, wireBps: next };
    this.lastChange = this.lastProbe = at;
    this.resetHealthyInterval();
    this.localPressureMs = 0;
  }

  private correction(at: number): void {
    if (!this.inRecovery) this.recoveryUntil = at + 3000;
    // FFmpeg can continue emitting the old rate while a replacement starts.
    const probeAt = Math.max(this.lastProbe, this.videoProbe?.effectiveAt ?? -Infinity);
    if (at - probeAt < 2500) this.probeDelay = Math.min(30_000, this.probeDelay * 2);
    this.videoProbe = undefined;
    this.probingStartup = false; this.resetHealthyInterval();
    this.lastChange = at; this.inRecovery = true;
  }

  private recordEffectiveProbe({ at, effectiveVideoBps }: Pick<DeliverySample, 'at' | 'effectiveVideoBps'>): void {
    if (this.videoProbe && effectiveVideoBps === this.videoProbe.bitrate) this.videoProbe.effectiveAt ??= at;
  }

  private resetHealthyInterval(): void {
    this.healthyMs = 0;
    this.healthyPeakEncodedBps = 0;
  }
}
