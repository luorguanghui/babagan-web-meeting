import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ClientHost } from '../client/host-bridge.js';
import { RemoteControlHost, type RemoteCaptureCursorEvent, type RemoteControlTransport } from './remote-control-host.js';
import type { RemoteControlMessage } from './remote-control-protocol.js';

const id = '3b907392-8626-4dc3-93c7-e24c8efe6f9c';
const otherId = 'bbb4c2e2-e3fa-4ae4-8eb2-39364858a54d';

function setup() {
  let allow!: (value: { allowed: boolean }) => void;
  const request = vi.fn((method: string) => method === 'remoteControl.request'
    ? new Promise(resolve => { allow = resolve; }) : Promise.resolve({ ok: true }));
  const native = { request, subscribe: () => () => undefined } as unknown as ClientHost;
  const host = new RemoteControlHost(() => native, () => 'Viewer');
  host.setSignalingAvailable(true);
  let receive!: (data: unknown) => void;
  let refresh!: () => void;
  let cursorEvent!: (event: RemoteCaptureCursorEvent) => void;
  const unsubscribed = vi.fn();
  const actions: Array<RemoteControlMessage | [boolean, number]> = [];
  const transport: RemoteControlTransport = {
    key: {}, available: () => available, send: message => { actions.push(message); return true; },
    subscribe: (message, state) => { receive = message; refresh = state; return () => undefined; },
    cursor: {
      requestMode: (showCursor, epoch) => { actions.push([showCursor, epoch]); return true; },
      subscribe: listener => { cursorEvent = listener; return unsubscribed; }
    }
  };
  let available = true;
  const track = Object.assign(new EventTarget(), { readyState: 'live' }) as unknown as MediaStreamTrack;
  const dispose = host.attachTransport('viewer', transport, track);
  return { host, actions, request, unsubscribed, dispose, disconnect: () => { available = false; refresh(); },
    receive: (message: unknown) => receive(JSON.stringify(message)), emit: (event: RemoteCaptureCursorEvent) => cursorEvent(event),
    grant: async () => { allow({ allowed: true }); await vi.advanceTimersByTimeAsync(0); } };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('keeps the embedded cursor until the granted viewer is ready and a captured RTP boundary is confirmed', async () => {
  const { actions, receive, grant, emit, dispose, unsubscribed } = setup();
  try {
    receive({ type: 'request', id });
    receive({ type: 'cursor-ready', id });
    expect(actions).toEqual([{ type: 'availability', available: true }]);
    await grant();
    expect(actions.at(-1)).toEqual({ type: 'granted', id });
    receive({ type: 'cursor-ready', id });
    expect(actions.at(-1)).toEqual([false, 1]);
    emit({ type: 'cursor-mode-applied', epoch: 2, showCursor: false, shape: 'hand', rtpTimestamp: 100 });
    expect(actions.at(-1)).toEqual([false, 1]);
    emit({ type: 'cursor-mode-applied', epoch: 1, showCursor: false, shape: 'text', rtpTimestamp: 100 });
    expect(actions.at(-1)).toEqual({ type: 'cursor-mode', id, epoch: 1, mode: 'local', shape: 'text', rtpTimestamp: 100 });
    emit({ type: 'cursor-shape', epoch: 1, shape: 'hidden' });
    expect(actions.at(-1)).toEqual({ type: 'cursor-state', id, epoch: 1, shape: 'hidden' });
  } finally { dispose(); }
  expect(unsubscribed).toHaveBeenCalledOnce();
  expect(actions.slice(-2)).toEqual([{ type: 'ended', id, reason: 'unavailable' }, [true, 2]]);
});

it('clears the local cursor before re-embedding an unsupported shape and keeps the grant', async () => {
  const { host, actions, receive, grant, emit, dispose } = setup();
  try {
    receive({ type: 'request', id });
    await grant();
    receive({ type: 'cursor-ready', id });
    emit({ type: 'cursor-mode-applied', epoch: 1, showCursor: false, shape: 'text', rtpTimestamp: 100 });
    emit({ type: 'cursor-unavailable', epoch: 1 });
    expect(actions.at(-1)).toEqual({ type: 'cursor-reset', id, epoch: 2 });
    receive({ type: 'cursor-reset-ack', id: otherId, epoch: 2 });
    receive({ type: 'cursor-reset-ack', id, epoch: 1 });
    expect(actions.at(-1)).toEqual({ type: 'cursor-reset', id, epoch: 2 });
    receive({ type: 'cursor-reset-ack', id, epoch: 2 });
    expect(actions.at(-1)).toEqual([true, 2]);
    emit({ type: 'cursor-mode-applied', epoch: 2, showCursor: true, rtpTimestamp: 200 });
    expect(actions.at(-1)).toEqual({ type: 'cursor-mode', id, mode: 'video', epoch: 2, rtpTimestamp: 200 });
    expect(host.getSnapshot()?.phase).toBe('active');
  } finally { dispose(); }
});

it('restores video when the controlling link disconnects and drops stale capture updates', async () => {
  const { actions, receive, grant, emit, disconnect, dispose } = setup();
  try {
    receive({ type: 'request', id });
    await grant();
    receive({ type: 'cursor-ready', id });
    disconnect();
    expect(actions.slice(-3)).toEqual([{ type: 'ended', id, reason: 'unavailable' }, [true, 2], { type: 'availability', available: false }]);
    const length = actions.length;
    emit({ type: 'cursor-mode-applied', epoch: 1, showCursor: false, shape: 'arrow', rtpTimestamp: 100 });
    expect(actions).toHaveLength(length);
  } finally { dispose(); }
});

it('ends the grant before restoring video if the viewer never clears the local cursor', async () => {
  const { host, actions, receive, grant, emit, dispose } = setup();
  try {
    receive({ type: 'request', id });
    await grant();
    receive({ type: 'cursor-ready', id });
    emit({ type: 'cursor-mode-applied', epoch: 1, showCursor: false, shape: 'arrow', rtpTimestamp: 100 });
    emit({ type: 'cursor-unavailable', epoch: 1 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(actions.at(-1)).toEqual({ type: 'cursor-reset', id, epoch: 2 });
    await vi.advanceTimersByTimeAsync(1);
    expect(actions.slice(-2)).toEqual([{ type: 'ended', id, reason: 'unavailable' }, [true, 3]]);
    expect(host.getSnapshot()).toBeUndefined();
    receive({ type: 'cursor-reset-ack', id, epoch: 2 });
    expect(actions.at(-1)).toEqual([true, 3]);
  } finally { dispose(); }
});
