import { afterEach, expect, it, vi } from 'vitest';
import type { LocalAudioTrack } from 'livekit-client';
import type { ClientHostEvent } from '@meeting/contracts';
import type { ClientHost } from './host-bridge.js';
import { watchAndroidMicrophone } from './android-microphone.js';

afterEach(() => vi.useRealTimers());

function setup() {
  vi.useFakeTimers();
  let notify!: (event: ClientHostEvent) => void;
  const unsubscribe = vi.fn();
  const host: ClientHost = { platform: 'android', request: vi.fn(), subscribe: fn => { notify = fn; return unsubscribe; } };
  const limited = vi.fn();
  const track = { readyState: 'live', getSettings: vi.fn<() => MediaTrackSettings>(() => ({ noiseSuppression: true })),
    getConstraints: () => ({ channelCount: 1 }), applyConstraints: vi.fn<MediaStreamTrack['applyConstraints']>(async () => {}) };
  const local = { mediaStreamTrack: track, isMuted: false };
  const stop = watchAndroidMicrophone(host, local as unknown as LocalAudioTrack, limited);
  const route = (id: string) => notify({ v: 1, event: 'audio.routesChanged', state: { actualDeviceId: id } });
  return { track, route, stop, limited, unsubscribe, local };
}

it('repairs an explicitly disabled setting on the current microphone and coalesces route changes', async () => {
  const h = setup();
  h.track.getSettings.mockReturnValueOnce({ echoCancellation: false }).mockReturnValue({ noiseSuppression: true, echoCancellation: true });
  h.route('speaker'); h.route('usb'); h.route('usb');
  await vi.advanceTimersByTimeAsync(500);
  expect(h.track.applyConstraints).toHaveBeenCalledExactlyOnceWith({ channelCount: 1, echoCancellation: true,
    noiseSuppression: true, autoGainControl: false });
  expect(h.limited).toHaveBeenLastCalledWith(false);
  h.stop();
  expect(h.unsubscribe).toHaveBeenCalledOnce();
});

it('does not keep reconfiguring a live microphone after an unsupported route change', async () => {
  const h = setup();
  h.track.getSettings.mockReturnValue({ echoCancellation: false });
  h.track.applyConstraints.mockRejectedValue(new Error('unsupported'));
  h.route('bluetooth');
  await vi.advanceTimersByTimeAsync(450);
  h.route('bluetooth');
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(450);
  expect(h.track.applyConstraints).toHaveBeenCalledOnce();
  expect(h.limited).toHaveBeenLastCalledWith(true);
  h.route('speaker');
  await vi.advanceTimersByTimeAsync(450);
  expect(h.track.applyConstraints).toHaveBeenCalledTimes(2);
  h.stop();
});

it('keeps the mic live on rejection, warns only for explicit failure, cancels stale retries', async () => {
  const h = setup();
  h.track.getSettings.mockReturnValue({});
  h.route('headset');
  await vi.advanceTimersByTimeAsync(400);
  expect(h.track.applyConstraints).not.toHaveBeenCalled();
  h.track.getSettings.mockReturnValue({ noiseSuppression: false });
  h.track.applyConstraints.mockRejectedValueOnce(new Error('unsupported'));
  h.route('speaker');
  await vi.advanceTimersByTimeAsync(400);
  expect(h.limited).toHaveBeenLastCalledWith(true);
  h.route('earpiece');
  h.stop();
  await vi.advanceTimersByTimeAsync(400);
  expect(h.track.applyConstraints).toHaveBeenCalledOnce();
  expect(h.track.readyState).toBe('live');
});
