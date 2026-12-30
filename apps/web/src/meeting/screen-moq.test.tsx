import { afterEach, describe, expect, it, vi } from 'vitest';
import { MoqMediaError, MoqScreenPublisher } from './screen-moq.js';
import type { ScreenSharePublishOptions } from './screen-share.js';

const connection = { shareId: 'test-share', namespace: 'screen', url: 'https://draft-18.cloudflare.mediaoverquic.com/test-token' };
const options: ScreenSharePublishOptions = { maxBitrate: 5_000_000, frameRate: 30, codec: 'h264', degradationPreference: 'maintain-framerate' };
const stream = {} as MediaStream;

function setup() {
  let disconnect!: () => void;
  const media = { close: vi.fn(), closed: new Promise<void>(resolve => { disconnect = resolve; }), hasSentVideo: vi.fn(() => false) };
  const api = { publish: vi.fn(async () => connection), ready: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  const open = vi.fn(async () => media);
  const failed = vi.fn();
  return { api, disconnect, media, open, failed, publisher: new MoqScreenPublisher(api, open, failed) };
}

afterEach(() => vi.useRealTimers());

describe('MoQ screen publication', () => {
  it('repairs an acknowledged but empty publication only on sustained viewer demand', async () => {
    vi.useFakeTimers();
    const f = setup();
    await f.publisher.start(stream, options);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(f.failed).not.toHaveBeenCalled();
    f.publisher.viewerTransport('first', 'peer');
    f.publisher.viewerTransport('first', 'sfu');
    await vi.advanceTimersByTimeAsync(5_000);
    f.publisher.viewerTransport('first', 'peer');
    f.publisher.viewerTransport('second', 'peer');
    expect(f.failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    f.publisher.viewerTransport('first', 'peer');
    f.publisher.viewerTransport('second', 'peer');
    expect(f.failed).toHaveBeenCalledExactlyOnceWith('no-video');
    expect(f.api.stop).toHaveBeenCalledOnce();
  });

  it('leaves a working stream alone when one viewer requires TURN', async () => {
    vi.useFakeTimers();
    const f = setup();
    await f.publisher.start(stream, options);
    await vi.advanceTimersByTimeAsync(15_000);
    f.publisher.viewerTransport('mobile', 'peer');
    f.media.hasSentVideo.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(5_000);
    f.publisher.viewerTransport('mobile', 'peer');
    expect(f.failed).not.toHaveBeenCalled();
    await f.publisher.close();
  });

  it('can replace a stranded resubscription for the only viewer after three spaced requests', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.media.hasSentVideo.mockReturnValue(true);
    await f.publisher.start(stream, options);
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      f.publisher.viewerTransport('mobile', 'peer', false);
    }
    expect(f.failed).not.toHaveBeenCalled();
    f.publisher.viewerTransport('mobile', 'peer', true);
    await vi.advanceTimersByTimeAsync(5_000);
    f.publisher.viewerTransport('mobile', 'peer', true);
    f.publisher.viewerTransport('mobile', 'sfu', true);
    await vi.advanceTimersByTimeAsync(5_000);
    f.publisher.viewerTransport('mobile', 'peer', true);
    await vi.advanceTimersByTimeAsync(5_000);
    f.publisher.viewerTransport('mobile', 'peer', true);
    f.publisher.viewerTransport('mobile', 'peer', true);
    expect(f.failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    f.publisher.viewerTransport('mobile', 'peer', true);
    expect(f.failed).toHaveBeenCalledExactlyOnceWith('viewer-stalled');
  });

  it('resets retry evidence on playback, a roster change and prolonged silence', async () => {
    vi.useFakeTimers();
    const f = setup();
    await f.publisher.start(stream, options);
    await vi.advanceTimersByTimeAsync(9_000);
    f.publisher.viewerTransport('mobile', 'peer', true);
    f.media.hasSentVideo.mockReturnValue(true);
    for (const only of [true, true, false, true, true]) {
      await vi.advanceTimersByTimeAsync(5_000);
      f.publisher.viewerTransport('mobile', 'peer', only);
    }
    await vi.advanceTimersByTimeAsync(16_000);
    f.publisher.viewerTransport('mobile', 'peer', true);
    expect(f.failed).not.toHaveBeenCalled();
    await f.publisher.close();
  });

  it('withdraws a refused namespace and announces only the replacement after acknowledgement', async () => {
    const f = setup();
    f.api.publish.mockResolvedValueOnce(connection).mockResolvedValueOnce({ ...connection, shareId: 'fresh' });
    f.open.mockRejectedValueOnce(new MoqMediaError('Not registered', 'announce'));
    await f.publisher.start(stream, options);
    expect(f.api.stop).toHaveBeenCalledExactlyOnceWith(connection.shareId);
    expect(f.api.stop.mock.invocationCallOrder[0]).toBeLessThan(f.api.publish.mock.invocationCallOrder[1]);
    expect(f.api.ready).toHaveBeenCalledExactlyOnceWith('fresh', expect.any(AbortSignal));
    await f.publisher.close();
  });

  it('honors stop while waiting to retire an unconfirmed namespace', async () => {
    const f = setup();
    const retirement = Promise.withResolvers<void>();
    f.open.mockRejectedValueOnce(new MoqMediaError('Not registered', 'announce'));
    f.api.stop.mockReturnValueOnce(retirement.promise);
    const opening = f.publisher.start(stream, options);
    await vi.waitFor(() => expect(f.api.stop).toHaveBeenCalledOnce());
    await f.publisher.close();
    retirement.resolve();
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.api.publish).toHaveBeenCalledOnce();
    expect(f.api.ready).not.toHaveBeenCalled();
  });

  it('announces only after media is ready, renews the lease and removes it once on stop', async () => {
    vi.useFakeTimers();
    const f = setup();
    await f.publisher.start(stream, options);
    expect(f.open).toHaveBeenCalledWith(connection, stream, options, expect.any(AbortSignal));
    expect(f.api.ready).toHaveBeenCalledWith(connection.shareId, expect.any(AbortSignal));
    expect(f.api.ready.mock.invocationCallOrder[0]).toBeGreaterThan(f.open.mock.invocationCallOrder[0]);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(f.api.ready).toHaveBeenCalledTimes(2);

    await Promise.all([f.publisher.close(), f.publisher.close()]);
    f.disconnect();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(f.media.close).toHaveBeenCalledOnce();
    expect(f.api.stop).toHaveBeenCalledExactlyOnceWith(connection.shareId);
    expect(f.api.ready).toHaveBeenCalledTimes(2);
    expect(f.failed).not.toHaveBeenCalled();
  });

  it.each(['disconnected', 'stopped', 'denied'] as const)(
    'allows SFU only for a media failure while confirming the publication (%s)', async cause => {
      const f = setup();
      const ready = Promise.withResolvers<void>();
      f.api.ready.mockReturnValueOnce(ready.promise);
      const start = f.publisher.start(stream, options);
      await vi.waitFor(() => expect(f.api.ready).toHaveBeenCalledOnce());
      if (cause === 'denied') {
        const denied = new Error('denied');
        ready.reject(denied);
        await expect(start).rejects.toBe(denied);
      } else {
        if (cause === 'stopped') await f.publisher.close();
        f.disconnect();
        if (cause === 'stopped') await expect(start).rejects.toMatchObject({ name: 'AbortError' });
        else await expect(start).rejects.toBeInstanceOf(MoqMediaError);
      }
      expect(f.api.stop).toHaveBeenCalledExactlyOnceWith(connection.shareId);
      expect(f.failed).not.toHaveBeenCalled();
    }
  );

  it('releases a relay when opening the media fails', async () => {
    const f = setup();
    f.open.mockRejectedValueOnce(new Error('transport down'));
    await expect(f.publisher.start(stream, options)).rejects.toThrow('transport down');
    expect(f.api.ready).not.toHaveBeenCalled();
    expect(f.api.stop).toHaveBeenCalledExactlyOnceWith(connection.shareId);
  });

  it('releases the publication and reports a media disconnection', async () => {
    const f = setup();
    await f.publisher.start(stream, options);
    f.disconnect();
    await vi.waitFor(() => expect(f.failed).toHaveBeenCalledOnce());
    expect(f.api.stop).toHaveBeenCalledExactlyOnceWith(connection.shareId);
  });
});
