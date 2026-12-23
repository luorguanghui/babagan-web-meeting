import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import { getClientHost } from '../client/client-host.js';
import { remoteViewBounds, type RemoteView } from './remote-viewport.js';
import { REMOTE_MAX_COORDINATE, type RemotePosition, type RemoteScreenBounds } from '../meeting/remote-control-protocol.js';

export function remoteImePan(image: RemoteScreenBounds, media: RemoteScreenBounds, anchor: RemotePosition,
  visibleTop: number, visibleBottom: number): number {
  const top = Math.max(media.top, visibleTop), bottom = Math.min(media.top + media.height, visibleBottom);
  if (bottom <= top) return 0;
  const margin = Math.min(24, (bottom - top) / 3);
  const y = image.top + anchor.y / REMOTE_MAX_COORDINATE * image.height;
  return Math.min(bottom - margin, Math.max(top + margin, y)) - y;
}

export function useRemoteImeViewport(enabled: boolean, stageRef: RefObject<HTMLElement | null>,
  mediaRef: RefObject<HTMLDivElement | null>, videoRef: RefObject<HTMLVideoElement | null>, view?: RefObject<RemoteView>) {
  const panel = useRef<HTMLFormElement>(null);
  const anchor = useRef<RemotePosition>({ x: 32_768, y: 32_768 });
  const baseline = useRef<{ height: number; layoutWidth: number; scale: number; mediaWidth: number; mediaHeight: number }>(undefined);
  const inputFocused = useRef(false);
  const nativeImeHeight = useRef(0);
  const manualPan = useRef(false);
  const pan = useRef(0);

  const refresh = useCallback(() => {
    const stage = stageRef.current, media = mediaRef.current, video = videoRef.current;
    if (!enabled || !stage || !media || !video) return;
    const viewport = window.visualViewport;
    const height = viewport?.height ?? window.innerHeight;
    const top = viewport?.offsetTop ?? 0;
    const scale = viewport?.scale ?? 1;
    const layoutWidth = window.innerWidth;
    const previous = baseline.current;
    const resized = previous && (Math.abs(layoutWidth - previous.layoutWidth) > 2 || Math.abs(scale - previous.scale) > 0.01);
    if (resized) baseline.current = undefined;

    const before = baseline.current;
    const viewportOccluded = nativeImeHeight.current > 0 || Boolean(before && before.height - height > 80);
    const keyboardOpen = inputFocused.current && viewportOccluded;
    if (!keyboardOpen || !before) {
      stage.removeAttribute('data-remote-ime-open');
      stage.style.removeProperty('--remote-ime-media-width');
      stage.style.removeProperty('--remote-ime-media-height');
      const box = media.getBoundingClientRect();
      if ((!before || !viewportOccluded) && box.width > 0 && box.height > 0) {
        baseline.current = { height, layoutWidth, scale, mediaWidth: box.width, mediaHeight: box.height };
      }
    }

    const stageBottom = stage.getBoundingClientRect().bottom;
    const keyboardBottom = nativeImeHeight.current > 0 && before ? before.height - nativeImeHeight.current : Infinity;
    const visibleBottom = Math.min(stageBottom, top + height, keyboardBottom);
    stage.style.setProperty('--remote-ime-inset', keyboardOpen ? `${Math.max(0, stageBottom - visibleBottom)}px` : '0px');

    if (!keyboardOpen || !before) {
      manualPan.current = false;
      pan.current = 0;
    } else {
      // The WebView or visual viewport can resize, but the fitted desktop keeps its pre-keyboard dimensions.
      stage.style.setProperty('--remote-ime-media-width', `${before.mediaWidth}px`);
      stage.style.setProperty('--remote-ime-media-height', `${before.mediaHeight}px`);
      stage.setAttribute('data-remote-ime-open', '');
      const box = media.getBoundingClientRect();
      const image = remoteViewBounds(box, video.videoWidth, video.videoHeight, view?.current);
      if (!manualPan.current && image) {
        pan.current = remoteImePan(image, box, anchor.current, top,
          Math.min(visibleBottom, panel.current?.getBoundingClientRect().top ?? Infinity));
      }
    }
    stage.style.setProperty('--remote-ime-pan', `${pan.current}px`);
  }, [enabled, mediaRef, stageRef, videoRef, view]);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!enabled || !stage) return;
    const viewport = window.visualViewport;
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(refresh);
    observer?.observe(stage);
    const mediaHome = mediaRef.current?.parentElement;
    if (mediaHome) observer?.observe(mediaHome);
    const video = videoRef.current;
    video?.addEventListener('resize', refresh);
    const unsubscribeHost = getClientHost()?.subscribe(event => {
      if (event.event !== 'viewport.ime') return;
      const heightPx = typeof event.height === 'number' && Number.isFinite(event.height) ? Math.max(0, event.height) : 0;
      nativeImeHeight.current = heightPx;
      refresh();
    });
    window.addEventListener('resize', refresh);
    window.addEventListener('scroll', refresh, { passive: true });
    viewport?.addEventListener('resize', refresh);
    viewport?.addEventListener('scroll', refresh);
    refresh();
    return () => {
      observer?.disconnect();
      unsubscribeHost?.();
      video?.removeEventListener('resize', refresh);
      window.removeEventListener('resize', refresh);
      window.removeEventListener('scroll', refresh);
      viewport?.removeEventListener('resize', refresh);
      viewport?.removeEventListener('scroll', refresh);
      stage.style.removeProperty('--remote-ime-inset');
      stage.style.removeProperty('--remote-ime-pan');
      stage.style.removeProperty('--remote-ime-media-width');
      stage.style.removeProperty('--remote-ime-media-height');
      stage.removeAttribute('data-remote-ime-open');
      baseline.current = undefined;
      inputFocused.current = false;
      nativeImeHeight.current = 0;
      manualPan.current = false;
      pan.current = 0;
      anchor.current = { x: 32_768, y: 32_768 };
    };
  }, [enabled, mediaRef, refresh, stageRef, videoRef]);

  const setPanel = useCallback((form: HTMLFormElement | null) => { panel.current = form; refresh(); }, [refresh]);
  const setAnchor = useCallback((point: RemotePosition) => {
    anchor.current = point;
    manualPan.current = false;
    refresh();
  }, [refresh]);
  const onFocus = useCallback((focused: boolean) => {
    inputFocused.current = focused;
    refresh();
  }, [refresh]);
  const onManualPan = useCallback(() => {
    manualPan.current = stageRef.current?.hasAttribute('data-remote-ime-open') === true;
  }, [stageRef]);
  return { setPanel, setAnchor, onFocus, onManualPan };
}
