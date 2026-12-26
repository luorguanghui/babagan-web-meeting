import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useClientWebUpdates } from './client-web-updates.js';

const state = vi.hoisted(() => ({
  host: { platform: 'android' } as { platform: string } | undefined,
  joined: false, update: 'current', active: false, connecting: false, enrolling: false
}));
vi.mock('./client-host.js', () => ({ getClientSnapshot: () => state, useClientHost: () => state }));
vi.mock('../personal/personal-devices-context.js', () => {
  const directory = { getSnapshot: () => state };
  return { usePersonalDevices: () => ({ directory, snapshot: state }) };
});

const replace = vi.fn();
const entry = document.createElement('script');
const html = (build = 'newBuild') => new Response(
  `<script type="module" crossorigin src="/assets/index-${build}.js"></script>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
const request = vi.fn(async (input: RequestInfo | URL) => input === '/index.html'
  ? html() : new Response(null, { headers: { 'Content-Type': 'application/javascript' } }));
beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(state, { host: { platform: 'android' }, joined: false, update: 'current', active: false, connecting: false, enrolling: false });
  entry.type = 'module';
  entry.src = '/assets/index-oldBuild.js';
  document.head.append(entry);
  vi.stubGlobal('location', { href: 'https://meet.example.test/devices', replace });
  vi.stubGlobal('fetch', request);
});
afterEach(() => {
  cleanup();
  entry.remove();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each([
  { joined: true }, { active: true }, { connecting: true }, { enrolling: true },
  { update: 'downloading' }, { update: 'installing' }, { update: 'checking' }
])('defers Android web updates during %j and checks when idle', async busy => {
  const idle = { ...state };
  Object.assign(state, busy);
  const view = renderHook(() => useClientWebUpdates(true));
  await vi.advanceTimersByTimeAsync(90_000);
  expect(request).not.toHaveBeenCalled();
  Object.assign(state, idle);
  view.rerender();
  await vi.advanceTimersByTimeAsync(0);
  expect(replace).toHaveBeenCalledOnce();
});

it('rechecks the live session before navigating and discards an unmounted request', async () => {
  const first = Promise.withResolvers<Response>();
  request.mockReturnValueOnce(first.promise);
  const view = renderHook(() => useClientWebUpdates(true));
  state.active = true;
  first.resolve(html());
  await vi.advanceTimersByTimeAsync(0);
  expect(replace).not.toHaveBeenCalled();
  state.active = false;
  const second = Promise.withResolvers<Response>();
  request.mockReturnValueOnce(second.promise);
  window.dispatchEvent(new Event('online'));
  view.unmount();
  second.resolve(html());
  await vi.advanceTimersByTimeAsync(60_000);
  expect(replace).not.toHaveBeenCalled();
});

it('ignores failed checks, HTML error pages and missing assets, then picks up a published build once', async () => {
  request.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(html('oldBuild'))
    .mockResolvedValueOnce(new Response('<html>Loading</html>', { headers: { 'Content-Type': 'text/html' } }))
    .mockResolvedValueOnce(html()).mockResolvedValueOnce(new Response(null, { status: 404 }));
  renderHook(() => useClientWebUpdates(true));
  await vi.advanceTimersByTimeAsync(180_000);
  expect(replace).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(replace).toHaveBeenCalledOnce();
});

it('does not reload ordinary browsers or loop when a proxy keeps returning the previous document', async () => {
  state.host = undefined;
  const view = renderHook(() => useClientWebUpdates(true));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request).not.toHaveBeenCalled();
  location.href += '?webVersion=newBuild';
  state.host = { platform: 'windows' };
  view.rerender();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(replace).not.toHaveBeenCalled();
});

it('keeps checking after client navigation changes the URL without remounting the page', async () => {
  request.mockResolvedValueOnce(html('oldBuild'));
  renderHook(() => useClientWebUpdates(true));
  await vi.advanceTimersByTimeAsync(0);
  location.href = 'https://meet.example.test/devices?tab=online';
  await vi.advanceTimersByTimeAsync(60_000);
  expect(replace).toHaveBeenCalledExactlyOnceWith('https://meet.example.test/devices?tab=online&webVersion=newBuild');
});

it('checks a stylesheet-only release on return to the foreground and rejects SPA fallbacks for assets', async () => {
  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.href = '/assets/index-oldStyle.css';
  document.head.append(style);
  const release = () => new Response(
    '<script type="module" src="/assets/index-oldBuild.js"></script><link rel="stylesheet" href="/assets/index-newStyle.css">',
    { headers: { 'Content-Type': 'text/html' } });
  const asset = (type: string) => new Response(null, { headers: { 'Content-Type': type } });
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  try {
    request.mockResolvedValueOnce(release()).mockResolvedValueOnce(asset('text/javascript')).mockResolvedValueOnce(asset('text/html'))
      .mockResolvedValueOnce(release()).mockResolvedValueOnce(asset('text/javascript')).mockResolvedValueOnce(asset('text/css'));
    renderHook(() => useClientWebUpdates(true));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(replace).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(replace).toHaveBeenCalledExactlyOnceWith('https://meet.example.test/devices?webVersion=oldBuild.newStyle');
  } finally {
    hidden.mockRestore();
    style.remove();
  }
});
