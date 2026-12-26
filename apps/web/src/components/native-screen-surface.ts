import { type RefObject, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { P2P_ICE_NEGOTIATION_TIMEOUT_MS } from '@meeting/contracts';
import { type NativeScreenPeer, type NativeSurfaceRect } from '../meeting/native-screen-peer.js';
import type { AndroidScreenPreview } from '../client/android-screen-preview.js';

const overlaidControls = [
  'dialog[open]', '[role="dialog"]', '.meeting-quick-popover', '.meeting-room[data-members-expanded] .meeting-members-sidebar',
  '.screen-viewer-controls', '.screen-viewer-request > [role="status"]',
  '.remote-control-floating > button', '.screen-stage-route-status', '.screen-stage-display-message', '.remote-control-bar', '.remote-control-tool-panel'
].join(', ');

// Shipped Windows and Android players accept at most 32 rectangular cutouts.
// Approximate a rounded panel with horizontal spans in physical pixels, merging
// equal spans and reserving slots for the other controls above the video.
export function panelCutouts(rect: NativeSurfaceRect, radius: number, slots: number): NativeSurfaceRect[] {
  const r = Math.floor(Math.min(radius, rect.width / 2, rect.height / 2));
  if (!(r > 1) || slots < 3) return [rect];
  const bands = Math.min(r, Math.floor((slots - 1) / 2), 12);
  const result: NativeSurfaceRect[] = [];
  for (let i = 0; i < bands; i++) {
    // Smaller steps near the horizontal tangent, where the inset changes fastest.
    const top = Math.round(r * (i / bands) ** 2);
    const bottom = Math.round(r * ((i + 1) / bands) ** 2);
    if (bottom === top) continue;
    const dy = r - (top + bottom) / 2;
    const inset = Math.round(r - Math.sqrt(r * r - dy * dy));
    if (!inset) break;
    const last = result.at(-1);
    if (last && last.x === rect.x + inset) last.height += bottom - top;
    else result.push({ x: rect.x + inset, y: rect.y + top, width: rect.width - 2 * inset, height: bottom - top });
  }
  const used = result.reduce((sum, band) => sum + band.height, 0);
  const middle = { ...rect, y: rect.y + used, height: rect.height - 2 * used };
  return [...result, ...(middle.height > 0 ? [middle] : []), ...result.map(band => ({
    ...band, y: rect.y + rect.height - (band.y - rect.y) - band.height
  }))];
}

function isMoving(element: Element): boolean {
  return element.getAnimations?.().some(animation => animation.playState === 'running'
    && animation.effect?.getTiming().iterations !== Infinity) ?? false;
}

function physicalRect(rect: DOMRect, scale: number): NativeSurfaceRect {
  const x = Math.round(rect.left * scale), y = Math.round(rect.top * scale);
  return { x, y, width: Math.round(rect.right * scale) - x, height: Math.round(rect.bottom * scale) - y };
}

function appendControlCutouts(holes: NativeSurfaceRect[], control: Element, video: NativeSurfaceRect, scale: number, remaining: number) {
  if (holes.length >= 32 || control.closest('[hidden]')) return;
  const style = getComputedStyle(control);
  if (style.visibility === 'hidden' || style.opacity === '0') return;
  const hole = physicalRect(control.getBoundingClientRect(), scale);
  if (control.matches('.meeting-quick-popover, .meeting-more-panel')) {
    // Match the CSS reveal, keeping the lower edge anchored to the toolbar.
    const progress = parseFloat(style.getPropertyValue('--meeting-panel-open'));
    if (Number.isFinite(progress)) {
      const height = Math.round(hole.height * Math.max(0, Math.min(1, progress)));
      hole.y += hole.height - height;
      hole.height = height;
    }
  }
  if (hole.width <= 0 || hole.height <= 0 || hole.x >= video.x + video.width || hole.y >= video.y + video.height
    || hole.x + hole.width <= video.x || hole.y + hole.height <= video.y) return;
  const rounded = control.matches('.meeting-quick-popover, .meeting-stage-panel, .chat-lightbox, .screen-viewer-controls, .screen-viewer-request > [role="status"], .remote-control-floating > button, .remote-control-tool-panel');
  const budget = Math.min(control.matches('button') ? 9 : 32, 32 - holes.length - remaining);
  const bands = rounded
    ? panelCutouts(hole, parseFloat(style.borderTopLeftRadius) * scale, budget)
    : [hole];
  // Only changes inside the video should cause a native window update.
  for (const band of bands) {
    const x = Math.max(video.x, band.x), y = Math.max(video.y, band.y);
    const width = Math.min(video.x + video.width, band.x + band.width) - x;
    const height = Math.min(video.y + video.height, band.y + band.height) - y;
    if (width > 0 && height > 0) holes.push({ x, y, width, height });
  }
}

function visibleRect(rect: DOMRect | undefined): rect is DOMRect {
  const scale = window.devicePixelRatio || 1;
  return Boolean(rect && rect.width * scale >= 1 && rect.height * scale >= 1 &&
    rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight &&
    document.visibilityState !== 'hidden');
}

export function useNativeScreenSurface(peer: NativeScreenPeer | undefined,
  elementRef: RefObject<HTMLVideoElement | null>, volume: number, confirm: () => void, preview?: AndroidScreenPreview) {
  const surface = preview ?? peer;
  const [size, setSize] = useState(() => surface?.size);
  const updateVolume = useRef<() => void>(undefined);
  const volumeRef = useRef(volume);
  useLayoutEffect(() => {
    volumeRef.current = volume;
    updateVolume.current?.();
  }, [volume]);

  const unavailable = useSyncExternalStore(
    notify => {
      peer?.addEventListener('connectionstatechange', notify);
      return () => peer?.removeEventListener('connectionstatechange', notify);
    },
    () => Boolean(peer?.failed || peer?.connectionState === 'closed')
  );

  useLayoutEffect(() => {
    setSize(surface?.size);
    if (!surface) return;
    const resize = () => setSize(surface.size);
    surface.addEventListener('video', resize);
    return () => surface.removeEventListener('video', resize);
  }, [surface]);

  useLayoutEffect(() => {
    if (!surface || unavailable) return;
    let last = '';
    let frame: number | undefined;
    const schedule = () => {
      if (frame === undefined && !document.hidden) frame = requestAnimationFrame(layout);
    };
    const observed = new Set<Element>();
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    const layout = () => {
      frame = undefined;
      const element = elementRef.current;
      const box = element?.getBoundingClientRect();
      const scale = window.devicePixelRatio || 1;
      // Fullscreen leaves the chat, roster and dock laid out underneath the
      // stage. Their rectangles still intersect the video but are not on top.
      const layer = element?.closest('.screen-stage[data-fullscreen]') ?? document.fullscreenElement ?? document;
      const visible = visibleRect(box) && !!element && layer.contains(element);
      const rect = visible ? physicalRect(box, scale) : null;
      const holes: NativeSurfaceRect[] = [];
      const controls = new Set(visible ? layer.querySelectorAll(overlaidControls) : []);
      for (const previous of observed) if (!controls.has(previous)) {
        resize?.unobserve(previous);
        observed.delete(previous);
      }
      if (visible && element && isMoving(element)) schedule();
      let remaining = controls.size;
      if (rect) for (const control of controls) {
        remaining--;
        if (!observed.has(control)) {
          resize?.observe(control);
          observed.add(control);
        }
        if (isMoving(control)) schedule();
        appendControlCutouts(holes, control, rect, scale, remaining);
      }
      const level = volumeRef.current;
      const key = JSON.stringify([rect, holes, level]);
      if (key === last) return;
      last = key;
      surface.setSurface(true, level, rect, holes);
    };
    // The video HWND covers the WebView. Track the moving cutouts on paint
    // frames, and stop requesting frames as soon as transitions finish.
    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['open', 'hidden', 'class', 'style', 'role', 'data-state', 'data-fullscreen', 'data-members-expanded'] });
    if (elementRef.current) resize?.observe(elementRef.current);
    const refresh = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      layout();
    };
    updateVolume.current = schedule;
    layout();
    window.addEventListener('resize', schedule);
    document.addEventListener('fullscreenchange', schedule);
    document.addEventListener('scroll', schedule, true);
    document.addEventListener('transitionrun', schedule);
    document.addEventListener('animationstart', schedule);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      mutations.disconnect();
      resize?.disconnect();
      updateVolume.current = undefined;
      window.removeEventListener('resize', schedule);
      document.removeEventListener('fullscreenchange', schedule);
      document.removeEventListener('scroll', schedule, true);
      document.removeEventListener('transitionrun', schedule);
      document.removeEventListener('animationstart', schedule);
      document.removeEventListener('visibilitychange', refresh);
      surface.setSurface(false, 0, null);
    };
  }, [surface, elementRef, unavailable]);

  useEffect(() => {
    if (!peer || unavailable) return;
    let active = true, reading = false;
    let visibleSince: number | undefined;
    const timer = setInterval(() => {
      const box = elementRef.current?.getBoundingClientRect();
      if (!active || !visibleRect(box)) {
        visibleSince = undefined;
        return;
      }
      visibleSince ??= performance.now();
      if (performance.now() - visibleSince >= P2P_ICE_NEGOTIATION_TIMEOUT_MS) {
        clearInterval(timer);
        peer.reportRenderFailure();
        return;
      }
      if (reading) return;
      reading = true;
      void peer.getStats().then(report => {
        if (!active || !Array.from(report.values()).some(stat => stat.type === 'inbound-rtp' && stat.framesRendered > 0)) return;
        clearInterval(timer);
        confirm();
      }).catch(() => undefined).finally(() => { reading = false; });
    }, 180);
    return () => { active = false; clearInterval(timer); };
  }, [peer, confirm, elementRef, unavailable]);

  return { size, unavailable };
}
