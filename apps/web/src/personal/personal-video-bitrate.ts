import type { PersonalSignal } from '@meeting/contracts';

export type PersonalVideoLoss = Extract<PersonalSignal, { type: 'video-loss' }>;

/** A personal viewing ceiling complements the sender's congestion controller. */
export class PersonalVideoBitrate {
  private readonly floor: number;
  private ceiling: number;
  private lostWindows = 0;
  private cleanWindows = 0;
  private lastAt?: number;
  private generation?: string;

  constructor(private readonly requested: number) {
    this.ceiling = requested;
    this.floor = Math.min(requested, 4_000_000);
  }

  observe(sample: PersonalVideoLoss, at: number): number | undefined {
    if (this.lastAt !== undefined && at - this.lastAt < 1_500) return;
    if (sample.generation !== this.generation || (this.lastAt !== undefined && at - this.lastAt > 5_000)) {
      this.lostWindows = this.cleanWindows = 0;
    }
    this.lastAt = at;
    this.generation = sample.generation;
    const packets = sample.lost + sample.received;
    if (packets < 120) {
      this.lostWindows = this.cleanWindows = 0;
      return;
    }
    const loss = sample.lost / packets;
    this.lostWindows = loss >= 0.02 ? this.lostWindows + 1 : 0;
    this.cleanWindows = loss <= 0.005 ? this.cleanWindows + 1 : 0;
    let next = this.ceiling;
    if (this.lostWindows >= 3) {
      // Base the first reduction on actual delivery as well as the requested
      // ceiling. At a 15 Mbps cap an 8 Mbps path should not step down to 11 Mbps.
      next = Math.max(this.floor, Math.min(Math.floor(next * 0.75), Math.floor(sample.receivedBitsPerSecond * 0.9)));
      this.lostWindows = 0;
    } else if (this.cleanWindows >= 10) {
      next = Math.min(this.requested, next + 1_000_000);
      this.cleanWindows = 0;
    }
    if (next === this.ceiling) return;
    this.ceiling = next;
    return next;
  }
}
