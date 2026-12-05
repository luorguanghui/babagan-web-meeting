import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ClientHost } from '../client/host-bridge.js';
import { RemoteControlHost, type RemoteCaptureCursorEvent, type RemoteControlTransport } from './remote-control-host.js';
import type { RemoteControlMessage } from './remote-control-protocol.js';

const id = '3b907392-8626-4dc3-93c7-e24c8efe6f9c';
const otherId = 'bbb4c2e2-e3fa-4ae4-8eb2-39364858a54d';

function setup(reply: (method: string) => unknown = () => ({ ok: true })) {
  let allow!: (value: { allowed: boolean }) => void;
  const request = vi.fn((method: string) => method === 'remoteControl.request'
    ? new Promise(resolve => { allow = resolve; }) : Promise.resolve(reply(method)));
  const native = { request, subscribe: () => () => undefined } as unknown as ClientHost;
  const host = new RemoteControlHost(() => native, () => 'Viewer');
  host.setSignalingAvailable(true);
  let receive!: (data: unknown) => void;
  let refresh!: () => void;
  let cursorEvent!: (event: RemoteCaptureCursorEvent) => void;
  const unsubscribed = vi.fn();
  const abandon = vi.fn();
  const actions: Array<RemoteControlMessage | [boolean, number]> = [];
  const transport: RemoteControlTransport = {
    key: {}, available: () => available, send: message => { actions.push(message); return true; },
    subscribe: (message, state) => { receive = message; refresh = state; return () => undefined; },
    cursor: {
      requestMode: (showCursor, epoch) => { actions.push([showCursor, epoch]); return true; },
      subscribe: listener => { cursorEvent = listener; return unsubscribed; },
      abandon
    }
  };
  let available = true;
  const track = Object.assign(new EventTarget(), { readyState: 'live' }) as unknown as MediaStreamTrack;
  const dispose = host.attachTransport('viewer', transport, track);
  return { host, actions, request, unsubscribed, abandon, dispose, disconnect: () => { available = false; refresh(); },
    receive: (message: unknown) => receive(JSON.stringify(message)), emit: (event: RemoteCaptureCursorEvent) => cursorEvent(event),
    grant: async () => { allow({ allowed: true }); await vi.advanceTimersByTimeAsync(0); } };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('reports input confirmation only after the consent-bound native action completes', async () => {
  let applied!: (result: { ok: boolean }) => void;
  const { actions, receive, grant, dispose } = setup(method => method === 'remoteControl.input'
    ? new Promise(resolve => { applied = resolve; }) : { ok: true });
  try {
    receive({ type: 'request', id });
    await grant();
    receive({ type: 'pulse', id });
    await vi.advanceTimersByTimeAsync(0);
    expect(actions).toContainEqual({ type: 'input-timing-ready', id });
    receive({ type: 'input-timing-on', id });
    receive({ type: 'input', id, event: { kind: 'key', code: 'KeyA', down: true } });
    expect(actions).not.toContainEqual({ type: 'input-applied', id, sequence: 1 });
    applied({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(actions).toContainEqual({ type: 'input-applied', id, sequence: 1 });
  } finally { dispose(); }
});

it('keeps the embedded cursor until the granted viewer is ready and a captured RTP boundary is confirmed', async () => {
  const { actions, receive, grant, emit, dispose, unsubscribed, abandon } = setup();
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
  expect(actions.at(-1)).toEqual({ type: 'ended', id, reason: 'unavailable' });
  expect(abandon).toHaveBeenCalledOnce();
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

it('re-enables the local cursor only for the same grant after its embedded boundary and recovered capture proof', async () => {
  const { host, actions, receive, grant, emit, dispose } = setup();
  const recovered = (epoch: number) => emit({ type: 'cursor-available', epoch });
  try {
    receive({ type: 'request', id });
    await grant();
    recovered(1);
    expect(actions.at(-1)).toEqual({ type: 'granted', id });
    receive({ type: 'cursor-ready', id });
    emit({ type: 'cursor-mode-applied', epoch: 1, showCursor: false, shape: 'hand', rtpTimestamp: 100 });
    emit({ type: 'cursor-unavailable', epoch: 1 });
    recovered(2);
    expect(actions.at(-1)).toEqual({ type: 'cursor-reset', id, epoch: 2 });
    receive({ type: 'cursor-reset-ack', id, epoch: 2 });
    recovered(2);
    expect(actions.at(-1)).toEqual([true, 2]);
    emit({ type: 'cursor-mode-applied', epoch: 2, showCursor: true, rtpTimestamp: 200 });
    recovered(1);
    expect(actions.at(-1)).toEqual({ type: 'cursor-mode', id, mode: 'video', epoch: 2, rtpTimestamp: 200 });
    recovered(2);
    recovered(2);
    expect(actions.filter(Array.isArray)).toEqual([[false, 1], [true, 2], [false, 3]]);
    emit({ type: 'cursor-mode-applied', epoch: 3, showCursor: false, shape: 'arrow', rtpTimestamp: 300 });
    expect(actions.at(-1)).toEqual({ type: 'cursor-mode', id, mode: 'local', epoch: 3, shape: 'arrow', rtpTimestamp: 300 });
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

it('ends the grant and replaces the capture peer if the viewer never clears the local cursor', async () => {
  const { host, actions, receive, grant, emit, abandon, dispose } = setup();
  try {
    receive({ type: 'request', id });
    await grant();
    receive({ type: 'cursor-ready', id });
    emit({ type: 'cursor-mode-applied', epoch: 1, showCursor: false, shape: 'arrow', rtpTimestamp: 100 });
    emit({ type: 'cursor-unavailable', epoch: 1 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(actions.at(-1)).toEqual({ type: 'cursor-reset', id, epoch: 2 });
    await vi.advanceTimersByTimeAsync(1);
    expect(actions.at(-1)).toEqual({ type: 'ended', id, reason: 'unavailable' });
    expect(abandon).toHaveBeenCalledOnce();
    expect(host.getSnapshot()).toBeUndefined();
    receive({ type: 'cursor-reset-ack', id, epoch: 2 });
    expect(actions.at(-1)).toEqual({ type: 'ended', id, reason: 'unavailable' });
  } finally { dispose(); }
});

it.each([false, true])('revokes host input immediately and waits for the layout ACK (reset already pending: %s)', async pending => {
  const { host, actions, receive, grant, emit, request, abandon, dispose } = setup();
  try {
    receive({ type: 'request', id });
    await grant();
    receive({ type: 'cursor-ready', id });
    emit({ type: 'cursor-mode-applied', epoch: 1, showCursor: false, shape: 'arrow', rtpTimestamp: 100 });
    if (pending) emit({ type: 'cursor-unavailable', epoch: 1 });
    host.stop();
    expect(host.getSnapshot()).toBeUndefined();
    expect(request.mock.lastCall?.[0]).toBe('remoteControl.stop');
    receive({ type: 'input', id, event: { kind: 'release' } });
    expect(request.mock.lastCall?.[0]).toBe('remoteControl.stop');
    expect(actions.filter(action => !Array.isArray(action) && action.type === 'cursor-reset')).toEqual([
      { type: 'cursor-reset', id, epoch: 2 }
    ]);
    expect(actions.at(-1)).toEqual({ type: 'cursor-reset', id, epoch: 2 });
    receive({ type: 'cursor-reset-ack', id: otherId, epoch: 2 });
    expect(actions.at(-1)).toEqual({ type: 'cursor-reset', id, epoch: 2 });
    receive({ type: 'cursor-reset-ack', id, epoch: 2 });
    expect(actions.slice(-2)).toEqual([{ type: 'ended', id, reason: 'ended' }, [true, 2]]);
    expect(abandon).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it('replaces only the cursorless peer when the viewer fails to acknowledge host revocation', async () => {
  const { host, actions, receive, grant, emit, abandon, dispose } = setup();
  try {
    receive({ type: 'request', id });
    await grant();
    receive({ type: 'cursor-ready', id });
    emit({ type: 'cursor-mode-applied', epoch: 1, showCursor: false, shape: 'arrow', rtpTimestamp: 100 });
    host.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(actions.at(-1)).toEqual({ type: 'ended', id, reason: 'ended' });
    expect(abandon).toHaveBeenCalledOnce();
    expect(actions.filter(action => Array.isArray(action))).toEqual([[false, 1]]);
  } finally { dispose(); }
});

it('keeps pending cleanup until the same viewer acknowledges even after cancellation', async () => {
  const { host, actions, receive, grant, emit, abandon, dispose } = setup();
  try {
    receive({ type: 'request', id });
    await grant();
    receive({ type: 'cursor-ready', id });
    emit({ type: 'cursor-mode-applied', epoch: 1, showCursor: false, shape: 'arrow', rtpTimestamp: 100 });
    host.stop();
    receive({ type: 'cancel', id: otherId });
    expect(actions.at(-1)).toEqual({ type: 'cursor-reset', id, epoch: 2 });
    receive({ type: 'cancel', id });
    expect(actions.at(-1)).toEqual({ type: 'cursor-reset', id, epoch: 2 });
    receive({ type: 'cursor-reset-ack', id, epoch: 2 });
    expect(actions.slice(-2)).toEqual([{ type: 'ended', id, reason: 'ended' }, [true, 2]]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(abandon).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it('revokes viewer-cancelled input before asking the former viewer to clear the cursor', async () => {
  const { host, actions, request, receive, grant, emit, dispose } = setup();
  try {
    receive({ type: 'request', id });
    await grant();
    receive({ type: 'cursor-ready', id });
    emit({ type: 'cursor-mode-applied', epoch: 1, showCursor: false, shape: 'arrow', rtpTimestamp: 100 });
    receive({ type: 'cancel', id });
    expect(host.getSnapshot()).toBeUndefined();
    expect(request.mock.lastCall?.[0]).toBe('remoteControl.stop');
    receive({ type: 'input', id, event: { kind: 'release' } });
    expect(request.mock.lastCall?.[0]).toBe('remoteControl.stop');
    expect(actions.at(-1)).toEqual({ type: 'cursor-reset', id, epoch: 2 });
    receive({ type: 'cursor-reset-ack', id, epoch: 2 });
    expect(actions.slice(-2)).toEqual([{ type: 'ended', id, reason: 'ended' }, [true, 2]]);
  } finally { dispose(); }
});

it.each([false, true])('waits for a live viewer’s reset ACK when only meeting signaling drops (reset already pending: %s)', async pending => {
  const { host, actions, request, receive, grant, emit, abandon, dispose } = setup();
  try {
    receive({ type: 'request', id });
    await grant();
    receive({ type: 'cursor-ready', id });
    emit({ type: 'cursor-mode-applied', epoch: 1, showCursor: false, shape: 'arrow', rtpTimestamp: 100 });
    if (pending) emit({ type: 'cursor-unavailable', epoch: 1 });
    host.setSignalingAvailable(false);
    expect(host.getSnapshot()).toBeUndefined();
    expect(request.mock.lastCall?.[0]).toBe('remoteControl.stop');
    expect(actions.filter(action => !Array.isArray(action) && action.type === 'cursor-reset')).toEqual([
      { type: 'cursor-reset', id, epoch: 2 }
    ]);
    expect(actions.filter(action => Array.isArray(action))).toEqual([[false, 1]]);
    expect(actions.at(-1)).toEqual({ type: 'availability', available: false });
    receive({ type: 'cursor-reset-ack', id, epoch: 2 });
    expect(actions.slice(-2)).toEqual([{ type: 'ended', id, reason: 'unavailable' }, [true, 2]]);
    expect(abandon).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it('abandons the affected peer if the transport drops before its local cursor is cleared', async () => {
  const { actions, receive, grant, emit, abandon, disconnect, dispose } = setup();
  try {
    receive({ type: 'request', id });
    await grant();
    receive({ type: 'cursor-ready', id });
    emit({ type: 'cursor-mode-applied', epoch: 1, showCursor: false, shape: 'arrow', rtpTimestamp: 100 });
    disconnect();
    expect(actions.some(action => !Array.isArray(action) && action.type === 'ended')).toBe(true);
    expect(actions.filter(action => Array.isArray(action))).toEqual([[false, 1]]);
    expect(abandon).toHaveBeenCalledOnce();
  } finally { dispose(); }
});

it('probes native edit focus only after a matching granted primary click', async () => {
  const { actions, receive, grant, request, dispose } = setup((method) => method === 'remoteControl.textFocus'
    ? { focus: { x: 113, y: 221 } } : { ok: true });
  const center = { x: 100, y: 200 };
  try {
    receive({ type: 'request', id });
    receive({ type: 'text-focus-probe', id, sequence: 2 });
    await grant();
    receive({ type: 'input', id, event: { kind: 'button', button: 0, down: true, ...center } });
    receive({ type: 'input', id, event: { kind: 'button', button: 0, down: false, ...center } });
    receive({ type: 'text-focus-probe', id: otherId, sequence: 2 });
    receive({ type: 'text-focus-probe', id, sequence: 1 });
    receive({ type: 'text-focus-probe', id, sequence: 2 });
    receive({ type: 'text-focus-probe', id, sequence: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls.map(([method]) => method).filter(method => /input|textFocus/.test(method)))
      .toEqual(['remoteControl.input', 'remoteControl.input', 'remoteControl.textFocus']);
    expect(actions.at(-1)).toEqual({ type: 'text-focus', id, sequence: 2, x: 113, y: 221 });
  } finally { dispose(); }
});
