import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { openMoqPublisher, openMoqSubscriber } from './screen-moq-media.js';
import { useScreenMoq } from './use-screen-moq.js';

vi.mock('./screen-moq-media.js', () => ({ openMoqSubscriber: vi.fn(), openMoqPublisher: vi.fn() }));
vi.mock('./screen-moq-support.js', () => ({
  supportsMoqPublisher: () => true,
  supportsMoqSubscriber: () => true
}));

const publication = { shareId: 'screen-1', sharerIdentity: 'owner-1', sharerName: 'Ada', namespace: 'screen' };
const grant = { shareId: 'screen-1', namespace: 'screen', url: 'https://draft-18.cloudflare.mediaoverquic.com/test-token' };

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('subscribes to a ready remote share and closes the media when it is withdrawn', async () => {
  const stream = {} as MediaStream;
  const close = vi.fn();
  const session = { stream, close, closed: new Promise<void>(() => {}) };
  vi.mocked(openMoqSubscriber).mockResolvedValue(session);
  let activePublication: typeof publication | null = publication;
  const fetcher = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/subscribe')
    ? Response.json(grant)
    : Response.json({ available: true, publication: activePublication }));
  vi.stubGlobal('fetch', fetcher);

  const { result } = renderHook(() => useScreenMoq('room', 'viewer', true));
  await waitFor(() => expect(result.current.stream).toBe(stream));
  expect(result.current.remote).toEqual(publication);
  expect(result.current.getStatsSession('viewer')).toBe(session);
  expect(result.current.publishAvailable).toEqual(true);
  expect(openMoqSubscriber).toHaveBeenCalledExactlyOnceWith({ ...grant, report: expect.any(Function) }, expect.any(AbortSignal));
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/v1/meetings/room/screen-moq', '/api/v1/meetings/room/screen-moq/subscribe'
  ]);

  activePublication = null;
  await waitFor(() => expect(result.current.stream).toBeUndefined(), { timeout: 4_000 });
  expect(close).toHaveBeenCalledOnce();
  expect(result.current.getStatsSession('viewer')).toBeUndefined();
});

it('re-publishes once after a relay failure without asking for screen capture again', async () => {
  const closed = Promise.withResolvers<void>();
  const second = { ...grant, shareId: 'screen-2' };
  const stream = {} as MediaStream;
  const stopFirst = vi.fn();
  vi.mocked(openMoqPublisher)
    .mockResolvedValueOnce({ close: stopFirst, closed: closed.promise })
    .mockResolvedValueOnce({ close: vi.fn(), closed: new Promise(() => {}) });
  let publishes = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/publish')) return Response.json(++publishes === 1 ? grant : second);
    if (init?.method === 'PUT' || init?.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({ available: true, publication: null });
  }));
  const { result } = renderHook(() => useScreenMoq('room', 'owner-1', true));
  await act(async () => {
    await result.current.publish(stream, { codec: 'h264', maxBitrate: 5_000_000, frameRate: 30, degradationPreference: 'maintain-framerate' });
  });

  await act(async () => { closed.resolve(); });
  await waitFor(() => expect(openMoqPublisher).toHaveBeenCalledTimes(2));
  expect(openMoqPublisher).toHaveBeenLastCalledWith({ ...second, report: expect.any(Function) }, stream, expect.anything(), expect.any(AbortSignal));
  expect(stopFirst).toHaveBeenCalledOnce();
  expect(result.current.publisherFailed).toBe(false);
});

it('recovers live video that stalls despite a connected transport but tolerates a static desktop', async () => {
  vi.useFakeTimers();
  const disconnected = Promise.withResolvers<void>();
  const close = vi.fn(() => disconnected.resolve());
  const stream = {} as MediaStream;
  let sent = 100, rendered = 1;
  vi.mocked(openMoqSubscriber).mockResolvedValueOnce({ close, closed: disconnected.promise, stream, videoFrames: () => rendered });
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => String(url).endsWith('/subscribe')
    ? Response.json(grant) : Response.json({ available: true, publication, videoFrames: sent })));
  const { result } = renderHook(() => useScreenMoq('room', 'mobile', true));
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(result.current.stream).toBe(stream);
  expect(close).not.toHaveBeenCalled();
  sent += 480; rendered += 422;
  await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
  expect(close).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  sent += 480;
  await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
  expect(result.current.viewerError).toBe('connection');
  expect(result.current.stream).toBeUndefined();
  expect(close).toHaveBeenCalledOnce();
});

it('keeps native encoding on a network reset but uses browser video after a verified native encoder failure', async () => {
  vi.useFakeTimers();
  const sessions = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let opened = 0;
  vi.mocked(openMoqPublisher).mockImplementation(async () => {
    const n = opened++;
    return { close: vi.fn(), closed: sessions[n].promise, nativeEncoderFailed: n === 1 };
  });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/publish')) return Response.json(grant);
    if (init?.method) return new Response(null, { status: 204 });
    return Response.json({ available: true, publication: null });
  }));
  const { result } = renderHook(() => useScreenMoq('room', 'owner-1', true));
  const stream = {} as MediaStream;
  await act(async () => result.current.publish(stream, { codec: 'auto', frameRate: 60, encodingEngine: 'native-auto',
    nativeCapture: true, maxBitrate: 10_000_000, degradationPreference: 'maintain-resolution' }));
  for (const event of sessions.slice(0, 2)) {
    await act(async () => { event.resolve(); await vi.advanceTimersByTimeAsync(700); });
  }
  expect(vi.mocked(openMoqPublisher).mock.calls.map(([, , config]) => config.encodingEngine))
    .toEqual(['native-auto', 'native-auto', 'browser']);
  expect(vi.mocked(openMoqPublisher).mock.calls.every(([, input]) => input === stream)).toBe(true);
  await act(async () => result.current.stop());
});

it.each(['recovered', 'relay lost', 'single frame', 'withdrawn'] as const)(
  'keeps a working TURN stream while checking MoQ playback (%s)', async outcome => {
    vi.useFakeTimers();
    let rendered = 1, playing = true, published = true;
    const closed = Promise.withResolvers<void>();
    const close = vi.fn(() => closed.resolve());
    const stream = {} as MediaStream;
    const hasRelay = () => playing;
    vi.mocked(openMoqSubscriber).mockRejectedValueOnce(new Error('connection'))
      .mockResolvedValueOnce({ stream, close, closed: closed.promise, videoFrames: () => rendered });
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => String(url).endsWith('/subscribe')
      ? Response.json(grant) : Response.json({ available: true, publication: published ? publication : null })));
    const { result } = renderHook(() => useScreenMoq('room', 'mobile', true, hasRelay));
    const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await advance(1);
    await advance(2_100);
    expect(openMoqSubscriber).toHaveBeenCalledTimes(2);
    expect(result.current.stream).toBeUndefined();
    expect(result.current.viewerError).toBe('connection');
    if (outcome === 'withdrawn') {
      published = false;
      await advance(1_000);
      expect(result.current.remote).toBeNull();
      expect(close).toHaveBeenCalledOnce();
      await advance(25_000);
      expect(openMoqSubscriber).toHaveBeenCalledTimes(2);
    } else if (outcome === 'single frame') {
      // Even a burst of frames followed by silence is not sustained video.
      rendered += 120;
      await advance(8_000);
      expect(result.current.stream).toBeUndefined();
      expect(result.current.viewerError).toBe('connection');
      expect(close).toHaveBeenCalledOnce();
      expect(openMoqSubscriber).toHaveBeenCalledTimes(2);
    } else {
      if (outcome === 'relay lost') playing = false;
      else {
        for (let second = 0; second < 2; second++) {
          rendered += 20;
          await advance(1_000);
          expect(result.current.stream).toBeUndefined();
        }
        rendered += 20;
      }
      await advance(1_000);
      expect(result.current.stream).toBe(stream);
      expect(result.current.viewerError).toBeUndefined();
      expect(close).not.toHaveBeenCalled();
    }
  }
);

it('renews the grant on reconnect without adding a meeting server transport', async () => {
  vi.useFakeTimers();
  const disconnected = Promise.withResolvers<void>();
  const close = vi.fn();
  const stream = {} as MediaStream;
  vi.mocked(openMoqSubscriber).mockImplementationOnce(async connection => {
    connection.report?.({ route: 'direct', stage: 'ready' });
    return { close, closed: disconnected.promise, stream };
  }).mockResolvedValueOnce({ close: vi.fn(), closed: new Promise(() => {}), stream });
  const fetcher = vi.fn(async (url: RequestInfo | URL) => String(url).endsWith('/subscribe')
    ? Response.json(grant) : Response.json({ available: true, publication }));
  vi.stubGlobal('fetch', fetcher);
  const { result } = renderHook(() => useScreenMoq('room', 'mobile', true));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(result.current.stream).toBe(stream);
  await act(async () => { disconnected.resolve(); await vi.advanceTimersByTimeAsync(2_100); });
  expect(fetcher.mock.calls.filter(([path]) => String(path).endsWith('/subscribe'))).toHaveLength(2);
  expect(close).toHaveBeenCalledOnce();
  expect(openMoqSubscriber).toHaveBeenLastCalledWith({ ...grant, report: expect.any(Function) }, expect.any(AbortSignal));
});

it('survives two quick disconnects and cancels the next backoff when the user stops', async () => {
  vi.useFakeTimers();
  const sessions = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
  let index = 0;
  vi.mocked(openMoqPublisher).mockImplementation(async () => ({ close: vi.fn(), closed: sessions[index++].promise }));
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/publish')) return Response.json(grant);
    if (init?.method) return new Response(null, { status: 204 });
    return Response.json({ available: true, publication: null });
  }));
  const { result } = renderHook(() => useScreenMoq('room', 'owner-1', true));
  const source = {} as MediaStream;
  await act(async () => result.current.publish(source, { codec: 'auto', maxBitrate: 5_000_000, frameRate: 30,
    degradationPreference: 'maintain-framerate' }));
  await act(async () => { sessions[0].resolve(); await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { sessions[1].resolve(); await vi.advanceTimersByTimeAsync(550); });
  expect(openMoqPublisher).toHaveBeenCalledTimes(3);
  expect(vi.mocked(openMoqPublisher).mock.calls.every(([, stream]) => stream === source)).toBe(true);
  expect(result.current.publisherFailed).toBe(false);
  await act(async () => { sessions[2].resolve(); await vi.advanceTimersByTimeAsync(0); });
  expect(result.current.publisherRecovering).toBe(true);
  await act(async () => { await result.current.stop(); await vi.advanceTimersByTimeAsync(10_000); });
  expect(openMoqPublisher).toHaveBeenCalledTimes(3);
  expect(result.current.publisherRecovering).toBe(false);
});

it('replaces an empty publication only once without using a server bridge or recapturing', async () => {
  vi.useFakeTimers();
  const close = vi.fn();
  vi.mocked(openMoqPublisher).mockImplementation(async () => ({
    close, closed: new Promise<void>(() => {}), hasSentVideo: () => false
  }));
  let count = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/publish')) return Response.json({ ...grant, shareId: 'share-' + ++count });
    if (init?.method) return new Response(null, { status: 204 });
    return Response.json({ available: true, publication: null });
  }));
  const { result } = renderHook(() => useScreenMoq('room', 'owner-1', true));
  const source = {} as MediaStream;
  await act(async () => result.current.publish(source, { codec: 'auto', maxBitrate: 5_000_000, frameRate: 30,
    degradationPreference: 'maintain-framerate' }));
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      result.current.viewerTransport('mobile', 'peer');
      await vi.advanceTimersByTimeAsync(0);
    });
  }
  expect(close).toHaveBeenCalledOnce();
  expect(count).toBe(2);
  expect(openMoqPublisher).toHaveBeenLastCalledWith({ ...grant, shareId: 'share-2', report: expect.any(Function) },
    source, expect.anything(), expect.any(AbortSignal));
  await act(async () => result.current.stop());
});

it('limits viewer-triggered relay replacement to two per minute and resets the limit on a new share', async () => {
  vi.useFakeTimers();
  vi.mocked(openMoqPublisher).mockImplementation(async () => ({
    close: vi.fn(), closed: new Promise<void>(() => {}), hasSentVideo: () => true
  }));
  let count = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/publish')) return Response.json({ ...grant, shareId: 'share-' + ++count });
    if (init?.method) return new Response(null, { status: 204 });
    return Response.json({ available: true, publication: null });
  }));
  const { result } = renderHook(() => useScreenMoq('room', 'owner-1', true));
  const publish = () => result.current.publish({} as MediaStream, { codec: 'auto', maxBitrate: 5_000_000,
    frameRate: 30, degradationPreference: 'maintain-framerate' });
  const demand = async () => {
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
        result.current.viewerTransport('mobile', 'peer', true);
        await vi.advanceTimersByTimeAsync(1_000);
      });
    }
  };
  await act(async () => publish());
  await demand();
  await demand();
  expect(count).toBe(3);
  await demand();
  expect(count).toBe(3);
  await act(async () => result.current.stop());
  await act(async () => publish());
  await demand();
  expect(count).toBe(5);
});

it('exposes an unavailable mode by default and does not poll a disabled server', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(async () => Response.json({ available: false, publication: null }));
  vi.stubGlobal('fetch', fetcher);

  const { result } = renderHook(() => useScreenMoq('room', 'viewer', true));
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(result.current.publishAvailable).toBe(false);
  expect(fetcher).toHaveBeenCalledOnce();
});
