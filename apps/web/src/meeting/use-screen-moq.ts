import type { ScreenMoqProgress, ScreenMoqPublication } from '@meeting/contracts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiRequestError } from '../api/client.js';
import { createScreenMoqApi } from './screen-moq-api.js';
import { MoqMediaError, MoqScreenPublisher, type MoqMediaSession } from './screen-moq.js';
import { supportsMoqPublisher, supportsMoqSubscriber } from './screen-moq-support.js';
import type { ScreenSharePublishOptions } from './screen-share.js';

type ViewerError = 'unsupported' | 'connection' | 'unavailable';
const pollMs = 2_500;

export function useScreenMoq(slug: string, identity: string, enabled: boolean) {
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
  const getProgress = useCallback((role: 'sender' | 'viewer') => progress.current[role], []);
  const cancelRecovery = useRef<(() => void) | undefined>(undefined);
  const closingPublisher = useRef<Promise<void> | undefined>(undefined);
  const [available, setAvailable] = useState(false);
  const [publication, setPublication] = useState<ScreenMoqPublication | null>(null);
  const statusRevision = useRef(0);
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
    if (!supportsMoqSubscriber()) {
      setViewerFailure({ shareId, error: 'unsupported' });
      return;
    }

    const lifetime = new AbortController();
    const signal = lifetime.signal;
    let media: MoqMediaSession | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let retryMs = 2_000;
    let authorized = false;
    let preferBridge = false;
    const closeMedia = () => {
      if (viewerMedia.current === media) viewerMedia.current = undefined;
      media?.close();
      media = undefined;
    };
    const connect = async () => {
      const loaded = await import('./screen-moq-media.js');
      const connection = await api.subscribe(shareId, signal);
      signal.throwIfAborted();
      authorized = true;
      const session = await loaded.openMoqSubscriber({ ...connection, slug, ...(preferBridge ? { preferBridge } : {}), report: next => {
        if (signal.aborted) return;
        progress.current.viewer = next;
        if (next.stage === 'ready') preferBridge = next.route === 'bridge';
      } }, signal);
      if (signal.aborted) { session.close(); return; }
      media = session;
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
      lifetime.abort();
      clearTimeout(timer);
      closeMedia();
    };
  }, [api, shareId, slug]);

  const publish = useCallback(async (stream: MediaStream, options: ScreenSharePublishOptions,
    fallback?: () => Promise<void>) => {
    setPublisherFailed(false);
    repairedEmptyPublication.current = false;
    viewerRepairs.current = [];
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
        return openMoqPublisher({ ...connection, slug, ...(repairedEmptyPublication.current ? { preferBridge: true } : {}), report: next => {
          if (!signal.aborted && publisher.current === owner) progress.current.sender = next;
        } }, source, configuration, signal);
      }, reason => {
        if (publisher.current !== owner) return;
        if (reason) viewerRepairs.current.push(Date.now());
        if (reason === 'no-video') repairedEmptyPublication.current = true;
        void recover(owner);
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
    async function recover(owner: MoqScreenPublisher) {
      if (publisher.current !== owner) return;
      // Two consecutive network changes or viewer departures can both
      // retire a relay. A successful replacement is still a live share.
      const now = Date.now();
      recentRestarts = now - lastRecoveryAt < 30_000 ? recentRestarts + 1 : 0;
      lastRecoveryAt = now;
      setPublisherRecovering(true);
      await owner.close();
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
  }, [api, slug]);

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
