import type { P2pMediaHealth } from './p2p-media-health.js';

interface PlaybackHints {
  jitterBufferTarget?: number | null;
  playoutDelayHint?: number | null;
}

/** Requests the runtime's minimum buffer for a stable interactive video receiver. */
export class InteractiveVideoPlayout {
  private readonly key?: keyof PlaybackHints;
  private readonly original?: number | null;
  private previous?: P2pMediaHealth;
  private healthy = 0;
  private applied = false;
  private unsupported = false;

  constructor(private readonly receiver: PlaybackHints) {
    this.key = 'jitterBufferTarget' in receiver ? 'jitterBufferTarget'
      : 'playoutDelayHint' in receiver ? 'playoutDelayHint' : undefined;
    if (this.key) this.original = receiver[this.key];
  }

  observe(interactive: boolean, health: P2pMediaHealth): void {
    if (!this.key || this.unsupported) return;
    const current = health.inboundVideo;
    if (!interactive || health.path !== 'direct' || !health.pairId || !current
      || current.jitterMs === undefined || current.jitterMs > 10) {
      this.reset();
      return;
    }

    const previous = this.previous;
    const previousVideo = previous?.inboundVideo;
    if (!previous || previous.pairId !== health.pairId || !previousVideo
      || current.id !== previousVideo.id || current.ssrc !== previousVideo.ssrc) {
      this.reset();
      this.previous = health;
      return;
    }
    const elapsed = current.timestamp - previousVideo.timestamp;
    if (elapsed >= 0 && elapsed < 500) return;

    const received = health.packetsReceived - previous.packetsReceived;
    const lost = Math.max(0, health.packetsLost - previous.packetsLost);
    if (elapsed < 0 || elapsed > 2500 || received < 20 || lost / (received + lost) > 0.005
      || health.framesDecoded <= previous.framesDecoded || health.freezeCount !== previous.freezeCount) this.reset();
    else if (++this.healthy >= 3 && !this.applied) this.setMinimum();
    this.previous = health;
  }

  reset(): void {
    this.healthy = 0;
    this.previous = undefined;
    if (!this.applied || !this.key) return;
    this.applied = false;
    try { this.receiver[this.key] = this.original ?? null; }
    catch { this.unsupported = true; }
  }

  private setMinimum(): void {
    if (!this.key) return;
    try {
      this.receiver[this.key] = 0;
      this.applied = true;
    } catch { this.unsupported = true; }
  }
}
