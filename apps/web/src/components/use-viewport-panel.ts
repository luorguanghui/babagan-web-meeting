import { useLayoutEffect, type RefObject } from 'react';

/** Float over the clipped stage without moving the panel out of its toolbar's
 * focus / outside-click boundary. The WebView fallback uses fixed positioning. */
export function useViewportPanel(
  panelRef: RefObject<HTMLElement | null>,
  anchorRef: RefObject<HTMLElement | null>,
  open: boolean,
  kind: 'meeting' | 'remote'
) {
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const anchor = anchorRef.current;
    if (!open || !panel || !anchor) return;
    if (panel.showPopover) {
      panel.setAttribute('popover', 'manual');
      try { panel.showPopover(); }
      catch { panel.removeAttribute('popover'); }
    }
    const viewport = window.visualViewport;
    const position = (event?: Event) => {
      if (event?.target instanceof Node && panel.contains(event.target)) return;
      const bounds = anchor.getBoundingClientRect();
      const width = viewport?.width ?? window.innerWidth;
      const height = viewport?.height ?? window.innerHeight;
      const left = (viewport?.offsetLeft ?? 0) + 12;
      const top = (viewport?.offsetTop ?? 0) + 12;
      const right = left + width - 24;
      const bottom = top + height - 24;
      const compact = kind === 'meeting' && (width <= 800 || (width <= 1000 && height <= 500));
      const side = kind === 'remote' && width > height && bounds.left - left >= 260;
      const above = bounds.top - top - 8;
      const below = bottom - bounds.bottom - 8;
      const down = !side && kind === 'remote' && above < 250 && below > above;
      const available = side ? bottom - top : down ? below : above;
      // A short landscape window may require a sheet over the trigger.
      const maxHeight = Math.min(bottom - top, Math.max(164, available));
      panel.style.maxHeight = Math.floor(maxHeight) + 'px';
      panel.style.maxWidth = Math.floor(side ? bounds.left - left - 8 : right - left) + 'px';
      const w = panel.offsetWidth, h = panel.offsetHeight;
      const center = compact ? (left + right) / 2 : (bounds.left + bounds.right) / 2;
      const x = side ? bounds.left - 8 - w : center - w / 2;
      const y = side ? (bounds.top + bounds.bottom - h) / 2 : down ? bounds.bottom + 8 : bounds.top - h - 8;
      panel.style.left = Math.round(Math.max(left, Math.min(right - w, x))) + 'px';
      panel.style.top = Math.round(Math.max(top, Math.min(bottom - h, y))) + 'px';
    };
    position();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => position());
    observer?.observe(panel);
    observer?.observe(anchor);
    if (anchor.parentElement) observer?.observe(anchor.parentElement);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    viewport?.addEventListener('resize', position);
    viewport?.addEventListener('scroll', position);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      viewport?.removeEventListener('resize', position);
      viewport?.removeEventListener('scroll', position);
      panel.removeAttribute('popover');
    };
  }, [anchorRef, kind, open, panelRef]);
}
