import type { ScreenMoqProgress, ScreenMoqPublication } from '@meeting/contracts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiRequestError } from '../api/client.js';
import { createScreenMoqApi } from './screen-moq-api.js';
import { MoqMediaError, MoqScreenPublisher, type MoqMediaSession } from './screen-moq.js';
import { supportsMoqPublisher, supportsMoqSubscriber } from './screen-moq-support.js';
import type { ScreenSharePublishOptions } from './screen-share.js';

type ViewerError = 'unsupported' | 'connection' | 'unavailable';
const pollMs = 2_500;

// Once TURN is playing, an isolated IDR (or a burst followed by only
// audio) is not enough to replace it. Only hold a recovering subscriber.
// A first connection and a viewer without working relay video stay immediate.
async function checkRecovery(media: MoqMediaSession, hasRelayVideo: () => boolean): Promise<boolean> {
  const frames = media.videoFrames;
  if (!frames || !hasRelayVideo()) return true;
  let last = frames(), good = 0, attempts = 0;
  const playback = Promise.withResolvers<boolean>();
  const timer = setInterval(() => {
    if (!hasRelayVideo()) { playback.resolve(true); return; }
    const next = frames();
    good = !document.hidden && next - last >= 4 ? good + 1 : 0;
    last = next;
    if (good >= 3) playback.resolve(true);
    else if (++attempts >= 6) playback.resolve(false);
  }, 1_000);
  try {
    return await Promise.race([playback.promise, media.closed.then(() => false)]);
  } finally {
    clearInterval(timer);
  }
}

export function useScreenMoq(slug: string, identity: string, enabled: boolean, hasRelayVideo?: () => boolean) {
  const api = useMemo(() => createScreenMoqApi(slug), [slug]);
  const publisher = useRef<MoqScreenPublisher | undefined>(undefined);
  const repairedEmptyPublication = useRef(false);
  const viewerRepairs = useRef<number[]>([]);
  const viewerTransport = useCallback((identity: string, transport: 'peer' | 'sfu', soleViewer = false) => {
    const owner = publisher.current;
    if (!owner) return;
    // Viewer feedback must not create an unbounded sequence of relays.
    const now = Date.now();
    viewerRepairs.current = viewerRepairs.current.filter(time => now - time < 60_000);
    if (transport === 'peer' && (viewerRepairs.current.length >= 2 ||
      (repairedEmptyPublication.current && !owner.getStatsSession()?.hasSentVideo?.()))) return;
    owner.viewerTransport(identity, transport, soleViewer);
  }, []);
  const progress = useRef<{ sender?: ScreenMoqProgress; viewer?: ScreenMoqProgress }>({});
  const getProgress = useCallback((role: 'sender' | 'viewer') => {
    const current = progress.current[role];
    if (role !== 'sender' || current?.stage !== 'ready') return current;
    const media = publisher.current?.getStatsSession();
    if (!media) return;
    return { ...current, encoder: media.encoder, encodedFrames: media.videoFrames?.() };
  }, []);
  const cancelRecovery = useRef<(() => void) | undefined>(undefined);
  const closingPublisher = useRef<Promise<void> | undefined>(undefined);
  const [available, setAvailable] = useState(false);
  const [publication, setPublication] = useState<ScreenMoqPublication | null>(null);
  const statusRevision = useRef(0);
  const checkPlayback = useRef<((shareId?: string, sent?: number) => void) | undefined>(undefined);
  const withdrawRemote = useCallback((sharer?: string) => {
    // The signaling channel can deliver a handoff while the old poll is in flight.
    statusRevision.current++;
    setPublication(prior => !sharer || prior?.sharerIdentity === sharer ? null : prior);
  }, []);
  const [source, setSource] = useState<{ shareId: string; stream: MediaStream }>();
  const viewerMedia = useRef<MoqMediaSession | undefined>(undefined);
  const [viewerFailure, setViewerFailure] = useState<{ shareId: string; error: ViewerError }>();
  const [publisherFailed, setPublisherFailed] = useState(false);
  const [publisherRecovering, setPublisherRecovering] = useState(false);

  const stop = useCallback(() => {
    const prior = publisher.current;
    if (!prior) return closingPublisher.current ?? Promise.resolve();
    publisher.current = undefined;
    progress.current.sender = undefined;
    cancelRecovery.current?.();
    setPublisherRecovering(false);
    const closing = prior.close().finally(() => {
      if (closingPublisher.current === closing) closingPublisher.current = undefined;
    });
    closingPublisher.current = closing;
    return closing;
  }, []);

  useEffect(() => {
    if (enabled) return () => { void stop(); };
  }, [enabled, stop]);

  useEffect(() => {
    setAvailable(false);
    setPublication(null);
    if (!enabled) return;
    const lifetime = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const revision = statusRevision.current;
        const next = await api.status(lifetime.signal);
        if (lifetime.signal.aborted) return;
        setAvailable(next.available);
        if (revision === statusRevision.current) {
          checkPlayback.current?.(next.publication?.shareId, next.videoFrames);
          setPublication(prior => prior?.shareId === next.publication?.shareId ? prior : next.publication);
        }
        if (!next.available) return;
      } catch (error) {
        if (lifetime.signal.aborted || (error instanceof ApiRequestError && [401, 403, 404, 410].includes(error.status))) {
          if (!lifetime.signal.aborted) {
            setAvailable(false);
            setPublication(null);
          }
          return;
        }
      }
      timer = setTimeout(() => { void refresh(); }, pollMs);
    };
    void refresh();
    return () => { lifetime.abort(); clearTimeout(timer); };
  }, [api, enabled]);

  const remote = enabled && publication?.sharerIdentity !== identity ? publication : null;
  const shareId = remote?.shareId;
  useEffect(() => {
    setSource(undefined);
    progress.current.viewer = undefined;
    setViewerFailure(undefined);
    if (!shareId) return;
    const supported = supportsMoqSubscriber();
    const lifetime = new AbortController();
    const signal = lifetime.signal;
    let media: MoqMediaSession | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let retryMs = 2_000;
    let authorized = false;
    const closeMedia = () => {
      if (viewerMedia.current === media) viewerMedia.current = undefined;
      media?.close();
      media = undefined;
    };
    // Opus may keep arriving after the video stalls. Compare two publisher
    // heartbeats against the receiver's render count, not against an assumed
    // cadence. Ignore a static desktop, a hidden tab and a changed session.
    let last: { media: MoqMediaSession; at: number; sent: number; rendered: number } | undefined;
    checkPlayback.current = (id, sent) => {
      const rendered = media?.videoFrames?.();
      if (id !== shareId || !media || document.hidden || sent === undefined || rendered === undefined) {
        last = undefined;
        return;
      }
      const prior = last;
      const at = performance.now();
      if (prior?.media === media && sent === prior.sent) return;
      last = { media, at, sent, rendered };
      if (prior?.media !== media) return;
      const seconds = (at - prior.at) / 1000;
      const delivered = rendered - prior.rendered;
      const encoded = sent - prior.sent;
      if (seconds >= 5 && seconds <= 18 && encoded >= 12 * seconds
          && delivered >= 0 && delivered < 4 * seconds && delivered * 6 < encoded) {
        retryMs = 10_000;
        closeMedia();
      }
    };
    const connect = async () => {
      const connection = await api.subscribe(shareId, signal);
      signal.throwIfAborted();
      authorized = true;
      if (!supported) {
        setViewerFailure({ shareId, error: 'unsupported' });
        return;
      }
      const loaded = await import('./screen-moq-media.js');
      signal.throwIfAborted();
      const session = await loaded.openMoqSubscriber({ ...connection, report: next => {
        if (signal.aborted) return;
        progress.current.viewer = next;
      } }, signal);
      if (signal.aborted) { session.close(); return; }
      media = session;
      const ready = !hasRelayVideo || await checkRecovery(session, hasRelayVideo);
      signal.throwIfAborted();
      if (!ready || session !== media) {
        retryMs = 15_000;
        throw new Error('MoQ recovery did not sustain video.');
      }
      viewerMedia.current = session;
      retryMs = 2_000;
      setSource({ shareId, stream: session.stream });
      setViewerFailure(undefined);
      await session.closed;
      if (!signal.aborted) throw new Error('The MoQ subscriber disconnected.');
    };
    const subscribe = () => {
      void connect().catch(error => {
        if (signal.aborted) return;
        closeMedia();
        setSource(undefined);
        const denied = error instanceof ApiRequestError && [401, 403, 404, 410].includes(error.status);
        setViewerFailure({ shareId, error: authorized && !denied ? 'connection' : 'unavailable' });
        if (denied) return;
        timer = setTimeout(subscribe, retryMs);
        retryMs = Math.min(retryMs * 2, 15_000);
      });
    };
    subscribe();
    return () => {
      checkPlayback.current = undefined;
      lifetime.abort();
      clearTimeout(timer);
      closeMedia();
    };
  }, [api, shareId, hasRelayVideo]);

  const publish = useCallback(async (stream: MediaStream, options: ScreenSharePublishOptions,
    fallback?: () => Promise<void>) => {
    setPublisherFailed(false);
    repairedEmptyPublication.current = false;
    viewerRepairs.current = [];
    let nativeUnavailable = false;
    let lastRecoveryAt = -Infinity;
    let recentRestarts = 0;
    const backoff = (ms: number) => new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        if (cancelRecovery.current === finish) cancelRecovery.current = undefined;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      cancelRecovery.current = finish;
    });
    const createPublisher = (): MoqScreenPublisher => {
      const owner = new MoqScreenPublisher(api, async (connection, source, configuration, signal) => {
        const { openMoqPublisher } = await import('./screen-moq-media.js');
        signal.throwIfAborted();
        return openMoqPublisher({ ...connection, report: next => {
          if (!signal.aborted && publisher.current === owner) progress.current.sender = next;
        } }, source, nativeUnavailable ? { ...configuration, encodingEngine: 'browser' } : configuration, signal);
      }, reason => {
        if (publisher.current !== owner) return;
        if (reason === 'native-encoder') nativeUnavailable = true;
        else if (reason) viewerRepairs.current.push(Date.now());
        if (reason === 'no-video') repairedEmptyPublication.current = true;
        void recover(owner, reason === 'no-video' || reason === 'viewer-stalled');
      });
      return owner;
    };
    async function start(owner: MoqScreenPublisher) {
      publisher.current = owner;
      try {
        await owner.start(stream, options);
      } catch (error) {
        // start() has already withdrawn the failed relay. Never switch after
        // cancellation or an API rejection, even if cleanup was delayed.
        if (publisher.current !== owner || !(error instanceof MoqMediaError) || !fallback) throw error;
        await fallback();
      }
    }
    async function recover(owner: MoqScreenPublisher, stalled: boolean) {
      if (publisher.current !== owner) return;
      // Two consecutive network changes or viewer departures can both
      // retire a relay. A successful replacement is still a live share.
      const now = Date.now();
      recentRestarts = now - lastRecoveryAt < 30_000 ? recentRestarts + 1 : 0;
      lastRecoveryAt = now;
      setPublisherRecovering(true);
      await owner.close();
      if (stalled && fallback && publisher.current === owner) {
        try { await fallback(); }
        catch { if (publisher.current === owner) setPublisherFailed(true); }
        if (publisher.current === owner) setPublisherRecovering(false);
        return;
      }
      for (let retry = 0; publisher.current === owner; retry++) {
        const attempts = recentRestarts + retry;
        if (attempts) await backoff(Math.min(500 * 2 ** Math.min(attempts - 1, 4), 6_000));
        if (publisher.current !== owner) return;
        owner = createPublisher();
        try {
          await start(owner);
          if (publisher.current === owner) setPublisherRecovering(false);
          return;
        } catch (error) {
          if (publisher.current !== owner) return;
          // Never use a replacement transport to bypass a denied grant.
          const transient = error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError')
            || (error instanceof ApiRequestError && error.status >= 500);
          if (transient && retry < 3) continue;
          setPublisherFailed(true);
          setPublisherRecovering(false);
          return;
        }
      }
    }
    await start(createPublisher());
  }, [api]);

  const clearPublisherError = useCallback(() => setPublisherFailed(false), []);
  const getStatsSession = useCallback((role: 'sender' | 'viewer') =>
    role === 'sender' ? publisher.current?.getStatsSession() : viewerMedia.current, []);
  return {
    publishAvailable: available && supportsMoqPublisher(),
    withdrawRemote,
    remote,
    stream: source?.shareId === shareId ? source?.stream : undefined,
    viewerError: viewerFailure?.shareId === shareId ? viewerFailure?.error : undefined,
    getStatsSession,
    getProgress,
    viewerTransport,
    publisherFailed,
    publisherRecovering,
    clearPublisherError,
    publish,
    stop
  };
}
