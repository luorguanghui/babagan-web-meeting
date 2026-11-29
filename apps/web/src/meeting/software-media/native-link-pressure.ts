export interface FragmentBurst {
  /** Receiver monotonic time when this burst was observed, in milliseconds. */
  at: number;
  /** Mean receive time minus dispatch time across received fragments, in milliseconds. */
  delayMs: number;
  missing: number;
  total: number;
}

export type LinkPressureKind = 'unknown' | 'congested' | 'random-loss';
type LinkPressure = { kind: LinkPressureKind; correlation?: number };

const WINDOW_MS = 4000;
const MAX_BURSTS = 240;
const MIN_BURSTS = 12;
const MIN_LOSSY_BURSTS = 3;
const MAX_LATEST_LOSS_AGE_MS = 2000;

export class NativeLinkPressure {
  private readonly bursts: FragmentBurst[] = [];

  record(burst: FragmentBurst): void {
    const { at, delayMs, missing, total } = burst;
    if (!Number.isFinite(at) || !Number.isFinite(delayMs)
      || !Number.isSafeInteger(missing) || !Number.isSafeInteger(total) || missing < 0 || missing >= total) return;
    if (this.bursts.length === MAX_BURSTS) this.bursts.shift();
    this.bursts.push({ at, delayMs, missing, total });
  }

  current(at: number): LinkPressure {
    const recent = this.bursts.filter(burst => burst.at >= at - WINDOW_MS && burst.at <= at);
    if (recent.length < MIN_BURSTS) return { kind: 'unknown' };

    // Receiver and sender monotonic clocks can have different origins.
    const delayOrigin = recent[0].delayMs;
    const lossOrigin = recent[0].missing / recent[0].total;
    let meanDelay = 0;
    let meanLoss = 0;
    let lossyBursts = 0;
    let latestLossAt = -Infinity;
    let missingFragments = 0;
    let totalFragments = 0;
    for (const burst of recent) {
      meanDelay += burst.delayMs - delayOrigin;
      meanLoss += burst.missing / burst.total - lossOrigin;
      missingFragments += burst.missing;
      totalFragments += burst.total;
      if (burst.missing > 0) {
        lossyBursts++;
        latestLossAt = Math.max(latestLossAt, burst.at);
      }
    }
    if (lossyBursts < MIN_LOSSY_BURSTS || at - latestLossAt > MAX_LATEST_LOSS_AGE_MS) return { kind: 'unknown' };
    meanDelay /= recent.length;
    meanLoss /= recent.length;

    let delaySquares = 0;
    let lossSquares = 0;
    let crossProducts = 0;
    for (const burst of recent) {
      const delay = (burst.delayMs - delayOrigin) - meanDelay;
      const loss = (burst.missing / burst.total - lossOrigin) - meanLoss;
      delaySquares += delay * delay;
      lossSquares += loss * loss;
      crossProducts += delay * loss;
    }
    if (!Number.isFinite(delaySquares)) return { kind: 'unknown' };
    const pearson = crossProducts / Math.sqrt(delaySquares) / Math.sqrt(lossSquares);
    if (!Number.isFinite(pearson)) return { kind: 'unknown' };

    const correlation = Math.max(-1, Math.min(1, pearson));
    const delayStandardDeviationMs = Math.sqrt(delaySquares / recent.length);
    const lossRate = missingFragments / totalFragments;
    if (correlation >= 0.5 && delayStandardDeviationMs >= 5) return { kind: 'congested', correlation };
    if (Math.abs(correlation) <= 0.25 && delayStandardDeviationMs <= 8 && lossRate <= 0.1) {
      return { kind: 'random-loss', correlation };
    }
    return { kind: 'unknown', correlation };
  }

  reset(): void {
    this.bursts.length = 0;
  }
}
