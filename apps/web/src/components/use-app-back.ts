import { useLayoutEffect, useRef } from 'react';

// Android dispatches one cancelable event. Never synthesize Escape or Backspace
// here: a remote desktop may currently own the keyboard.
const layers = ['navigation', 'roster', 'fullscreen', 'tools', 'panel', 'dialog'] as const;
type Layer = typeof layers[number];
type BackHandler = () => void | false;
const handlers = new Map<BackHandler, Layer>();

function dispatchBack(event: Event) {
  if (event.defaultPrevented) return;
  const stack = Array.from(handlers).reverse().sort((a, b) => layers.indexOf(b[1]) - layers.indexOf(a[1]));
  for (const [handle] of stack) {
    if (handle() === false) continue;
    event.preventDefault();
    return;
  }
}

export function useAppBack(layer: Layer, enabled: boolean, handler: BackHandler) {
  const latest = useRef(handler);
  useLayoutEffect(() => { latest.current = handler; });
  useLayoutEffect(() => {
    if (!enabled) return;
    const handle = () => latest.current();
    if (!handlers.size) window.addEventListener('babagan:back', dispatchBack);
    handlers.set(handle, layer);
    return () => {
      handlers.delete(handle);
      if (!handlers.size) window.removeEventListener('babagan:back', dispatchBack);
    };
  }, [enabled, layer]);
}
