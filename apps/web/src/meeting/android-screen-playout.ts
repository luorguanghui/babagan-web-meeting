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

  get requestedVideoMs(): number | undefined { return this.video ? this.target : undefined; }

  attach(receiver: RTCRtpReceiver): void {
    this.clearTiming();
    if (receiver.track.kind === 'audio') {
      this.audio = receiver;
      this.originalAudio = receiver.jitterBufferTarget;
      return;
    }
    this.restoreVideo();
    this.video = receiver;
    this.original = receiver.jitterBufferTarget;
    this.setTarget(initialVideoMs);
  }

  observe(report: RTCStatsReport): void {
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
    if (this.extraAudio && difference < -12) {
      this.restoreAudio();
      return;
    }
    this.lateVideo = difference > 45 && this.target === minimumVideoMs ? this.lateVideo + 1 : 0;
    if (this.lateVideo >= 3) {
      const target = Math.min(180, Math.round(audioMs + difference - 15));
      if (target > audioMs && target > (this.audio.jitterBufferTarget ?? 0)) {
        try { this.audio.jitterBufferTarget = target; this.extraAudio = true; }
        catch { /* A read-only receiver still plays with the browser's own protections. */ }
      }
      this.lateVideo = 0;
    }
    if (this.extraAudio) return;
    if (Math.abs(difference) < 8) return;
    // Move by at most one 60 Hz frame per observation, without chasing
    // sub-frame differences or accumulating debt beyond the requested range.
    const step = Math.max(-16, Math.min(16, Math.round(difference * .45)));
    const target = Math.max(minimumVideoMs, Math.min(maximumVideoMs, this.target - step));
    if (target !== this.target) this.setTarget(target);
  }

  reset(): void {
    this.restoreVideo();
    this.clearTiming();
    this.audio = undefined;
  }

  private clearTiming(): void {
    this.restoreAudio();
    if (this.video && this.target !== initialVideoMs) this.setTarget(initialVideoMs);
    this.previous = undefined;
    this.anchor = undefined;
    this.intervals = 0;
  }

  private restoreAudio(): void {
    this.lateVideo = 0;
    if (!this.extraAudio || !this.audio) return;
    try { this.audio.jitterBufferTarget = this.originalAudio; } catch { /* Receiver already closed. */ }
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
