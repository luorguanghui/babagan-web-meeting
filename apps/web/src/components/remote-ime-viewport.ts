import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import { getClientHost } from '../client/client-host.js';
import { REMOTE_MAX_COORDINATE, remoteScreenBounds, type RemotePosition, type RemoteScreenBounds } from '../meeting/remote-control-protocol.js';

export interface ViewportTransform {
  scale: number;
  tx: number;
  ty: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Keyboard viewport avoider ported from 16 §2.2:
 * - Saves pre-IME viewport snapshot once to prevent cumulative drift across candidate-bar resizes or secondary taps
 * - Relaxes bottom overscroll clamp while IME is open so bottom desktop inputs (taskbar/chat bars) lift above the keyboard
 * - Follows horizontally when zoomed in (canvasW > viewW) within [0.15, 0.85]
 * - Yields to manual user panning during IME and smoothly restores upon keyboard dismissal
 */
export class KeyboardViewportAvoider {
  private imeActive = false;
  private userPanned = false;
  private savedBeforeIme: ViewportTransform = { scale: 1, tx: 0, ty: 0 };

  isImeActive(): boolean {
    return this.imeActive;
  }

  isUserPanned(): boolean {
    return this.userPanned;
  }

  onUserManualPanDuringIme(): void {
    if (this.imeActive) this.userPanned = true;
  }

  clearManualPan(): void {
    this.userPanned = false;
  }

  reset(): void {
    this.imeActive = false;
    this.userPanned = false;
    this.savedBeforeIme = { scale: 1, tx: 0, ty: 0 };
  }

  updateForKeyboard(
    cur: ViewportTransform,
    viewW: number,
    viewH: number,
    fitW: number,
    fitH: number,
    anchorU: number,
    anchorV: number,
    keyboardHeightPx: number,
    topMarginPx = 36,
    bottomSafePadPx = 52
  ): ViewportTransform {
    if (keyboardHeightPx <= 1) {
      if (!this.imeActive) return cur;
      this.imeActive = false;
      this.userPanned = false;
      const restored: ViewportTransform = { ...cur };
      if (Math.abs(cur.scale - this.savedBeforeIme.scale) < 1e-3) {
        restored.tx = this.savedBeforeIme.tx;
        restored.ty = this.savedBeforeIme.ty;
      }
      return KeyboardViewportAvoider.clampNormalBounds(restored, viewW, viewH, fitW, fitH);
    }

    if (!this.imeActive) {
      this.savedBeforeIme = { ...cur };
      this.imeActive = true;
      this.userPanned = false;
    }

    if (this.userPanned) {
      return KeyboardViewportAvoider.clampImeOverscrollBounds(
        cur, viewW, viewH, fitW, fitH, keyboardHeightPx, bottomSafePadPx
      );
    }

    const next: ViewportTransform = { ...cur };
    const canvasW = fitW * cur.scale;
    const canvasH = fitH * cur.scale;
    const visibleBottom = Math.max(topMarginPx + 48, viewH - keyboardHeightPx - bottomSafePadPx);

    const inputY = cur.ty + anchorV * canvasH;
    if (inputY > visibleBottom) {
      next.ty += visibleBottom - inputY;
    } else if (inputY < topMarginPx) {
      next.ty += topMarginPx - inputY;
    }

    if (canvasW > viewW) {
      const inputX = cur.tx + anchorU * canvasW;
      const leftGuard = viewW * 0.15;
      const rightGuard = viewW * 0.85;
      if (inputX < leftGuard) {
        next.tx += leftGuard - inputX;
      } else if (inputX > rightGuard) {
        next.tx += rightGuard - inputX;
      }
    }

    return KeyboardViewportAvoider.clampImeOverscrollBounds(
      next, viewW, viewH, fitW, fitH, keyboardHeightPx, bottomSafePadPx
    );
  }

  static clampNormalBounds(t: ViewportTransform, viewW: number, viewH: number, fitW: number, fitH: number): ViewportTransform {
    const cw = fitW * t.scale;
    const ch = fitH * t.scale;
    return {
      scale: t.scale,
      tx: cw > viewW ? clamp(t.tx, viewW - cw, 0) : (viewW - cw) * 0.5,
      ty: ch > viewH ? clamp(t.ty, viewH - ch, 0) : (viewH - ch) * 0.5
    };
  }

  static clampImeOverscrollBounds(
    t: ViewportTransform,
    viewW: number,
    viewH: number,
    fitW: number,
    fitH: number,
    kbH: number,
    safePad: number
  ): ViewportTransform {
    const cw = fitW * t.scale;
    const ch = fitH * t.scale;
    const visibleBottom = Math.max(64, viewH - kbH - safePad);
    // Relax lower bound so inputs near the bottom of the PC screen can lift above the keyboard.
    const minTy = Math.min(0, visibleBottom - ch);
    const maxTy = Math.max(0, (viewH - ch) * 0.5);
    return {
      scale: t.scale,
      tx: cw > viewW ? clamp(t.tx, viewW - cw, 0) : (viewW - cw) * 0.5,
      ty: clamp(t.ty, minTy, maxTy)
    };
  }
}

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
  const nativeImeHeight = useRef(0);
  const avoider = useRef(new KeyboardViewportAvoider());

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
    const viewportDelta = baseline.current ? Math.max(0, baseline.current.height - height) : 0;
    const effectiveKbHeight = Math.max(viewportDelta, nativeImeHeight.current);
    const keyboardOpen = inputFocused.current && effectiveKbHeight > 80;
    const stageBottom = stage.getBoundingClientRect().bottom;
    stage.style.setProperty('--remote-ime-inset', `${Math.max(0, stageBottom - top - height)}px`);
    const box = media.getBoundingClientRect();
    const image = remoteScreenBounds(box, video.videoWidth, video.videoHeight);
    const panelRect = panel.current?.getBoundingClientRect();
    const panelTop = panelRect?.top ?? Infinity;

    if (!image) {
      stage.style.setProperty('--remote-ime-pan', '0px');
      stage.style.setProperty('--remote-ime-pan-x', '0px');
      return;
    }

    const visibleTop = Math.max(box.top, top);
    const visibleBottom = Math.min(box.top + box.height, top + height, panelTop);
    if (!keyboardOpen) {
      const baseTransform: ViewportTransform = { scale: 1, tx: image.left - box.left, ty: image.top - box.top };
      avoider.current.updateForKeyboard(baseTransform, box.width, box.height, image.width, image.height,
        anchor.current.x / REMOTE_MAX_COORDINATE, anchor.current.y / REMOTE_MAX_COORDINATE, 0);
      stage.style.setProperty('--remote-ime-pan', '0px');
      stage.style.setProperty('--remote-ime-pan-x', '0px');
      return;
    }

    if (visibleBottom <= visibleTop) {
      stage.style.setProperty('--remote-ime-pan', '0px');
      stage.style.setProperty('--remote-ime-pan-x', '0px');
      return;
    }

    // Use KeyboardViewportAvoider with overscroll unlock and drift-free snapshot.
    const occludedFromMediaBottom = Math.max(0, box.top + box.height - visibleBottom);
    const margin = Math.min(24, (visibleBottom - visibleTop) / 3);
    const baseTy = image.top - box.top;
    const baseTx = image.left - box.left;
    const target = avoider.current.updateForKeyboard(
      { scale: 1, tx: baseTx, ty: baseTy },
      box.width,
      box.height,
      image.width,
      image.height,
      anchor.current.x / REMOTE_MAX_COORDINATE,
      anchor.current.y / REMOTE_MAX_COORDINATE,
      occludedFromMediaBottom > 1 ? occludedFromMediaBottom : Math.min(effectiveKbHeight, box.height * 0.65),
      Math.max(0, visibleTop - box.top) + margin,
      margin
    );
    const panY = target.ty - baseTy;
    const panX = target.tx - baseTx;
    stage.style.setProperty('--remote-ime-pan', `${panY}px`);
    stage.style.setProperty('--remote-ime-pan-x', `${panX}px`);
  }, [enabled, mediaRef, stageRef, videoRef]);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!enabled || !stage) return;
    const viewport = window.visualViewport;
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(refresh);
    const media = mediaRef.current;
    if (media) observer?.observe(media);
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
      window.removeEventListener('resize', refresh);
      window.removeEventListener('scroll', refresh);
      viewport?.removeEventListener('resize', refresh);
      viewport?.removeEventListener('scroll', refresh);
      stage.style.removeProperty('--remote-ime-inset');
      stage.style.removeProperty('--remote-ime-pan');
      stage.style.removeProperty('--remote-ime-pan-x');
      baseline.current = undefined;
      inputFocused.current = false;
      nativeImeHeight.current = 0;
      avoider.current.reset();
      anchor.current = { x: 32_768, y: 32_768 };
    };
  }, [enabled, mediaRef, refresh, stageRef]);

  const setPanel = useCallback((form: HTMLFormElement | null) => { panel.current = form; refresh(); }, [refresh]);
  const setAnchor = useCallback((point: RemotePosition) => {
    anchor.current = point;
    avoider.current.clearManualPan();
    refresh();
  }, [refresh]);
  const onFocus = useCallback((focused: boolean) => {
    inputFocused.current = focused;
    refresh();
  }, [refresh]);
  const onManualPan = useCallback(() => { avoider.current.onUserManualPanDuringIme(); }, []);
  return { setPanel, setAnchor, onFocus, onManualPan };
}
