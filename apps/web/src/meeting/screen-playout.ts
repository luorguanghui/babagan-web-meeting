import { repairPressure } from './p2p-direct-quality.js';
import type { P2pMediaHealth } from './p2p-media-health.js';
import { sameCounter, summarizeWebRtcStats, type WebRtcStatsSnapshot } from './webrtc-stats.js';

type Receiver = { jitterBufferTarget?: number | null; playoutDelayHint?: number | null };
type Hint = { apply(ms: number): void; restore(): void };

// The WebRTC clock still owns synchronisation. Keep hints for the tracks of
// a shared stream together, including on renegotiation and control release.
function hint(receiver: Receiver): Hint | undefined {
  const name = 'jitterBufferTarget' in receiver ? 'jitterBufferTarget'
    : 'playoutDelayHint' in receiver ? 'playoutDelayHint' : undefined;
  if (!name) return;
  const original = receiver[name];
  return {
    apply(ms) { receiver[name] = name === 'jitterBufferTarget' ? ms : ms / 1000; },
    restore() { try { receiver[name] = original; } catch { /* Closed receiver. */ } }
  };
}

export const screenSharePlayoutMs = 120;

export function setSubscriptionDelay(receiver: Receiver | undefined) {
  const setting = receiver && hint(receiver);
  if (!setting) return;
  try { setting.apply(screenSharePlayoutMs); return setting.restore; } catch { return; }
}

/** Browser Cloudflare subscription. Native receivers own their jitter buffers. */
export class CloudflarePlayout {
  private readonly receivers = new Map<RTCRtpReceiver, Hint>();
  private previous?: WebRtcStatsSnapshot;
  private holdUntil = 0;
  private target = screenSharePlayoutMs;

  get requestedVideoMs() {
    return [...this.receivers.keys()].some(receiver => receiver.track?.kind === 'video') ? this.target : undefined;
  }

  attach(receiver: RTCRtpReceiver) {
    if (this.receivers.has(receiver)) return;
    const setting = hint(receiver);
    if (!setting) return;
    try {
      setting.apply(this.target);
      this.receivers.set(receiver, setting);
    } catch { setting.restore(); }
  }

  observe(report?: RTCStatsReport) {
    if (!this.receivers.size) return;
    const previous = this.previous;
    const current = report && summarizeWebRtcStats([report], previous);
    const video = current?.receiver, before = previous?.receiver;
    const frames = current?.counters.inboundFrames, last = previous?.counters.inboundFrames;
    if (frames && last && frames.id === last.id && frames.ssrc === last.ssrc && frames.timestamp === last.timestamp) return;
    this.previous = current;
    if (!video || !before || !frames || !last || !sameCounter(frames, last)
      || frames.timestamp - last.timestamp > 2500 || (video.packetsReceived ?? 0) < (before.packetsReceived ?? 0)) {
      this.holdUntil = 0;
      this.setTarget(screenSharePlayoutMs);
      return;
    }
    const at = frames.timestamp;
    // Successful RTX can hide a packet gap from the net loss counter.
    const pressure = (video.packetsLost ?? 0) > (before.packetsLost ?? Infinity)
      || (video.nackCount ?? 0) - (before.nackCount ?? Infinity) >= 3;
    if (pressure || (video.retransmittedBytes ?? 0) > (before.retransmittedBytes ?? Infinity)) {
      const impaired = pressure || (video.freezeCount ?? 0) > (before.freezeCount ?? Infinity)
        || (video.audioConcealmentEvents ?? 0) > (before.audioConcealmentEvents ?? Infinity);
      const rtt = video.roundTripTimeMs || 150;
      const budget = rtt + 50 + 2 * Math.min(60, video.jitterMs ?? 0);
      this.holdUntil = Math.max(this.holdUntil, at + (impaired ? 8000 : 4000));
      this.setTarget(Math.min(500, Math.max(this.target, 10 * Math.ceil(budget / 10))));
    } else if (at > this.holdUntil && this.target > screenSharePlayoutMs) {
      // Release 20 ms per healthy second, even when a stats panel or a
      // handover samples the same connection more frequently.
      const steps = Math.floor((at - this.holdUntil) / 250);
      this.holdUntil += steps * 250;
      this.setTarget(Math.max(screenSharePlayoutMs, this.target - 5 * steps));
    }
  }

  private setTarget(ms: number) {
    if (this.target === ms) return;
    this.target = ms;
    try { for (const setting of this.receivers.values()) setting.apply(ms); }
    catch { this.close(); }
  }

  close() {
    for (const setting of this.receivers.values()) setting.restore();
    this.receivers.clear();
    this.previous = undefined;
    this.holdUntil = 0;
    this.target = screenSharePlayoutMs;
  }
}

export function needsScreenRepair(previous: P2pMediaHealth, current: P2pMediaHealth, elapsed: number) {
  const audio = current.inboundAudio, before = previous.inboundAudio;
  const lost = (audio?.packetsLost ?? 0) - (before?.packetsLost ?? 0);
  // Native transport counters precede RED. Back off on actual playout
  // damage even when it appears one stats sample after the wire loss.
  const repaired = (audio?.recoveredPackets ?? NaN) - (before?.recoveredPackets ?? NaN);
  const missing = (audio?.unrecoveredPackets ?? NaN) - (before?.unrecoveredPackets ?? NaN);
  const late = (audio?.latePackets ?? NaN) - (before?.latePackets ?? NaN);
  // A delayed original is counted as late even if its RED copy played.
  const covered = repaired >= Math.max(lost, 0) && audio?.concealedMs !== undefined && audio.concealedMs === before?.concealedMs
    && (late === 0 || (missing === 0 && repaired >= late));
  return before?.id !== audio?.id || before?.ssrc !== audio?.ssrc
    || missing > 0 || ((lost > 0 || late > 0) && !covered)
    || (audio?.concealedMs ?? 0) > (before?.concealedMs ?? Infinity)
    || (audio?.queueOverruns ?? 0) > (before?.queueOverruns ?? Infinity)
    || (audio?.discarded ?? 0) > (before?.discarded ?? 0)
    || (audio?.jitterMs ?? 0) > 22
    || repairPressure(previous.inboundVideo, current.inboundVideo, elapsed)?.nackPressure === true;
}

export class ScreenPlayout {
  private readonly hints = new Map<string, Hint>();
  private previous?: P2pMediaHealth;
  private raisedUntil = 0;
  private extraUntil = 0;
  private drainUntil = 0;
  private lossSamples = 0;
  private target = 100;
  private active = false;
  private stable = 0;
  private lead = 0;
  private disabled = false;

  private repairRttMs = 0;
  constructor(private readonly android = false) {}

  get needsRepair() { return this.active && this.target === 80; }
  get interactiveRepairMs() { return Math.min(100, Math.max(48, this.repairRttMs)); }
  get bufferTargetMs() { return this.target; }
  get requestedVideoMs() { return this.hints.has('video') ? this.target - this.lead : undefined; }

  attach(receiver: RTCRtpReceiver) {
    if (this.disabled) return;
    const kind = receiver.track.kind;
    this.hints.get(kind)?.restore();
    const setting = hint(receiver);
    if (!setting) { this.reset(); return; }
    this.hints.set(kind, setting);
    this.previous = undefined;
    this.stable = this.lead = 0;
    this.clearRepair();
    this.target = this.active ? 45 : 100;
    try { for (const current of this.hints.values()) current.apply(this.target); } catch { this.reset(); }
  }

  observe(active: boolean, health: P2pMediaHealth, now: number) {
    if (this.disabled) return;
    const prev = this.previous;
    const video = health.inboundVideo, before = prev?.inboundVideo;
    this.previous = health;
    if (prev && before && video && (prev.pairCounterId ?? prev.pairId) === (health.pairCounterId ?? health.pairId)
      && before.id === video.id && before.ssrc === video.ssrc) {
      const elapsed = video.timestamp - before.timestamp;
      const received = health.packetsReceived - prev.packetsReceived;
      const lost = health.packetsLost - prev.packetsLost;
      const loss = received >= 20 && lost > 0 ? lost / (received + lost) : 0;
      const frozen = health.freezeCount > prev.freezeCount;
      const recovered = (video.retransmittedPackets ?? NaN) - (before.retransmittedPackets ?? NaN);
      // Successful RTX can mask loss in the cumulative loss counter. Give a round trip
      // time to complete, only for the affected route and a bounded recovery window.
      const rtxBusy = this.android && received >= 20 && recovered >= 3 && recovered / received >= .04;
      const impaired = rtxBusy || needsScreenRepair(prev, health, elapsed) || frozen || (video.jitterMs ?? 0) > 22 || loss >= .03;
      if (this.android && impaired && elapsed >= 400 && elapsed <= 2500) {
        const rtt = health.iceRoundTripTimeMs ?? health.remoteRoundTripTimeMs;
        this.repairRttMs = rtt !== undefined && Number.isFinite(rtt) && rtt > 0
          ? Math.min(220, Math.ceil(rtt + Math.min(40, video.jitterMs ?? 0) + 12)) : 0;
      }
      if (impaired) this.raisedUntil = now + 6000;
      if (!active && elapsed >= 400 && elapsed <= 2500) {
        // Delays are cumulative seconds. A few frames at a very long delay
        // matter too, especially when throughput has already fallen to 3 fps.
        const frames = (video.jitterBufferEmittedCount ?? NaN) - (before.jitterBufferEmittedCount ?? NaN);
        const delay = (video.jitterBufferDelay ?? NaN) - (before.jitterBufferDelay ?? NaN);
        const queuedMs = frames > 0 && delay >= 0 ? 1000 * delay / frames : 0;
        if (queuedMs >= 300) {
          this.drainUntil = now + 5000;
          this.extraUntil = 0;
        }
        const heavy = loss >= .08 || (impaired && (frozen || (video.jitterMs ?? 0) > 40
          || repairPressure(before, video, elapsed)?.nackPressure));
        this.lossSamples = heavy && now >= this.drainUntil ? Math.min(2, this.lossSamples + 1) : 0;
        if (this.lossSamples === 2) this.extraUntil = now + 3000;
      } else if (elapsed > 2500 || elapsed <= 0) this.lossSamples = 0;
      // A smaller video target is permitted only with fresh, aligned clocks.
      // Hysteresis avoids oscillating when the requested lead takes effect.
      const aligned = Math.abs(health.videoLeadMs ?? Infinity) <= (this.lead ? 24 : 8);
      if (active === this.active && elapsed > 0 && elapsed < 400 && now >= this.raisedUntil
        && aligned && !lost && health.path === 'direct' && (video.jitterMs ?? Infinity) <= 10) {
        this.previous = prev;
        return;
      }
      this.stable = active && health.path === 'direct' && aligned && lost === 0 && received >= 20
        && now >= this.raisedUntil && elapsed >= 400 && elapsed <= 2500 && health.framesDecoded > prev.framesDecoded
        && (health.inboundVideo?.jitterMs ?? Infinity) <= 10 && this.hints.has('audio') ? this.stable + 1 : 0;
    } else {
      this.stable = 0;
      if (prev) this.clearRepair();
    }
    this.setControl(active, now);
  }

  private clearRepair() {
    this.raisedUntil = this.extraUntil = this.drainUntil = this.lossSamples = this.repairRttMs = 0;
  }

  missingSample(now: number) {
    this.previous = undefined;
    this.stable = this.lossSamples = 0;
    this.setControl(this.active, now);
  }

  setControl(active: boolean, now: number) {
    if (this.disabled) return;
    if (active !== this.active) this.stable = this.lossSamples = this.extraUntil = this.drainUntil = 0;
    this.active = active;
    const repair = now < this.raisedUntil;
    // Use absolute targets, never increase an existing receiver preference
    // by a delta. Let the browser drain both tracks before allowing repair.
    if (!repair) this.repairRttMs = 0;
    const normal = now < this.extraUntil ? 180 : repair ? 140 : 100;
    const viewing = now < this.drainUntil ? 60 : this.android && repair ? Math.max(this.repairRttMs, normal) : normal;
    const target = active ? (repair ? 80 : 45) : viewing;
    const lead = active && !repair && this.stable >= 3 ? 16 : 0;
    if (this.target === target && this.lead === lead) return;
    this.target = target;
    this.lead = lead;
    try { for (const [kind, setting] of this.hints) setting.apply(kind === 'video' ? target - lead : target); }
    catch { this.reset(); } // Never leave a unilateral override on the other track.
  }

  reset() {
    this.disabled = true;
    for (const setting of this.hints.values()) setting.restore();
    this.hints.clear();
  }
}
