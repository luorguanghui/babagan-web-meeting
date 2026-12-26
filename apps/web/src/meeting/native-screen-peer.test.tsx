// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import type { ClientHost } from '../client/host-bridge.js';
import type { ClientHostEvent } from '@meeting/contracts';
import { androidSfuReceiver, NativeScreenPeer, offersNativeRtpVideo, windowsScreenReceiver } from './native-screen-peer.js';
import { P2pViewerController } from './p2p-viewer-controller.js';
import { RemoteControlViewer } from './remote-control-viewer.js';
import { advertiseRemoteControl, advertiseRemoteCursor, advertiseRemoteMotion, hasRemoteCursor } from './remote-control-protocol.js';
import * as clientState from '../client/client-host.js';
import { CloudflareScreenSession, type CloudflareScreenApi } from './cloudflare-sfu.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function fakeHost(rejectSurface = false, readStats?: () => Record<string, unknown>[], motionReplyMs = 0) {
  const watchers = new Set<(event: ClientHostEvent) => void>();
  const commands: Record<string, unknown>[] = [];
  let peerId = '';
  const emit = (event: Record<string, unknown>) => {
    for (const watch of watchers) watch({ v: 1, event: 'nativeReceiver.event', sessionId: peerId, ...event });
  };
  const host = {
    platform: 'windows',
    async request(method, params) {
      if (method === 'nativeReceiver.start') {
        peerId = String(params?.peerId);
        emit({ data: { type: 'ready' } });
      } else if (method === 'nativeReceiver.command') {
        const command = params?.command as Record<string, unknown>;
        commands.push(command);
        if (motionReplyMs && command.type === 'data' && command.channel === 25) {
          await new Promise(resolve => setTimeout(resolve, motionReplyMs));
        }
        emit({ data: { type: 'reply', id: command.id, ok: true,
          value: command.type === 'answer' ? hevcOffer.replace('sendonly', 'recvonly') :
            command.type === 'stats' ? (readStats?.() ?? [{ id: 'video', type: 'inbound-rtp', kind: 'video', framesDecoded: 37,
              framesRendered: 33, bytesReceived: 1200 }]) : 0 } });
      } else if (method === 'nativeReceiver.surface' && rejectSurface) throw new Error('Bad surface');
      return undefined as never;
    },
    subscribe(watcher) { watchers.add(watcher); return () => { watchers.delete(watcher); }; }
  } satisfies ClientHost;
  return { host, commands, emit, watchers };
}

const hevcOffer = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H265/90000\r\na=sendonly\r\n';

test('an Android sender alone does not opt into native reception or the desktop P2P path', () => {
  const host = { ...fakeHost().host, platform: 'android' as const };
  vi.spyOn(clientState, 'getClientSnapshot').mockReturnValue({
    ...clientState.getClientSnapshot(), host,
    info: { protocol: 1, platform: 'android', appVersion: '0.1.21', screenCapture: true, androidScreenSender: 1 }
  });
  expect(androidSfuReceiver()).toBeUndefined();
  expect(windowsScreenReceiver()).toBeUndefined();
});

test.each(['h264', 'rejected', 'adaptive', 'android'])('keeps HEVC on the same Cloudflare session using native playback, mode=%s', async mode => {
  const h264 = mode === 'h264';
  const { host, commands, emit, watchers } = fakeHost();
  if (mode === 'android') Object.assign(host, { platform: 'android' });
  const request = vi.spyOn(host, 'request');
  vi.spyOn(clientState, 'getClientSnapshot').mockReturnValue({
    ...clientState.getClientSnapshot(), host,
    info: mode === 'android' ? { protocol: 1, platform: 'android', appVersion: '0.1.22', screenCapture: true, androidSfuReceiver: 1 }
    : { protocol: 1, platform: 'windows', appVersion: '0.1.93', screenCapture: true, systemAudio: false, nativeScreenReceiver: 1,
      ...(mode === 'adaptive' ? { nativeScreenSfuBuffer: 1 as const } : {}) }
  });
  vi.stubGlobal('MediaStream', class {});
  vi.stubGlobal('RTCIceCandidate', class { constructor(init: RTCIceCandidateInit) { Object.assign(this, init); } });
  const browser = Object.assign(new EventTarget(), {
    getConfiguration: () => ({ iceServers: [] }), close: vi.fn(), setRemoteDescription: vi.fn(),
    createAnswer: () => ({ type: 'answer', sdp: mode === 'adaptive' ? hevcOffer.replace('sendonly', 'recvonly')
      : h264 ? 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 125\r\na=rtpmap:125 H264/90000\r\n'
      : 'v=0\r\nm=video 0 UDP/TLS/RTP/SAVPF 0\r\n' })
  });
  const api: CloudflareScreenApi = {
    subscribe: vi.fn(async () => ({ sessionId: 'rx', shareId: 'test', sessionDescription: { type: 'offer' as const,
      sdp: h264 ? hevcOffer.replace('SAVPF 96', 'SAVPF 125 96') + 'a=rtpmap:125 H264/90000\r\n'
        : mode === 'adaptive' ? hevcOffer + 'a=candidate:7 1 UDP 123 192.0.2.9 5000 typ host\r\na=end-of-candidates\r\n' : hevcOffer },
      tracks: [{ kind: 'video' as const, mid: '0', trackName: 'screen' }] })),
    publish: vi.fn(), ready: vi.fn(), answer: vi.fn(async () => {
      expect(commands[0].sdp).not.toContain('a=candidate:');
      expect(commands.some(c => c.type === 'candidate')).toBe(false);
    }), close: vi.fn(async () => {})
  };
  const onStream = vi.fn();
  const session = new CloudflareScreenSession({ api, createPeerConnection: () => browser as unknown as RTCPeerConnection,
    fetchIceServers: async () => [], onStream });
  const pending = session.subscribe({ sessionId: 'pub', shareId: 'test', sharerName: 'Ada', sharerIdentity: 'Ada',
    tracks: [{ kind: 'video', trackName: 'screen' }] });
  await vi.waitFor(() => expect(commands.some(c => c.type === 'local')).toBe(true));
  emit({ data: { type: 'state', gathering: 'complete', ice: 'connected', connection: 'connected' } });
  emit({ data: { type: 'candidate', candidate: { candidate: 'candidate:1 1 UDP 123 192.0.2.1 3456 typ host', sdpMLineIndex: 0 } } });
  await pending;
  expect(session.usedAndroidReceiver).toBe(mode === 'android');
  if (mode === 'android') expect(windowsScreenReceiver()).toBeUndefined();
  expect(request).toHaveBeenCalledWith('nativeReceiver.start', expect.objectContaining({ cloudflareSfu: true }), expect.anything());
  expect(api.subscribe).toHaveBeenCalledOnce();
  expect(api.answer).toHaveBeenCalledWith('rx', { type: 'answer', sdp: expect.stringContaining('a=candidate:1 1 UDP') });
  expect(browser.close).toHaveBeenCalledOnce();
  expect(onStream).not.toHaveBeenCalled();
  emit({ data: { type: 'video', width: 1920, height: 1080 } });
  expect(onStream).toHaveBeenCalledOnce();
  expect((await session.getQualitySource())?.report?.get('video')).toMatchObject({ framesDecoded: 37 });
  if (mode === 'adaptive') {
    expect(commands.map(c => c.type)).toEqual(['offer', 'answer', 'local', 'candidate', 'candidate', 'stats']);
    expect(commands[3].candidate).toEqual({ candidate: 'candidate:7 1 UDP 123 192.0.2.9 5000 typ host', sdpMLineIndex: 0 });
    expect(commands[4].candidate).toBeNull();
  } else expect(commands.map(c => c.type)).toEqual(['offer', 'answer', 'local', 'stats']);
  await session.close();
  expect(api.close).toHaveBeenCalledWith('rx'); expect(watchers.size).toBe(0);
});

test('forwards 60 distinct drag positions while native motion replies take 30 ms', async () => {
  vi.useFakeTimers();
  const { host, commands, emit } = fakeHost(false, undefined, 30);
  const peer = new NativeScreenPeer(host, [], 'all');
  const control = peer.createDataChannel('babagan-remote-control-v1', { id: 24, negotiated: true });
  const motion = peer.createDataChannel('babagan-remote-motion-v1', { id: 25, negotiated: true });
  const viewer = new RemoteControlViewer();
  const dispose = viewer.attach(control, peer, () => ({} as MediaStream), { motionChannel: motion });
  const sendControl = (data: object) => emit({ data: { type: 'message', channel: 24, data: JSON.stringify(data) } });
  try {
    await peer.setRemoteDescription({ type: 'offer', sdp: hevcOffer });
    emit({ data: { type: 'state', connection: 'connected', ice: 'connected' } });
    for (const channel of [24, 25]) emit({ data: { type: 'channel', channel, state: 'open', buffered: 0 } });
    viewer.setSignalingAvailable(true);
    sendControl({ type: 'availability', available: true });
    viewer.request();
    await vi.advanceTimersByTimeAsync(0);
    const { id } = JSON.parse(String(commands.find(c => c.type === 'data' && c.channel === 24)?.data));
    sendControl({ type: 'granted', id });
    sendControl({ type: 'drag-motion-ready', id });
    viewer.sendInput({ kind: 'button', button: 0, down: true, x: 500, y: 600 });

    for (let index = 0; index < 60; index++) {
      viewer.sendInput({ kind: 'move', x: 501 + index, y: 600 });
      await vi.advanceTimersByTimeAsync(index % 3 === 0 ? 16 : 17);
    }
    const positions = commands.filter(c => c.type === 'data' && c.channel === 25).map(c => JSON.parse(String(c.data)).x);
    expect(positions).toEqual(Array.from({ length: 60 }, (_, index) => 501 + index));
  } finally {
    dispose();
    peer.close();
    vi.useRealTimers();
  }
});

test('selects native reception only for active supported RTP video', () => {
  for (const codec of ['H265', 'H264', 'AV1', 'VP8', 'VP9']) {
    expect(offersNativeRtpVideo(hevcOffer.replace('H265', codec))).toBe(true);
  }
  expect(offersNativeRtpVideo(hevcOffer.replace('H265', 'H266'))).toBe(false);
  expect(offersNativeRtpVideo(hevcOffer.replace('sendonly', 'recvonly'))).toBe(false);
  expect(offersNativeRtpVideo(hevcOffer.replace('video 9', 'video 0'))).toBe(false);
  expect(offersNativeRtpVideo(hevcOffer.replace('video 9', 'video 0') + 'a=bundle-only\r\n')).toBe(true);
});

test('exchanges H265 SDP and native stats under the selected ICE policy', async () => {
  const { host, commands, watchers } = fakeHost();
  const request = vi.spyOn(host, 'request');
  const peer = new NativeScreenPeer(host, [], 'relay');
  expect(request.mock.calls[0][1]).not.toHaveProperty('cloudflareSfu');
  await peer.setRemoteDescription({ type: 'offer', sdp: hevcOffer });
  const answer = await peer.createAnswer();
  await peer.setLocalDescription(answer);
  expect(answer.sdp).toContain('H265/90000');
  expect(answer.sdp).toContain('a=recvonly');
  expect(commands.map(command => command.type)).toEqual(['offer', 'answer', 'local']);
  expect(peer.getConfiguration().iceTransportPolicy).toBe('relay');
  expect((await peer.getStats()).get('video')?.framesRendered).toBe(33);
  peer.close();
  expect(watchers.size).toBe(0);
});

test('resolves MID-only ICE candidates for GStreamer', async () => {
  const { host, commands } = fakeHost();
  const peer = new NativeScreenPeer(host, [], 'all');
  try {
    await peer.setRemoteDescription({ type: 'offer', sdp: hevcOffer + 'a=mid:screen\r\n' });
    await peer.addIceCandidate({ candidate: 'candidate:1 1 UDP 200 192.0.2.1 50000 typ host', sdpMid: 'screen' });
    expect(commands.at(-1)).toMatchObject({ type: 'candidate', candidate: { sdpMLineIndex: 0 } });
  } finally { peer.close(); }
});

test('a selected surface that cannot be attached fails the native connection', async () => {
  const { host } = fakeHost(true);
  const peer = new NativeScreenPeer(host, [], 'all');
  try {
    peer.setSurface(true, 1, { x: 0, y: 0, width: 640, height: 360 });
    await vi.waitFor(() => expect(peer.connectionState).toBe('failed'));
  } finally { peer.close(); }
});

test('a slow host receives only the latest cutout and the final hide', async () => {
  const { host } = fakeHost();
  const peer = new NativeScreenPeer(host, [], 'all');
  const rect = { x: 0, y: 0, width: 800, height: 450 };
  const pending: Array<() => void> = [];
  const request = vi.spyOn(host, 'request').mockImplementation(() =>
    new Promise<never>(resolve => pending.push(() => resolve(undefined as never))));
  try {
    peer.setSurface(true, 1, rect);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    for (let y = 0; y < 20; y++) peer.setSurface(true, 1, rect, [{ ...rect, y }]);
    expect(request).toHaveBeenCalledTimes(1);
    pending.shift()!();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request.mock.calls[1][1]).toMatchObject({ holes: [{ y: 19 }] });
    peer.setSurface(true, .5, rect);
    peer.setSurface(false, 0, null);
    pending.shift()!();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    expect(request.mock.calls[2][1]).toMatchObject({ selected: false, rect: null });
    pending.shift()!();
  } finally { request.mockRestore(); peer.close(); }
});

test('recovers from a frozen native display with advancing decode, without leaving the meeting', async () => {
  vi.stubGlobal('MediaStream', class extends EventTarget {});
  let now = 1000, framesRendered = 10, framesDecoded = 20;
  const { host, emit } = fakeHost(false, () => [
    { id: 'video', type: 'inbound-rtp', kind: 'video', framesDecoded, framesRendered, bytesReceived: framesDecoded * 1000 }
  ]);
  const request = vi.spyOn(host, 'request');
  const signaling = { sendAnswer: vi.fn(), sendIce: vi.fn(), sendMediaReady: vi.fn(), sendRetry: vi.fn(), sendBye: vi.fn() };
  const browser = { setRemoteDescription: vi.fn(), createAnswer: async () => ({ type: 'answer', sdp: hevcOffer.replace('sendonly', 'recvonly') }),
    setLocalDescription: vi.fn(), close: vi.fn(),
    getStats: async () => new Map([['v', { type: 'inbound-rtp', kind: 'video', framesDecoded: 3, bytesReceived: 2000 }]]) };
  const createPeerConnection = vi.fn(() => browser as unknown as RTCPeerConnection);
  let check!: () => Promise<void>;
  const controller = new P2pViewerController(signaling, [], {
    nativeReceiver: () => host, iceTransportPolicy: 'relay', now: () => now, createPeerConnection,
    scheduleHealthChecks: callback => { check = callback; return () => undefined; }
  });
  const tick = async (count: number, advance = true) => {
    for (let i = 0; i < count; i++) { now += 1000; if (advance) framesDecoded += 30; await check(); }
  };
  try {
    await controller.acceptOffer('sharer', hevcOffer);
    emit({ data: { type: 'state', connection: 'connected', ice: 'connected' } });
    emit({ data: { type: 'video', width: 1920, height: 1080 } });
    await vi.waitFor(() => expect(controller.getState()).toBe('turn'));
    const peer = controller.getVideoStatsSource()!.key as NativeScreenPeer;
    const rect = { x: 0, y: 0, width: 640, height: 360 };
    peer.setSurface(true, 1, rect);
    await tick(4);
    peer.setSurface(true, 1, null);
    await tick(8);
    peer.setSurface(true, 1, rect);
    await tick(4);
    ++framesRendered;
    await tick(1);
    await tick(2, false);
    await tick(4);
    expect(peer.failed).toBe(false);
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    await tick(1);
    expect(peer.failed).toBe(true);
    expect(request).toHaveBeenCalledWith('nativeReceiver.close', { peerId: peer.id });
    expect(signaling.sendRetry).toHaveBeenCalledWith('sharer');
    emit({ data: { type: 'state', connection: 'connected', ice: 'connected' } });
    expect(peer.connectionState).toBe('failed');
    await controller.acceptOffer('sharer', hevcOffer);
    expect(createPeerConnection).toHaveBeenCalledTimes(1);
    expect(browser.setLocalDescription).toHaveBeenCalledTimes(1);
    const replacement = new MediaStream();
    (browser as unknown as RTCPeerConnection).ontrack?.call(browser as unknown as RTCPeerConnection,
      { streams: [replacement], track: { kind: 'video', muted: false } } as unknown as RTCTrackEvent);
    await check();
    expect(controller.getStream()).toBe(replacement);
    expect(controller.getState()).toBe('turn');
    expect(signaling.sendBye).not.toHaveBeenCalled();
  } finally { controller.close(); }
});

test('bridges negotiated reliable control and unordered motion data channels', async () => {
  const { host, commands, emit } = fakeHost();
  const peer = new NativeScreenPeer(host, [], 'all');
  const control = peer.createDataChannel('babagan-remote-control-v1', { id: 24, negotiated: true });
  const motion = peer.createDataChannel('babagan-remote-motion-v1', { id: 25, negotiated: true });
  await peer.setRemoteDescription({ type: 'offer', sdp: hevcOffer });
  expect(commands.map(({ type, channel }) => [type, channel])).toEqual([
    ['channel', 24], ['channel', 25], ['offer', undefined]
  ]);
  const receive = vi.fn();
  control.addEventListener('message', receive);
  for (const channel of [24, 25]) emit({ data: { type: 'channel', channel, state: 'open', buffered: 0 } });
  control.send('{"type":"pulse"}');
  motion.send('{"type":"input","kind":"move"}');
  const clipboard = JSON.stringify({ type: 'clipboard', text: '会议'.repeat(3000) });
  control.send(clipboard);
  await vi.waitFor(() => expect(commands.filter(command => command.type === 'data')).toHaveLength(3));
  expect(commands.at(-1)).toMatchObject({ type: 'data', channel: 24, data: clipboard });
  emit({ data: { type: 'message', channel: 24, data: clipboard } });
  expect(receive).toHaveBeenCalledWith(expect.objectContaining({ data: clipboard }));
  emit({ data: { type: 'message', channel: 24, data: '{"type":"availability","available":true}' } });
  expect(receive).toHaveBeenCalledWith(expect.objectContaining({ data: '{"type":"availability","available":true}' }));
  expect(control.readyState).toBe('open');
  peer.close();
  expect(control.readyState).toBe('closed');
});

test.each(['direct', 'personal TURN'] as const)('requests lower native playout delay for healthy %s control and restores it on loss', async route => {
  vi.stubGlobal('MediaStream', class extends EventTarget {});
  let timestamp = 1000;
  let packetsLost = 0;
  let port = 49160;
  const { host, commands, emit } = fakeHost(false, () => [
    { id: 'video', type: 'inbound-rtp', kind: 'video', transportId: 'transport', ssrc: 42,
      timestamp, jitter: .0008, bytesReceived: timestamp * 100, packetsReceived: timestamp, packetsLost,
      framesDecoded: timestamp / 20 },
    { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' },
    { id: 'pair', type: 'candidate-pair', state: 'succeeded', localCandidateId: 'local', remoteCandidateId: 'remote' },
    { id: 'local', type: 'local-candidate', candidateType: route === 'direct' ? 'host' : 'relay', port },
    { id: 'remote', type: 'remote-candidate', candidateType: 'host' }
  ]);
  const signaling = { sendAnswer: vi.fn(), sendIce: vi.fn(), sendMediaReady: vi.fn(), sendRetry: vi.fn(), sendBye: vi.fn() };
  let check: (() => Promise<void>) | undefined;
  const controller = new P2pViewerController(signaling, [], {
    nativeReceiver: () => host, isRemoteControlEngaged: () => true, isRemoteControlActive: () => true,
    allowRelayedControlPlayout: route === 'personal TURN',
    scheduleHealthChecks: callback => { check = callback; return () => undefined; }
  });
  try {
    await controller.acceptOffer('sharer', hevcOffer);
    emit({ data: { type: 'video', width: 1920, height: 1080 } });
    await vi.waitFor(() => expect(commands.some(command => command.type === 'stats')).toBe(true));
    expect(check).toBeDefined();
    for (timestamp = 2000; timestamp <= 4000; timestamp += 1000) await check?.();
    const playoutCommands = () => commands.filter(command => command.type === 'interactive-playout');
    expect(controller.getState()).toBe(route === 'direct' ? 'p2p' : 'turn');
    expect(playoutCommands()).toMatchObject([{ enabled: false, active: true }, { enabled: true, active: true }]);
    packetsLost = 40;
    await check?.();
    expect(playoutCommands()).toMatchObject([
      { enabled: false, active: true }, { enabled: true, active: true }, { enabled: false, active: true }
    ]);
    if (route === 'personal TURN') {
      for (timestamp = 6000; timestamp <= 8000; timestamp += 1000) await check?.();
      expect(playoutCommands().at(-1)).toMatchObject({ enabled: true, active: true });
      // A new TURN allocation can keep the same native candidate-pair stats ID.
      port++;
      await check?.();
      expect(playoutCommands().at(-1)).toMatchObject({ enabled: false, active: true });
    }
  } finally { controller.close(); }
});

test.each([true, false])('the viewer selects native H265 with legacy media allowed=%s', async (allowProjectMedia) => {
  vi.stubGlobal('MediaStream', class extends EventTarget {});
  const { host, commands, emit } = fakeHost();
  const createPeerConnection = vi.fn();
  const attachRemoteControl = vi.fn(() => () => undefined);
  const signaling = { sendAnswer: vi.fn(), sendIce: vi.fn(), sendMediaReady: vi.fn(), sendRetry: vi.fn(), sendBye: vi.fn() };
  const controller = new P2pViewerController(signaling, [], {
    nativeReceiver: () => host, createPeerConnection, attachRemoteControl, allowProjectMedia,
    iceTransportPolicy: 'relay', scheduleHealthChecks: () => () => undefined
  });
  try {
    const offer = advertiseRemoteMotion(advertiseRemoteControl(hevcOffer));
    await controller.acceptOffer('sharer', offer);
    expect(createPeerConnection).not.toHaveBeenCalled();
    expect(signaling.sendAnswer).toHaveBeenCalledWith('sharer', expect.stringContaining('H265/90000'));
    expect(commands.filter(command => command.type === 'channel').map(command => command.channel)).toEqual([24, 25]);
    emit({ data: { type: 'video', width: 1920, height: 1080 } });
    await vi.waitFor(() => expect(controller.getState()).toBe('turn'));
    expect(controller.getVideoStatsSource()?.key).toBeInstanceOf(NativeScreenPeer);
    expect(attachRemoteControl).toHaveBeenCalledTimes(1);
  } finally {
    controller.close();
  }
});

test.each([true, false])('negotiates a separate native cursor only with presentation support=%s', async (cursorSupported) => {
  const { host } = fakeHost();
  vi.spyOn(clientState, 'getClientSnapshot').mockReturnValue({
    ...clientState.getClientSnapshot(), host,
    info: { protocol: 1, platform: 'windows', appVersion: '0.1.73', screenCapture: true, systemAudio: false,
      nativeScreenReceiver: 1, ...(cursorSupported && { nativeScreenCursor: 1 as const }) }
  });
  const attachRemoteControl = vi.fn(() => () => undefined);
  const signaling = { sendAnswer: vi.fn(), sendIce: vi.fn(), sendMediaReady: vi.fn(), sendRetry: vi.fn(), sendBye: vi.fn() };
  const controller = new P2pViewerController(signaling, [], { attachRemoteControl, scheduleHealthChecks: () => () => undefined });
  try {
    await controller.acceptOffer('sharer', advertiseRemoteCursor(advertiseRemoteControl(hevcOffer)));
    const answer = signaling.sendAnswer.mock.calls[0]?.[1];
    expect(answer).toContain('H265/90000');
    expect(hasRemoteCursor(answer)).toBe(cursorSupported);
    if (cursorSupported) expect(attachRemoteControl).toHaveBeenCalledWith(expect.anything(), expect.anything(),
      expect.any(Function), { supportsLocalCursor: true });
    else expect(attachRemoteControl).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.any(Function));
  } finally { controller.close(); }
});
