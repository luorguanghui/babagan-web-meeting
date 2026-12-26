import { needsScreenRepair } from './screen-playout.js';
import type { P2pMediaHealth } from './p2p-media-health.js';

interface PlaybackHints {
  jitterBufferTarget?: number | null;
  playoutDelayHint?: number | null;
}

interface NativePlayback {
  setInteractivePlayout(enabled: boolean, active: boolean): void;
}

/** Requests the runtime's minimum buffer for a stable interactive video receiver. */
export class InteractiveVideoPlayout {
  private readonly configure?: (enabled: boolean, active: boolean) => void;
  private readonly native: boolean = false;
  private previous?: P2pMediaHealth;
  private healthy = 0;
  private applied = false;
  private active = false;
  private unsupported = false;

  constructor(receiver: PlaybackHints | NativePlayback, private readonly withAudio = false,
    private readonly allowRelay = false) {
    if ('setInteractivePlayout' in receiver) {
      this.native = true;
      this.configure = (enabled, active) => receiver.setInteractivePlayout(enabled, active);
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
    if (!interactive) { this.reset(); return; }
    const active = this.native;
    if (this.active !== active) this.reset(active);
    const current = health.inboundVideo;
    const skew = health.videoLeadMs;
    // Native control keeps a short Opus reserve across repair transitions.
    // Allow a one-frame change when switching to immediate video, but still
    // back off on larger drift, missing samples or sound leading the picture.
    const aligned = skew !== undefined && skew >= (this.applied ? -40 : -30)
      && skew <= (this.applied ? 90 : 70);
    const eligible = health.path === 'direct' || (this.allowRelay && health.path === 'relay');
    if (!eligible || !health.pairId || !current
      || (this.withAudio && !aligned)
      || current.jitterMs === undefined || current.jitterMs > 10) {
      this.reset(active);
      return;
    }

    const previous = this.previous;
    const previousVideo = previous?.inboundVideo;
    if (!previous || previous.path !== health.path || !previousVideo
      || (previous.pairCounterId ?? previous.pairId) !== (health.pairCounterId ?? health.pairId)
      || current.id !== previousVideo.id || current.ssrc !== previousVideo.ssrc) {
      this.reset(active);
      this.previous = health;
      return;
    }
    const elapsed = current.timestamp - previousVideo.timestamp;
    if (this.withAudio && (elapsed <= 0 || needsScreenRepair(previous, health, elapsed)
      || health.packetsLost > previous.packetsLost)) {
      this.reset(active);
      return;
    }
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
      || health.framesDecoded <= previous.framesDecoded || health.freezeCount !== previous.freezeCount) this.reset(active);
    else if (++this.healthy >= 3 && !this.applied) this.setEnabled(true);
    this.previous = health;
  }

  reset(active = false): void {
    this.healthy = 0;
    this.previous = undefined;
    if (this.applied || this.active !== active) this.setEnabled(false, active);
  }

  private setEnabled(enabled: boolean, active = this.active): void {
    try {
      this.configure?.(enabled, active);
      this.applied = enabled;
      this.active = active;
    } catch {
      this.applied = false;
      this.active = false;
      this.unsupported = true;
    }
  }
}
