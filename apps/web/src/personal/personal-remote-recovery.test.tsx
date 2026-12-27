import type { ClientHostEvent, PersonalAccount, PersonalClientMessage, PersonalDevice, P2pRecoveryRoute } from '@meeting/contracts';
import { afterEach, expect, it, vi } from 'vitest';

import type { ClientHost } from '../client/host-bridge.js';
import { advertiseRtpVideoEncoder } from '../meeting/native-screen-sdp.js';
import { advertiseRemoteControl, parseRemoteControlMessage, REMOTE_REQUEST_TIMEOUT_MS, type RemoteControlMessage } from '../meeting/remote-control-protocol.js';
import { CONTROL_LABEL } from '../meeting/software-media/protocol.js';
import { PersonalRemoteSession } from './personal-remote-session.js';

const sessionId = '85e03161-5d31-4639-a271-a07f7044ce7a';
const account: PersonalAccount = { id: 'ae827aaa-a18a-4708-9f2b-99352f2749cc', username: 'tester', role: 'member' };
const android: PersonalDevice = {
  id: '71ca2bfa-6209-45d4-8fbd-cd3e0e704304', platform: 'android', label: 'Phone',
  online: true, acceptsControl: false, lastSeenAt: 0
};
const windows: PersonalDevice = { ...android, id: '406dbe66-a296-4d27-a86c-2c2616adb8c9', platform: 'windows', label: 'Host PC' };
const videoSdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n'
  + 'a=ice-ufrag:codec\r\na=ice-pwd:abcdefghijklmnopqrstuvwxyz012345\r\n';
const nativeOffer = advertiseRemoteControl(advertiseRtpVideoEncoder(videoSdp, 'nvenc'));

class ControlChannel extends EventTarget {
  readyState: RTCDataChannelState = 'open';
  bufferedAmount = 0;
  readonly requests: { id: string }[] = [];
  readonly cancellations: string[] = [];

  send(payload: string): void {
    const message = parseRemoteControlMessage(payload);
    if (message?.type === 'request') this.requests.push({ id: message.id });
    if (message?.type === 'cancel-request') this.cancellations.push(message.id);
  }

  receive(message: RemoteControlMessage): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }

  close(): void { this.readyState = 'closed'; }
}

class VideoPeer extends EventTarget {
  connectionState: RTCPeerConnectionState = 'connected';
  iceConnectionState: RTCIceConnectionState = 'connected';
  remoteDescription: RTCSessionDescriptionInit | null = null;
  ontrack?: (event: RTCTrackEvent) => void;
  ondatachannel?: (event: RTCDataChannelEvent) => void;
  readonly control = new ControlChannel();
  readonly video = { track: { kind: 'video', muted: false, readyState: 'live' } as MediaStreamTrack,
    jitterBufferTarget: null as number | null, getStats: () => this.getStats() };
  relay = false;
  private framesDecoded = 0;

  createDataChannel(): ControlChannel { return this.control; }
  async createAnswer(): Promise<RTCSessionDescriptionInit> { return { type: 'answer', sdp: videoSdp }; }
  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> { this.remoteDescription = description; }
  async setLocalDescription(): Promise<void> {}
  close(): void { this.connectionState = 'closed'; }

  async getStats(): Promise<RTCStatsReport> {
    const framesDecoded = ++this.framesDecoded;
    return new Map<string, object>([
      ['screen', { id: 'screen', type: 'inbound-rtp', kind: 'video', transportId: 'transport', bytesReceived: framesDecoded * 1_000, framesDecoded }],
      ['transport', { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' }],
      ['pair', { id: 'pair', type: 'candidate-pair', localCandidateId: 'local', remoteCandidateId: 'remote' }],
      ['local', { id: 'local', type: 'local-candidate', candidateType: 'host' }],
      ['remote', { id: 'remote', type: 'remote-candidate', candidateType: this.relay ? 'relay' : 'host' }]
    ]) as unknown as RTCStatsReport;
  }

  deliverTrack(): MediaStream {
    const { track } = this.video;
    const stream = { getVideoTracks: () => [track] } as MediaStream;
    this.ontrack?.({ track, receiver: this.video, streams: [stream] } as unknown as RTCTrackEvent);
    return stream;
  }
}

function viewerSession(transportHost?: ClientHost, resumable = false) {
  vi.useFakeTimers();
  const peers: VideoPeer[] = [];
  vi.stubGlobal('RTCPeerConnection', class extends VideoPeer {
    constructor() { super(); peers.push(this); }
  });
  const ended = vi.fn<(reason: 'stopped' | 'unavailable') => void>();
  const send = vi.fn<(message: PersonalClientMessage) => boolean>().mockReturnValue(true);
  const session = new PersonalRemoteSession({
    type: 'session', sessionId, role: 'viewer', peer: windows, relayOnly: false, iceServers: [],
    ...(transportHost && { punch: true as const }), ...(resumable && { resumable: true as const })
  }, { account, device: android, transportHost, changed: vi.fn(), ended, send });
  ended.mockImplementation(() => session.close());
  session.start();

  async function offer(generation: string, route?: P2pRecoveryRoute, encoder: 'nvenc' | 'browser' = 'nvenc'): Promise<VideoPeer> {
    const description = encoder === 'nvenc' ? nativeOffer : advertiseRemoteControl(advertiseRtpVideoEncoder(videoSdp, 'browser'));
    const sdp = route ? description.replace(/^(v=0\r\n)/, '$1a=x-babagan-ice-route:' + route + '\r\n') : description;
    await session.receive({ type: 'offer', sessionId, generation, sdp, ...(transportHost && { punch: true as const }) });
    const peer = peers.at(-1)!;
    peer.relay = route === 'turn';
    peer.control.receive({ type: 'availability', available: true });
    return peer;
  }

  async function present(peer: VideoPeer, generation: string): Promise<MediaStream> {
    const stream = peer.deliverTrack();
    await vi.advanceTimersByTimeAsync(0);
    const view = session.getPlayback();
    expect(view?.stream).toBe(stream);
    expect(send).toHaveBeenCalledWith({ type: 'media-ready', sessionId, generation });
    view?.confirmPlayback(stream);
    return stream;
  }

  return { session, offer, present, ended, send };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('records individual codec offers and answers by generation without guessing from a browser preference list', async () => {
  const { session } = viewerSession();
  try {
    const generation = 'share-' + 'a'.repeat(32) + '-1';
    const sdp = nativeOffer.replace('H264', 'AV1').replace('SAVPF 96', 'SAVPF 96 97')
      + 'a=rtpmap:97 rtx/90000\r\na=rtpmap:98 H264/90000\r\n';
    await session.receive({ type: 'offer', sessionId, generation, sdp });
    const next = 'share-' + 'a'.repeat(32) + '-2';
    await session.receive({ type: 'offer', sessionId, generation: next,
      sdp: sdp.replace('SAVPF 96 97', 'SAVPF 96 97 98').replace('nvenc', 'browser') });
    const events = session.diagnostics(false).events;
    expect(events).toContainEqual(expect.objectContaining({ event: 'offer', generation, codec: 'av1' }));
    expect(events).toContainEqual(expect.objectContaining({ event: 'answer', generation: next, codec: 'h264' }));
    expect(events.find(item => item.event === 'offer' && item.generation === next)?.codec).toBeUndefined();
    expect(session.log.toJson()).not.toContain('a=ice-pwd');
  } finally { session.close(); }
});

it('keeps NVENC RTP playback and input when a legacy HEVC media channel is opened', async () => {
  const { session, offer, present } = viewerSession();
  try {
    const peer = await offer('native-rtp');
    const legacy = Object.assign(new ControlChannel(), { label: CONTROL_LABEL, protocol: 'hevc_nvenc' });
    peer.ondatachannel?.({ channel: legacy } as unknown as RTCDataChannelEvent);
    expect(legacy.readyState).toBe('closed');

    await present(peer, 'native-rtp');
    peer.control.receive({ type: 'granted', id: peer.control.requests[0].id });
    expect(session.getPlayback()?.control?.phase).toBe('active');
  } finally { session.close(); }
});

it('reports only a negotiated IPv6 status and keeps samples off the diagnostic channel', async () => {
  let listener: ((event: ClientHostEvent) => void) | undefined;
  const bridge: ClientHost = {
    platform: 'windows', request: vi.fn().mockResolvedValue({ ok: true }),
    subscribe: fn => { listener = fn; return () => {}; }
  };
  const { session, offer, send } = viewerSession(bridge);
  const generation = 'share-' + 'b'.repeat(32) + '-1';
  const id = 'a51e0eac-4ece-4e58-9f89-fb7046072f80';
  try {
    await offer(generation);
    await session.receive({ type: 'punch', sessionId, transportTicket: 'a'.repeat(43), message: {
      type: 'punch-start', sessionId: id, generation, sharer: windows.id, viewer: android.id,
      secret: 'b'.repeat(43), stunUrls: ['stun:fixture.example:3478']
    } });
    await vi.advanceTimersByTimeAsync(700);
    listener?.({ v: 1, event: 'p2p.event', data: { id, event: 'ipv6-status', ipv6Status: 'fd00::1' } });
    expect(session.diagnostics(false, true).punch[0]).not.toHaveProperty('ipv6Status');
    listener?.({ v: 1, event: 'p2p.event', data: { id, event: 'samples', ipv6Status: 'no-source',
      groups: [{ id: 'n0', family: 4, samples: [{ server: 0, ip: '203.0.113.1', port: 5000 }] }] } });
    expect(session.diagnostics(false).punch[0]).not.toHaveProperty('ipv6Status');
    const batch = session.diagnostics(false, true);
    expect(batch.punch[0]).toMatchObject({ stage: 'sampling', ipv6Status: 'no-source' });
    expect(JSON.stringify(batch)).not.toMatch(/fd00|203\.0\.113/);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'punch', message: expect.not.objectContaining({ ipv6Status: expect.anything() })
    }));
    listener?.({ v: 1, event: 'p2p.event', data: { id, event: 'closed', reason: 'media-preflight-timeout' } });
    expect(session.diagnostics(false).punch.at(-1)).toMatchObject({ stage: 'fallback', reason: 'preflight-timeout' });
  } finally { session.close(); }
});

it('preserves the personal session past its control timeout while the IPv4 round is still active', async () => {
  let nativeListener: ((event: ClientHostEvent) => void) | undefined;
  const bridge: ClientHost = {
    platform: 'android', request: vi.fn().mockResolvedValue({ ok: true }),
    subscribe: listener => { nativeListener = listener; return () => { nativeListener = undefined; }; }
  };
  const { session, offer, present, ended, send } = viewerSession(bridge);
  try {
    const original = await offer('six');
    await present(original, 'six');
    original.control.receive({ type: 'granted', id: original.control.requests[0].id });
    expect(session.getPlayback()?.control?.phase).toBe('active');
    await offer('four', 'ipv4-direct');
    const punchId = 'a51e0eac-4ece-4e58-9f89-fb7046072f80';
    await session.receive({ type: 'punch', sessionId, transportTicket: 'a'.repeat(43), message: {
      type: 'punch-start', sessionId: punchId, generation: 'four',
      sharer: windows.id, viewer: android.id, secret: 'b'.repeat(43), stunUrls: ['stun:fixture.example:3478']
    } });
    const emit = (data: Record<string, unknown>) => nativeListener?.({ v: 1, event: 'p2p.event', data: { id: punchId, ...data } });

    await vi.advanceTimersByTimeAsync(27_000);
    emit({ event: 'probe-start', family: 4, round: 1 });
    await vi.advanceTimersByTimeAsync(3_500);
    expect(ended).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'retry', route: 'turn' }));

    emit({ event: 'closed', reason: 'network-unreachable' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(send).toHaveBeenCalledWith({ type: 'retry', sessionId, iceRestartGeneration: 'four', route: 'turn' });
    expect(ended).not.toHaveBeenCalled();
  } finally { session.close(); }
});

it.each(['availability lost', 'peer replaced'] as const)('requests control once on the replacement stream when the first grant is pending and %s', async interruption => {
  const { session, offer, present, ended } = viewerSession();
  try {
    const original = await offer('first');
    const oldStream = await present(original, 'first');
    expect(original.control.requests).toHaveLength(1);
    expect(session.getPlayback()?.control?.phase).toBe('requesting');

    if (interruption === 'availability lost') original.control.receive({ type: 'availability', available: false });
    expect(ended).not.toHaveBeenCalled();

    const replacement = await offer('second');
    expect(replacement).not.toBe(original);
    expect(session.getPlayback()?.stream).toBe(oldStream);
    session.getPlayback()?.confirmPlayback(oldStream);
    expect(replacement.control.requests).toHaveLength(0);

    const newStream = await present(replacement, 'second');
    expect(newStream).not.toBe(oldStream);
    expect(replacement.control.requests).toHaveLength(1);
    replacement.control.receive({ type: 'availability', available: true });
    session.getPlayback()?.confirmPlayback(newStream);
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement.control.requests).toHaveLength(1);

    replacement.control.receive({ type: 'granted', id: replacement.control.requests[0].id });
    expect(session.getPlayback()?.control?.phase).toBe('active');
    expect(ended).not.toHaveBeenCalled();
  } finally { session.close(); }
});

it('preserves the picture and exposes a manual retry when the first input grant is declined', async () => {
  const { session, offer, present, ended } = viewerSession();
  try {
    const peer = await offer('first');
    const stream = await present(peer, 'first');
    expect(peer.control.requests).toHaveLength(1);

    peer.control.receive({ type: 'ended', id: peer.control.requests[0].id, reason: 'declined' });
    peer.control.receive({ type: 'availability', available: true });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(ended).not.toHaveBeenCalled();
    expect(session.getPlayback()?.stream).toBe(stream);
    expect(session.getPlayback()?.control?.reason).toBe('declined');
    expect(session.getPlayback()?.retryControl).toBeTypeOf('function');
    expect(peer.control.requests).toHaveLength(1);
  } finally { session.close(); }
});

it('renews the input grant on the existing playable peer after a signaling-only interruption', async () => {
  const { session, offer, present, ended, send } = viewerSession(undefined, true);
  try {
    const peer = await offer('original');
    const stream = await present(peer, 'original');
    const original = peer.control.requests[0].id;
    peer.control.receive({ type: 'granted', id: original });
    expect(session.getPlayback()?.control?.phase).toBe('active');

    session.pauseNetwork();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.getPlayback()?.stream).toBe(stream);
    expect(session.getPlayback()?.control?.phase).not.toBe('active');
    session.resumeNetwork();

    expect(peer.control.requests).toHaveLength(2);
    const fresh = peer.control.requests[1].id;
    expect(fresh).not.toBe(original);
    peer.control.receive({ type: 'granted', id: original });
    expect(session.getPlayback()?.control?.phase).toBe('requesting');
    peer.control.receive({ type: 'granted', id: fresh });
    expect(session.getPlayback()?.control?.phase).toBe('active');
    expect(send).not.toHaveBeenCalledWith({ type: 'retry', sessionId });
    expect(ended).not.toHaveBeenCalled();
  } finally { session.close(); }
});

it('changes TURN playback on grant and suspension without waiting for another stats poll', async () => {
  const { session, offer, present } = viewerSession();
  try {
    const peer = await offer('relay');
    peer.relay = true;
    await present(peer, 'relay');
    expect(peer.video.jitterBufferTarget).toBe(100);
    peer.control.receive({ type: 'granted', id: peer.control.requests[0].id });
    expect(peer.video.jitterBufferTarget).toBe(45);
    session.pauseNetwork();
    expect(peer.video.jitterBufferTarget).toBe(100);
  } finally { session.close(); }
});

it('records that an authorized TURN click was sent separately from its input confirmation', async () => {
  const { session, offer, present } = viewerSession();
  try {
    const generation = 'share-0123456789abcdef0123456789abcdef-1';
    const peer = await offer(generation);
    peer.relay = true;
    await present(peer, generation);
    const id = peer.control.requests[0].id;
    peer.control.receive({ type: 'granted', id });
    peer.control.receive({ type: 'input-timing-ready', id });
    const events = () => session.log.getSnapshot().filter(({ event }) => event.startsWith('control-input-'));
    expect(events()).toEqual([]);

    const view = session.getPlayback()!;
    expect(view.controller.sendInput({ kind: 'button', button: 0, down: true, x: 123, y: 456 })).toBe(true);
    expect(view.controller.sendInput({ kind: 'button', button: 0, down: false, x: 123, y: 456 })).toBe(true);
    expect(events().map(({ event }) => event)).toEqual(['control-input-sent']);

    peer.control.receive({ type: 'input-applied', id, sequence: 1 });
    expect(events().map(({ event }) => event)).toEqual(['control-input-sent', 'control-input-confirmed']);
    expect(events().map(entry => Object.keys(entry).sort())).toEqual([
      ['at', 'event', 'generation'], ['at', 'event', 'generation']
    ]);
  } finally { session.close(); }
});

it('waits for the Windows host to reopen control on a healthy TURN connection after signaling resumes', async () => {
  const { session, offer, present, ended, send } = viewerSession(undefined, true);
  try {
    const peer = await offer('relay');
    peer.relay = true;
    const stream = await present(peer, 'relay');
    const original = peer.control.requests[0].id;
    peer.control.receive({ type: 'granted', id: original });
    expect(session.getPlayback()?.transport).toBe('turn');
    expect(session.getPlayback()?.control?.phase).toBe('active');

    session.pauseNetwork();
    peer.control.receive({ type: 'availability', available: false });
    expect(session.getPlayback()?.controller.sendInput({ kind: 'button', button: 0, down: true, x: 1, y: 1 })).toBe(false);
    session.resumeNetwork();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(send).not.toHaveBeenCalledWith({ type: 'retry', sessionId });
    expect(session.getPlayback()?.stream).toBe(stream);
    expect(peer.control.requests).toHaveLength(1);

    peer.control.receive({ type: 'availability', available: true });
    expect(peer.control.requests).toHaveLength(2);
    const renewed = peer.control.requests[1].id;
    expect(renewed).not.toBe(original);
    peer.control.receive({ type: 'granted', id: renewed });
    expect(session.getPlayback()?.control?.phase).toBe('active');
    expect(ended).not.toHaveBeenCalled();
  } finally { session.close(); }
});

it('retries input on the displayed browser TURN peer after its first grant is busy', async () => {
  const { session, offer, present, ended, send } = viewerSession();
  try {
    const directGeneration = 'share-' + 'a'.repeat(32) + '-1';
    const relayGeneration = 'share-' + 'a'.repeat(32) + '-2';
    const direct = await offer(directGeneration, 'ipv4-direct');
    await present(direct, directGeneration);
    direct.control.receive({ type: 'granted', id: direct.control.requests[0].id });

    const relay = await offer(relayGeneration, 'turn', 'browser');
    const stream = await present(relay, relayGeneration);
    expect(session.getPlayback()?.transport).toBe('turn');
    const first = relay.control.requests[0].id;
    relay.control.receive({ type: 'ended', id: first, reason: 'busy' });
    send.mockClear();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'retry' }));
    expect(relay.control.requests).toHaveLength(2);
    const next = relay.control.requests[1].id;
    expect(next).not.toBe(first);
    relay.control.receive({ type: 'granted', id: first });
    expect(session.getPlayback()?.control?.phase).toBe('requesting');
    relay.control.receive({ type: 'granted', id: next });

    expect(session.getPlayback()?.stream).toBe(stream);
    expect(session.getPlayback()?.control?.phase).toBe('active');
    expect(ended).not.toHaveBeenCalled();
    const exported = session.log.toJson();
    expect(JSON.parse(exported)).toMatchObject({ sessionId, role: 'viewer', events: expect.arrayContaining([
      expect.objectContaining({ event: 'media-route', route: 'p2p', encoder: 'nvenc', generation: directGeneration }),
      expect.objectContaining({ event: 'media-route', route: 'turn', encoder: 'browser', generation: relayGeneration }),
      expect.objectContaining({ event: 'control-state', phase: 'ready', reason: 'busy' }),
      expect.objectContaining({ event: 'control-state', phase: 'active' })
    ]) });
    expect(exported).not.toContain('a=ice-pwd');
    expect(exported).not.toContain(first);

  } finally { session.close(); }
});

it('keeps a verified replacement during the input request and cancels an unanswered grant on that channel', async () => {
  const { session, offer, present, ended, send } = viewerSession();
  try {
    const direct = await offer('direct', 'ipv4-direct');
    await present(direct, 'direct');
    direct.control.receive({ type: 'granted', id: direct.control.requests[0].id });

    const relay = await offer('relay', 'turn', 'browser');
    const stream = await present(relay, 'relay');
    const pending = relay.control.requests[0].id;
    send.mockClear();
    await vi.advanceTimersByTimeAsync(REMOTE_REQUEST_TIMEOUT_MS);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'retry' }));
    expect(relay.control.cancellations).toEqual([pending]);

    relay.control.receive({ type: 'granted', id: pending });
    expect(session.getPlayback()?.control?.phase).not.toBe('active');
    expect(session.getPlayback()?.stream).toBe(stream);
    expect(ended).not.toHaveBeenCalled();
  } finally { session.close(); }
});

it('keeps verified TURN playback when renewed input remains unavailable after the recovery deadline', async () => {
  const { session, offer, present, ended } = viewerSession();
  try {
    const direct = await offer('direct', 'ipv4-direct');
    await present(direct, 'direct');
    direct.control.receive({ type: 'granted', id: direct.control.requests[0].id });

    const relay = await offer('relay', 'turn', 'browser');
    const stream = await present(relay, 'relay');
    relay.control.receive({ type: 'availability', available: false });
    await vi.advanceTimersByTimeAsync(31_000);

    expect(ended).not.toHaveBeenCalled();
    expect(session.getPlayback()?.stream).toBe(stream);
    expect(session.getPlayback()?.control?.phase).not.toBe('active');
    expect(session.getPlayback()?.controlBlocked).toBe(true);
    expect(session.getPlayback()?.recovering).toBe(false);
  } finally { session.close(); }
});

it('ends an unrecovered first grant only when the 30-second recovery limit expires', async () => {
  const { session, offer, present, ended } = viewerSession();
  try {
    const peer = await offer('first');
    await present(peer, 'first');
    expect(peer.control.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(session.getPlayback()?.control?.phase).toBe('requesting');
    peer.control.receive({ type: 'availability', available: false });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toHaveBeenCalledExactlyOnceWith('unavailable');
  } finally { session.close(); }
});

it('ends an explicitly stopped active session immediately', async () => {
  const { session, offer, present, ended } = viewerSession();
  try {
    const peer = await offer('first');
    await present(peer, 'first');
    peer.control.receive({ type: 'granted', id: peer.control.requests[0].id });
    expect(session.getPlayback()?.control?.phase).toBe('active');

    session.getPlayback()?.controller.stop();

    expect(ended).toHaveBeenCalledExactlyOnceWith('stopped');
  } finally { session.close(); }
});

it.each(['network', 'desktop'] as const)('pauses input during %s interruption and grants it only on new playback', async mode => {
  const { session, offer, present, ended, send } = viewerSession(undefined, true);
  try {
    const original = await offer('old');
    const oldStream = await present(original, 'old');
    original.control.receive({ type: 'granted', id: original.control.requests[0].id });
    expect(session.getPlayback()?.control?.phase).toBe('active');
    if (mode === 'desktop') await session.receive({ type: 'desktop-lock', sessionId, locked: true });
    else {
      session.pauseNetwork();
      original.control.close();
    }
    await vi.advanceTimersByTimeAsync(mode === 'desktop' ? 45_000 : 8_000);
    expect(session.getPlayback()?.stream).toBe(oldStream);
    expect(session.getPlayback()?.control?.phase).not.toBe('active');
    expect(ended).not.toHaveBeenCalled();
    if (mode === 'desktop') await session.receive({ type: 'desktop-lock', sessionId, locked: false });
    else {
      session.resumeNetwork();
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(send).toHaveBeenCalledWith({ type: 'retry', sessionId });
    const replacement = await offer('fresh');
    expect(replacement.control.requests).toHaveLength(0);
    await present(replacement, 'fresh');
    expect(replacement.control.requests).toHaveLength(1);
    replacement.control.receive({ type: 'granted', id: replacement.control.requests[0].id });
    expect(session.getPlayback()?.control?.phase).toBe('active');
  } finally { session.close(); }
});
