import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientHost } from '../client/host-bridge.js';
import { RemoteControlHost } from './remote-control-host.js';
import { RemoteControlViewer } from './remote-control-viewer.js';
import { parseRemoteControlMessage, remoteScreenPosition } from './remote-control-protocol.js';

class Channel extends EventTarget {
  readyState: RTCDataChannelState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  bufferWrites = false;
  readonly sent: unknown[] = [];
  send(message: string) {
    this.sent.push(JSON.parse(message));
    if (this.bufferWrites) this.bufferedAmount += message.length;
  }
  drain() {
    const wasBuffered = this.bufferedAmount > this.bufferedAmountLowThreshold;
    this.bufferedAmount = 0;
    if (wasBuffered) this.dispatchEvent(new Event('bufferedamountlow'));
  }
  receive(message: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
  close() { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); }
}

function connection() {
  const ice = Object.assign(new EventTarget(), {
    getSelectedCandidatePair: vi.fn(() => ({ local: { type: 'host' }, remote: { type: 'srflx' } }))
  });
  const pc = Object.assign(new EventTarget(), { connectionState: 'connected', sctp: { transport: { iceTransport: ice } } });
  const track = Object.assign(new EventTarget(), { readyState: 'live' });
  return { ice, pc: pc as unknown as RTCPeerConnection, track: track as unknown as MediaStreamTrack };
}

const ID = '3b907392-8626-4dc3-93c7-e24c8efe6f9c';
const otherId = 'bbb4c2e2-e3fa-4ae4-8eb2-39364858a54d';
const move = { kind: 'move', x: 1024, y: 2048 };

async function flushMessages() { await vi.advanceTimersByTimeAsync(0); }

describe('remote-control wire protocol', () => {
  it('accepts bounded input and rejects malformed or oversized input', () => {
    const input = { type: 'input', id: ID, event: move };
    expect(parseRemoteControlMessage(JSON.stringify(input))).toEqual(input);
    for (const event of [{ ...move, x: -1 }, { ...move, y: 65_536 }, { ...move, x: 1.25 },
      { kind: 'key', code: 'Bad', down: true }, { kind: 'text', text: '你'.repeat(257) }, { kind: 'run', command: 'example' },
      { kind: 'button', button: 4, down: true, x: 0, y: 0 }]) {
      expect(parseRemoteControlMessage(JSON.stringify({ ...input, event }))).toBeUndefined();
    }
    expect(parseRemoteControlMessage(JSON.stringify({ ...input, id: 'unbound' }))).toBeUndefined();
    expect(parseRemoteControlMessage(' '.repeat(2049))).toBeUndefined();
  });

  it('maps the actual contained image and ignores the letterbox', () => {
    const box = { left: 100, top: 10, width: 400, height: 300 };
    expect(remoteScreenPosition(box, 1920, 1080, 300, 160)).toEqual({ x: 32768, y: 32768 });
    expect(remoteScreenPosition(box, 1920, 1080, 300, 20)).toBeUndefined();
    expect(remoteScreenPosition(box, 1920, 1080, 600, 325, true)).toEqual({ x: 65535, y: 65535 });
    expect(remoteScreenPosition(box, 0, 0, 300, 160)).toBeUndefined();
  });

  it('accepts signed relative motion and coordinate-free buttons and wheels', () => {
    const events = [
      { kind: 'move-relative', dx: -2_048, dy: 2_048 },
      { kind: 'button-relative', button: 2, down: true },
      { kind: 'wheel-relative', dx: -120, dy: 120 }
    ];
    for (const event of events) {
      const message = { type: 'input', id: ID, event };
      expect(parseRemoteControlMessage(JSON.stringify(message))).toEqual(message);
      expect(parseRemoteControlMessage(JSON.stringify({ ...message, event: { ...event, x: 1, y: 2 } }))).toBeUndefined();
    }
    for (const dx of [2_049, -2_049, 0.5, '1', 0])
      expect(parseRemoteControlMessage(JSON.stringify({ type: 'input', id: ID, event: { kind: 'move-relative', dx, dy: 0 } }))).toBeUndefined();
  });

  it('validates the session-bound host pointer mode', () => {
    const message = { type: 'pointer-mode', id: ID, mode: 'relative' };
    expect(parseRemoteControlMessage(JSON.stringify(message))).toEqual(message);
    expect(parseRemoteControlMessage(JSON.stringify({ ...message, mode: 'unknown' }))).toBeUndefined();
    expect(parseRemoteControlMessage(JSON.stringify({ ...message, cursor: 'hidden' }))).toBeUndefined();
  });
});

describe('Windows host remote-control authorization', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    let allow!: (result: { allowed: boolean; relativePointer?: boolean }) => void;
    const request = vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>(method => method === 'remoteControl.request'
      ? new Promise(resolve => { allow = resolve; }) : Promise.resolve({ ok: true }));
    const native = { platform: 'windows', request, subscribe: () => () => undefined } as unknown as ClientHost;
    const host = new RemoteControlHost(() => native, identity => identity === 'attendee-a' ? 'Alex' : 'Jo');
    host.setSignalingAvailable(true);
    function attach(identity: string) {
      const channel = new Channel(), { pc, track, ice } = connection();
      const dispose = host.attach(identity, channel as unknown as RTCDataChannel, pc, track);
      return { channel, pc, track, ice, dispose };
    }
    return { host, request, attach, allow: (result: boolean, relativePointer?: boolean) => allow({ allowed: result, relativePointer }) };
  }

  it.each([false, true])('authorizes relative input only when the native grant supports it (%s)', async capability => {
    const { request, attach, allow } = setup();
    const { channel, dispose } = attach('attendee-a');
    const event = { kind: 'move-relative', dx: -11, dy: 17 };
    const send = () => channel.receive({ type: 'input', id: ID, event });
    try {
      channel.receive({ type: 'request', id: ID });
      send();
      allow(true, capability);
      await flushMessages();
      const modes = channel.sent.filter(message => (message as { type: string }).type === 'relative-pointer');
      expect(modes).toEqual(capability ? [{ type: 'relative-pointer', id: ID }] : []);
      send();
      await flushMessages();
      expect(request.mock.calls.filter(([method]) => method === 'remoteControl.input').map(([, params]) => params?.event))
        .toEqual(capability ? [event] : []);
    } finally { dispose(); }
  });

  it('merges queued deltas in the same direction without losing reversals or crossing a button', async () => {
    const { request, attach, allow } = setup();
    const { channel, dispose } = attach('attendee-a');
    try {
      channel.receive({ type: 'request', id: ID });
      allow(true, true);
      await flushMessages();
      request.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ ok: true }), 250)));
      const send = (event: unknown) => channel.receive({ type: 'input', id: ID, event });
      const motion = (dx: number, dy: number) => ({ kind: 'move-relative', dx, dy });
      const button = { kind: 'button-relative', button: 0, down: true };
      send(motion(10, 0));
      send(motion(500, 25));
      send(motion(1400, 30));
      send(motion(500, 0));
      send(motion(-700, 0));
      send(button);
      send(motion(-100, 0));
      await vi.advanceTimersByTimeAsync(1500);
      expect(request.mock.calls.filter(([method]) => method === 'remoteControl.input').map(([, params]) => params?.event))
        .toEqual([motion(10, 0), motion(1900, 55), motion(500, 0), motion(-700, 0), button, motion(-100, 0)]);
    } finally { dispose(); }
  });

  it('relays changed pointer mode from the native heartbeat only to the granted desktop viewer', async () => {
    const { request, attach, allow } = setup();
    const { channel, dispose } = attach('attendee-a');
    const other = attach('attendee-b');
    try {
      channel.receive({ type: 'request', id: ID });
      allow(true, true);
      await flushMessages();
      let mode = 'relative';
      request.mockImplementation(async () => ({ ok: true, pointerMode: mode }));
      const pulse = (target: Channel, id = ID) => target.receive({ type: 'pulse', id });
      pulse(other.channel);
      pulse(channel, otherId);
      pulse(channel);
      await flushMessages();
      pulse(channel);
      await flushMessages();
      mode = 'absolute';
      pulse(channel);
      await flushMessages();
      expect(channel.sent.filter(message => (message as { type: string }).type === 'pointer-mode'))
        .toEqual([{ type: 'pointer-mode', id: ID, mode: 'relative' }, { type: 'pointer-mode', id: ID, mode: 'absolute' }]);
      expect(other.channel.sent.filter(message => (message as { type: string }).type === 'pointer-mode')).toEqual([]);
      channel.receive({ type: 'pointer-mode', id: ID, mode: 'relative' });
      expect(request.mock.calls.filter(([method]) => method === 'remoteControl.pulse')).toHaveLength(3);
    } finally { dispose(); other.dispose(); }
  });

  it('binds input to the approved request on the specific attendee channel', async () => {
    const { request, attach, allow } = setup();
    const a = attach('attendee-a'), b = attach('attendee-b');
    expect(a.channel.sent).toContainEqual({ type: 'availability', available: true });
    a.channel.receive({ type: 'request', id: ID });
    a.channel.receive({ type: 'input', id: ID, event: move });
    b.channel.receive({ type: 'request', id: otherId });
    expect(b.channel.sent).toContainEqual({ type: 'ended', id: otherId, reason: 'busy' });
    expect(request.mock.calls.map(([method]) => method)).toEqual(['remoteControl.request']);
    allow(true);
    await flushMessages();
    expect(a.channel.sent).toContainEqual({ type: 'granted', id: ID });
    b.channel.receive({ type: 'input', id: ID, event: move });
    a.channel.receive({ type: 'input', id: otherId, event: move });
    a.channel.receive({ type: 'input', id: ID, event: move });
    await flushMessages();
    expect(request.mock.calls.map(([method]) => method)).toEqual(['remoteControl.request', 'remoteControl.input']);
    a.dispose();
    expect(request.mock.calls.map(([method]) => method).at(-1)).toBe('remoteControl.stop');
    b.dispose();
  });

  it('revokes on relay migration and ignores a late native grant after the request is cancelled', async () => {
    const { request, attach, allow } = setup();
    const { channel, ice, dispose } = attach('attendee-a');
    channel.receive({ type: 'request', id: ID });
    ice.getSelectedCandidatePair.mockReturnValue({ local: { type: 'relay' }, remote: { type: 'host' } });
    ice.dispatchEvent(new Event('selectedcandidatepairchange'));
    allow(true);
    await flushMessages();
    channel.receive({ type: 'input', id: ID, event: move });
    expect(channel.sent).not.toContainEqual({ type: 'granted', id: ID });
    expect(channel.sent).toContainEqual({ type: 'availability', available: false });
    expect(request.mock.calls.map(([method]) => method)).toEqual(['remoteControl.request', 'remoteControl.stop']);
    dispose();
  });

  it('stops the native lease immediately when meeting signaling disconnects', async () => {
    const { host, request, attach, allow } = setup();
    const { channel, dispose } = attach('attendee-a');
    channel.receive({ type: 'request', id: ID });
    allow(true);
    await flushMessages();
    host.setSignalingAvailable(false);
    expect(channel.sent).toContainEqual({ type: 'ended', id: ID, reason: 'unavailable' });
    channel.receive({ type: 'input', id: ID, event: move });
    expect(request.mock.calls.map(([method]) => method)).toEqual(['remoteControl.request', 'remoteControl.stop']);
    dispose();
  });

  it.each([false, true])('coalesces queued moves across a heartbeat without crossing a keyboard action (key: %s)', async withKey => {
    const { request, attach, allow } = setup();
    const { channel, dispose } = attach('attendee-a');
    try {
      channel.receive({ type: 'request', id: ID });
      allow(true);
      await flushMessages();
      const dispatched: Array<[string, unknown, number]> = [];
      const start = Date.now();
      request.mockImplementation((method, params) => {
        if (method === 'remoteControl.input' || method === 'remoteControl.pulse') {
          dispatched.push([method, params?.event, Date.now() - start]);
        }
        return new Promise(resolve => setTimeout(() => resolve({ ok: true }), 250));
      });
      const input = (event: unknown) => channel.receive({ type: 'input', id: ID, event });
      const intermediate = { ...move, x: 4000 };
      const newest = { ...move, x: 6000 };
      const key = { kind: 'key', code: 'KeyA', down: true };
      input(move);
      input(intermediate);
      if (withKey) input(key);
      channel.receive({ type: 'pulse', id: ID });
      input(newest);
      await vi.advanceTimersByTimeAsync(1250);
      expect(dispatched).toEqual(withKey ? [
        ['remoteControl.input', move, 0],
        ['remoteControl.input', intermediate, 250],
        ['remoteControl.input', key, 500],
        ['remoteControl.pulse', undefined, 750],
        ['remoteControl.input', newest, 1000]
      ] : [
        ['remoteControl.input', move, 0],
        ['remoteControl.pulse', undefined, 250],
        ['remoteControl.input', newest, 500]
      ]);
      expect(channel.sent.filter(message => (message as { type: string }).type === 'ack'))
        .toEqual([{ type: 'ack', id: ID }]);
    } finally { dispose(); }
  });

  it('skips a queued hover bridge round trip when a click provides its own position', async () => {
    const { request, attach, allow } = setup();
    const { channel, dispose } = attach('attendee-a');
    channel.receive({ type: 'request', id: ID });
    allow(true);
    await flushMessages();
    request.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ ok: true }), 250)));
    const input = (event: unknown) => channel.receive({ type: 'input', id: ID, event });
    const click = { kind: 'button', button: 0, down: true, x: 6000, y: 2048 };
    input(move);
    input({ ...move, x: 4000 });
    input(click);
    await vi.advanceTimersByTimeAsync(250);
    expect(request.mock.calls.filter(([method]) => method === 'remoteControl.input').map(([, params]) => params?.event))
      .toEqual([move, click]);
    dispose();
  });

  it('keeps the queued drag move before the button is released', async () => {
    const { request, attach, allow } = setup();
    const { channel, dispose } = attach('attendee-a');
    channel.receive({ type: 'request', id: ID });
    allow(true);
    await flushMessages();
    request.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ ok: true }), 250)));
    const input = (event: unknown) => channel.receive({ type: 'input', id: ID, event });
    const down = { kind: 'button', button: 0, down: true, x: 500, y: 2048 };
    const up = { ...down, down: false, x: 6000 };
    input(down);
    input(move);
    input(up);
    await vi.advanceTimersByTimeAsync(500);
    expect(request.mock.calls.filter(([method]) => method === 'remoteControl.input').map(([, params]) => params?.event))
      .toEqual([down, move, up]);
    dispose();
  });
});

describe('remote-control viewer lease', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function activeViewer() {
    const channel = new Channel(), { pc } = connection(), viewer = new RemoteControlViewer();
    const dispose = viewer.attach(channel as unknown as RTCDataChannel, pc, () => ({} as MediaStream));
    viewer.setSignalingAvailable(true);
    channel.receive({ type: 'availability', available: true });
    viewer.request();
    const { id } = channel.sent.at(-1) as { id: string };
    channel.receive({ type: 'granted', id });
    channel.sent.length = 0;
    channel.bufferWrites = true;
    const inputs = () => channel.sent.filter((message): message is { type: 'input'; event: unknown } =>
      (message as { type: string }).type === 'input').map(message => message.event);
    return { channel, viewer, dispose, inputs, id };
  }

  it('keeps every authorized relative delta ahead of a click on the buffered channel', () => {
    const { channel, viewer, dispose, inputs, id } = activeViewer();
    const right = { kind: 'move-relative', dx: 100, dy: 10 } as const;
    const left = { ...right, dx: -50 };
    const click = { kind: 'button-relative', button: 0, down: true } as const;
    try {
      channel.receive({ type: 'relative-pointer', id: otherId });
      expect(viewer.sendInput(right)).toBe(false);
      channel.receive({ type: 'relative-pointer', id });
      expect(viewer.sendInput(right)).toBe(true);
      expect(viewer.sendInput(left)).toBe(true);
      expect(viewer.sendInput(click)).toBe(true);
      expect(inputs()).toEqual([right, left, click]);
    } finally { dispose(); }
  });

  it('accepts mode updates only for its own capable active grant and clears mode on stop', () => {
    const { channel, viewer, dispose, id } = activeViewer();
    try {
      channel.receive({ type: 'pointer-mode', id, mode: 'relative' });
      expect(viewer.getSnapshot()?.pointerMode).toBeUndefined();
      channel.receive({ type: 'relative-pointer', id });
      channel.receive({ type: 'pointer-mode', id: otherId, mode: 'relative' });
      expect(viewer.getSnapshot()?.pointerMode).toBeUndefined();
      channel.receive({ type: 'pointer-mode', id, mode: 'relative' });
      expect(viewer.getSnapshot()?.pointerMode).toBe('relative');
      channel.receive({ type: 'pointer-mode', id, mode: 'absolute' });
      expect(viewer.getSnapshot()?.pointerMode).toBe('absolute');
      viewer.stop();
      expect(viewer.getSnapshot()?.pointerMode).toBeUndefined();
    } finally { dispose(); }
  });

  it('keeps only the newest unsent position while the control channel is buffered', () => {
    const { channel, viewer, dispose, inputs } = activeViewer();
    expect(viewer.sendInput({ kind: 'move', x: 100, y: 200 })).toBe(true);
    for (let x = 101; x <= 160; x++) expect(viewer.sendInput({ kind: 'move', x, y: 200 })).toBe(true);
    expect(inputs()).toEqual([{ kind: 'move', x: 100, y: 200 }]);
    channel.drain();
    expect(inputs()).toEqual([{ kind: 'move', x: 100, y: 200 }, { kind: 'move', x: 160, y: 200 }]);
    dispose();
  });

  it('lets an absolute click replace unsent movement and never replays the move after it', () => {
    const { channel, viewer, dispose, inputs } = activeViewer();
    const first = { kind: 'move', x: 100, y: 200 } as const;
    const click = { kind: 'button', button: 0, down: true, x: 300, y: 400 } as const;
    viewer.sendInput(first);
    viewer.sendInput({ ...first, x: 200 });
    expect(viewer.sendInput(click)).toBe(true);
    expect(viewer.sendInput({ ...click, down: false })).toBe(true);
    channel.drain();
    expect(inputs()).toEqual([first, click, { ...click, down: false }]);
    dispose();
  });

  it('keeps pending drag movement before scrolling and releasing the held button', () => {
    const { channel, viewer, dispose, inputs } = activeViewer();
    const down = { kind: 'button', button: 0, down: true, x: 100, y: 200 } as const;
    const drag = { kind: 'move', x: 200, y: 200 } as const;
    const wheel = { kind: 'wheel', x: 300, y: 400, dx: 0, dy: 120 } as const;
    const up = { ...down, down: false, x: 300, y: 400 };
    viewer.sendInput(down);
    viewer.sendInput(drag);
    viewer.sendInput(wheel);
    viewer.sendInput(up);
    channel.drain();
    expect(inputs()).toEqual([down, drag, wheel, up]);
    dispose();
  });

  it('discards unsent absolute drag positions at a format boundary while preserving release', () => {
    const { channel, viewer, dispose, inputs, id } = activeViewer();
    const down = { kind: 'button', button: 0, down: true, x: 100, y: 200 } as const;
    const drag = { kind: 'move', x: 200, y: 200 } as const;
    const relative = { kind: 'move-relative', dx: 12, dy: -5 } as const;
    try {
      viewer.sendInput(down);
      viewer.sendInput(drag);
      channel.receive({ type: 'relative-pointer', id });
      channel.receive({ type: 'pointer-mode', id, mode: 'relative' });
      viewer.discardPendingMove();
      viewer.sendInput({ kind: 'release' });
      viewer.sendInput(relative);
      channel.drain();
      expect(inputs()).toEqual([down, { kind: 'release' }, relative]);
    } finally { dispose(); }
  });

  it('preserves queued movement before a keyboard action and discards it on revoke', () => {
    const { channel, viewer, dispose, inputs } = activeViewer();
    const first = { kind: 'move', x: 100, y: 200 } as const;
    const latest = { ...first, x: 200 };
    const key = { kind: 'key', code: 'KeyA', down: true } as const;
    viewer.sendInput(first);
    viewer.sendInput(latest);
    expect(viewer.sendInput(key)).toBe(true);
    expect(inputs()).toEqual([first, latest, key]);
    viewer.sendInput({ ...latest, x: 300 });
    viewer.stop();
    channel.drain();
    expect(inputs()).toEqual([first, latest, key]);
    dispose();
  });

  it('rejects a stale grant and stops forwarding input after the heartbeat expires', async () => {
    const channel = new Channel(), { pc } = connection();
    const viewer = new RemoteControlViewer();
    const stream = {} as MediaStream;
    const dispose = viewer.attach(channel as unknown as RTCDataChannel, pc, () => stream);
    viewer.setSignalingAvailable(true);
    channel.receive({ type: 'availability', available: true });
    viewer.request();
    const request = channel.sent.at(-1) as { id: string };
    channel.receive({ type: 'granted', id: otherId });
    expect(viewer.getSnapshot()?.phase).toBe('requesting');
    expect(viewer.sendInput({ kind: 'release' })).toBe(false);
    channel.receive({ type: 'granted', id: request.id });
    expect(viewer.matchesStream(stream)).toBe(true);
    expect(viewer.getSnapshot()?.phase).toBe('active');
    expect(viewer.sendInput({ kind: 'release' })).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(viewer.getSnapshot()).toEqual({ phase: 'ready', reason: 'unavailable' });
    expect(channel.sent.at(-1)).toEqual({ type: 'cancel', id: request.id });
    expect(viewer.sendInput({ kind: 'release' })).toBe(false);
    dispose();
  });
});
