import { type RefObject, useEffect, useRef, useState } from 'react';
import { P2P_ICE_NEGOTIATION_TIMEOUT_MS } from '@meeting/contracts';
import { type NativeScreenPeer, type NativeSurfaceRect } from '../meeting/native-screen-peer.js';

const overlaidControls = 'dialog[open], [role="dialog"], .meeting-quick-popover, .screen-stage-fullscreen-exit, .screen-stage-route-status, .remote-control-bar, .remote-control-tool-panel';

function physicalRect(rect: DOMRect, scale: number): NativeSurfaceRect {
  const x = Math.round(rect.left * scale), y = Math.round(rect.top * scale);
  return { x, y, width: Math.round(rect.right * scale) - x, height: Math.round(rect.bottom * scale) - y };
}

function visibleRect(rect: DOMRect | undefined): rect is DOMRect {
  const scale = window.devicePixelRatio || 1;
  return Boolean(rect && rect.width * scale >= 1 && rect.height * scale >= 1 &&
    rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight &&
    document.visibilityState !== 'hidden');
}

export function useNativeScreenSurface(peer: NativeScreenPeer | undefined,
  elementRef: RefObject<HTMLVideoElement | null>, volume: number, confirm: () => void) {
  const [size, setSize] = useState(() => peer?.size);
  const volumeRef = useRef(volume);
  volumeRef.current = volume;

  useEffect(() => {
    setSize(peer?.size);
    if (!peer) return;
    const resize = () => setSize(peer.size);
    peer.addEventListener('video', resize);
    return () => peer.removeEventListener('video', resize);
  }, [peer]);

  useEffect(() => {
    if (!peer) return;
    let last = '';
    const layout = () => {
      const element = elementRef.current;
      const box = element?.getBoundingClientRect();
      const scale = window.devicePixelRatio || 1;
      const visible = visibleRect(box);
      const rect = visible ? physicalRect(box, scale) : null;
      const holes: NativeSurfaceRect[] = [];
      if (visible) for (const control of document.querySelectorAll(overlaidControls)) {
        if (control.closest('[hidden]') || getComputedStyle(control).visibility === 'hidden') continue;
        const bounds = control.getBoundingClientRect();
        if (bounds.width > 0 && bounds.height > 0 && bounds.right > box.left
          && bounds.left < box.right && bounds.bottom > box.top && bounds.top < box.bottom) {
          holes.push(physicalRect(bounds, scale));
        }
      }
      const level = volumeRef.current;
      const key = JSON.stringify([rect, holes, level]);
      if (key === last) return;
      last = key;
      peer.setSurface(true, level, rect, holes.slice(0, 32));
    };
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(layout);
    if (elementRef.current) observer?.observe(elementRef.current);
    layout();
    // The rectangle can move even when neither the element nor the viewport
    // resizes, for example during a drawer or remote-toolbar animation.
    const timer = setInterval(layout, 100);
    window.addEventListener('resize', layout);
    document.addEventListener('visibilitychange', layout);
    return () => {
      clearInterval(timer);
      observer?.disconnect();
      window.removeEventListener('resize', layout);
      document.removeEventListener('visibilitychange', layout);
      peer.setSurface(false, 0, null);
    };
  }, [peer, elementRef]);

  useEffect(() => {
    if (!peer) return;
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
  }, [peer, confirm, elementRef]);

  return size;
}
