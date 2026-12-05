import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import { REMOTE_MAX_COORDINATE, remoteScreenBounds, type RemotePosition, type RemoteScreenBounds } from '../meeting/remote-control-protocol.js';

export function remoteImePan(image: RemoteScreenBounds, media: RemoteScreenBounds, anchor: RemotePosition,
  visibleTop: number, visibleBottom: number): number {
  const top = Math.max(media.top, visibleTop), bottom = Math.min(media.top + media.height, visibleBottom);
  if (bottom <= top) return 0;
  const margin = Math.min(24, (bottom - top) / 3);
  const y = image.top + anchor.y / REMOTE_MAX_COORDINATE * image.height;
  return Math.min(bottom - margin, Math.max(top + margin, y)) - y;
}

export function useRemoteImeViewport(enabled: boolean, stageRef: RefObject<HTMLElement | null>,
  mediaRef: RefObject<HTMLDivElement | null>, videoRef: RefObject<HTMLVideoElement | null>) {
  const panel = useRef<HTMLFormElement>(null);
  const anchor = useRef<RemotePosition>({ x: 32_768, y: 32_768 });
  const baseline = useRef<{ height: number; width: number; scale: number }>(undefined);
  const inputFocused = useRef(false);
  const refresh = useCallback(() => {
    const stage = stageRef.current, media = mediaRef.current, video = videoRef.current;
    if (!enabled || !stage || !media || !video) return;
    const vv = window.visualViewport;
    const height = vv?.height ?? window.innerHeight;
    const width = vv?.width ?? window.innerWidth;
    const scale = vv?.scale ?? 1;
    const top = vv?.offsetTop ?? 0;
    const prior = baseline.current;
    if (!prior || Math.abs(width - prior.width) > 2 || Math.abs(scale - prior.scale) > 0.01 || height > prior.height) {
      baseline.current = { height, width, scale };
    }
    const keyboardOpen = inputFocused.current && baseline.current!.height - height > 80;
    const stageBottom = stage.getBoundingClientRect().bottom;
    stage.style.setProperty('--remote-ime-inset', `${Math.max(0, stageBottom - top - height)}px`);
    const box = media.getBoundingClientRect();
    const image = remoteScreenBounds(box, video.videoWidth, video.videoHeight);
    const panelTop = panel.current?.getBoundingClientRect().top ?? Infinity;
    const pan = keyboardOpen && image ? remoteImePan(image, box, anchor.current, top, Math.min(top + height, panelTop)) : 0;
    stage.style.setProperty('--remote-ime-pan', `${pan}px`);
  }, [enabled, mediaRef, stageRef, videoRef]);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!enabled || !stage) return;
    const viewport = window.visualViewport;
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(refresh);
    const media = mediaRef.current;
    if (media) observer?.observe(media);
    window.addEventListener('resize', refresh);
    window.addEventListener('scroll', refresh, { passive: true });
    viewport?.addEventListener('resize', refresh);
    viewport?.addEventListener('scroll', refresh);
    refresh();
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', refresh);
      window.removeEventListener('scroll', refresh);
      viewport?.removeEventListener('resize', refresh);
      viewport?.removeEventListener('scroll', refresh);
      stage.style.removeProperty('--remote-ime-inset');
      stage.style.removeProperty('--remote-ime-pan');
      baseline.current = undefined;
      inputFocused.current = false;
      anchor.current = { x: 32_768, y: 32_768 };
    };
  }, [enabled, mediaRef, refresh, stageRef]);

  const setPanel = useCallback((form: HTMLFormElement | null) => { panel.current = form; refresh(); }, [refresh]);
  const setAnchor = useCallback((point: RemotePosition) => { anchor.current = point; refresh(); }, [refresh]);
  const onFocus = useCallback((focused: boolean) => {
    inputFocused.current = focused;
    refresh();
  }, [refresh]);
  return { setPanel, setAnchor, onFocus };
}
