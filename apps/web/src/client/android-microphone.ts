import { TrackEvent, type LocalAudioTrack } from 'livekit-client';
import type { ClientHost } from './host-bridge.js';

/** Recheck the actual microphone after WebView changes routing or replaces its track.
 * Never create a second recorder or touch the independent playback-capture track. */
export function watchAndroidMicrophone(host: ClientHost, local: LocalAudioTrack, limited: (value: boolean) => void) {
  let disposed = false, running = false, pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let route: unknown;
  let attempted: { track: MediaStreamTrack; route: unknown } | undefined;
  const inspect = async () => {
    if (disposed) return;
    if (running) { pending = true; return; }
    const track = local.mediaStreamTrack;
    if (!track || track.readyState !== 'live' || local.isMuted) return;
    running = true;
    try {
      const disabled = () => {
        const settings = track.getSettings();
        return settings.echoCancellation === false || settings.noiseSuppression === false;
      };
      // A device that cannot apply AEC/NS may emit another route event as
      // constraints are set. Do not repeatedly reconfigure the same live input.
      if (!disabled()) attempted = undefined;
      else if (attempted?.track !== track || attempted.route !== route) {
        attempted = { track, route };
        try {
          await track.applyConstraints({ ...track.getConstraints(), echoCancellation: true, noiseSuppression: true, autoGainControl: false });
        } catch { /* A rejected optional constraint must never stop the microphone. */ }
      }
      if (!disposed && local.mediaStreamTrack === track && !local.isMuted) limited(disabled());
    } catch { /* Unknown settings are not a confirmed failure. */ }
    finally {
      running = false;
      if (pending) { pending = false; schedule(); }
    }
  };
  const schedule = () => {
    if (disposed) return;
    clearTimeout(timer);
    timer = setTimeout(() => { void inspect(); }, 350);
  };
  const unsubscribe = host.subscribe(event => {
    if (event.event !== 'audio.routesChanged') return;
    const next = (event.state as { actualDeviceId?: unknown } | undefined)?.actualDeviceId;
    if (next === route) return;
    route = next;
    schedule();
  });
  const resume = () => { if (!document.hidden) schedule(); };
  document.addEventListener('visibilitychange', resume);
  local.on?.(TrackEvent.Restarted, schedule);
  void inspect();
  return () => {
    disposed = true;
    clearTimeout(timer);
    unsubscribe?.();
    local.off?.(TrackEvent.Restarted, schedule);
    document.removeEventListener('visibilitychange', resume);
  };
}
