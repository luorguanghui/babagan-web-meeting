import { ScreenPlayout } from './screen-playout.js';
import type { P2pMediaHealth } from './p2p-media-health.js';
import { summarizeWebRtcStats, type WebRtcStatsSnapshot } from './webrtc-stats.js';

/** Only the native sender's single screen + Opus pair has these two known clocks. */
export function supportsAndroidScreenPlayout(sdp: string): boolean {
  if (typeof RTCRtpReceiver === 'undefined') return false;
  const prototype = RTCRtpReceiver.prototype;
  return !!Object.getOwnPropertyDescriptor(prototype, 'jitterBufferTarget')?.set
    && typeof prototype.getSynchronizationSources === 'function'
    && /^a=rtpmap:\d+ opus\/48000\/2\r?$/im.test(sdp)
    && /^a=rtpmap:\d+ (AV1|H264|H265)\/90000\r?$/im.test(sdp)
    && sdp.split(/\r?\nm=/).some(section => section.startsWith('video ')
      && /^a=(?:ssrc:\d+ )?msid:babagan-screen(?:\s|$)/m.test(section));
}

type Source = Pick<RTCRtpSynchronizationSource, 'source' | 'rtpTimestamp' | 'timestamp'>;
type Anchor = { audio: Source; video: Source; differenceMs: number };

const initialVideoMs = 60;
const minimumVideoMs = 30;
const maximumVideoMs = 300;
const controlAudioMs = 60;
const controlVideoLeadAllowanceMs = 55;
const controlVideoLimitMs = 70;
const controlSyncRecoveryLimitMs = 170;

// The timestamp epochs are random and different for the two RTP streams. Compare
// elapsed media time to elapsed local delivery time, including a 32-bit wrap.
function progress(source: Source, start: Source, ticksPerMs: number): number {
  return ((source.rtpTimestamp - start.rtpTimestamp) | 0) / ticksPerMs
    - (source.timestamp - start.timestamp);
}

/**
 * Keep video aligned to the audio already being played by WebView. Feeding the
 * audio delay back into Chromium's own A/V sync loop would apply it twice.
 * Prefer changing video. WebRTC still handles network jitter, loss and repair.
 */
export class AndroidScreenPlayout {
  private video?: RTCRtpReceiver;
  private audio?: RTCRtpReceiver;
  private original: number | null = null;
  private target = initialVideoMs;
  private originalAudio: number | null = null;
  private extraAudio = false;
  private lateVideo = 0;
  private previous?: WebRtcStatsSnapshot;
  private anchor?: Anchor;
  private intervals = 0;
  private budget?: number;
  private active = false;

  constructor(private readonly policy?: ScreenPlayout) {
    this.budget = policy?.bufferTargetMs;
  }

  setControl(active: boolean, now: number) {
    if (!this.policy) return;
    this.policy.setControl(active, now);
    this.updateBudget(active);
  }

  missingSample(now: number) {
    if (!this.policy) return;
    this.policy.missingSample(now);
    this.updateBudget(this.active);
  }

  private updateBudget(active: boolean): void {
    if (!this.policy) return;
    // An independent video receiver can leave the normal WebRTC repair floor
    // to the engine while dragging. Use the viewing budgets after release.
    const ms = active ? (this.policy.needsRepair ? this.policy.interactiveRepairMs : 0) : this.policy.bufferTargetMs;
    if (this.budget === ms && this.active === active) return;
    this.budget = ms;
    this.active = active;
    // Both RTP clocks belong to the same receivers throughout a grant.
    // Keep the measured phase across budget changes, even if a backlog
    // would prevent establishing a fresh anchor during the transition.
    this.lateVideo = 0;
    this.extraAudio = false;
    this.setTarget(ms);
    this.setAudioTarget(this.audioBudget);
  }

  // With separate RTP clocks the picture can go straight to the screen.
  // Keep three Opus packets of slack across video repair transitions.
  private get audioBudget() {
    return this.active ? controlAudioMs : this.budget ?? this.originalAudio;
  }

  private setAudioTarget(ms: number | null) {
    if (!this.audio) return;
    try { this.audio.jitterBufferTarget = ms; } catch { /* Closed receiver. */ }
  }

  get requestedVideoMs(): number | undefined { return this.video ? this.target : undefined; }

  attach(receiver: RTCRtpReceiver): void {
    if (receiver === this.audio || receiver === this.video) return;
    this.clearTiming();
    if (receiver.track.kind === 'audio') {
      this.setAudioTarget(this.originalAudio);
      this.audio = receiver;
      this.originalAudio = receiver.jitterBufferTarget;
      if (this.budget !== undefined) this.setAudioTarget(this.audioBudget);
      return;
    }
    this.restoreVideo();
    this.video = receiver;
    this.original = receiver.jitterBufferTarget;
    this.setTarget(this.budget ?? initialVideoMs);
  }

  observe(report: RTCStatsReport, active = false, health?: P2pMediaHealth, now = 0): void {
    if (this.policy && health) {
      this.policy.observe(active, health, now);
      this.updateBudget(active);
    }
    if (!this.video || !this.audio) return;
    const current = summarizeWebRtcStats([report], this.previous);
    const at = current.counters.inboundFrames?.timestamp;
    const before = this.previous?.counters.inboundFrames?.timestamp;
    if (at !== undefined && before !== undefined) {
      const elapsed = at - before;
      if (elapsed >= 0 && elapsed < 500) return;
      if (elapsed < 0 || elapsed > 2500) {
        this.clearTiming();
        this.previous = current;
        return;
      }
    }
    const previousAudioMs = this.previous?.receiver?.playout?.audioMs;
    this.previous = current;
    const audioMs = current.receiver?.playout?.audioMs;
    const videoMs = current.receiver?.averageIntervalJitterBufferDelayMs;
    if (audioMs === undefined || videoMs === undefined || audioMs <= 0 || videoMs < 0) return;
    // Connection setup can deliver a burst of queued packets. Don't calibrate against it.
    if (++this.intervals < 3) return;
    let audio: Source | undefined, video: Source | undefined;
    try {
      audio = this.audio.getSynchronizationSources()[0];
      video = this.video.getSynchronizationSources()[0];
    } catch { return; }
    if (!audio || !video || !Number.isFinite(audio.rtpTimestamp) || !Number.isFinite(video.rtpTimestamp)
      || !Number.isFinite(audio.timestamp - video.timestamp) || Math.abs(audio.timestamp - video.timestamp) > 250) return;
    const ref = this.anchor;
    const continuous = ref && ref.audio.source === audio.source && ref.video.source === video.source
      && video.timestamp - ref.video.timestamp < 2500 && audio.timestamp - ref.audio.timestamp < 2500;
    if (!continuous && (previousAudioMs === undefined || Math.abs(audioMs - previousAudioMs) > 10
      || audioMs > 150 || videoMs > 180)) return;
    // The jitter counters stop before decode and presentation. Leave part of a
    // 60 Hz frame for those stages when establishing the initial clock offset.
    let difference = videoMs + 12 - audioMs;
    if (continuous) {
      if (video.timestamp <= ref.video.timestamp || audio.timestamp <= ref.audio.timestamp) return;
      const drift = progress(audio, ref.audio, 48) - progress(video, ref.video, 90);
      if (Math.abs(drift) >= 500) { this.clearTiming(); return; }
      difference = ref.differenceMs + drift;
    }
    if (!Number.isFinite(difference)) return;
    this.anchor = { audio, video, differenceMs: difference };
    // A long video-only detour cannot be corrected by shortening video any
    // further. Wait for repeated evidence, then buffer only the shared Opus
    // track. Always release this preference before adding video delay again.
    const minimum = this.active
      ? (this.policy?.needsRepair ? this.policy.interactiveRepairMs : 0)
      : Math.max(minimumVideoMs, (this.budget ?? initialVideoMs) - 60);
    // If sound falls far behind for multiple frames, permit a bounded
    // correction beyond the drag budget. Trim that extra delay gradually
    // when the clocks meet; clamping it away in one step drops a burst of frames.
    let maximum = this.budget === undefined ? maximumVideoMs : Math.max(200, this.budget);
    if (this.active) {
      maximum = difference < -75 ? controlSyncRecoveryLimitMs : Math.max(controlVideoLimitMs, this.target);
      if (this.target > controlVideoLimitMs && difference >= -controlVideoLeadAllowanceMs && difference <= 8) {
        this.setTarget(Math.max(controlVideoLimitMs, this.target - 6));
        return;
      }
    }
    if (this.extraAudio && difference < -12) {
      this.restoreAudio();
      return;
    }
    this.lateVideo = difference > 45 && this.target === minimum ? this.lateVideo + 1 : 0;
    if (this.lateVideo >= 3) {
      const target = Math.min(this.active ? 65 : 180, Math.round(audioMs + difference - 15));
      if (target > audioMs && target > (this.audio.jitterBufferTarget ?? 0)) {
        try { this.audio.jitterBufferTarget = target; this.extraAudio = true; }
        catch { /* A read-only receiver still plays with the browser's own protections. */ }
      }
      this.lateVideo = 0;
    }
    if (this.extraAudio) return;
    // During control allow a small video lead before adding delay. Positive
    // difference means video is already behind the shared audio.
    if (this.active && difference < 0) difference += Math.min(controlVideoLeadAllowanceMs, -difference);
    if (Math.abs(difference) < 8) return;
    // Correct by one frame per observation. With a continuous RTP clock
    // and a large skew during control, allow two frames to catch up.
    const stepLimit = this.active && continuous && Math.abs(difference) > 100 ? 32 : 16;
    const step = Math.max(-stepLimit, Math.min(stepLimit, Math.round(difference * .45)));
    const target = Math.max(minimum, Math.min(maximum, this.target - step));
    if (target !== this.target) this.setTarget(target);
  }

  reset(): void {
    this.restoreVideo();
    this.clearTiming();
    this.setAudioTarget(this.originalAudio);
    this.audio = undefined;
  }

  private clearTiming(): void {
    this.restoreAudio();
    if (this.video && this.target !== (this.budget ?? initialVideoMs)) this.setTarget(this.budget ?? initialVideoMs);
    this.previous = undefined;
    this.anchor = undefined;
    this.intervals = 0;
  }

  private restoreAudio(): void {
    this.lateVideo = 0;
    if (!this.extraAudio || !this.audio) return;
    this.setAudioTarget(this.audioBudget);
    this.extraAudio = false;
  }

  private setTarget(ms: number): void {
    if (!this.video) return;
    try {
      this.video.jitterBufferTarget = ms;
      this.target = ms;
    } catch { this.restoreVideo(); }
  }

  private restoreVideo(): void {
    if (!this.video) return;
    try { this.video.jitterBufferTarget = this.original; } catch { /* Receiver already closed. */ }
    this.video = undefined;
  }
}
