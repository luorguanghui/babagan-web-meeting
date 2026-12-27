import type { PersonalAccount, PersonalClientMessage, PersonalDevice, PersonalServerMessage, PersonalSession } from '@meeting/contracts';
import { afterEach, expect, it, vi } from 'vitest';

import type { ClientHost } from '../client/host-bridge.js';
import { capturePersonalWindowsScreen, getNativeCaptureVideoHeight } from '../meeting/native-capture.js';
import { createP2pShareController, type P2pShareController } from '../meeting/p2p-share-controller.js';
import type { RemoteControlTransport } from '../meeting/remote-control-host.js';
import type { RemoteControlMessage } from '../meeting/remote-control-protocol.js';
import { PersonalRemoteSession } from './personal-remote-session.js';

vi.mock('../meeting/native-capture.js', () => ({ capturePersonalWindowsScreen: vi.fn(), getNativeCaptureVideoHeight: vi.fn() }));
vi.mock('../meeting/p2p-share-controller.js', () => ({ createP2pShareController: vi.fn() }));

const sessionId = '85e03161-5d31-4639-a271-a07f7044ce7a';
const firstGrant = '3b907392-8626-4dc3-93c7-e24c8efe6f9c';
const nextGrant = 'bbb4c2e2-e3fa-4ae4-8eb2-39364858a54d';
const user: PersonalAccount = { id: 'ae827aaa-a18a-4708-9f2b-99352f2749cc', username: 'tester', role: 'member' };
const viewer: PersonalDevice = { id: '71ca2bfa-6209-45d4-8fbd-cd3e0e704304', platform: 'android', label: 'Viewer',
  online: true, acceptsControl: false, lastSeenAt: 0 };
const windows: PersonalDevice = { ...viewer, id: '406dbe66-a294-4d27-a86c-2c2616adb8c9', platform: 'windows', label: 'Host' };
const attachment: PersonalSession = { type: 'session', sessionId, role: 'host', peer: viewer, relayOnly: false, iceServers: [], ticket: 't'.repeat(43) };

function controlLink() {
  let available = true;
  let receive: ((message: unknown) => void) | undefined;
  let refresh: (() => void) | undefined;
  const messages: RemoteControlMessage[] = [];
  const transport: RemoteControlTransport = {
    key: {}, available: () => available,
    send(message) { messages.push(message); return available; },
    subscribe(callback, changed) { receive = callback; refresh = changed; return () => { receive = undefined; }; },
    close() { available = false; }
  };
  return {
    transport, messages,
    receive(message: RemoteControlMessage) { receive?.(JSON.stringify(message)); },
    disconnect() { available = false; refresh?.(); }
  };
}

afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it.each([false, true])('uses the current personal session ticket for native traversal, relayOnly=%s', async relayOnly => {
  vi.useFakeTimers();
  const track = Object.assign(new EventTarget(), { stop: vi.fn() }) as unknown as MediaStreamTrack;
  vi.mocked(capturePersonalWindowsScreen).mockResolvedValue({
    getTracks: () => [track], getVideoTracks: () => [track]
  } as MediaStream);
  vi.mocked(createP2pShareController).mockReturnValue({
    start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined), handleAnswer: vi.fn(async () => undefined)
  } as unknown as P2pShareController);
  const host: ClientHost = { platform: 'windows', request: vi.fn().mockResolvedValue({ ok: true }), subscribe: () => () => undefined };
  const send = vi.fn<(message: PersonalClientMessage) => boolean>().mockReturnValue(true);
  const session = new PersonalRemoteSession({ ...attachment, relayOnly, punch: true }, {
    account: user, device: windows, host, transportHost: host,
    send, ended: vi.fn(), changed: vi.fn()
  });
  const sdp = (ufrag: string) => [
    'v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=mid:0', 'a=ice-ufrag:' + ufrag,
    'a=ice-pwd:abcdefghijklmno0123456789', 'a=end-of-candidates', ''
  ].join('\r\n');
  const punchId = 'e1536501-05fc-4d5c-941f-897a03e41117';
  const transportTicket = 'a'.repeat(43);
  const frame: Extract<PersonalServerMessage, { type: 'punch' }> = {
    type: 'punch', sessionId, transportTicket,
    message: { type: 'punch-start', sessionId: punchId, sharer: windows.id, viewer: viewer.id,
      generation: 'gen-1', secret: 's'.repeat(43), stunUrls: ['stun:approved.example:3478'] }
  };
  try {
    session.start();
    await vi.advanceTimersByTimeAsync(0);
    const { signaling } = vi.mocked(createP2pShareController).mock.lastCall![0];
    signaling.registerPunch?.(viewer.id, 'gen-1', 'sharer', sdp('our'), {
      inspect: async () => ({ path: 'relay' }), add: vi.fn()
    }, false);
    signaling.sendOffer(viewer.id, sdp('our'), 'gen-1');
    await session.receive({ type: 'answer', sessionId, generation: 'gen-1', sdp: sdp('theirs'), punch: true });
    await session.receive({ ...frame, sessionId: nextGrant });
    await vi.advanceTimersByTimeAsync(700);
    expect(host.request).not.toHaveBeenCalled();
    await session.receive(frame);
    await vi.advanceTimersByTimeAsync(700);
    const offer = send.mock.calls.find(([message]) => message.type === 'offer')?.[0];
    if (relayOnly) {
      expect(offer).not.toHaveProperty('punch');
      expect(host.request).not.toHaveBeenCalled();
    } else {
      expect(offer).toMatchObject({ punch: true, sdp: expect.not.stringContaining('end-of-candidates') });
      expect(host.request).toHaveBeenCalledExactlyOnceWith('personal.transport', {
        sessionId, deviceId: windows.id, ticket: transportTicket,
        command: expect.objectContaining({ op: 'start', role: 'sharer', id: punchId, remoteUfrag: 'theirs' })
      }, undefined);
      send.mockClear();
      session.close();
      expect(send).not.toHaveBeenCalled();
      expect(host.request).toHaveBeenLastCalledWith('personal.transport', {
        sessionId, deviceId: windows.id, ticket: transportTicket, command: { op: 'stop', id: punchId }
      }, undefined);
    }
  } finally { session.close(); }
});

it('starts with NVENC priority and applies a viewer resolution change to the same capture', async () => {
  vi.useFakeTimers();
  const track = Object.assign(new EventTarget(), { readyState: 'live', stop: vi.fn() }) as unknown as MediaStreamTrack;
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as MediaStream;
  vi.mocked(capturePersonalWindowsScreen).mockResolvedValue(stream);
  vi.mocked(getNativeCaptureVideoHeight).mockReturnValue(2160);
  const share = { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined),
    setPersonalVideoHeight: vi.fn(async () => true) };
  vi.mocked(createP2pShareController).mockReturnValue(share as unknown as P2pShareController);
  const host: ClientHost = { platform: 'windows', request: vi.fn(), subscribe: () => () => undefined };
  const send = vi.fn(() => true);
  const session = new PersonalRemoteSession(attachment, { account: user, device: windows, host, send,
    ended: vi.fn(), changed: vi.fn() });
  try {
    session.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(share.start).toHaveBeenCalledWith(stream, expect.objectContaining({
      encodingEngine: 'native-auto', nativeCapture: true, maxVideoHeight: 1080
    }), expect.any(Array));
    expect(send).toHaveBeenCalledWith({ type: 'video-resolution-state', sessionId, videoHeight: 1080, maxVideoHeight: 2160 });
    const link = controlLink();
    const dependencies = vi.mocked(createP2pShareController).mock.lastCall![0];
    const generation = 'share-0123456789abcdef0123456789abcdef-1';
    for (const reason of ['offer-timeout', 'ice-setup-error'] as const) {
      dependencies.onNativeEncoding!({ event: 'native-encoder-error', generation, codec: 'av1', reason });
      expect(session.log.getSnapshot().at(-1)).toMatchObject({ reason, codec: 'av1' });
    }
    const reasons = (supported = false) => session.diagnostics(false, false, supported).events
      .filter(entry => entry.event === 'native-encoder-error').map(entry => entry.reason);
    expect(reasons()).toEqual(['sender-error', 'sender-error']);
    expect(reasons(true)).toEqual(['offer-timeout', 'ice-setup-error']);
    session.log.record('native-encoder-error', { generation, reason: 'raw helper details' });
    expect(JSON.stringify(session.diagnostics(false, false, true))).not.toContain('raw helper details');
    dependencies.onNativeVideoStats!(generation, { at: 1000, encodedFrames: 110, secureCapture: {
      active: false, backend: 'unknown', readFrames: 0, uploadedFrames: 0
    } });
    dependencies.onNativeVideoStats!(generation, { at: 2000, encodedFrames: 135, secureCapture: {
      active: true, backend: 'dxgi', transfer: 'gpu-shared', width: 1728, height: 1080, grabMs: 22,
      readFrames: 36, uploadedFrames: 30
    } });
    expect(session.diagnostics(false).events).toContainEqual(expect.objectContaining({
      event: 'secure-capture', generation, secureCapture: expect.objectContaining({
        backend: 'dxgi', transfer: 'gpu-shared', width: 1728, height: 1080, grabMs: 22,
        pipeFps: 36, uploadFps: 30, encodedFps: 25
      })
    }));
    dependencies.attachNativeRemoteControl!(viewer.id, link.transport, track);
    vi.mocked(host.request).mockResolvedValue({ allowed: true });
    link.receive({ type: 'request', id: firstGrant });
    await vi.advanceTimersByTimeAsync(0);
    await session.receive({ type: 'video-resolution', sessionId, videoHeight: 2160 });
    expect(share.setPersonalVideoHeight).toHaveBeenCalledExactlyOnceWith(viewer.id, 2160);
    expect(send).toHaveBeenLastCalledWith({ type: 'video-resolution-state', sessionId, videoHeight: 2160, maxVideoHeight: 2160 });
    expect(capturePersonalWindowsScreen).toHaveBeenCalledTimes(1);
    expect(share.stop).not.toHaveBeenCalled();
  } finally { session.close(); }
});

it('releases the previous native grant and waits for release before granting control on the replacement route', async () => {
  vi.useFakeTimers();
  const track = Object.assign(new EventTarget(), { readyState: 'live', stop: vi.fn() }) as unknown as MediaStreamTrack;
  vi.mocked(capturePersonalWindowsScreen).mockResolvedValue({ getTracks: () => [track], getVideoTracks: () => [track] } as MediaStream);
  const share = { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined), handleRetry: vi.fn(), recoverControlLink: vi.fn() };
  vi.mocked(createP2pShareController).mockReturnValue(share as unknown as P2pShareController);
  let release!: (result: { ok: boolean }) => void;
  const request = vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>(async method => {
    if (method === 'personal.request') return { allowed: true };
    if (method === 'personal.releaseControl') return new Promise(resolve => { release = resolve; });
    return { ok: true };
  });
  const host = { platform: 'windows', request, subscribe: () => () => undefined } as unknown as ClientHost;
  const ended = vi.fn();
  const session = new PersonalRemoteSession(attachment, { account: user, device: windows, host, ended, changed: vi.fn(), send: () => true });
  try {
    session.start();
    await vi.advanceTimersByTimeAsync(0);
    const dependencies = vi.mocked(createP2pShareController).mock.lastCall![0];
    const oldLink = controlLink();
    dependencies.attachNativeRemoteControl!(viewer.id, oldLink.transport, track);
    oldLink.receive({ type: 'request', id: firstGrant });
    await vi.advanceTimersByTimeAsync(0);
    expect(oldLink.messages).toContainEqual({ type: 'granted', id: firstGrant });
    const nativeGrant = request.mock.calls[0][1]?.sessionId;

    await session.receive({ type: 'retry', sessionId, iceRestartGeneration: 'four', route: 'turn' });
    expect(share.handleRetry).toHaveBeenCalledExactlyOnceWith(viewer.id, 'four', 'turn');
    oldLink.disconnect();
    oldLink.receive({ type: 'input', id: firstGrant, event: { kind: 'move', x: 1, y: 1 } });
    expect(request.mock.calls.map(([method]) => method)).toEqual(['personal.request', 'personal.releaseControl']);
    expect(request.mock.calls[1][1]).toEqual({ sessionId: nativeGrant, personalSessionId: sessionId });
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(share.recoverControlLink).toHaveBeenCalledExactlyOnceWith(viewer.id);

    const newLink = controlLink();
    dependencies.attachNativeRemoteControl!(viewer.id, newLink.transport, track);
    newLink.receive({ type: 'request', id: nextGrant });
    await vi.advanceTimersByTimeAsync(0);
    expect(newLink.messages).not.toContainEqual({ type: 'granted', id: nextGrant });
    expect(request).toHaveBeenCalledTimes(2);
    release({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(newLink.messages).toContainEqual({ type: 'granted', id: nextGrant });
    expect(request.mock.calls[2][0]).toBe('personal.request');
    expect(request.mock.calls[2][1]?.sessionId).not.toBe(nativeGrant);
    expect(ended).not.toHaveBeenCalled();
  } finally { session.close(); }
});

it('keeps the authorized capture and rebuilds control when the first native pulse fails', async () => {
  vi.useFakeTimers();
  const track = Object.assign(new EventTarget(), { readyState: 'live', stop: vi.fn() }) as unknown as MediaStreamTrack;
  vi.mocked(capturePersonalWindowsScreen).mockResolvedValue({ getTracks: () => [track], getVideoTracks: () => [track] } as MediaStream);
  const share = { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined), recoverControlLink: vi.fn() };
  vi.mocked(createP2pShareController).mockReturnValue(share as unknown as P2pShareController);
  const request = vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>(async method => {
    if (method === 'personal.request') return { allowed: true };
    return { ok: method !== 'remoteControl.pulse' };
  });
  const host = { platform: 'windows', request, subscribe: () => () => undefined } as unknown as ClientHost;
  const ended = vi.fn();
  const session = new PersonalRemoteSession(attachment, { account: user, device: windows, host, ended, changed: vi.fn(), send: () => true });
  try {
    session.start();
    await vi.advanceTimersByTimeAsync(0);
    const dependencies = vi.mocked(createP2pShareController).mock.lastCall![0];
    const link = controlLink();
    dependencies.attachNativeRemoteControl!(viewer.id, link.transport, track);
    link.receive({ type: 'request', id: firstGrant });
    await vi.advanceTimersByTimeAsync(0);
    expect(link.messages).toContainEqual({ type: 'granted', id: firstGrant });

    link.receive({ type: 'pulse', id: firstGrant });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ended).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([method]) => method)).toEqual(['personal.request', 'remoteControl.pulse', 'personal.releaseControl']);
    expect(share.recoverControlLink).toHaveBeenCalledExactlyOnceWith(viewer.id);

    const replacement = controlLink();
    dependencies.attachNativeRemoteControl!(viewer.id, replacement.transport, track);
    replacement.receive({ type: 'request', id: nextGrant });
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement.messages).toContainEqual({ type: 'granted', id: nextGrant });
    expect(capturePersonalWindowsScreen).toHaveBeenCalledTimes(1);
  } finally { session.close(); }
});

it.each(['input', 'preview', 'cancelled-request'] as const)('recovers personal control after %s interruption', async failure => {
  vi.useFakeTimers();
  const track = Object.assign(new EventTarget(), { readyState: 'live', stop: vi.fn() }) as unknown as MediaStreamTrack;
  vi.mocked(capturePersonalWindowsScreen).mockResolvedValue({ getTracks: () => [track], getVideoTracks: () => [track] } as MediaStream);
  const share = { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined), recoverControlLink: vi.fn() };
  vi.mocked(createP2pShareController).mockReturnValue(share as unknown as P2pShareController);
  const request = vi.fn<(method: string) => Promise<unknown>>(async method => {
    if (method === 'personal.request') return { allowed: true };
    return { ok: method !== 'remoteControl.input' };
  });
  const host = { platform: 'windows', request, subscribe: () => () => undefined } as unknown as ClientHost;
  const ended = vi.fn();
  const session = new PersonalRemoteSession(attachment, { account: user, device: windows, host, ended, changed: vi.fn(), send: () => true });
  try {
    session.start();
    await vi.advanceTimersByTimeAsync(0);
    const dependencies = vi.mocked(createP2pShareController).mock.lastCall![0];
    const link = controlLink();
    const preview = Object.assign(new EventTarget(), { readyState: 'live' as MediaStreamTrackState });
    dependencies.attachNativeRemoteControl!(viewer.id, link.transport,
      failure === 'preview' ? preview as unknown as MediaStreamTrack : track);
    link.receive({ type: 'request', id: firstGrant });
    await vi.advanceTimersByTimeAsync(0);
    expect(link.messages).toContainEqual({ type: 'granted', id: firstGrant });

    if (failure === 'input') link.receive({ type: 'input', id: firstGrant, event: { kind: 'move', x: 1, y: 1 } });
    else if (failure === 'cancelled-request') link.receive({ type: 'cancel-request', id: firstGrant });
    else {
      preview.readyState = 'ended';
      preview.dispatchEvent(new Event('ended'));
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ended).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      'personal.request', ...(failure === 'input' ? ['remoteControl.input'] : []), 'personal.releaseControl'
    ]);
    if (failure === 'preview') expect(share.recoverControlLink).toHaveBeenCalledExactlyOnceWith(viewer.id);
    else {
      expect(share.recoverControlLink).not.toHaveBeenCalled();
      link.receive({ type: 'request', id: nextGrant });
      await vi.advanceTimersByTimeAsync(0);
      expect(link.messages).toContainEqual({ type: 'granted', id: nextGrant });
    }
  } finally { session.close(); }
});

it('waits for a pending native request before releasing its grant on the old transport', async () => {
  vi.useFakeTimers();
  const track = Object.assign(new EventTarget(), { readyState: 'live', stop: vi.fn() }) as unknown as MediaStreamTrack;
  vi.mocked(capturePersonalWindowsScreen).mockResolvedValue({ getTracks: () => [track], getVideoTracks: () => [track] } as MediaStream);
  const share = { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined), recoverControlLink: vi.fn() };
  vi.mocked(createP2pShareController).mockReturnValue(share as unknown as P2pShareController);
  let respond!: (result: { allowed: boolean }) => void;
  const request = vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>(async method =>
    method === 'personal.request' && !respond ? new Promise(resolve => { respond = resolve; })
      : method === 'personal.request' ? { allowed: true } : { ok: true });
  const host = { platform: 'windows', request, subscribe: () => () => undefined } as unknown as ClientHost;
  const ended = vi.fn();
  const session = new PersonalRemoteSession(attachment, { account: user, device: windows, host, ended, changed: vi.fn(), send: () => true });
  try {
    session.start();
    await vi.advanceTimersByTimeAsync(0);
    const dependencies = vi.mocked(createP2pShareController).mock.lastCall![0];
    const first = controlLink();
    dependencies.attachNativeRemoteControl!(viewer.id, first.transport, track);
    first.receive({ type: 'request', id: firstGrant });
    await vi.advanceTimersByTimeAsync(0);
    first.disconnect();
    const second = controlLink();
    dependencies.attachNativeRemoteControl!(viewer.id, second.transport, track);
    second.receive({ type: 'request', id: nextGrant });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(request.mock.calls.map(([method]) => method)).toEqual(['personal.request']);
    expect(share.recoverControlLink).not.toHaveBeenCalled();

    respond({ allowed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls.map(([method]) => method)).toEqual(['personal.request', 'personal.releaseControl', 'personal.request']);
    expect(first.messages).not.toContainEqual({ type: 'granted', id: firstGrant });
    expect(second.messages).toContainEqual({ type: 'granted', id: nextGrant });
    expect(ended).not.toHaveBeenCalled();
  } finally { session.close(); }
});
