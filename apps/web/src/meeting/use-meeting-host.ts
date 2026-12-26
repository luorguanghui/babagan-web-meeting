import type { MeetingHostState } from '@meeting/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiRequestError } from '../api/client.js';

export interface HostApi {
  authorizeHost(slug: string): Promise<void>;
  getHostState?(slug: string): Promise<MeetingHostState>;
  transferHost?(slug: string, identity: string): Promise<void>;
}

interface Snapshot {
  identity: string | null;
  canTransfer: boolean;
}

/** Keep host updates independent from media, capture and signaling lifetimes. */
export function useMeetingHost(api: HostApi, slug: string, self: string, active: boolean, connected: boolean) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [announcement, setAnnouncement] = useState<string>();
  const current = useRef<Snapshot | undefined>(undefined);
  const authorizedRef = useRef(false);
  const revision = useRef(0);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const authorizeHost = useCallback(() => api.authorizeHost(slug), [api, slug]);

  const apply = useCallback((next: Snapshot | undefined) => {
    const prior = current.current;
    if (prior && next?.identity && prior.identity !== next.identity) setAnnouncement(next.identity);
    current.current = next;
    authorizedRef.current = next?.identity === self;
    setSnapshot(next);
  }, [self]);

  useEffect(() => {
    if (!announcement) return;
    const timer = setTimeout(() => setAnnouncement(undefined), 4500);
    return () => clearTimeout(timer);
  }, [announcement]);

  const refresh = useCallback(() => {
    if (!active) return;
    clearTimeout(retry.current);
    const checkId = ++revision.current;
    const delays = [500, 2000];
    async function check() {
      try {
        if (api.getHostState) {
          try {
            const state = await api.getHostState(slug);
            if (checkId !== revision.current) return;
            // A second tab can replace this browser's per-room cookie.
            apply(state.participantIdentity === self
              ? { identity: state.hostIdentity, canTransfer: true }
              : { identity: null, canTransfer: false });
            return;
          } catch (error) {
            if (checkId !== revision.current) return;
            // Keep host controls available during a rolling API upgrade.
            if (!(error instanceof ApiRequestError && error.status === 404)) throw error;
          }
        }
        await authorizeHost();
        if (checkId === revision.current) apply({ identity: self, canTransfer: false });
      } catch (error) {
        if (checkId !== revision.current) return;
        const transient = error instanceof ApiRequestError
          ? error.status >= 500 || error.status === 408 || error.status === 429
          : error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError');
        if (transient && delays.length) retry.current = setTimeout(check, delays.shift());
        else {
          apply({ identity: null, canTransfer: false });
          if (transient && api.getHostState) retry.current = setTimeout(check, 15_000);
        }
      }
    }
    void check();
  }, [active, api, apply, authorizeHost, self, slug]);

  useEffect(() => {
    apply(undefined);
    setAnnouncement(undefined);
    refresh();
    const onVisible = () => { if (!document.hidden && api.getHostState) refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      ++revision.current;
      clearTimeout(retry.current);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [api, apply, refresh]);

  useEffect(() => {
    if (!active || connected || !api.getHostState) return;
    // A temporarily unavailable signaling socket must not strand a recipient.
    const timer = setInterval(refresh, 20_000);
    return () => clearInterval(timer);
  }, [active, connected, api, refresh]);

  const transferHost = api.transferHost && snapshot?.canTransfer ? async (identity: string) => {
    const started = revision.current;
    try {
      await api.transferHost!(slug, identity);
      if (started === revision.current) apply({ identity, canTransfer: true });
    } catch (error) {
      if (started === revision.current && error instanceof ApiRequestError && error.status === 401) {
        apply({ identity: null, canTransfer: false });
      }
      throw error;
    } finally {
      // The response can be lost after commit. A newer signaling refresh
      // supersedes this request and must never be overwritten by it.
      if (started === revision.current) refresh();
    }
  } : undefined;

  return {
    authorizedRef, authorizeHost, refresh, transferHost, announcement,
    hostIdentity: snapshot?.identity ?? undefined,
    authorization: !snapshot ? 'unknown' : snapshot.identity === self ? 'authorized' : 'unauthorized'
  };
}
