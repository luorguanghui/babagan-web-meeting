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
const clipboardSample = '\\"中文🙂\r\n'.repeat(200);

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

  it('accepts bounded multiline Unicode clipboard text and rejects malformed responses and oversize text', () => {
    const write = { type: 'clipboard-write', id: ID, requestId: otherId, text: clipboardSample };
    expect(JSON.stringify(write).length).toBeGreaterThan(2048);
    expect(parseRemoteControlMessage(JSON.stringify(write))).toEqual(write);
    for (const text of ['', '\0', '\ud800', 'a'.repeat(2049)]) {
      expect(parseRemoteControlMessage(JSON.stringify({ ...write, text }))).toBeUndefined();
    }
    const result = { type: 'clipboard-result', id: ID, requestId: otherId, ok: true, text: clipboardSample };
    expect(parseRemoteControlMessage(JSON.stringify(result))).toEqual(result);
    expect(parseRemoteControlMessage(JSON.stringify({ ...result, ok: false }))).toBeUndefined();
    expect(parseRemoteControlMessage(JSON.stringify({ ...result, requestId: 'unknown' }))).toBeUndefined();
  });
});

describe('Windows host remote-control authorization', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    let allow!: (result: { allowed: boolean; clipboard?: boolean }) => void;
    const request = vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>(method => method === 'remoteControl.request'
      ? new Promise(resolve => { allow = resolve; }) : Promise.resolve({ ok: true }));
    const native = { platform: 'windows', request, subscribe: () => () => undefined } as unknown as ClientHost;
    const host = new RemoteControlHost(() => native, identity => identity === 'attendee-a' ? 'Alex' : 'Jo');
    host.setSignalingAvailable(true);
    function attach(identity: string, motion?: Channel) {
      const channel = new Channel(), { pc, track, ice } = connection();
      const dispose = host.attach(identity, channel as unknown as RTCDataChannel, pc, track, motion as unknown as RTCDataChannel | undefined);
      return { channel, pc, track, ice, dispose };
    }
    return { host, request, attach, allow: (result: boolean, clipboard?: boolean) => allow({ allowed: result, clipboard }) };
  }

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

  it('orders best-effort mouse positions around reliable input and rejects positions outside the grant', async () => {
    const { request, attach, allow, host } = setup();
    const motion = new Channel(), otherMotion = new Channel();
    const { channel, dispose } = attach('attendee-a', motion);
    const other = attach('attendee-b', otherMotion);
    const inputs = () => request.mock.calls.filter(([method]) => method === 'remoteControl.input').map(([, params]) => params?.event);
    const hover = (sequence: number, after: number, x: number) => ({ type: 'motion', id: ID, sequence, after, x, y: 2048 });
    try {
      channel.receive({ type: 'request', id: ID });
      motion.receive(hover(1, 0, 100));
      expect(inputs()).toEqual([]);
      allow(true);
      await flushMessages();
      otherMotion.receive(hover(2, 0, 200));
      channel.receive(hover(2, 0, 200)); // A motion packet on the reliable channel is invalid.
      motion.receive(hover(2, 0, 300));
      motion.receive(hover(1, 0, 200));
      await flushMessages();
      expect(inputs()).toEqual([{ ...move, x: 300 }]);

      const down = { kind: 'button', button: 0, down: true, x: 400, y: 2048 };
      const up = { ...down, down: false, x: 500 };
      channel.receive({ type: 'input', id: ID, event: down });
      motion.receive(hover(3, 0, 100)); // Arrives after the click it predates.
      motion.receive(hover(4, 1, 140)); // A fast hover is never a drag.
      motion.receive(hover(5, 2, 800)); // The fast lane can overtake button-up.
      motion.receive(hover(6, 2, 900)); // Keep only the newest future position.
      await flushMessages();
      expect(inputs()).toEqual([{ ...move, x: 300 }, down]);
      channel.receive({ type: 'input', id: ID, event: up });
      await flushMessages();
      expect(inputs()).toEqual([{ ...move, x: 300 }, down, up, { ...move, x: 900 }]);
      host.stop();
      motion.receive(hover(7, 2, 1000));
      await flushMessages();
      expect(inputs()).toHaveLength(4);
    } finally { dispose(); other.dispose(); }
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

  it.each([false, true])('dispatches a heartbeat independently and keeps ordered input (key: %s)', async withKey => {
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
      channel.receive({ type: 'pulse', id: ID });
      input(newest);
      await vi.advanceTimersByTimeAsync(1250);
      expect(dispatched).toEqual(withKey ? [
        ['remoteControl.input', move, 0],
        ['remoteControl.pulse', undefined, 0],
        ['remoteControl.input', intermediate, 250],
        ['remoteControl.input', key, 500],
        ['remoteControl.input', newest, 750]
      ] : [
        ['remoteControl.input', move, 0],
        ['remoteControl.pulse', undefined, 0],
        ['remoteControl.input', newest, 250]
      ]);
      expect(channel.sent.filter(message => (message as { type: string }).type === 'ack'))
        .toEqual([{ type: 'ack', id: ID }]);
    } finally { dispose(); }
  });

  it('delivers a click while the preceding native heartbeat is still in flight', async () => {
    const { request, attach, allow } = setup();
    const { channel, dispose } = attach('attendee-a');
    try {
      channel.receive({ type: 'request', id: ID });
      allow(true);
      await flushMessages();
      request.mockImplementation(method => method === 'remoteControl.pulse'
        ? new Promise(resolve => setTimeout(() => resolve({ ok: true }), 1000)) : Promise.resolve({ ok: true }));
      const down = { kind: 'button', button: 0, down: true, x: 6000, y: 2048 };
      channel.receive({ type: 'pulse', id: ID });
      channel.receive({ type: 'input', id: ID, event: down });
      channel.receive({ type: 'input', id: ID, event: { ...down, down: false } });
      await flushMessages();
      expect(request.mock.calls.filter(([method]) => method === 'remoteControl.input').map(([, params]) => params?.event))
        .toEqual([down, { ...down, down: false }]);
      expect(channel.sent).not.toContainEqual({ type: 'ack', id: ID });
      await vi.advanceTimersByTimeAsync(1000);
      expect(channel.sent).toContainEqual({ type: 'ack', id: ID });
    } finally { dispose(); }
  });

  it('exchanges clipboard text only on the approved channel and drops a late native reply', async () => {
    const { request, attach, allow, host } = setup();
    const a = attach('attendee-a'), b = attach('attendee-b');
    try {
      const read = { type: 'clipboard-read', id: ID, requestId: otherId };
      a.channel.receive({ type: 'request', id: ID });
      a.channel.receive(read);
      expect(request.mock.calls.map(([method]) => method)).toEqual(['remoteControl.request']);
      allow(true, true);
      await flushMessages();
      expect(a.channel.sent).toContainEqual({ type: 'clipboard-ready', id: ID });
      const { sessionId } = request.mock.calls[0][1]!;
      request.mockResolvedValueOnce({ ok: true, text: clipboardSample });
      b.channel.receive(read);
      a.channel.receive(read);
      await flushMessages();
      expect(request.mock.calls.slice(1).map(([method, params]) => [method, params]))
        .toEqual([['remoteControl.clipboardRead', { sessionId }]]);
      expect(a.channel.sent).toContainEqual({ type: 'clipboard-result', id: ID, requestId: otherId, ok: true, text: clipboardSample });
      expect(b.channel.sent).toEqual([{ type: 'availability', available: true }]);

      await vi.advanceTimersByTimeAsync(500);
      let complete!: (value: unknown) => void;
      request.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
      const lateId = crypto.randomUUID();
      a.channel.receive({ type: 'clipboard-write', id: ID, requestId: lateId, text: clipboardSample });
      expect(request.mock.calls.at(-1)?.slice(0, 2)).toEqual(['remoteControl.clipboardWrite', { sessionId, text: clipboardSample }]);
      host.stop();
      complete({ ok: true });
      await flushMessages();
      expect(a.channel.sent).not.toContainEqual({ type: 'clipboard-result', id: ID, requestId: lateId, ok: true });
    } finally { a.dispose(); b.dispose(); }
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

  function activeViewer(motion?: Channel) {
    const channel = new Channel(), { pc } = connection(), viewer = new RemoteControlViewer();
    const dispose = viewer.attach(channel as unknown as RTCDataChannel, pc, () => ({} as MediaStream),
      { motionChannel: motion as unknown as RTCDataChannel | undefined });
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

  it('signals failure of the current peer and requires a fresh grant on its replacement', async () => {
    const lost = vi.fn();
    const viewer = new RemoteControlViewer({ onTransportLost: lost });
    const { pc } = connection();
    const channel = new Channel();
    const dispose = viewer.attach(channel as unknown as RTCDataChannel, pc, () => ({} as MediaStream));
    viewer.setSignalingAvailable(true);
    channel.receive({ type: 'availability', available: true });
    viewer.request();
    const { id } = channel.sent.at(-1) as { id: string };
    channel.receive({ type: 'granted', id });
    expect(viewer.getSnapshot()?.phase).toBe('active');

    await vi.advanceTimersByTimeAsync(5_000);
    expect(lost).toHaveBeenCalledExactlyOnceWith(pc);
    expect(channel.sent.at(-1)).toEqual({ type: 'cancel', id });
    expect(viewer.sendInput({ kind: 'release' })).toBe(false);
    dispose();

    const replacement = new Channel();
    const detach = viewer.attach(replacement as unknown as RTCDataChannel, connection().pc, () => ({} as MediaStream));
    replacement.receive({ type: 'availability', available: true });
    replacement.receive({ type: 'granted', id });
    expect(viewer.getSnapshot()?.phase).toBe('ready');
    expect(viewer.sendInput({ kind: 'release' })).toBe(false);
    expect(replacement.sent).toEqual([]);
    detach();
  });

  it('does not try to recover when the host withdraws availability on an open peer', () => {
    const lost = vi.fn();
    const { pc } = connection();
    const channel = new Channel();
    const viewer = new RemoteControlViewer({ onTransportLost: lost });
    const dispose = viewer.attach(channel as unknown as RTCDataChannel, pc, () => ({} as MediaStream));
    viewer.setSignalingAvailable(true);
    channel.receive({ type: 'availability', available: true });
    viewer.request();
    const { id } = channel.sent.at(-1) as { id: string };
    channel.receive({ type: 'granted', id });
    channel.receive({ type: 'availability', available: false });
    expect(viewer.getSnapshot()?.phase).toBe('unavailable');
    expect(lost).not.toHaveBeenCalled();
    expect(viewer.sendInput({ kind: 'release' })).toBe(false);
    dispose();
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

  it('delivers unpressed mouse moves while reliable data is buffered and orders drag input', () => {
    const motion = new Channel();
    const { channel, viewer, dispose, inputs, id } = activeViewer(motion);
    try {
      channel.bufferedAmount = 4_096;
      viewer.sendInput({ kind: 'move', x: 10, y: 20 });
      expect(motion.sent).toEqual([{ type: 'motion', id, sequence: 1, after: 0, x: 10, y: 20 }]);
      expect(inputs()).toEqual([]);
      const down = { kind: 'button', button: 0, down: true, x: 10, y: 20 } as const;
      const drag = { kind: 'move', x: 20, y: 40 } as const;
      const up = { ...down, down: false, x: 20, y: 40 };
      viewer.sendInput(down);
      viewer.sendInput(drag);
      viewer.sendInput(up);
      expect(inputs()).toEqual([down, drag, up]);
      viewer.sendInput({ kind: 'move', x: 30, y: 60 });
      expect(motion.sent.at(-1)).toEqual({ type: 'motion', id, sequence: 2, after: 3, x: 30, y: 60 });
      const key = { kind: 'key', code: 'KeyA', down: true } as const;
      viewer.sendInput(key);
      expect(inputs()).toEqual([down, drag, up, { kind: 'move', x: 30, y: 60 }, key]);
      motion.close();
      channel.drain();
      viewer.sendInput({ kind: 'move', x: 50, y: 80 });
      expect(inputs().at(-1)).toEqual({ kind: 'move', x: 50, y: 80 });
    } finally { dispose(); }
  });

  it('sends one reliable final position after a burst of best-effort movements', () => {
    const motion = new Channel();
    const { viewer, dispose, inputs } = activeViewer(motion);
    try {
      viewer.sendInput({ kind: 'move', x: 100, y: 200 });
      viewer.sendInput({ kind: 'move', x: 300, y: 400 });
      expect(motion.sent).toHaveLength(2);
      expect(inputs()).toEqual([]);
      vi.advanceTimersByTime(100);
      expect(inputs()).toEqual([{ kind: 'move', x: 300, y: 400 }]);
    } finally { dispose(); }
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

  it('requires negotiated clipboard support and correlates replies to the latest request', async () => {
    const { channel, viewer, dispose, id } = activeViewer();
    try {
      await expect(viewer.exchangeClipboard()).resolves.toBeUndefined();
      expect(channel.sent).toEqual([]);
      channel.receive({ type: 'clipboard-ready', id });
      const received = viewer.exchangeClipboard();
      const { requestId } = channel.sent.at(-1) as { requestId: string };
      channel.receive({ type: 'clipboard-result', id, requestId: otherId, ok: true, text: 'stale' });
      channel.receive({ type: 'clipboard-result', id, requestId, ok: true, text: clipboardSample });
      await expect(received).resolves.toEqual({ ok: true, text: clipboardSample });
      const writing = viewer.exchangeClipboard(clipboardSample);
      expect(channel.sent.at(-1)).toMatchObject({ type: 'clipboard-write', id, text: clipboardSample });
      viewer.stop();
      await expect(writing).resolves.toBeUndefined();
    } finally { dispose(); }
  });
});
