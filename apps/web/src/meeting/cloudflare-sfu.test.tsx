import { afterEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_RTP_PROTOCOL } from '@meeting/contracts';
import * as clientState from '../client/client-host.js';
import { registerNativeCaptureTrack } from './native-capture.js';
import { ApiRequestError } from '../api/client.js';
import { withSfuKeyframeRefresh } from './cloudflare-native-publisher.js';
import { CloudflareScreenSession, createCloudflareScreenApi, type CloudflareScreenApi } from './cloudflare-sfu.js';

class Track extends EventTarget {
  muted = false; readyState = 'live'; contentHint = ''; stop = vi.fn();
  constructor(readonly kind: string) { super(); }
  clone() { return new Track(this.kind); }
}
class Stream extends EventTarget {
  constructor(private tracks: Track[] = []) { super(); }
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
  addTrack(t: Track) { this.tracks.push(t); }
}
class Pc extends EventTarget {
  getConfiguration = vi.fn(() => ({ iceServers: [] }));
  setConfiguration = vi.fn();
  connectionState = 'connected'; iceGatheringState = 'complete'; localDescription = { type: 'offer', sdp: 'local' };
  remoteDescription: unknown; ontrack?: (e: unknown) => void; close = vi.fn(); senders: Track[] = [];
  transceivers: Array<{ mid: string; sender: { getParameters(): { encodings: RTCRtpEncodingParameters[] }; setParameters: ReturnType<typeof vi.fn> }; setCodecPreferences: ReturnType<typeof vi.fn> }> = [];
  addTransceiver(t: Track) { this.senders.push(t); const tx = { mid: String(this.senders.length - 1), sender: { getParameters: () => ({ encodings: [] }), setParameters: vi.fn(async () => {}) }, setCodecPreferences: vi.fn() }; this.transceivers.push(tx); return tx; }
  createOffer = async () => ({ type: 'offer', sdp: 'local' });
  createAnswer = async () => ({ type: 'answer', sdp: 'answer' });
  setLocalDescription = async (d: typeof this.localDescription) => { this.localDescription = d; };
  setRemoteDescription = async (d: unknown) => { this.remoteDescription = d; };
  getStats = async () => new Map([['video', { type: 'outbound-rtp', kind: 'video', framesSent: 1 }]]);
}
const publication = { shareId: 'share', sessionId: 'publisher', sharerIdentity: 'Ada', sharerName: 'Ada', tracks: [{ kind: 'video' as const, trackName: 'screen' }] };
function setup(configure: (pc: Pc) => void = () => {}) {
  const pcs: Pc[] = [];
  const api: CloudflareScreenApi = {
    publish: vi.fn(async () => ({ sessionId: 'publisher', shareId: 'share', sessionDescription: { type: 'answer' as const, sdp: 'answer' }, tracks: [{ kind: 'video' as const, mid: '0', trackName: 'screen' }] })),
    ready: vi.fn(async () => {}),
    subscribe: vi.fn(async () => ({ sessionId: 'viewer', shareId: 'share', sessionDescription: { type: 'offer' as const, sdp: 'offer' }, tracks: [{ kind: 'video' as const, mid: '7', trackName: 'screen' }, { kind: 'audio' as const, mid: '8', trackName: 'audio' }] })),
    answer: vi.fn(async () => {}), close: vi.fn(async () => {})
  };
  const create = (onStream = vi.fn(), onError = vi.fn()) => new CloudflareScreenSession({ api, fetchIceServers: async () => [], createPeerConnection: () => { const pc = new Pc(); configure(pc); pcs.push(pc); return pc as unknown as RTCPeerConnection; }, createMediaStream: () => new Stream() as unknown as MediaStream, onStream, onError });
  return { pcs, api, create };
}
afterEach(() => vi.unstubAllGlobals());

describe('Windows physical SFU browser connections', () => {
  const options = { codec: 'h264', maxBitrate: 4_000_000, frameRate: 30, degradationPreference: 'maintain-framerate' } as const;
  const candidate = 'a=candidate:1 1 udp 123 141.101.90.0 1473 typ host\r\n';
  function physicalHost() {
    const request = vi.fn(async () => ({ port: 53456, username: 'meeting', credential: 'x'.repeat(43) }));
    const state = vi.spyOn(clientState, 'getClientSnapshot').mockReturnValue({ ...clientState.getClientSnapshot(),
      host: { platform: 'windows', request, subscribe: vi.fn() } as unknown as NonNullable<clientState.ClientSnapshot['host']>,
      info: { protocol: 1, platform: 'windows', appVersion: '0.1.109', screenCapture: true, physicalSfu: 1 } });
    return { request, state };
  }
  it('uses only the authenticated loopback relay for both browser roles and survives transient disconnects', async () => {
    const { request, state } = physicalHost();
    vi.useFakeTimers();
    try {
      const { pcs, api, create } = setup();
      vi.mocked(api.publish).mockResolvedValue({ sessionId: 'published', shareId: 'share', tracks: [],
        sessionDescription: { type: 'answer', sdp: candidate } });
      vi.mocked(api.subscribe).mockResolvedValue({ sessionId: 'viewer', shareId: 'share', tracks: [],
        sessionDescription: { type: 'offer', sdp: candidate } });
      const lost = vi.fn();
      const sender = create(vi.fn(), lost), viewer = create(vi.fn(), lost);
      await sender.publish(new Stream([new Track('video')]) as unknown as MediaStream, options);
      await viewer.subscribe(publication);
      expect(request).toHaveBeenCalledTimes(2);
      expect(request).toHaveBeenCalledWith('meeting.sfu', undefined, expect.anything());
      for (const pc of pcs) {
        expect(pc.setConfiguration).toHaveBeenCalledWith({ iceTransportPolicy: 'relay', iceServers: [{
          urls: 'turn:127.0.0.1:53456?transport=tcp', username: 'meeting', credential: 'x'.repeat(43)
        }] });
        pc.connectionState = 'disconnected'; pc.dispatchEvent(new Event('connectionstatechange'));
        await vi.advanceTimersByTimeAsync(800);
        pc.connectionState = 'connected'; pc.dispatchEvent(new Event('connectionstatechange'));
      }
      await vi.advanceTimersByTimeAsync(2_500);
      expect(lost).not.toHaveBeenCalled();
      await Promise.all([sender.close(), viewer.close()]);
    } finally { state.mockRestore(); vi.useRealTimers(); }
  });
  it('does not expand the worker destination if the SFU changes its candidate', async () => {
    const { request, state } = physicalHost();
    try {
      const { api, create } = setup();
      const sender = create(), viewer = create();
      await expect(sender.publish(new Stream([new Track('video')]) as unknown as MediaStream, options))
        .rejects.toThrow('another media address');
      expect(api.ready).not.toHaveBeenCalled();
      await viewer.subscribe(publication);
      expect(request).toHaveBeenCalledTimes(1);
      await Promise.all([sender.close(), viewer.close()]);
    } finally { state.mockRestore(); }
  });
});

class NativeSocket extends EventTarget {
  constructor(private readonly refresh = false) { super(); }
  answer?: string;
  protocol = NATIVE_RTP_PROTOCOL;
  readyState = 1; bufferedAmount = 0;
  start?: Record<string, unknown>;
  close = vi.fn(() => { this.readyState = 3; this.dispatchEvent(new Event('close')); });
  emit(data: object) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
  send(raw: string | ArrayBuffer) {
    if (typeof raw !== 'string') return;
    const message = JSON.parse(raw);
    if (message.type === 'answer') this.answer = message.sdp;
    if (message.type === 'start') {
      this.start = message;
      this.emit({ type: 'offer', sdp: nativeSdp(message.codec), ...(this.refresh && { sfuKeyframeRefresh: true }) });
      this.emit({ type: 'candidate', candidate: { candidate: 'candidate:1 1 UDP 123 192.0.2.1 3456 typ host', sdpMLineIndex: 0 } });
      this.emit({ type: 'candidate', candidate: null });
    }
  }
  connect() {
    this.emit({ type: 'state', connectionState: 'connected', iceConnectionState: 'completed', iceGatheringState: 'complete' });
    this.emit({ type: 'gpu-stats', capturedFrames: 72, encodedFrames: 66, encodedBytes: 8000 });
    this.emit({ type: 'video-progress', runningTimeUs: 100 });
  }
}
const nativeSdp = (codec: string) => `v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:video0\r\na=rtpmap:96 ${codec.toUpperCase()}/90000\r\n`;
function nativeSetup(platform?: 'android', refresh = false) {
  const { api, pcs, create } = setup();
  const sockets: NativeSocket[] = [], video = new Track('video');
  registerNativeCaptureTrack(video as unknown as MediaStreamTrack, {
    codecs: ['av1', 'h265', 'h264'], signal: new AbortController().signal, platform,
    open() {
      const socket = new NativeSocket(refresh); sockets.push(socket);
      queueMicrotask(() => socket.dispatchEvent(new Event('open')));
      return socket;
    }
  });
  const error = vi.fn(), session = create(vi.fn(), error);
  const publish = (codec: 'auto' | 'h264' | 'vp8' = 'auto') => session.publish(new Stream([video]) as unknown as MediaStream,
    { nativeCapture: true, codec, encodingEngine: 'native-hevc-first', maxBitrate: 20_000_000, frameRate: 60, degradationPreference: 'maintain-resolution' });
  const allocation = (codec: string) => ({ sessionId: codec, shareId: 'share', sessionDescription: { type: 'answer' as const, sdp: nativeSdp(codec) },
    tracks: [{ kind: 'video' as const, mid: 'video0', trackName: 'screen' }] });
  vi.mocked(api.publish).mockResolvedValue(allocation('h265'));
  return { api, session, publish, sockets, pcs, video, error, allocation };
}
describe('Windows Cloudflare RTP publication', () => {
  it.each([true, false])('preserves keyframe feedback when periodic refresh is independent of PLI (%s)', async refresh => {
    const { api, session, publish, sockets, allocation } = nativeSetup(undefined, refresh);
    const response = allocation('h265');
    const ordinary = response.sessionDescription.sdp + 'a=rtcp-fb:96 nack\r\na=rtcp-fb:96 transport-cc\r\n';
    const full = ordinary + 'a=rtcp-fb:96 nack pli\r\na=rtcp-fb:96 ccm fir\r\n';
    response.sessionDescription.sdp = full;
    vi.mocked(api.publish).mockResolvedValue(response);
    const started = publish();
    await vi.waitFor(() => expect(api.publish).toHaveBeenCalledOnce());
    sockets[0].connect(); await started;
    expect(sockets[0].answer).toBe(refresh ? full : ordinary);
    await session.close();
  });
  it('opts into the SFU rate controller only on a capable Windows host', async () => {
    const info = { protocol: 1, platform: 'windows', appVersion: '0.1.96', screenCapture: true,
      systemAudio: true, nativeScreenSfuRate: 1 } as const;
    const state = vi.spyOn(clientState, 'getClientSnapshot').mockReturnValue({ ...clientState.getClientSnapshot(), info });
    const { api, session, publish, sockets } = nativeSetup();
    try {
      const started = publish();
      await vi.waitFor(() => expect(api.publish).toHaveBeenCalledOnce());
      expect(sockets[0].start).toMatchObject({ cloudflareSfu: true, remoteControl: false });
      sockets[0].connect();
      await started;
    } finally {
      state.mockRestore();
      await session.close();
    }
  });
  it('enables periodic refresh in the native sender without dropping RTX, NACK, TWCC or changing audio', () => {
    const video = nativeSdp('h265') + 'a=rtcp-fb:96 nack\r\na=rtcp-fb:96 transport-cc\r\na=rtpmap:97 rtx/90000\r\n';
    const audio = 'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtcp-fb:111 transport-cc\r\n';
    expect(withSfuKeyframeRefresh(video + 'a=rtcp-fb:* nack pli\r\na=rtcp-fb:96 ccm fir\r\n' + audio)).toBe(video + audio);
  });
  it('gathers one HEVC offer and announces it only after connection and new RTP progress', async () => {
    const { api, session, publish, sockets, pcs, video, error } = nativeSetup();
    const started = publish();
    await vi.waitFor(() => expect(api.publish).toHaveBeenCalledOnce());
    expect(sockets[0].start).toMatchObject({ codec: 'h265', audio: false, maxBitrate: 20_000_000, remoteControl: false });
    expect(sockets[0].start).not.toHaveProperty('cloudflareSfu');
    expect(api.publish).toHaveBeenCalledWith({ tracks: [{ kind: 'video', mid: 'video0' }],
      sessionDescription: { type: 'offer', sdp: expect.stringContaining('a=candidate:1 1 UDP') } });
    expect(api.ready).not.toHaveBeenCalled();
    sockets[0].connect(); await started;
    expect(api.ready).toHaveBeenCalledWith('h265'); expect(pcs).toHaveLength(0);
    expect(await session.getQualitySource()).toMatchObject({ transport: 'cloudflare-sfu', nativeRtpStats: { capturedFrames: 72 },
      actualVideo: { codec: 'H265', encoder: 'nvenc', mediaTransport: 'webrtc-rtp' } });
    sockets[0].emit({ type: 'error', message: 'pipeline failure' });
    expect(error).toHaveBeenCalledOnce();
    await session.close();
    expect(video.stop).not.toHaveBeenCalled(); expect(api.close).toHaveBeenCalledWith('h265');
  });
  it('retires a rejected HEVC allocation before trying H264, then falls back to browser', async () => {
    const { api, session, publish, sockets, pcs, allocation } = nativeSetup();
    vi.mocked(api.publish).mockResolvedValueOnce({ ...allocation('h265'), sessionDescription: { type: 'answer', sdp: 'v=0\r\nm=video 0 UDP/TLS/RTP/SAVPF 96\r\n' } })
      .mockResolvedValueOnce(allocation('h264'));
    const started = publish();
    await vi.waitFor(() => expect(api.publish).toHaveBeenCalledTimes(2));
    expect(api.close).toHaveBeenCalledWith('h265'); expect(sockets[0].close).toHaveBeenCalledOnce();
    expect(sockets[1].start?.codec).toBe('h264');
    sockets[1].emit({ type: 'error', message: 'no encoder' }); await started;
    expect(api.close).toHaveBeenCalledWith('h264'); expect(pcs).toHaveLength(1);
    expect(api.ready).toHaveBeenCalledOnce();
    await session.close();
  });
  it('cleans up a late allocation on stop without opening fallback or stopping the source', async () => {
    const { api, session, publish, sockets, pcs, video, allocation } = nativeSetup();
    let finish!: () => void;
    vi.mocked(api.publish).mockImplementation(() => new Promise(resolve => { finish = () => resolve(allocation('h264')); }));
    const started = publish('h264');
    await vi.waitFor(() => expect(api.publish).toHaveBeenCalledOnce());
    expect(sockets[0].start?.codec).toBe('h264');
    const closing = session.close(); finish(); await Promise.all([closing, started]);
    expect(api.close).toHaveBeenCalledWith('h264'); expect(api.ready).not.toHaveBeenCalled();
    expect(pcs).toHaveLength(0); expect(video.stop).not.toHaveBeenCalled();
  });
  it.each(['android', 'vp8'] as const)('keeps %s on the browser route', async mode => {
    const { session, publish, sockets, pcs } = nativeSetup(mode === 'android' ? mode : undefined);
    await publish(mode === 'vp8' ? mode : 'auto');
    expect(sockets).toHaveLength(0); expect(pcs).toHaveLength(1);
    await session.close();
  });
  it('does not retry an authorization failure with another codec or browser', async () => {
    const { api, session, publish, sockets, pcs } = nativeSetup();
    vi.mocked(api.publish).mockRejectedValueOnce(new ApiRequestError('revoked', 403));
    await expect(publish()).rejects.toThrow('revoked');
    expect(sockets).toHaveLength(1); expect(pcs).toHaveLength(0);
    expect(sockets[0].close).toHaveBeenCalledOnce();
    await session.close();
  });
  it('includes late ICE events queued behind gathering complete and ignores pre-connection progress', async () => {
    const { api, session, publish, sockets } = nativeSetup();
    const started = publish();
    await vi.waitFor(() => expect(sockets).toHaveLength(1), { interval: 5 });
    sockets[0].emit({ type: 'candidate', candidate: { candidate: 'candidate:2 1 UDP 456 192.0.2.2 3478 typ relay', sdpMLineIndex: 0 } });
    sockets[0].emit({ type: 'video-progress', runningTimeUs: 10 });
    await vi.waitFor(() => expect(api.publish).toHaveBeenCalledOnce());
    expect(api.publish).toHaveBeenCalledWith(expect.objectContaining({
      sessionDescription: { type: 'offer', sdp: expect.stringContaining('a=candidate:2 1 UDP') } }));
    sockets[0].emit({ type: 'state', connectionState: 'connected', iceConnectionState: 'connected', iceGatheringState: 'complete' });
    await Promise.resolve(); expect(api.ready).not.toHaveBeenCalled();
    sockets[0].emit({ type: 'video-progress', runningTimeUs: 20 });
    await started; await session.close();
  });
  it('prefers supported HEVC, then H264 before AV1 in desktop browser auto mode', async () => {
    const h265 = { mimeType: 'video/H265', clockRate: 90000, sdpFmtpLine: 'profile-id=1;tier-flag=0' };
    const h264 = { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1' };
    const av1 = { mimeType: 'video/AV1', clockRate: 90000 };
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [av1, h264, h265] }) });
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: async () => ({ supported: true, powerEfficient: true, smooth: true }) } });
    const { create, pcs } = setup();
    const session = create();
    await session.publish(new Stream([new Track('video')]) as unknown as MediaStream,
      { codec: 'auto', preferCloudflareHevc: true, maxBitrate: 10000000, frameRate: 60, degradationPreference: 'maintain-resolution' });
    expect(pcs[0].transceivers[0].setCodecPreferences).toHaveBeenCalledWith([h265, h264, av1]);
    await session.close();
  });
});

describe('Cloudflare native screen session', () => {
  it('drains repaired browser playout by elapsed time regardless of diagnostic polling frequency', async () => {
    const video = { track: new Track('video'), jitterBufferTarget: null as number | null };
    const inbound = { kind: 'video', id: 'v', ssrc: 2, type: 'inbound-rtp', timestamp: 1000,
      packetsReceived: 750, nackCount: 0, packetsLost: 0, retransmittedBytesReceived: 0, jitter: 0, freezeCount: 0 };
    const pair = { type: 'candidate-pair', id: 'p', state: 'succeeded', nominated: true, currentRoundTripTime: .25 };
    const { pcs, create } = setup(pc => Object.assign(pc, {
      getStats: async () => new Map<string, object>([['p', pair], ['v', { ...inbound }]])
    }));
    const session = create();
    try {
      await session.subscribe(publication);
      pcs[0].ontrack?.({ track: video.track, receiver: video, transceiver: { mid: '7' } });
      await session.getQualitySource();
      inbound.nackCount = 12; inbound.timestamp += 1000;
      await session.getQualitySource();
      expect(video.jitterBufferTarget).toBe(300);
      for (let i = 0; i < 40; i++) {
        inbound.timestamp += 250; inbound.packetsReceived += 100;
        await session.getQualitySource();
      }
      expect(video.jitterBufferTarget).toBe(260);
      inbound.ssrc++; inbound.timestamp += 1000;
      await session.getQualitySource();
      inbound.freezeCount++; inbound.timestamp += 1000;
      await session.getQualitySource();
      expect(video.jitterBufferTarget).toBe(120); // A static slide change alone is not a reason to wait for RTX.
      inbound.retransmittedBytesReceived += 900; inbound.timestamp += 1000;
      await session.getQualitySource();
      expect(video.jitterBufferTarget).toBe(300);
      for (let i = 0; i < 5; i++) {
        inbound.timestamp += 1000;
        await session.getQualitySource();
      }
      expect(video.jitterBufferTarget).toBe(280);
    } finally { await session.close(); }
  });
  it('gives RTX one round trip on the affected subscription and releases the extra delay after repair', async () => {
    const video = { track: new Track('video'), jitterBufferTarget: null as number | null };
    const audio = { playoutDelayHint: .05 };
    const inbound = { kind: 'video', id: 'v', ssrc: 2, type: 'inbound-rtp', timestamp: 1000,
      packetsReceived: 750, nackCount: 10, packetsLost: 0, retransmittedBytesReceived: 0, jitter: .007 };
    const pair = { type: 'candidate-pair', id: 'p', state: 'succeeded', nominated: true, currentRoundTripTime: .203 };
    const { pcs, create, api } = setup(pc => Object.assign(pc, {
      getStats: async () => new Map<string, object>([['p', pair], ['v', { ...inbound }]])
    }));
    const session = create();
    await session.subscribe(publication);
    pcs[0].ontrack?.({ track: video.track, receiver: video, transceiver: { mid: '7' } });
    const tick = async (nacks: number, rtx: number) => {
      inbound.timestamp += 1000; inbound.packetsReceived += 765;
      inbound.nackCount += nacks; inbound.retransmittedBytesReceived += rtx;
      return session.getQualitySource();
    };
    await tick(0, 0); await tick(0, 0);
    expect(video.jitterBufferTarget).toBe(120);
    const sample = await tick(21, 17_850);
    expect(video.jitterBufferTarget).toBeGreaterThan(240);
    const raised = video.jitterBufferTarget!;
    expect(sample?.matchedVideoTargetMs).toBe(raised);
    pcs[0].ontrack?.({ track: new Track('audio'), receiver: audio, transceiver: { mid: '8' } });
    expect(audio.playoutDelayHint).toBe(raised / 1000);
    for (let i = 0; i < 4; i++) await tick(0, 0);
    expect(video.jitterBufferTarget).toBe(raised);
    for (let i = 0; i < 35; i++) await tick(0, 0);
    expect([video.jitterBufferTarget, audio.playoutDelayHint]).toEqual([120, .12]);
    pair.currentRoundTripTime = 1.5;
    await tick(0, 1200);
    expect(video.jitterBufferTarget).toBe(500);
    inbound.ssrc++;
    await tick(50, 5000);
    expect([video.jitterBufferTarget, audio.playoutDelayHint]).toEqual([120, .12]);
    expect(api.subscribe).toHaveBeenCalledOnce();
    await session.close();
    expect([video.jitterBufferTarget, audio.playoutDelayHint]).toEqual([null, .05]);
  });
  it.each([true, false])('requires decoded video before replacing the relay when the browser omits HEVC (decoded=%s)', async decoded => {
    vi.useFakeTimers();
    try {
      const shown = vi.fn();
      const { api, create } = setup(pc => {
        pc.setRemoteDescription = async () => {
          pc.ontrack?.({ track: new Track('video'), transceiver: { mid: '7' } });
        };
        pc.createAnswer = async () => ({ type: 'answer', sdp: nativeSdp('h264') });
        pc.getStats = async () => new Map([['video', { type: 'inbound-rtp', kind: 'video', framesSent: 0,
          bytesReceived: 1024, framesDecoded: decoded ? 1 : 0 }]]);
      });
      vi.mocked(api.subscribe).mockResolvedValue({ sessionId: 'test', shareId: publication.shareId,
        sessionDescription: { type: 'offer', sdp: nativeSdp('h264').replace('SAVPF 96', 'SAVPF 96 116') + 'a=rtpmap:116 H265/90000\r\n' },
        tracks: [{ kind: 'video', mid: '7', trackName: 'screen' }] });
      const session = create(shown);
      const result = session.subscribe(publication).catch(e => e.message);
      await vi.advanceTimersByTimeAsync(5500);
      if (decoded) { expect(await result).toBeUndefined(); expect(shown).toHaveBeenCalledOnce(); }
      else { expect(await result).toMatch(/decode video/); expect(shown).not.toHaveBeenCalled(); }
      await session.close();
    } finally { vi.useRealTimers(); }
  });
  it.each([false, true])('applies bounded native SDP hints to Cloudflare local and remote descriptions only for native capture (%s)', async nativeCapture => {
    const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 AV1/90000\r\n';
    const { create, pcs, api } = setup(pc => { pc.createOffer = async () => ({ type: 'offer', sdp }); });
    vi.mocked(api.publish).mockResolvedValue({ sessionId: 'publisher', shareId: 'share', sessionDescription: { type: 'answer', sdp }, tracks: [{ kind: 'video', mid: '0', trackName: 'screen' }] });
    const session = create();
    await session.publish(new Stream([new Track('video')]) as unknown as MediaStream,
      { nativeCapture, codec: 'auto', maxBitrate: 10_000_000, frameRate: 60, degradationPreference: 'maintain-resolution' });
    const local = pcs[0].localDescription.sdp;
    if (nativeCapture) expect(local).toContain('x-google-start-bitrate=10000;x-google-max-bitrate=10000');
    else expect(local).toBe(sdp);
    expect(local).not.toContain('x-google-min-bitrate');
    expect(pcs[0].remoteDescription).toEqual({ type: 'answer', sdp: local });
    expect(api.publish).toHaveBeenCalledWith(expect.objectContaining({ sessionDescription: expect.objectContaining({ sdp: local }) }));
    await session.close();
  });

  it.each(['AV1', 'H264'])('offers verified hardware AV1 but sets L1T1 only if the Cloudflare answer negotiates %s', async negotiatedCodec => {
    const av1 = { mimeType: 'video/AV1', clockRate: 90000, sdpFmtpLine: 'profile=0' };
    const high = { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=640032' };
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [high, av1] }) });
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: async () => ({ supported: true, powerEfficient: true }) } });
    const { create, pcs } = setup(pc => {
      pc.setRemoteDescription = async description => {
        pc.remoteDescription = description;
        pc.transceivers[0].sender.getParameters = () => ({ encodings: [], codecs: [
          { ...high, payloadType: 98 }, ...(negotiatedCodec === 'AV1' ? [{ ...av1, payloadType: 96 }] : [])
        ] });
      };
    });
    const session = create();
    await session.publish(new Stream([new Track('video')]) as unknown as MediaStream,
      { nativeCapture: true, codec: 'auto', maxBitrate: 20_000_000, frameRate: 60, degradationPreference: 'maintain-resolution' });
    expect(pcs[0].transceivers[0].setCodecPreferences).toHaveBeenCalledWith([av1, high]);
    const written = pcs[0].transceivers[0].sender.setParameters.mock.calls.at(-1)![0] as RTCRtpSendParameters;
    expect(written.encodings[0]).toMatchObject({ codec: { mimeType: `video/${negotiatedCodec}` }, maxBitrate: 20_000_000, maxFramerate: 60, scaleResolutionDownBy: 1 });
    expect((written.encodings[0] as RTCRtpEncodingParameters & { scalabilityMode?: string }).scalabilityMode).toBe(negotiatedCodec === 'AV1' ? 'L1T1' : undefined);
    await session.close();
  });
  it('stops cloned capture immediately and never offers after close during a capability probe', async () => {
    const high = { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=64001f;packetization-mode=1' };
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [high] }) });
    let resolve!: (result: { supported: boolean; powerEfficient: boolean }) => void;
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: () => new Promise(r => { resolve = r; }) } });
    const offer = vi.fn(async () => ({ type: 'offer', sdp: 'local' }));
    const { create, pcs, api } = setup(pc => { pc.createOffer = offer; });
    const session = create(); const raw = new Track('video');
    const starting = session.publish(new Stream([raw]) as unknown as MediaStream,
      { codec: 'h264', maxBitrate: 8000000, frameRate: 60, degradationPreference: 'maintain-framerate' });
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    const stopping = session.close();
    expect(pcs[0].senders[0].stop).toHaveBeenCalledOnce(); expect(raw.stop).not.toHaveBeenCalled();
    resolve({ supported: true, powerEfficient: true }); await Promise.all([starting, stopping]);
    expect(offer).not.toHaveBeenCalled(); expect(api.publish).not.toHaveBeenCalled(); expect(api.ready).not.toHaveBeenCalled();
  });
  it('prefers H264 High before the SFU offer and keeps capture hints, limits and audio intact', async () => {
    const baseline = { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f;packetization-mode=1' };
    const high = { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=64001f;packetization-mode=1' };
    const vp8 = { mimeType: 'video/VP8' };
    const rtx = { mimeType: 'video/rtx' };
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, baseline, rtx, high] }) });
    const { create, pcs } = setup(pc => {
      pc.createOffer = async () => {
        expect(pc.transceivers[0].setCodecPreferences).toHaveBeenCalledWith([high, baseline, vp8, rtx]);
        expect(pc.transceivers[1].setCodecPreferences).not.toHaveBeenCalled();
        return { type: 'offer', sdp: 'local' };
      };
    });
    const video = new Track('video'); video.contentHint = 'motion';
    const audio = new Track('audio'); audio.contentHint = 'music';
    const session = create();
    await session.publish(new Stream([video, audio]) as unknown as MediaStream,
      { codec: 'h264', maxBitrate: 20_000_000, frameRate: 60, degradationPreference: 'maintain-framerate' });
    expect(pcs[0].senders.map(t => t.contentHint)).toEqual(['motion', 'music']);
    expect(pcs[0].transceivers[0].sender.setParameters).toHaveBeenCalledWith({
      encodings: [{ maxBitrate: 20_000_000, maxFramerate: 60, scaleResolutionDownBy: 1 }], degradationPreference: 'maintain-resolution'
    });
    await session.close();
  });
  it('waits for hardware capability selection before the offer and preserves a 1080p short side', async () => {
    const high = { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=640032' };
    const baseline = { ...high, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' };
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [baseline, high] }) });
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: async (c: MediaEncodingConfiguration) => ({ supported: true, powerEfficient: c.video!.contentType.includes('640032') }) } });
    const { create, pcs } = setup(pc => { pc.createOffer = async () => {
      expect(pc.transceivers[0].setCodecPreferences).toHaveBeenCalledWith([high]);
      return { type: 'offer', sdp: 'local' };
    }; });
    const video = new Track('video');
    Object.assign(video, { getSettings: () => ({ width: 5120, height: 2160 }) });
    const session = create();
    await session.publish(new Stream([video]) as unknown as MediaStream,
      { codec: 'h264', maxBitrate: 8000000, frameRate: 60, degradationPreference: 'maintain-framerate' });
    expect(pcs[0].transceivers[0].sender.setParameters).toHaveBeenCalledWith(expect.objectContaining({
      degradationPreference: 'maintain-resolution', encodings: [expect.objectContaining({ scaleResolutionDownBy: 2 })]
    }));
    await session.close();
  });
  it('allows transient disconnects to recover and reports persistent loss once', async () => {
    vi.useFakeTimers();
    try {
      const { create, pcs } = setup(); const error = vi.fn();
      const session = create(vi.fn(), error); await session.subscribe(publication);
      const change = (state: string) => { pcs[0].connectionState = state; pcs[0].dispatchEvent(new Event('connectionstatechange')); };
      change('disconnected'); await vi.advanceTimersByTimeAsync(1500);
      expect(error).not.toHaveBeenCalled();
      change('connected'); await vi.advanceTimersByTimeAsync(2000);
      expect(error).not.toHaveBeenCalled();
      change('disconnected'); await vi.advanceTimersByTimeAsync(2000);
      expect(error).toHaveBeenCalledOnce();
      change('failed'); expect(error).toHaveBeenCalledOnce();
      await session.close();
    } finally { vi.useRealTimers(); }
  });
  it('reports failed immediately and cancels a pending disconnect on close', async () => {
    vi.useFakeTimers();
    try {
      const { create, pcs } = setup(); const error = vi.fn();
      const session = create(vi.fn(), error); await session.subscribe(publication);
      pcs[0].connectionState = 'failed'; pcs[0].dispatchEvent(new Event('connectionstatechange'));
      expect(error).toHaveBeenCalledOnce();
      const second = create(vi.fn(), error); await second.subscribe(publication);
      pcs[1].connectionState = 'disconnected'; pcs[1].dispatchEvent(new Event('connectionstatechange'));
      await second.close(); await vi.advanceTimersByTimeAsync(3000);
      expect(error).toHaveBeenCalledOnce(); await session.close();
    } finally { vi.useRealTimers(); }
  });
  it('accepts a slow successful allocation instead of aborting before the backend budget', async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('Timeout', 'TimeoutError')), ms);
      return controller.signal;
    });
    vi.stubGlobal('fetch', vi.fn((_url, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json({ sessionId: 'publisher', shareId: 'share', sessionDescription: { type: 'answer', sdp: 'answer' }, tracks: [{ kind: 'video', mid: '0', trackName: 'screen' }] })), 17000);
      init.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal!.reason); }, { once: true });
    })));
    try {
      const result = createCloudflareScreenApi('meeting').publish({}).catch(e => ({ failed: e.name }));
      await vi.advanceTimersByTimeAsync(17000);
      expect(await result).toMatchObject({ sessionId: 'publisher', shareId: 'share' });
    } finally { timeout.mockRestore(); vi.unstubAllGlobals(); vi.useRealTimers(); }
  });
  it('continues with gathered candidates when a slow ICE server has not completed', async () => {
    vi.useFakeTimers();
    try {
      const { create, api } = setup(pc => {
        pc.iceGatheringState = 'gathering';
        pc.createOffer = async () => ({ type: 'offer', sdp: 'v=0\r\na=candidate:1 1 udp 123 192.0.2.1 1234 typ host\r\n' });
      });
      const publisher = create();
      const publishing = publisher.publish(new Stream([new Track('video')]) as unknown as MediaStream, { codec: 'h264', maxBitrate: 8000000, frameRate: 60, degradationPreference: 'maintain-resolution' });
      const result = publishing.catch(e => e.message);
      await vi.advanceTimersByTimeAsync(8000);
      expect(await result).toBeUndefined();
      expect(api.publish).toHaveBeenCalledOnce();
      expect(api.ready).toHaveBeenCalledOnce();
      await publisher.close();
    } finally { vi.useRealTimers(); }
  });
  it('answers with gathered candidates even when another ICE request is still pending', async () => {
    vi.useFakeTimers();
    try {
      const { create, api } = setup(pc => {
        pc.iceGatheringState = 'gathering';
        pc.createAnswer = async () => ({ type: 'answer', sdp: 'v=0\r\na=candidate:1 1 udp 123 192.0.2.1 1234 typ host\r\n' });
      });
      const viewer = create();
      const subscribing = viewer.subscribe(publication);
      const result = subscribing.catch(e => e.message);
      await vi.advanceTimersByTimeAsync(8000);
      expect(await result).toBeUndefined();
      expect(api.answer).toHaveBeenCalledOnce();
      await viewer.close();
    } finally { vi.useRealTimers(); }
  });
  it('waits for gathered ICE SDP and fails once at the bounded gathering deadline', async () => {
    vi.useFakeTimers();
    try {
      const { create, api } = setup(pc => { pc.iceGatheringState = 'gathering'; });
      const failed = create().publish(new Stream([new Track('video')]) as unknown as MediaStream, { codec: 'h264', maxBitrate: 8000000, frameRate: 60, degradationPreference: 'maintain-resolution' }).catch(e => e.message);
      await vi.advanceTimersByTimeAsync(7999); expect(api.publish).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1); expect(await failed).toMatch(/timed out/); expect(api.publish).not.toHaveBeenCalled(); expect(api.ready).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it('closes a silent connected publisher without announcing readiness or allocating again', async () => {
    vi.useFakeTimers();
    try {
      const { create, api } = setup(pc => { pc.getStats = async () => new Map([['video', { type: 'outbound-rtp', kind: 'video', framesSent: 0 }]]); });
      const failed = create().publish(new Stream([new Track('video')]) as unknown as MediaStream, { codec: 'h264', maxBitrate: 8000000, frameRate: 60, degradationPreference: 'maintain-resolution' }).catch(e => e.message);
      await vi.advanceTimersByTimeAsync(5000); expect(await failed).toMatch(/did not send video/);
      expect(api.ready).not.toHaveBeenCalled(); expect(api.publish).toHaveBeenCalledOnce(); expect(api.close).toHaveBeenCalledWith('publisher');
    } finally { vi.useRealTimers(); }
  });
  it('serializes remote answer and close mutations on a stopped receiver', async () => {
    const { create, api } = setup(); let resolve!: () => void;
    api.answer = vi.fn(() => new Promise<void>(r => { resolve = r; }));
    const viewer = create(); const starting = viewer.subscribe(publication); await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    const stopping = viewer.close(); expect(api.close).not.toHaveBeenCalled(); resolve(); await Promise.all([starting, stopping]); expect(api.close).toHaveBeenCalledOnce();
  });
  it('advertises readiness only after the connected publisher actually sends video', async () => {
    vi.useFakeTimers();
    try {
      const { pcs, create, api } = setup();
      const source = create(); const starting = source.publish(new Stream([new Track('video')]) as unknown as MediaStream, { codec: 'h264', maxBitrate: 8000000, frameRate: 60, degradationPreference: 'maintain-resolution' });
      await Promise.resolve(); await Promise.resolve();
      let frames = 0; pcs[0].getStats = async () => new Map([['video', { type: 'outbound-rtp', kind: 'video', framesSent: frames }]]);
      await vi.advanceTimersByTimeAsync(0); expect(api.ready).not.toHaveBeenCalled();
      frames = 2; await vi.advanceTimersByTimeAsync(250); await starting; expect(api.ready).toHaveBeenCalledOnce(); await source.close();
    } finally { vi.useRealTimers(); }
  });
  it('publishes one encoder for four independent subscribers and keeps original capture alive', async () => {
    const { pcs, api, create } = setup(); const raw = new Stream([new Track('video'), new Track('audio')]); const source = create();
    const add = vi.spyOn(Pc.prototype, 'addTransceiver');
    await source.publish(raw as unknown as MediaStream, { codec: 'h264', maxBitrate: 8000000, frameRate: 60, degradationPreference: 'maintain-resolution' });
    expect(add).toHaveBeenNthCalledWith(1, expect.anything(), expect.objectContaining({ streams: [raw] }));
    expect(add).toHaveBeenNthCalledWith(2, expect.anything(), expect.objectContaining({ streams: [raw] }));
    add.mockRestore();
    for (let i = 0; i < 4; i++) await create().subscribe(publication);
    expect(pcs).toHaveLength(5); expect(pcs[0].senders.map(t => t.kind)).toEqual(['video', 'audio']); expect(pcs.slice(1).flatMap(pc => pc.senders)).toHaveLength(0);
    expect(api.ready).toHaveBeenCalledOnce(); await source.close(); expect(raw.getTracks().every(t => t.stop.mock.calls.length === 0)).toBe(true); expect(pcs[0].senders.every(t => t.stop.mock.calls.length === 1)).toBe(true);
  });
  it('maps remote mids and waits for video unmute before showing stream; late audio joins same stream', async () => {
    const { pcs, create, api } = setup(); const shown = vi.fn(); const viewer = create(shown); await viewer.subscribe(publication);
    expect(api.answer).toHaveBeenCalledWith('viewer', { type: 'answer', sdp: 'answer' });
    const sound = { jitterBufferTarget: null }, picture = { jitterBufferTarget: null };
    const video = new Track('video'); video.muted = true; pcs[0].ontrack?.({ track: video, receiver: picture, transceiver: { mid: '7' } }); expect(shown).not.toHaveBeenCalled();
    video.muted = false; video.dispatchEvent(new Event('unmute')); expect(shown).toHaveBeenCalledOnce();
    const changed = vi.fn();
    shown.mock.calls[0][0].addEventListener('babagan-screen-tracks', changed);
    const audio = new Track('audio'); pcs[0].ontrack?.({ track: audio, receiver: sound, transceiver: { mid: '8' } }); expect(shown.mock.calls[0][0].getTracks()).toEqual([video, audio]);
    expect(changed).toHaveBeenCalledOnce();
    expect([sound.jitterBufferTarget, picture.jitterBufferTarget]).toEqual([120,120]);
    await viewer.close(); expect(video.stop).toHaveBeenCalledOnce(); expect(audio.stop).toHaveBeenCalledOnce();
    expect([sound.jitterBufferTarget, picture.jitterBufferTarget]).toEqual([null,null]);
  });
  it('cleans a late allocation after stop without answering or advertising readiness', async () => {
    const { create, api } = setup(); let resolve!: (v: Awaited<ReturnType<CloudflareScreenApi['subscribe']>>) => void;
    api.subscribe = () => new Promise(r => { resolve = r; }); const viewer = create(); const starting = viewer.subscribe(publication); await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    const stopping = viewer.close(); resolve({ sessionId: 'late', shareId: 'share', sessionDescription: { type: 'offer' as const, sdp: 'offer' }, tracks: [{ kind: 'video' as const, mid: '7', trackName: 'screen' }] }); await Promise.all([starting, stopping]);
    expect(api.close).toHaveBeenCalledWith('late'); expect(api.answer).not.toHaveBeenCalled();
  });
});
