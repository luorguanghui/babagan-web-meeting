import type { P2pMediaHealth } from './p2p-media-health.js';

interface PlaybackHints {
  jitterBufferTarget?: number | null;
  playoutDelayHint?: number | null;
}

interface NativePlayback {
  setInteractivePlayout(enabled: boolean): void;
}

/** Requests the runtime's minimum buffer for a stable interactive video receiver. */
export class InteractiveVideoPlayout {
  private readonly configure?: (enabled: boolean) => void;
  private previous?: P2pMediaHealth;
  private healthy = 0;
  private applied = false;
  private unsupported = false;

  constructor(receiver: PlaybackHints | NativePlayback) {
    if ('setInteractivePlayout' in receiver) {
      this.configure = enabled => receiver.setInteractivePlayout(enabled);
    } else {
      const key = 'jitterBufferTarget' in receiver ? 'jitterBufferTarget'
        : 'playoutDelayHint' in receiver ? 'playoutDelayHint' : undefined;
      if (key) {
        const original = receiver[key] ?? null;
        this.configure = enabled => { receiver[key] = enabled ? 0 : original; };
      }
    }
  }

  observe(interactive: boolean, health: P2pMediaHealth): void {
    if (!this.configure || this.unsupported) return;
    const current = health.inboundVideo;
    if (!interactive || health.path !== 'direct' || !health.pairId || !current
      || current.jitterMs === undefined || current.jitterMs > 10) {
      this.reset();
      return;
    }

    const previous = this.previous;
    const previousVideo = previous?.inboundVideo;
    if (!previous || (previous.pairCounterId ?? previous.pairId) !== (health.pairCounterId ?? health.pairId) || !previousVideo
      || current.id !== previousVideo.id || current.ssrc !== previousVideo.ssrc) {
      this.reset();
      this.previous = health;
      return;
    }
    const elapsed = current.timestamp - previousVideo.timestamp;
    if (elapsed >= 0 && elapsed < 500) return;

    const received = health.packetsReceived - previous.packetsReceived;
    const lost = Math.max(0, health.packetsLost - previous.packetsLost);
    if (this.applied && elapsed <= 2500 && elapsed >= 500 && received >= 0 && received < 20 && lost === 0
      && health.freezeCount === previous.freezeCount) {
      // A static screen may send only periodic keepalive frames until the next input.
      this.previous = health;
      return;
    }
    if (elapsed < 0 || elapsed > 2500 || received < 20 || lost / (received + lost) > 0.005
      || health.framesDecoded <= previous.framesDecoded || health.freezeCount !== previous.freezeCount) this.reset();
    else if (++this.healthy >= 3 && !this.applied) this.setEnabled(true);
    this.previous = health;
  }

  reset(): void {
    this.healthy = 0;
    this.previous = undefined;
    if (this.applied) this.setEnabled(false);
  }

  private setEnabled(enabled: boolean): void {
    try {
      this.configure?.(enabled);
      this.applied = enabled;
    } catch {
      this.applied = false;
      this.unsupported = true;
    }
  }
}
