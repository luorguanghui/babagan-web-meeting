import { useEffect } from 'react';

import { usePersonalDevices } from '../personal/personal-devices-context.js';
import type { PersonalDeviceSnapshot } from '../personal/personal-device-directory.js';
import { getClientSnapshot, useClientHost, type ClientSnapshot } from './client-host.js';

const checkIntervalMs = 60_000;

/** Vite fingerprints the entry script and stylesheet independently. */
function webBuild(root: ParentNode) {
  const script = root.querySelector('script[type="module"][src^="/assets/index-"]')?.getAttribute('src');
  const style = root.querySelector('link[rel="stylesheet"][href^="/assets/index-"]')?.getAttribute('href');
  const js = script?.match(/^\/assets\/index-([\w-]+)\.js$/)?.[1];
  const css = style?.match(/^\/assets\/index-([\w-]+)\.css$/)?.[1];
  if (!script || !js || (style && !css)) return;
  return { version: css ? js + '.' + css : js, script, style };
}

function idle(client: ClientSnapshot, devices?: PersonalDeviceSnapshot) {
  return !!client.host && !client.joined && !['checking', 'downloading', 'installing'].includes(client.update)
    && !devices?.active && !devices?.connecting && !devices?.enrolling;
}

/** Only pages that can safely restore their current state opt into document replacement. */
export function useClientWebUpdates(pageIdle: boolean): void {
  const client = useClientHost();
  const { directory, snapshot } = usePersonalDevices();
  const enabled = pageIdle && idle(client, snapshot);
  useEffect(() => {
    if (!enabled) return;
    const current = webBuild(document);
    if (!current) return; // Development server or an unversioned document.
    let pending: AbortController | undefined;
    let navigating = false;
    const ready = () => !document.hidden && navigator.onLine !== false
      && idle(getClientSnapshot(), directory?.getSnapshot())
      && !document.activeElement?.matches('input, textarea, [contenteditable="true"]')
      && !document.querySelector('dialog[open], [role="dialog"]')
      && !Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]')).some(input => input.value);
    const check = async () => {
      if (pending || navigating || !ready()) return;
      const href = location.href;
      const controller = pending = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      const options: RequestInit = { cache: 'no-store', mode: 'same-origin', redirect: 'error', signal: controller.signal };
      try {
        const response = await fetch('/index.html', options);
        if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) return;
        const template = document.createElement('template');
        template.innerHTML = await response.text();
        const next = webBuild(template.content);
        const target = new URL(href);
        if (!next || next.version === current.version || target.searchParams.get('webVersion') === next.version
          || (current.style && !next.style) || controller.signal.aborted) return;

        // During rollout a missing bundle can return the SPA document with HTTP 200.
        const available = async (path: string, type: RegExp) => {
          const asset = await fetch(path, { ...options, method: 'HEAD' });
          return asset.ok && type.test(asset.headers.get('content-type') ?? '');
        };
        const assets = await Promise.all([
          available(next.script, /^(?:application|text)\/javascript\b/i),
          !next.style || available(next.style, /^text\/css\b/i)
        ]);
        if (!assets.every(Boolean) || controller.signal.aborted || location.href !== href || !ready()) return;
        // Keep the route, invitation and native version. A stale response cannot trigger a reload loop.
        target.searchParams.set('webVersion', next.version);
        navigating = true;
        location.replace(target.href);
      } catch {
        // Network changes and partial releases leave the current app usable.
        navigating = false;
      } finally {
        clearTimeout(timeout);
        pending = undefined;
      }
    };
    void check();
    const timer = setInterval(check, checkIntervalMs);
    window.addEventListener('focus', check);
    window.addEventListener('online', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(timer);
      pending?.abort();
      window.removeEventListener('focus', check);
      window.removeEventListener('online', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [enabled, directory]);
}
