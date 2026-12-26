import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  P2P_ICE_DISCONNECT_TIMEOUT_MS,
  P2P_ICE_NEGOTIATION_MAX_MS,
  P2P_ICE_NEGOTIATION_TIMEOUT_MS,
  P2P_RTP_STALL_TIMEOUT_MS
} from '@meeting/contracts';

import {
  P2pViewerController,
  type P2pViewerControllerDependencies,
  type P2pViewerSignaling,
  type ViewerP2pState
} from './p2p-viewer-controller.js';
import { advertiseRemoteControl, advertiseRemoteCursor, hasRemoteControl, hasRemoteCursor, REMOTE_CONTROL_CHANNEL, REMOTE_CONTROL_CHANNEL_OPTIONS } from './remote-control-protocol.js';
import { NATIVE_DELIVERY_FALLBACK } from './motion-delivery.js';
import { CONTROL_LABEL, MEDIA_LABEL, fragmentFrame } from './software-media/protocol.js';

const iceServers: RTCIceServer[] = [{ urls: ['stun:stun.example.test:3478'] }];

let pcCounter = 0;

class FakeTrack {
  kind: 'video' | 'audio';
  muted = true;
  onunmute: (() => void) | null = null;

  constructor(kind: 'video' | 'audio') {
    this.kind = kind;
  }

  unmute(): void {
    this.muted = false;
    this.onunmute?.();
  }
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];
  readonly id = pcCounter++;
  readonly config: RTCConfiguration;
  readonly remoteDescriptions: RTCSessionDescriptionInit[] = [];
  readonly localDescriptions: RTCSessionDescriptionInit[] = [];
  readonly addedIceCandidates: Array<RTCIceCandidateInit | undefined> = [];
  closed = false;
  failRemoteDescription = false;
  /** Test hook: a pending promise that parks the matching in-flight operation. */
  setRemoteDescriptionGate?: Promise<void>;
  iceConnectionState: RTCIceConnectionState = 'new';
  ontrack: ((event: RTCTrackEvent) => void) | null = null;
  ondatachannel: ((event: RTCDataChannelEvent) => void) | null = null;
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  statsCandidateType: RTCIceCandidateType = 'srflx';
  statsBytes = 1_200;
  statsFrames = 3;
  statsPacketsReceived = 80;
  statsPacketsLost = 0;
  statsNack = 0;
  statsAddress?: string;
  statsRttMs?: number;
  statsFreezeCount = 0;
  autoProgress = true;
  /** When true, getStats omits the transport/pair/candidate entries (path 'unknown'). */
  statsOmitPair = false;
  readonly setRemoteDescription = vi.fn(async (description: RTCSessionDescriptionInit) => {
    if (this.failRemoteDescription) throw new Error('bad sdp');
    if (this.setRemoteDescriptionGate) await this.setRemoteDescriptionGate;
    this.remoteDescriptions.push(description);
  });
  readonly createAnswer = vi.fn(async () => ({ type: 'answer', sdp: `answer-${this.id}` }));
  readonly setLocalDescription = vi.fn(async (description: RTCSessionDescriptionInit) => {
    this.localDescriptions.push(description);
  });
  readonly addIceCandidate = vi.fn(async (candidate?: RTCIceCandidateInit | RTCIceCandidate) => {
    this.addedIceCandidates.push(candidate === undefined ? undefined : (candidate as RTCIceCandidateInit));
  });
  readonly setConfiguration = vi.fn();
  readonly createDataChannel = vi.fn((label: string) => Object.assign(new EventTarget(), { label, close: vi.fn() }));
  readonly getStats = vi.fn(async () => {
    const report = this.statsOmitPair
      ? new Map<string, RTCStats>([
        ['video', {
          id: 'video', type: 'inbound-rtp', timestamp: 1, kind: 'video',
          bytesReceived: this.statsBytes, framesDecoded: this.statsFrames,
          packetsReceived: this.statsPacketsReceived, packetsLost: this.statsPacketsLost,
          freezeCount: this.statsFreezeCount
        } as RTCStats]
      ]) as unknown as RTCStatsReport
      : statsReport(this.statsCandidateType, this.statsBytes, this.statsFrames, {
        packetsReceived: this.statsPacketsReceived,
        packetsLost: this.statsPacketsLost,
        nackCount: this.statsNack,
        freezeCount: this.statsFreezeCount
      }, this.statsAddress, this.statsRttMs);
    if (this.autoProgress) {
      this.statsBytes += 1_000;
      this.statsFrames += 1;
    }
    return report;
  });

  constructor(config: RTCConfiguration) {
    this.config = config;
    FakeRTCPeerConnection.instances.push(this);
  }

  get remoteDescription(): RTCSessionDescription | null {
    return (this.remoteDescriptions[this.remoteDescriptions.length - 1] ?? null) as RTCSessionDescription | null;
  }

  close(): void {
    this.closed = true;
    this.iceConnectionState = 'closed';
    this.oniceconnectionstatechange?.();
  }

  setIceConnectionState(state: RTCIceConnectionState): void {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }

  fireTrack(kind: 'video' | 'audio', stream: MediaStream, track = new FakeTrack(kind)): FakeTrack {
    this.ontrack?.({ track, streams: [stream] } as unknown as RTCTrackEvent);
    return track;
  }
}

function statsReport(
  candidateType: RTCIceCandidateType,
  bytesReceived: number,
  framesDecoded: number,
  counters: { packetsReceived: number; packetsLost: number; freezeCount: number; nackCount?: number }, address?: string, rttMs?: number
): RTCStatsReport {
  return new Map<string, RTCStats>([
    ['transport', { id: 'transport', type: 'transport', timestamp: 1, selectedCandidatePairId: 'pair' } as RTCStats],
    ['pair', {
      id: 'pair', type: 'candidate-pair', timestamp: 1, state: 'succeeded',
      localCandidateId: 'local', remoteCandidateId: 'remote', currentRoundTripTime: rttMs === undefined ? undefined : rttMs / 1_000
    } as RTCStats],
    ['local', { id: 'local', type: 'local-candidate', timestamp: 1, candidateType, address, protocol: 'udp' } as RTCStats],
    ['remote', { id: 'remote', type: 'remote-candidate', timestamp: 1, candidateType: 'host', address, protocol: 'udp' } as RTCStats],
    ['video', {
      id: 'video', type: 'inbound-rtp', timestamp: Date.now(), ssrc: 100, kind: 'video', bytesReceived, framesDecoded,
      ...counters
    } as RTCStats]
  ]) as unknown as RTCStatsReport;
}

function makeStream(): MediaStream {
  return {} as unknown as MediaStream;
}

function makeCandidate(raw: string, sdpMid = '0', sdpMLineIndex = 0): RTCPeerConnectionIceEvent {
  return {
    candidate: {
      toJSON: () => ({ candidate: raw, sdpMid, sdpMLineIndex, usernameFragment: 'ufrag' })
    }
  } as unknown as RTCPeerConnectionIceEvent;
}

function makeHarness(options: {
  onPcCreated?: (pc: FakeRTCPeerConnection) => void;
  onFallbackRequested?: (complete: () => void) => void;
  iceTransportPolicy?: RTCIceTransportPolicy;
  turnProvider?: 'coturn';
  now?: () => number;
  preferEfficientAv1?: boolean;
  preserveScreenAudioSync?: boolean;
  preferHevcDataChannel?: boolean;
  attachRemoteControl?: P2pViewerControllerDependencies['attachRemoteControl'];
  isRemoteControlEngaged?: P2pViewerControllerDependencies['isRemoteControlEngaged'];
  isRemoteControlActive?: P2pViewerControllerDependencies['isRemoteControlActive'];
  getPlaybackElement?: () => HTMLVideoElement | null;
} = {}) {
  const healthChecks = new Set<() => Promise<void>>();
  const signaling: P2pViewerSignaling = {
    sendAnswer: vi.fn(), sendIce: vi.fn(), sendMediaReady: vi.fn(), sendRetry: vi.fn(), sendBye: vi.fn()
  };
  const onFallback = vi.fn();
  const controller = new P2pViewerController(signaling, iceServers, {
    attachRemoteControl: options.attachRemoteControl,
    isRemoteControlEngaged: options.isRemoteControlEngaged,
    isRemoteControlActive: options.isRemoteControlActive,
    getPlaybackElement: options.getPlaybackElement,
    preferEfficientAv1: options.preferEfficientAv1,
    preserveScreenAudioSync: options.preserveScreenAudioSync,
    preferHevcDataChannel: options.preferHevcDataChannel,
    createPeerConnection: (servers, policy) => {
      const pc = new FakeRTCPeerConnection({ iceServers: servers, iceTransportPolicy: policy });
      options.onPcCreated?.(pc);
      return pc as unknown as RTCPeerConnection;
    },
    iceTransportPolicy: options.iceTransportPolicy,
    turnProvider: options.turnProvider,
    onFallback,
    onFallbackRequested: options.onFallbackRequested,
    healthSampleIntervalMs: 1_000,
    now: options.now,
    scheduleHealthChecks: (check) => {
      healthChecks.add(check);
      return () => { healthChecks.delete(check); };
    }
  });
  return {
    controller,
    signaling,
    onFallback,
    async runHealthCheck() {
      const healthCheck = [...healthChecks].at(-1);
      if (!healthCheck) throw new Error('health check was not scheduled');
      await healthCheck();
    },
    async runAllHealthChecks() {
      for (const check of [...healthChecks]) await check();
    }
  };
}

beforeEach(() => {
  FakeRTCPeerConnection.instances = [];
  pcCounter = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('p2p viewer controller', () => {
  it.each(['playing', 'recently-recovered', 'hidden-during-review', 'hidden', 'paused', 'other-stage-stream', 'active-remote-control'] as const)(
    'uses displayed video-element counters for the native TURN-to-RTP request (%s)', async mode => {
      let now = 0, blocked = false, total = 0, dropped = 0;
      const stage = document.createElement('video'), canvas = document.createElement('canvas');
      const track = { kind: 'video', muted: false, requestFrame() {}, stop() {} };
      const stream = { getVideoTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
      const otherStream = makeStream();
      const quality = vi.fn(() => ({ totalVideoFrames: total, droppedVideoFrames: dropped }));
      Object.defineProperties(stage, {
        srcObject: { get: () => blocked && mode === 'other-stage-stream' ? otherStream : stream },
        paused: { get: () => blocked && mode === 'paused' },
        readyState: { value: 4 },
        getVideoPlaybackQuality: { value: quality }
      });
      Object.assign(canvas, { captureStream: () => stream, getContext: () => ({ drawImage() {} }) });
      const makeElement = document.createElement.bind(document);
      const elements = vi.spyOn(document, 'createElement').mockImplementation((name, options) =>
        name === 'canvas' ? canvas : makeElement(name, options));
      const visibility = vi.spyOn(document, 'hidden', 'get').mockImplementation(() => blocked && (mode === 'hidden' || mode === 'hidden-during-review'));
      let output!: VideoDecoderInit['output'];
      vi.stubGlobal('VideoDecoder', class {
        static async isConfigSupported() { return { supported: true }; }
        state = 'configured';
        constructor(init: VideoDecoderInit) { output = init.output; }
        configure() {} close() { this.state = 'closed'; }
      });
      const { controller, signaling, runHealthCheck } = makeHarness({
        now: () => now, iceTransportPolicy: 'relay', getPlaybackElement: () => stage,
        isRemoteControlEngaged: () => blocked && mode === 'active-remote-control'
      });
      try {
        await controller.acceptOffer('sharer-1', 'offer', 'generation-1');
        const pc = FakeRTCPeerConnection.instances[0];
        pc.statsCandidateType = 'relay';
        const control = { label: CONTROL_LABEL, protocol: 'av1_nvenc', readyState: 'open', close() {}, send: vi.fn(), onmessage: vi.fn() };
        pc.ondatachannel!({ channel: control } as unknown as RTCDataChannelEvent);
        control.onmessage({ data: JSON.stringify({ type: 'config', generation: 2, codec: 'av01.0.09M.08', width: 1920, height: 1080, audio: false }) });
        await vi.advanceTimersByTimeAsync(0);
        const decoded = () => output({ displayWidth: 1920, displayHeight: 1080, close() {} } as VideoFrame);
        decoded();
        await runHealthCheck();
        expect(controller.getState()).toBe('turn');
        expect(controller.getStream()).toBe(stream);
        await runHealthCheck(); // Baseline after the stage's first decoded frame.
        const recovery = () => control.send.mock.calls.map(([s]) => JSON.parse(s))
          .filter(m => m.type === 'error' && m.message === NATIVE_DELIVERY_FALLBACK);
        const sample = async () => {
          now += 1000; total += 60; dropped += 25;
          control.onmessage({ data: JSON.stringify({ type: 'stats', generation: 2, encodedFrames: total, rawFrames: total, encodedBytes: total * 1000,
            queueDrops: 0, expiredDrops: 0, encodeMs: 0, filter: 1, width: 1920, height: 1080 }) });
          for (let i = 0; i < 60; i++) decoded();
          await runHealthCheck();
        };
        await sample(); await sample();
        expect(recovery()).toHaveLength(0);
        blocked = mode === 'hidden' || mode === 'paused' || mode === 'other-stage-stream' || mode === 'active-remote-control';
        await sample(); expect(recovery()).toHaveLength(0);
        await sample();
        if (blocked) {
          await sample(); await sample();
          expect(recovery()).toHaveLength(0);
          blocked = false;
          await sample(); // Resume samples from a fresh baseline.
          for (let i = 0; i < 3; i++) { await sample(); expect(recovery()).toHaveLength(0); }
          await sample();
        }
        expect(recovery()).toHaveLength(0);
        // Both decoders produce 27 frames. Only the element's final 450ms distinguishes recovered delivery.
        now += 450; total += 27;
        if (mode !== 'recently-recovered') dropped += 11;
        if (mode === 'hidden-during-review') blocked = true;
        for (let i = 0; i < 27; i++) decoded();
        await vi.advanceTimersByTimeAsync(450);
        expect(quality).toHaveBeenCalled();
        expect(recovery()).toHaveLength(mode === 'recently-recovered' || mode === 'hidden-during-review' ? 0 : 1);
        expect(signaling.sendRetry).not.toHaveBeenCalled();
        expect(pc.closed).toBe(false);
      } finally {
        controller.close(); visibility.mockRestore(); elements.mockRestore(); vi.unstubAllGlobals();
      }
    }
  );
  it('opens the negotiated input channel only for an opted-in offer', async () => {
    const unsubscribe = vi.fn();
    const attachRemoteControl = vi.fn(() => unsubscribe);
    const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    const { controller, signaling } = makeHarness({ attachRemoteControl,
      onPcCreated: pc => pc.createAnswer.mockResolvedValue({ type: 'answer', sdp }) });
    await controller.acceptOffer('sharer-1', sdp);
    expect(FakeRTCPeerConnection.instances[0].createDataChannel).not.toHaveBeenCalled();
    expect(signaling.sendAnswer).toHaveBeenLastCalledWith('sharer-1', sdp);
    await controller.acceptOffer('sharer-1', advertiseRemoteControl(sdp));
    const pc = FakeRTCPeerConnection.instances[1];
    expect(pc.createDataChannel).toHaveBeenCalledWith(REMOTE_CONTROL_CHANNEL, REMOTE_CONTROL_CHANNEL_OPTIONS);
    expect(attachRemoteControl).toHaveBeenCalledWith(pc.createDataChannel.mock.results[0].value, pc, expect.any(Function));
    const lastAnswer = vi.mocked(signaling.sendAnswer).mock.lastCall?.[1];
    expect(lastAnswer && hasRemoteControl(lastAnswer)).toBe(true);
    controller.close();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('answers the offered cursor capability only when remote control can observe presented video frames', async () => {
    const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    const attachRemoteControl = vi.fn(() => vi.fn());
    const { controller, signaling } = makeHarness({ attachRemoteControl,
      onPcCreated: pc => pc.createAnswer.mockResolvedValue({ type: 'answer', sdp }) });
    const cursorOffer = advertiseRemoteCursor(advertiseRemoteControl(sdp));
    vi.stubGlobal('HTMLVideoElement', class {});
    try {
      await controller.acceptOffer('sharer-1', cursorOffer);
      expect(hasRemoteCursor(vi.mocked(signaling.sendAnswer).mock.lastCall![1])).toBe(false);
      vi.stubGlobal('HTMLVideoElement', class { requestVideoFrameCallback() {} });
      await controller.acceptOffer('sharer-1', cursorOffer);
      expect(hasRemoteCursor(vi.mocked(signaling.sendAnswer).mock.lastCall![1])).toBe(true);
      expect(attachRemoteControl).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.any(Function), { supportsLocalCursor: true });
    } finally {
      controller.close();
      vi.unstubAllGlobals();
    }
  });


  it('retries peer transport on failure without starting an automatic SFU handover', async () => {
    const onFallbackRequested = vi.fn();
    const { controller, signaling, onFallback } = makeHarness({ onFallbackRequested });
    await controller.acceptOffer('sharer-1', 'offer');
    FakeRTCPeerConnection.instances[0].setIceConnectionState('failed');
    expect(signaling.sendRetry).toHaveBeenCalledWith('sharer-1');
    expect(signaling.sendBye).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
    expect(onFallbackRequested).not.toHaveBeenCalled();
    expect(controller.getState()).not.toBe('livekit');
    expect(await controller.getQualitySource()).toMatchObject({
      ice: { state: 'failed', lastRetryReason: 'ice-failed', lastRetryAgoMs: 0 }
    });
    await controller.acceptOffer('sharer-1', 'new-offer');
    expect(await controller.getQualitySource()).toMatchObject({
      ice: { state: 'new', attemptReason: 'remote-offer', lastRetryReason: 'ice-failed' }
    });
  });
  it('records ICE-server reachability only for gathering error 701', async () => {
    const { controller } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer');
    const pc = FakeRTCPeerConnection.instances[0] as unknown as RTCPeerConnection;

    pc.onicecandidateerror?.({ errorCode: 401 } as RTCPeerConnectionIceErrorEvent);
    expect((await controller.getQualitySource())?.ice).toMatchObject({ localCandidateErrors: 1 });
    expect((await controller.getQualitySource())?.ice?.iceServerUnreachableErrors).toBeUndefined();

    pc.onicecandidateerror?.({ errorCode: 701 } as RTCPeerConnectionIceErrorEvent);
    expect((await controller.getQualitySource())?.ice).toMatchObject({
      localCandidateErrors: 2, iceServerUnreachableErrors: 1
    });
  });

  it('attributes the RTP sender encoder only to the current offer generation', async () => {
    const { controller } = makeHarness();
    const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    const marked = (encoder: string) => sdp.replace('v=0\r\n', `v=0\r\na=x-babagan-rtp-video-encoder:${encoder}\r\n`);
    await controller.acceptOffer('sharer-1', marked('nvenc'), 'native-generation');
    expect((await controller.getQualitySource())?.rtpVideoEncoder).toBe('nvenc');
    await controller.acceptOffer('sharer-1', marked('browser'), 'fallback-generation');
    expect((await controller.getQualitySource())?.rtpVideoEncoder).toBe('browser');
    await controller.acceptOffer('sharer-1', sdp, 'old-generation');
    expect((await controller.getQualitySource())?.rtpVideoEncoder).toBeUndefined();
    controller.close();
  });

  const sharedScreenOffer = 'v=0\r\na=x-babagan-rtp-video-encoder:nvenc\r\n'
    + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=ssrc:100 msid:babagan-screen screen-video\r\n'
    + 'm=audio 0 UDP/TLS/RTP/SAVPF 111\r\na=bundle-only\r\na=msid:babagan-screen screen-audio\r\n'
    + 'a=ssrc:200 msid:babagan-screen screen-audio\r\nm=application 0 UDP/DTLS/SCTP webrtc-datachannel\r\n';

  it('reduces both delays only during an active grant and restores both on release', async () => {
    let active = false;
    const {controller, runHealthCheck} = makeHarness({
      preserveScreenAudioSync: true, attachRemoteControl: () => vi.fn(),
      isRemoteControlEngaged: () => true, isRemoteControlActive: () => active
    });
    const offer = advertiseRemoteControl(sharedScreenOffer);
    await controller.acceptOffer('sharer-1', offer, 'meeting');
    const pc = FakeRTCPeerConnection.instances[0];
    const stream = makeStream();
    const video = {track:new FakeTrack('video'), jitterBufferTarget:null};
    const audio = {track:new FakeTrack('audio'), jitterBufferTarget:null};
    for (const receiver of [video,audio]) {
      pc.ontrack?.({track:receiver.track,receiver,streams:[stream]} as unknown as RTCTrackEvent);
      receiver.track.unmute();
    }
    await runHealthCheck();
    expect([video.jitterBufferTarget,audio.jitterBufferTarget]).toEqual([100,100]);
    active=true;
    await runHealthCheck();
    expect([video.jitterBufferTarget,audio.jitterBufferTarget]).toEqual([45,45]);
    active=false;
    await runHealthCheck();
    expect([video.jitterBufferTarget,audio.jitterBufferTarget]).toEqual([100,100]);
    expect(pc.remoteDescription?.sdp).toBe(offer);
    controller.close();
    expect([video.jitterBufferTarget,audio.jitterBufferTarget]).toEqual([null,null]);
  });

  it('matches native AV1 video to the shared Opus timeline on capable Android receivers', async () => {
    class Receiver {
      get jitterBufferTarget(): number | null { return null; }
      set jitterBufferTarget(_value: number | null) {}
      getSynchronizationSources() { return []; }
    }
    vi.stubGlobal('RTCRtpReceiver', Receiver);
    vi.stubGlobal('MediaStream', class {
      tracks: FakeTrack[] = [];
      addTrack(track: FakeTrack) { this.tracks.push(track); }
      getTracks() { return this.tracks; }
    });
    let active = false;
    const { controller } = makeHarness({ preserveScreenAudioSync: true, attachRemoteControl: () => vi.fn(),
      isRemoteControlActive: () => active });
    const offer = advertiseRemoteControl(sharedScreenOffer
      .replace('a=ssrc:100', 'a=rtpmap:96 AV1/90000\r\na=ssrc:100')
      .replace('a=bundle-only', 'a=bundle-only\r\na=rtpmap:111 OPUS/48000/2'));
    await controller.acceptOffer('sharer-1', offer, 'meeting');
    const pc = FakeRTCPeerConnection.instances[0];
    const video = { track: new FakeTrack('video'), jitterBufferTarget: null };
    const audio = { track: new FakeTrack('audio'), jitterBufferTarget: null };
    for (const receiver of [audio, video]) {
      pc.ontrack?.({ track: receiver.track, receiver, streams: [makeStream()] } as unknown as RTCTrackEvent);
    }
    expect(video.jitterBufferTarget).toBeGreaterThan(0);
    expect(controller.getStream()?.getTracks()).toEqual([audio.track, video.track]);
    expect((await controller.getQualitySource())?.matchedVideoTargetMs).toBe(video.jitterBufferTarget);
    expect(audio.jitterBufferTarget).toBe(100);
    expect(video.jitterBufferTarget).toBe(audio.jitterBufferTarget);
    expect(pc.remoteDescription?.sdp).toContain('a=msid:babagan-screen-audio screen-audio');
    expect(pc.remoteDescription?.sdp).toContain('a=ssrc:100 msid:babagan-screen screen-video');
    active = true;
    controller.controlPlayoutChanged();
    expect([video.jitterBufferTarget, audio.jitterBufferTarget]).toEqual([0, 60]);
    active = false;
    controller.controlPlayoutChanged();
    expect([video.jitterBufferTarget, audio.jitterBufferTarget]).toEqual([100, 100]);
    controller.close();
    expect(video.jitterBufferTarget).toBeNull();
    expect(audio.jitterBufferTarget).toBeNull();
  });

  it.each(['video', 'audio'] as const)('keeps Android meeting A/V synchronized with idle control and %s first', async first => {
    const { controller, signaling } = makeHarness({
      preserveScreenAudioSync: true, preferEfficientAv1: true,
      attachRemoteControl: () => vi.fn(), isRemoteControlEngaged: () => false,
      onPcCreated: pc => pc.createAnswer.mockResolvedValue({ type: 'answer',
        sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' })
    });
    const offer = advertiseRemoteControl(sharedScreenOffer);
    await controller.acceptOffer('sharer-1', offer, 'meeting');
    const pc = FakeRTCPeerConnection.instances[0];
    expect(pc.remoteDescription?.sdp).toBe(offer);
    expect(pc.createDataChannel).toHaveBeenCalledWith(REMOTE_CONTROL_CHANNEL, REMOTE_CONTROL_CHANNEL_OPTIONS);
    expect(hasRemoteControl(vi.mocked(signaling.sendAnswer).mock.calls[0][1])).toBe(true);
    const stream = makeStream();
    pc.fireTrack(first, stream).unmute();
    pc.fireTrack(first === 'video' ? 'audio' : 'video', stream).unmute();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getStream()).toBe(stream);
    expect(controller.getState()).toBe('p2p');
    controller.close();
  });

  it.each(['video', 'audio'] as const)('keeps one sync group for native remote playback with the %s track arriving first', async (first) => {
    vi.stubGlobal('MediaStream', class {
      tracks: FakeTrack[] = [];
      addTrack(track: FakeTrack) { this.tracks.push(track); }
      getTracks() { return this.tracks; }
    });
    const detach = vi.fn();
    const { controller, signaling } = makeHarness({ attachRemoteControl: () => detach });
    const offer = advertiseRemoteControl(sharedScreenOffer);
    await controller.acceptOffer('sharer-1', offer, 'native-remote');
    const pc = FakeRTCPeerConnection.instances[0];
    expect(pc.remoteDescriptions[0].sdp).toBe(offer);
    expect(pc.createDataChannel).toHaveBeenCalledWith(REMOTE_CONTROL_CHANNEL, REMOTE_CONTROL_CHANNEL_OPTIONS);

    const second = first === 'video' ? 'audio' : 'video';
    const track1 = pc.fireTrack(first, makeStream());
    const displayed = controller.getStream();
    const track2 = pc.fireTrack(second, makeStream());
    (first === 'video' ? track1 : track2).unmute();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getStream()).toBe(displayed);
    expect(displayed?.getTracks()).toEqual([track1, track2]);
    expect(controller.getState()).toBe('p2p');
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();
    controller.close();
  });

  it.each([
    ['native viewing', sharedScreenOffer, 'all'],
    ['browser RTP', advertiseRemoteControl(sharedScreenOffer.replace('encoder:nvenc', 'encoder:browser')), 'all'],
    ['relay-only viewing', advertiseRemoteControl(sharedScreenOffer), 'relay']
  ] as const)('preserves the offered audio timing for %s', async (_mode, offer, iceTransportPolicy) => {
    const { controller } = makeHarness({ attachRemoteControl: () => vi.fn(), iceTransportPolicy });
    await controller.acceptOffer('sharer-1', offer, 'view');
    expect(FakeRTCPeerConnection.instances[0].remoteDescriptions[0].sdp).toBe(offer);
    controller.close();
  });

  it('leaves a healthy native RTP TURN stream running while ICE checks for direct paths', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    const sdp = 'v=0\r\na=x-babagan-rtp-video-encoder:nvenc\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    await controller.acceptOffer('sharer-1', sdp, 'native-generation');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.fireTrack('video', makeStream()).unmute();
    for (let elapsed = 0; elapsed <= P2P_ICE_NEGOTIATION_MAX_MS; elapsed += 1_000) {
      await runHealthCheck();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(controller.getState()).toBe('turn');
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    controller.close();
  });

  it('answers an unsupported native RTP codec without starting a competing recovery', async () => {
    const rejected = 'v=0\r\nm=video 0 UDP/TLS/RTP/SAVPF 0\r\na=recvonly\r\n';
    const { controller, signaling } = makeHarness({
      onPcCreated: pc => pc.createAnswer.mockResolvedValueOnce({ type: 'answer', sdp: rejected })
    });
    await controller.acceptOffer('sharer-1',
      'v=0\r\na=x-babagan-rtp-video-encoder:nvenc\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n', 'hevc-generation');
    expect(signaling.sendAnswer).toHaveBeenCalledExactlyOnceWith('sharer-1', rejected, 'hevc-generation');
    expect(FakeRTCPeerConnection.instances[0].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS);
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    controller.close();
  });

  it.each([true, false])('requests HEVC over a data channel after rejecting RTP if WebCodecs supports it (%s)', async supported => {
    const rejected = 'v=0\r\nm=video 0 UDP/TLS/RTP/SAVPF 0\r\n';
    const capability = 'a=x-babagan-hevc-datachannel:1\r\n';
    const { controller, signaling } = makeHarness({
      preferHevcDataChannel: true,
      onPcCreated: pc => pc.createAnswer.mockResolvedValueOnce({ type: 'answer', sdp: rejected })
    });
    const decoder = vi.fn().mockResolvedValue({ supported });
    vi.stubGlobal('VideoDecoder', { isConfigSupported: decoder });
    await controller.acceptOffer('sharer-1', 'v=0\r\na=x-babagan-rtp-video-encoder:nvenc\r\na=x-babagan-native-rtp-retry:1\r\n'
      + capability + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H265/90000\r\na=fmtp:96 profile-id=1;level-id=123\r\n', 'generation-1');
    expect(signaling.sendAnswer).toHaveBeenCalledExactlyOnceWith('sharer-1',
      supported ? 'v=0\r\n' + capability + 'm=video 0 UDP/TLS/RTP/SAVPF 0\r\n' : rejected, 'generation-1');
    expect(decoder).toHaveBeenCalledWith(expect.objectContaining({ codec: 'hev1.1.6.L123.B0' }));
    controller.close();
  });

  const av1Video = 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 AV1/90000\r\na=fmtp:96 profile=0;level-idx=9;tier=0\r\n';
  const av1Answer = 'v=0\r\n' + av1Video + 'a=recvonly\r\n';
  const nativeAv1Offer = 'v=0\r\na=x-babagan-rtp-video-encoder:nvenc\r\na=x-babagan-native-rtp-retry:1\r\n'
    + av1Video + 'a=sendonly\r\n';

  it.each([
    ['power-efficient', { supported: true, smooth: true, powerEfficient: true }, false],
    ['software', { supported: true, smooth: true, powerEfficient: false }, true],
    ['too slow', { supported: true, smooth: false, powerEfficient: true }, true],
    ['unknown', undefined, true],
    ['timeout', undefined, true]
  ] as const)('answers a native AV1 offer using the Android WebRTC decoder result (%s)', async (mode, decoder, rejectVideo) => {
    const decodingInfo = vi.fn(async () => mode === 'timeout' ? await new Promise(() => {}) : decoder);
    if (mode !== 'unknown') vi.stubGlobal('navigator', { mediaCapabilities: { decodingInfo } });
    const h264 = { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' };
    const rtx = { mimeType: 'video/rtx', clockRate: 90000 };
    vi.stubGlobal('RTCRtpReceiver', { getCapabilities: () => ({ codecs: [
      { mimeType: 'video/AV1', clockRate: 90000 }, h264, rtx
    ] }) });
    const declined = 'v=0\r\nm=video 0 UDP/TLS/RTP/SAVPF 0\r\na=recvonly\r\n';
    const { controller, signaling } = makeHarness({
      preferEfficientAv1: true,
      onPcCreated: pc => {
        pc.createAnswer.mockResolvedValue({ type: 'answer', sdp: av1Answer });
        Object.assign(pc, { getTransceivers: () => [{
          receiver: { track: { kind: 'video' } },
          setCodecPreferences: (codecs: RTCRtpCodec[]) => {
            if (codecs.includes(h264) && !codecs.some(c => c.mimeType === 'video/AV1')) {
              pc.createAnswer.mockResolvedValue({ type: 'answer', sdp: declined });
            }
          }
        }] });
      }
    });
    const accept = controller.acceptOffer('sharer-1', nativeAv1Offer, 'native-av1-generation');
    if (mode === 'timeout') await vi.advanceTimersByTimeAsync(1_000);
    await accept;
    if (mode !== 'unknown') expect(decodingInfo).toHaveBeenCalledWith({ type: 'webrtc', video: {
      contentType: 'video/AV1;profile=0;level-idx=9;tier=0', width: 1920, height: 1080, framerate: 60, bitrate: 8_000_000
    } });
    expect(signaling.sendAnswer).toHaveBeenCalledExactlyOnceWith(
      'sharer-1', rejectVideo ? declined : av1Answer, 'native-av1-generation');
    expect(FakeRTCPeerConnection.instances[0].closed).toBe(rejectVideo);
    controller.close();
  });

  it('keeps AV1 available to a legacy sender that offers no alternative', async () => {
    const decodingInfo = vi.fn().mockResolvedValue({ supported: true, smooth: true, powerEfficient: false });
    vi.stubGlobal('navigator', { mediaCapabilities: { decodingInfo } });
    const { controller, signaling } = makeHarness({
      preferEfficientAv1: true,
      onPcCreated: pc => pc.createAnswer.mockResolvedValue({ type: 'answer', sdp: av1Answer })
    });
    await controller.acceptOffer('sharer-1', nativeAv1Offer.replace('a=x-babagan-native-rtp-retry:1\r\n', ''), 'legacy-av1');
    expect(signaling.sendAnswer).toHaveBeenCalledExactlyOnceWith('sharer-1', av1Answer, 'legacy-av1');
    expect(decodingInfo).not.toHaveBeenCalled();
    controller.close();
  });

  it('keeps a common H.264 codec during browser fallback when Android reports software AV1', async () => {
    const av1 = { mimeType: 'video/AV1', clockRate: 90000 };
    const h264 = { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' };
    const rtx = { mimeType: 'video/rtx', clockRate: 90000 };
    vi.stubGlobal('RTCRtpReceiver', { getCapabilities: () => ({ codecs: [av1, h264, rtx] }) });
    vi.stubGlobal('navigator', { mediaCapabilities: { decodingInfo: async () => ({
      supported: true, smooth: false, powerEfficient: false
    }) } });
    const both = av1Video.replace('SAVPF 96', 'SAVPF 96 102') + 'a=rtpmap:102 H264/90000\r\n';
    const h264Answer = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\na=recvonly\r\n';
    const { controller, signaling } = makeHarness({
      preferEfficientAv1: true,
      onPcCreated: pc => {
        pc.createAnswer.mockResolvedValue({ type: 'answer', sdp: 'v=0\r\n' + both + 'a=recvonly\r\n' });
        Object.assign(pc, { getTransceivers: () => [{
          receiver: { track: { kind: 'video' } },
          setCodecPreferences: (codecs: RTCRtpCodec[]) => {
            if (codecs.includes(h264) && !codecs.includes(av1)) {
              pc.createAnswer.mockResolvedValue({ type: 'answer', sdp: h264Answer });
            }
          }
        }] });
      }
    });
    await controller.acceptOffer('sharer-1', 'v=0\r\na=x-babagan-rtp-video-encoder:browser\r\n' + both + 'a=sendonly\r\n', 'browser');
    expect(signaling.sendAnswer).toHaveBeenCalledExactlyOnceWith('sharer-1', h264Answer, 'browser');
    expect(FakeRTCPeerConnection.instances[0].closed).toBe(false);
    controller.close();
  });

  const routeOffer = (route: string) => 'v=0\r\na=x-babagan-rtp-video-encoder:nvenc\r\n'
    + 'a=x-babagan-ice-route:' + route + '\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
  const v4 = 'candidate:1 1 udp 1 192.0.2.8 5000 typ srflx';
  const v6 = 'candidate:2 1 udp 1 2001:db8::8 5000 typ host';
  const relay = 'candidate:3 1 udp 1 198.51.100.5 5000 typ relay';
  const handoverOffer = (route: string, base?: string) => routeOffer(route).replace('m=video',
    'a=x-babagan-handover:1\r\n' + (base ? `a=x-babagan-handover-from:${base}\r\n` : '') + 'm=video');

  const qualityOffer = (route: string, base?: string, attemptId?: string) => handoverOffer(route, base)
    .replace('m=video', 'a=x-babagan-handover-attempts:1\r\na=x-babagan-handover-quality:1\r\n'
      + (attemptId ? `a=x-babagan-handover-attempt:${attemptId}\r\n` : '') + 'm=video');

  it.each([0, 29, 45])('compares repaired high-NACK IPv4 video against IPv6 with %i NACKs/s', async other => {
    const {controller, signaling, runHealthCheck} = makeHarness();
    const handovers = vi.fn<NonNullable<P2pViewerSignaling['sendHandover']>>().mockReturnValue(true);
    signaling.supportsHandover = signaling.supportsQualityHandover = () => true;
    signaling.sendHandover = handovers;
    signaling.registerPunch = vi.fn();
    await controller.acceptOffer('host', qualityOffer('auto'), 'base');
    const current = FakeRTCPeerConnection.instances[0];
    current.statsAddress = '192.0.2.9';
    const live = makeStream();
    current.fireTrack('video', live).unmute();
    await runHealthCheck();
    const advance = (pc: FakeRTCPeerConnection, nacks: number) => {
      pc.statsPacketsReceived += 380;
      pc.statsNack += nacks;
      pc.statsFrames += 58;
      pc.statsBytes += 400_000;
    };
    for (let i=0; i<15; i++) {
      advance(current, i<10 ? 0 : 32);
      await vi.advanceTimersByTimeAsync(1000);
      await runHealthCheck();
      if (i<12) expect(controller.isImprovingRoute()).toBe(false);
    }
    const prepare = handovers.mock.calls[0]?.[1];
    expect(prepare).toMatchObject({action:'prepare',route:'ipv6-direct',qualityProbe:true});
    if (prepare?.action !== 'prepare') throw new Error('Expected a comparison');
    await controller.acceptOffer('host', qualityOffer('ipv6-direct','base',prepare.attemptId)
      .replace('m=video','a=x-babagan-ipv6-punch:1\r\nm=video'), 'probe');
    expect(vi.mocked(signaling.registerPunch).mock.calls.some(x=>x[1]==='probe' && !x[5])).toBe(true);
    const next = FakeRTCPeerConnection.instances[1], fresh = makeStream();
    next.statsAddress = '2400::15';
    next.fireTrack('video',fresh).unmute();
    await runHealthCheck();
    for (let i=0; i<5; i++) {
      advance(current,32); advance(next,other);
      await vi.advanceTimersByTimeAsync(1000);
      await runHealthCheck();
      if (i<2) expect(controller.getStream()).toBe(live);
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(controller.getStream()).toBe(other === 0 ? fresh : live);
    expect(current.closed).toBe(other===0);
    expect(next.closed).toBe(other!==0);
    controller.close();
  });

  it('never promotes a frozen background frame when the original also stalls', async () => {
    const {controller, signaling, runHealthCheck} = makeHarness();
    const handovers = vi.fn<NonNullable<P2pViewerSignaling['sendHandover']>>().mockReturnValue(true);
    signaling.supportsHandover = signaling.supportsQualityHandover = () => true;
    signaling.sendHandover = handovers;
    await controller.acceptOffer('host', qualityOffer('auto'), 'base');
    const playing = FakeRTCPeerConnection.instances[0];
    playing.statsAddress = '192.0.2.8';
    const live = makeStream();
    playing.fireTrack('video',live).unmute();
    await runHealthCheck();
    for (let i=0; i<12; i++) {
      playing.statsPacketsReceived += 90;
      playing.statsPacketsLost += 10;
      await vi.advanceTimersByTimeAsync(1000);
      await runHealthCheck();
    }
    const request = handovers.mock.calls.at(-1)?.[1];
    if (request?.action !== 'prepare') throw new Error('Missing probe');
    playing.autoProgress = false;
    playing.statsFrames--;
    await controller.acceptOffer('host',qualityOffer('ipv6-direct','base',request.attemptId),'candidate');
    const alternate = FakeRTCPeerConnection.instances[1];
    alternate.statsAddress = '2400::7';
    alternate.autoProgress = false;
    alternate.fireTrack('video',makeStream()).unmute();
    await runHealthCheck();
    await vi.advanceTimersByTimeAsync(P2P_RTP_STALL_TIMEOUT_MS + 100);
    await runHealthCheck();
    expect(controller.getStream()).toBe(live);
    expect(playing.closed).toBe(false);
    controller.close();
  });

  it('never bypasses comparison or cooldown through legacy IPv6 loss recovery', async () => {
    const {controller,signaling,runHealthCheck} = makeHarness();
    const handovers = vi.fn<NonNullable<P2pViewerSignaling['sendHandover']>>().mockReturnValue(true);
    signaling.supportsHandover = signaling.supportsQualityHandover = () => true;
    signaling.sendHandover = handovers;
    await controller.acceptOffer('host', qualityOffer('auto'), 'base');
    const current = FakeRTCPeerConnection.instances[0], stream = makeStream();
    current.statsAddress = '2400::5';
    await controller.handleIce('host', 'candidate:1 1 udp 1 2400:0:0::5 5000 typ host', 'base');
    await controller.handleIce('host', 'candidate:2 1 udp 1 2400::5 5001 typ host', 'base');
    await controller.handleIce('host', 'candidate:3 1 udp 1 2400::9 5002 typ relay', 'base');
    await controller.handleIce('host', 'candidate:4 1 tcp 1 2400::10 5003 typ host tcptype passive', 'base');
    current.fireTrack('video', stream).unmute();
    await runHealthCheck();
    for (let i=0; i<55; i++) {
      current.statsPacketsReceived+=80;
      current.statsPacketsLost+=20;
      await vi.advanceTimersByTimeAsync(1000);
      await runHealthCheck();
    }
    const requests=handovers.mock.calls.map(call=>call[1]).filter(req=>req.action==='prepare');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({route:'ipv4-direct',qualityProbe:true});
    expect(controller.getStream()).toBe(stream);
    expect(controller.isImprovingRoute()).toBe(false);
    controller.close();
  });

  it.each(['remote', 'local'] as const)('compares another %s IPv6 address when IPv4 cannot connect', async side => {
    const old = 'candidate:1 1 udp 1 2400:0:0::5 5000 typ host';
    const other = 'candidate:2 1 udp 1 2400::9 5001 typ host';
    const candidates = 'a=' + old + '\r\na=' + other + '\r\n';
    const { controller, signaling, runAllHealthChecks } = makeHarness({
      onPcCreated: pc => {
        if (side === 'local') pc.createAnswer.mockResolvedValue({
          type: 'answer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' + candidates
        });
      }
    });
    const handovers = vi.fn<NonNullable<P2pViewerSignaling['sendHandover']>>().mockReturnValue(true);
    signaling.supportsHandover = signaling.supportsQualityHandover = () => true;
    signaling.sendHandover = handovers;
    await controller.acceptOffer('host', qualityOffer('auto'), 'base');
    if (side === 'remote') {
      await controller.handleIce('host', old, 'base');
      await controller.handleIce('host', other, 'base');
    }
    const current = FakeRTCPeerConnection.instances[0], stream = makeStream();
    current.statsAddress = '2400::5';
    current.fireTrack('video', stream).unmute();
    await runAllHealthChecks();
    const advance = async (alternate?: FakeRTCPeerConnection) => {
      current.statsPacketsReceived += 80;
      current.statsPacketsLost += 20;
      current.statsFrames += 30;
      current.statsBytes += 300_000;
      if (alternate) {
        alternate.statsPacketsReceived += 100;
        alternate.statsFrames += 30;
        alternate.statsBytes += 300_000;
      }
      await vi.advanceTimersByTimeAsync(1_000);
      await runAllHealthChecks();
    };
    for (let i = 0; i < 12; i++) await advance();
    expect(handovers).toHaveBeenLastCalledWith('host', expect.objectContaining({ route: 'ipv4-direct', qualityProbe: true }));
    for (let i = 0; i < P2P_ICE_NEGOTIATION_TIMEOUT_MS / 1_000; i++) await advance();
    const prepare = handovers.mock.calls.at(-1)?.[1];
    expect(prepare).toMatchObject({ action: 'prepare', route: 'ipv6-direct', qualityProbe: true });
    if (prepare?.action !== 'prepare') throw new Error('Missing IPv6 comparison');
    await controller.acceptOffer('host', qualityOffer('ipv6-direct', 'base', prepare.attemptId) + candidates, 'new-v6');
    const alternate = FakeRTCPeerConnection.instances[1], nextStream = makeStream();
    const offer = alternate.remoteDescription?.sdp;
    const answer = vi.mocked(signaling.sendAnswer).mock.calls.at(-1)?.[1];
    const filtered = side === 'remote' ? offer : answer;
    expect(filtered).toContain(other);
    expect(filtered).not.toContain(old);
    if (side === 'local') {
      expect(offer).toContain(old);
      alternate.onicecandidate?.(makeCandidate(old));
      alternate.onicecandidate?.(makeCandidate(other));
      expect(signaling.sendIce).toHaveBeenCalledExactlyOnceWith('host', expect.stringContaining(other), 'new-v6');
    } else {
      for (const candidate of [old, other, null]) await controller.handleIce('host', candidate, 'new-v6');
      expect(alternate.addedIceCandidates.map(c => c?.candidate)).toEqual([other, undefined]);
    }
    alternate.statsAddress = '2400::9';
    alternate.fireTrack('video', nextStream).unmute();
    await runAllHealthChecks();
    for (let i = 0; i < 3; i++) {
      expect(controller.getStream()).toBe(stream);
      await advance(alternate);
    }
    expect(controller.getStream()).toBe(nextStream);
    expect(current.closed).toBe(true);
    expect(handovers).toHaveBeenLastCalledWith('host', { action: 'select', generation: 'new-v6' });
    controller.close();
  });

  it.each([true, false])('honors the IPv4 NAT cooldown across an IPv6 probe and rechecks degradation (recovered %s)', async recovered => {
    const { controller, signaling, runAllHealthChecks } = makeHarness();
    const handovers = vi.fn<NonNullable<P2pViewerSignaling['sendHandover']>>().mockReturnValue(true);
    signaling.supportsHandover = signaling.supportsQualityHandover = signaling.supportsNativeProbeRounds = () => true;
    signaling.sendHandover = handovers;
    const start = Date.now();
    signaling.punchRoundWindow = (_peer, generation) => generation === 'v4'
      ? { until: start + 32_000, retryAt: start + 152_000 } : undefined;
    await controller.acceptOffer('host', qualityOffer('auto').replace('m=video', 'a=x-babagan-punch-rounds:1\r\nm=video'), 'base');
    await controller.handleIce('host', v6, 'base');
    const current = FakeRTCPeerConnection.instances[0], stream = makeStream();
    current.statsAddress = '2400::5';
    current.fireTrack('video', stream).unmute();
    await runAllHealthChecks();
    const advanceUntil = async (seconds: number) => {
      while (Date.now() < start + seconds * 1_000) {
        current.statsPacketsReceived += 80;
        if (!recovered || Date.now() < start + 60_000) current.statsPacketsLost += 20;
        await vi.advanceTimersByTimeAsync(1_000);
        await runAllHealthChecks();
      }
    };
    const requests = () => handovers.mock.calls.map(call => call[1]).filter(message => message.action === 'prepare');
    await advanceUntil(12);
    expect(requests()[0].route).toBe('ipv4-direct');
    await controller.acceptOffer('host', qualityOffer('ipv4-direct', 'base', requests()[0].attemptId), 'v4');
    await advanceUntil(32);
    expect(requests()[1].route).toBe('ipv6-direct');
    await advanceUntil(151);
    expect(requests()).toHaveLength(2);
    await advanceUntil(152);
    if (recovered) expect(requests()).toHaveLength(2);
    else expect(requests()[2]).toMatchObject({ route: 'ipv4-direct', nativeOnly: true, qualityProbe: true });
    expect(controller.getStream()).toBe(stream);
    controller.close();
  });

  it.each([0, 2])('keeps one direct stream after %s intervals of transient loss', async lossSamples => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    signaling.supportsHandover = () => true;
    signaling.supportsQualityHandover = () => true;
    signaling.sendHandover = vi.fn(() => true);
    await controller.acceptOffer('host', qualityOffer('auto'), 'active');
    const playing = FakeRTCPeerConnection.instances[0];
    playing.statsCandidateType = 'host';
    playing.statsAddress = '192.168.1.8';
    const stream = makeStream();
    playing.fireTrack('video', stream).unmute();
    await runHealthCheck();
    for (let i = 0; i < 15; ++i) {
      const lost = i >= 13 && i < 13 + lossSamples ? 10 : 0;
      playing.statsPacketsReceived += 100 - lost;
      playing.statsPacketsLost += lost;
      await vi.advanceTimersByTimeAsync(1_000);
      await runHealthCheck();
    }
    expect(controller.getState()).toBe('p2p');
    expect(controller.getStream()).toBe(stream);
    expect(signaling.sendHandover).not.toHaveBeenCalled();
    controller.close();
  });

  it('only probes a 130 ms meeting connection for latency after control actually starts', async () => {
    let active = false;
    const {controller, signaling, runHealthCheck} = makeHarness({
      isRemoteControlActive: () => active, isRemoteControlEngaged: () => true
    });
    signaling.supportsHandover = signaling.supportsQualityHandover = () => true;
    signaling.sendHandover = vi.fn(() => true);
    await controller.acceptOffer('host', advertiseRemoteControl(qualityOffer('auto')), 'active');
    const playing = FakeRTCPeerConnection.instances[0];
    playing.statsAddress = '2400::1';
    playing.statsRttMs = 130;
    playing.fireTrack('video', makeStream()).unmute();
    const sample = async () => {
      playing.statsPacketsReceived += 100;
      await vi.advanceTimersByTimeAsync(1000);
      await runHealthCheck();
    };
    for (let i = 0; i < 15; ++i) await sample();
    expect(signaling.sendHandover).not.toHaveBeenCalled();
    active = true;
    for (let i = 0; i < 3; ++i) await sample();
    expect(signaling.sendHandover).not.toHaveBeenCalled();
    await sample();
    expect(signaling.sendHandover).toHaveBeenCalledWith('host', expect.objectContaining({route: 'ipv4-direct', qualityProbe: true}));
    controller.close();
  });

  it.each([[5, 50, true], [12, 50, false], [5, 85, false]] as const)(
    'compares control media at %i percent loss and %i ms RTT', async (loss, rtt, shouldSwitch) => {
    const detach = vi.fn(), attach = vi.fn(() => detach);
    const {controller, signaling, runHealthCheck} = makeHarness({
      attachRemoteControl: attach, isRemoteControlActive: pc => Object.is(pc, FakeRTCPeerConnection.instances[0])
    });
    const handovers = vi.fn<NonNullable<P2pViewerSignaling['sendHandover']>>().mockReturnValue(true);
    signaling.supportsHandover = () => true;
    signaling.supportsQualityHandover = () => true;
    signaling.sendHandover = handovers;
    await controller.acceptOffer('host', advertiseRemoteControl(qualityOffer('auto')), 'active');
    const playing = FakeRTCPeerConnection.instances[0];
    playing.statsAddress = '192.0.2.8';
    playing.statsRttMs = 50;
    const oldStream = makeStream();
    playing.fireTrack('video', oldStream).unmute();
    await runHealthCheck();
    for (let i = 0; i < 12; ++i) {
      playing.statsPacketsReceived += 90;
      playing.statsPacketsLost += 10;
      playing.statsFrames += 8;
      await vi.advanceTimersByTimeAsync(1_000);
      await runHealthCheck();
    }
    const request = handovers.mock.calls.at(-1)?.[1];
    expect(request).toMatchObject({action: 'prepare', route: 'ipv6-direct', qualityProbe: true, generation: 'active'});
    if (request?.action !== 'prepare') throw new Error('No quality handover');
    await controller.acceptOffer('host', advertiseRemoteControl(qualityOffer('ipv6-direct', 'active', request.attemptId)), 'alternate');
    const pending = FakeRTCPeerConnection.instances[1];
    pending.statsAddress = '2001:db8::8';
    pending.statsRttMs = rtt;
    const newStream = makeStream();
    const receiver = {track: new FakeTrack('video'), jitterBufferTarget: null};
    pending.ontrack?.({track: receiver.track, receiver, streams: [newStream]} as unknown as RTCTrackEvent);
    receiver.track.unmute();
    await runHealthCheck();
    expect(receiver.jitterBufferTarget).toBe(45);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(controller.getStream()).toBe(oldStream);
    expect(playing.closed).toBe(false);
    expect(detach).not.toHaveBeenCalled();
    for (let i = 0; i < 7; ++i) {
      playing.statsPacketsReceived += 90;
      playing.statsPacketsLost += 10;
      playing.statsFrames += 8;
      pending.statsPacketsReceived += 100 - loss;
      pending.statsPacketsLost += loss;
      pending.statsFrames += 8;
      await vi.advanceTimersByTimeAsync(1_000);
      await runHealthCheck();
    }
    if (shouldSwitch) {
      expect(controller.getStream()).toBe(newStream);
      expect(handovers).toHaveBeenLastCalledWith('host', {action: 'select', generation: 'alternate'});
      expect(playing.closed).toBe(true);
      expect(detach).toHaveBeenCalledTimes(1);
    } else {
      await vi.advanceTimersByTimeAsync(4_000);
      expect(controller.getStream()).toBe(oldStream);
      expect(handovers).toHaveBeenLastCalledWith('host', {action: 'select', generation: 'active'});
      expect(pending.closed).toBe(true);
      expect(detach).not.toHaveBeenCalled();
    }
    expect(controller.isImprovingRoute()).toBe(false);
    controller.close();
  });

  it.each([true, false])('gives arriving direct media a bounded time to decode before TURN (decodes %s)', async decodes => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    signaling.supportsHandover = () => true;
    signaling.sendHandover = vi.fn(() => true);
    await controller.acceptOffer('host', handoverOffer('auto'), 'auto');
    const direct = FakeRTCPeerConnection.instances[0];
    direct.statsCandidateType = 'host';
    direct.statsAddress = '192.168.1.8';
    direct.statsFrames = 0;
    direct.autoProgress = false;
    direct.setIceConnectionState('connected');
    const displayed = makeStream();
    direct.fireTrack('video', displayed).unmute();
    await vi.advanceTimersByTimeAsync(4_000);
    direct.statsBytes += 1_000;
    await runHealthCheck();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(signaling.sendHandover).not.toHaveBeenCalled();

    if (decodes) {
      direct.statsFrames = 1;
      await vi.advanceTimersByTimeAsync(1_000);
      await runHealthCheck();
      await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
      expect(controller.getState()).toBe('p2p');
      expect(controller.getStream()).toBe(displayed);
      expect(signaling.sendHandover).not.toHaveBeenCalled();
    } else {
      await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS - 5_000);
      expect(signaling.sendHandover).toHaveBeenCalledExactlyOnceWith('host', {
        action: 'prepare', generation: 'auto', route: 'turn'
      });
      expect(signaling.sendRetry).not.toHaveBeenCalled();
    }
    controller.close();
  });

  it('keeps the initial relay stream up while the original Auto peer finds a direct path', async () => {
    const attachRemoteControl = vi.fn(() => vi.fn());
    const { controller, signaling, runHealthCheck } = makeHarness({ attachRemoteControl });
    signaling.supportsHandover = () => true;
    signaling.sendHandover = vi.fn(() => true);
    await controller.acceptOffer('host', advertiseRemoteControl(handoverOffer('auto')), 'auto');
    const original = FakeRTCPeerConnection.instances[0];
    original.createDataChannel.mock.results[0].value.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({ type: 'availability', available: true })
    }));
    expect(attachRemoteControl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(signaling.sendHandover).toHaveBeenCalledWith('host', {action: 'prepare', generation: 'auto', route: 'turn'});
    expect(controller.isImprovingRoute()).toBe(true);
    await controller.acceptOffer('host', advertiseRemoteControl(handoverOffer('turn', 'auto')), 'relay');
    const relayPeer = FakeRTCPeerConnection.instances[1];
    relayPeer.statsCandidateType = 'relay';
    const relayStream = makeStream();
    relayPeer.fireTrack('video', relayStream).unmute();
    await runHealthCheck();
    expect(controller.getState()).toBe('turn');
    expect(controller.getStream()).toBe(relayStream);
    expect(original.closed).toBe(false);
    expect(attachRemoteControl).toHaveBeenCalledTimes(1);
    expect(original.createDataChannel.mock.results[0].value.close).not.toHaveBeenCalled();
    expect(signaling.sendHandover).toHaveBeenCalledWith('host', {action: 'select', generation: 'relay', keepProbing: true});
    const directStream = makeStream();
    original.fireTrack('video', directStream).unmute();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getStream()).toBe(directStream);
    expect(controller.getState()).toBe('p2p');
    expect(relayPeer.closed).toBe(true);
    expect(attachRemoteControl).toHaveBeenLastCalledWith(expect.anything(), original, expect.any(Function), {
      initialAvailability: true
    });
    expect(controller.isImprovingRoute()).toBe(false);
    controller.close();
  });

  it('retires an exhausted initial Auto probe while preserving the staged TURN stream', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    signaling.supportsHandover = () => true;
    signaling.sendHandover = vi.fn(() => true);
    signaling.isPunchActive = vi.fn(() => true);
    await controller.acceptOffer('host', handoverOffer('auto'), 'auto');
    const original = FakeRTCPeerConnection.instances[0];
    await vi.advanceTimersByTimeAsync(5_000);
    await controller.acceptOffer('host', handoverOffer('turn', 'auto'), 'relay');
    const relayPeer = FakeRTCPeerConnection.instances[1];
    relayPeer.statsCandidateType = 'relay';
    const displayed = makeStream();
    relayPeer.fireTrack('video', displayed).unmute();
    await runHealthCheck();
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS);
    expect(original.closed).toBe(false);
    vi.mocked(signaling.isPunchActive).mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signaling.sendHandover).toHaveBeenLastCalledWith('host', {action: 'select', generation: 'relay'});
    expect(original.closed).toBe(true);
    expect(relayPeer.closed).toBe(false);
    expect(controller.getStream()).toBe(displayed);
    expect(controller.isImprovingRoute()).toBe(false);
    controller.close();
  });

  it('retries direct with fresh ICE while initial TURN playback continues after a failed first round', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    signaling.supportsHandover = () => true;
    signaling.sendHandover = vi.fn(() => true);
    signaling.isPunchActive = () => true;
    const until = Date.now() + 22_000;
    signaling.punchRoundWindow = (_peer, generation) =>
      generation === 'auto' ? { until, retryAt: until + 5_000 } : undefined;
    await controller.acceptOffer('host', handoverOffer('auto'), 'auto');
    await vi.advanceTimersByTimeAsync(5_000);
    await controller.acceptOffer('host', handoverOffer('turn', 'auto'), 'relay');
    const relayPeer = FakeRTCPeerConnection.instances[1];
    relayPeer.statsCandidateType = 'relay';
    const displayed = makeStream();
    relayPeer.fireTrack('video', displayed).unmute();
    await runHealthCheck();
    expect(controller.getStream()).toBe(displayed);

    await vi.advanceTimersByTimeAsync(until + 6_000 - Date.now());
    expect(signaling.sendHandover).toHaveBeenLastCalledWith('host', {
      action: 'prepare', route: 'ipv4-direct', generation: 'relay'
    });
    expect(controller.isImprovingRoute()).toBe(true);
    expect(FakeRTCPeerConnection.instances[0].closed).toBe(true);
    expect(relayPeer.closed).toBe(false);
    await controller.acceptOffer('host', handoverOffer('ipv4-direct', 'relay'), 'round-two');
    const directPeer = FakeRTCPeerConnection.instances[2];
    directPeer.statsAddress = '192.0.2.21';
    const directStream = makeStream();
    directPeer.fireTrack('video', directStream).unmute();
    await runHealthCheck();
    expect(controller.getStream()).toBe(directStream);
    expect(controller.getState()).toBe('p2p');
    expect(controller.isImprovingRoute()).toBe(false);
    expect(relayPeer.closed).toBe(true);
    controller.close();
  });

  async function playingRelay(policy: RTCIceTransportPolicy = 'all') {
    const harness = makeHarness({ iceTransportPolicy: policy });
    const { controller, signaling, runHealthCheck } = harness;
    const handovers = vi.fn<NonNullable<P2pViewerSignaling['sendHandover']>>().mockReturnValue(true);
    signaling.supportsHandover = () => true;
    signaling.sendHandover = handovers;
    await controller.acceptOffer('host', qualityOffer('auto'), 'base');
    const relay = FakeRTCPeerConnection.instances[0];
    relay.statsCandidateType = 'relay';
    const displayed = makeStream();
    relay.fireTrack('video', displayed).unmute();
    await runHealthCheck();
    expect(controller.getState()).toBe('turn');
    return { ...harness, handovers, relay, displayed };
  }

  it('keeps TURN playing across repeated manual direct retries until the new peer decodes direct video', async () => {
    const { controller, signaling, handovers, runHealthCheck, relay, displayed } = await playingRelay();
    controller.requestRetry();
    controller.requestRetry();
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    const requests = handovers.mock.calls.map(([, message]) => message).filter(m => m.action === 'prepare');
    expect(requests).toEqual([{ action: 'prepare', generation: 'base', route: 'ipv4-direct', attemptId: expect.any(String) }]);
    await controller.acceptOffer('host', qualityOffer('ipv4-direct', 'base', requests[0].attemptId), 'direct');
    const candidate = FakeRTCPeerConnection.instances[1];
    const next = makeStream();
    candidate.autoProgress = false;
    candidate.statsFrames = 0;
    candidate.fireTrack('video', next).unmute();
    await runHealthCheck();
    expect(controller.getStream()).toBe(displayed);
    expect(relay.closed).toBe(false);
    candidate.statsFrames++;
    await runHealthCheck();
    expect(controller.getStream()).toBe(next);
    expect(controller.getState()).toBe('p2p');
    expect(relay.closed).toBe(true);
    expect(handovers).toHaveBeenLastCalledWith('host', { action: 'select', generation: 'direct' });
    controller.close();
  });

  it('drops only the timed-out candidate and rejects its late offer on the next manual direct retry', async () => {
    const { controller, signaling, handovers, relay, displayed } = await playingRelay();
    controller.requestRetry();
    const first = handovers.mock.lastCall?.[1];
    if (first?.action !== 'prepare') throw new Error('Missing background direct offer request');
    const late = qualityOffer('ipv4-direct', 'base', first.attemptId);
    await controller.acceptOffer('host', late, 'pending');
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    expect(FakeRTCPeerConnection.instances[1].closed).toBe(true);
    expect(controller.isImprovingRoute()).toBe(false);
    expect(handovers).toHaveBeenLastCalledWith('host', { action: 'select', generation: 'base' });
    expect(relay.closed).toBe(false);
    expect(controller.getStream()).toBe(displayed);
    controller.requestRetry();
    expect(controller.isImprovingRoute()).toBe(true);
    await controller.acceptOffer('host', late, 'late');
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    signaling.sendRouteRetry = vi.fn(() => true);
    relay.setIceConnectionState('failed');
    expect(controller.isImprovingRoute()).toBe(false);
    expect(signaling.sendRetry).toHaveBeenCalledWith('host');
    await controller.acceptOffer('host', qualityOffer('auto'), 'recovered');
    expect(controller.getState()).toBe('negotiating');
    controller.close();
  });

  it('does not queue a destructive retry for playing TURN when signaling is offline', async () => {
    const { controller, signaling, relay } = await playingRelay();
    signaling.supportsHandover = () => false;
    controller.requestRetry();
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    expect(relay.closed).toBe(false);
    controller.close();
  });

  it('keeps TURN recovery available after exhausting direct probes on a naturally relayed Auto offer', async () => {
    const { controller, signaling, relay, runHealthCheck, handovers } = await playingRelay();
    const until = Date.now() + 1_000;
    signaling.punchRoundWindow = (_peer, generation) => generation === 'base' ? { until, retryAt: until } : undefined;
    signaling.sendRouteRetry = vi.fn(() => true);
    await runHealthCheck();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(controller.isImprovingRoute()).toBe(false);
    controller.requestRetry();
    expect(controller.isImprovingRoute()).toBe(true);
    expect(handovers).toHaveBeenLastCalledWith('host', expect.objectContaining({ action: 'prepare', route: 'ipv4-direct' }));
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    relay.setIceConnectionState('failed');
    expect(signaling.sendRouteRetry).toHaveBeenCalledWith('host', 'base', 'turn');
    await controller.acceptOffer('host', qualityOffer('turn'), 'new-relay');
    expect(controller.getState()).toBe('negotiating');
    controller.close();
  });

  it('also probes browser direct routes in the background on the automatic retry timer', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    signaling.supportsHandover = () => true;
    signaling.sendHandover = vi.fn(() => true);
    await controller.acceptOffer('host', handoverOffer('auto').replace('a=x-babagan-rtp-video-encoder:nvenc\r\n', ''), 'base');
    const relay = FakeRTCPeerConnection.instances[0];
    relay.statsCandidateType = 'relay';
    relay.fireTrack('video', makeStream()).unmute();
    await runHealthCheck();
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS);
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    expect(signaling.sendHandover).toHaveBeenLastCalledWith('host', {
      action: 'prepare', generation: 'base', route: 'ipv4-direct'
    });
    relay.setIceConnectionState('failed');
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('host');
    controller.close();
  });

  it('accepts a direct probe only from the current sharer for the displayed relay generation', async () => {
    const { controller, signaling, handovers } = await playingRelay();
    controller.handleDirectProbe('other', 'base');
    controller.handleDirectProbe('host', 'stale');
    expect(handovers).not.toHaveBeenCalled();
    controller.handleDirectProbe('host', 'base');
    expect(handovers).toHaveBeenLastCalledWith('host', expect.objectContaining({
      action: 'prepare', generation: 'base', route: 'ipv4-direct'
    }));
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    controller.close();
  });

  it('leaves a forced relay alone on a direct retry', async () => {
    const { controller, signaling, handovers } = await playingRelay('relay');
    controller.requestRetry();
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    expect(handovers).not.toHaveBeenCalled();
    controller.close();
  });

  it('cancels the background generation on both peers when the viewer explicitly selects relay', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    signaling.supportsHandover = () => true;
    signaling.sendHandover = vi.fn(() => true);
    await controller.acceptOffer('host', handoverOffer('auto'), 'auto');
    const original = FakeRTCPeerConnection.instances[0];
    await vi.advanceTimersByTimeAsync(5_000);
    await controller.acceptOffer('host', handoverOffer('turn', 'auto'), 'relay');
    const relayPeer = FakeRTCPeerConnection.instances[1];
    relayPeer.statsCandidateType = 'relay';
    const displayed = makeStream();
    relayPeer.fireTrack('video', displayed).unmute();
    await runHealthCheck();

    controller.setIceTransportPolicy('relay');
    expect(signaling.sendHandover).toHaveBeenLastCalledWith('host', { action: 'select', generation: 'relay' });
    expect(original.closed).toBe(true);
    expect(relayPeer.closed).toBe(false);
    expect(controller.getStream()).toBe(displayed);
    expect(controller.isImprovingRoute()).toBe(false);
    controller.close();
  });

  it('switches a live direct session to TURN only after relay playback and then pins the policy', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    const handovers = vi.fn<NonNullable<P2pViewerSignaling['sendHandover']>>().mockReturnValue(true);
    signaling.supportsHandover = () => true;
    signaling.sendHandover = handovers;
    await controller.acceptOffer('host', handoverOffer('auto'), 'direct');
    const direct = FakeRTCPeerConnection.instances[0];
    const directStream = makeStream();
    direct.fireTrack('video', directStream).unmute();
    await runHealthCheck();
    expect(controller.getState()).toBe('p2p');
    expect(controller.getTurnSwitchState()).toBe('available');

    controller.requestTurnSwitch();
    expect(controller.getTurnSwitchState()).toBe('switching');
    expect(handovers).toHaveBeenLastCalledWith('host', { action: 'prepare', generation: 'direct', route: 'turn' });
    await controller.acceptOffer('host', handoverOffer('turn', 'direct'), 'relay');
    const relay = FakeRTCPeerConnection.instances[1];
    expect(relay.config.iceTransportPolicy).toBe('relay');
    relay.statsCandidateType = 'relay';
    relay.autoProgress = false;
    relay.statsFrames = 0;
    const relayStream = makeStream();
    relay.fireTrack('video', relayStream).unmute();
    await runHealthCheck();
    expect(controller.getStream()).toBe(directStream);
    expect(direct.closed).toBe(false);

    relay.statsFrames = 1;
    await runHealthCheck();
    expect(controller.getStream()).toBe(relayStream);
    expect(controller.getState()).toBe('turn');
    expect(controller.getTurnSwitchState()).toBe('pinned');
    expect(direct.closed).toBe(true);
    expect(handovers).toHaveBeenLastCalledWith('host', { action: 'select', generation: 'relay' });
    await controller.acceptOffer('host', handoverOffer('auto'), 'after-tun');
    expect(FakeRTCPeerConnection.instances[2].config.iceTransportPolicy).toBe('relay');
    controller.close();
  });

  it('keeps the direct connection and lets the viewer retry if manual TURN cannot connect', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    signaling.supportsHandover = () => true;
    signaling.sendHandover = vi.fn(() => true);
    await controller.acceptOffer('host', handoverOffer('auto'), 'direct');
    const direct = FakeRTCPeerConnection.instances[0];
    const displayed = makeStream();
    direct.fireTrack('video', displayed).unmute();
    await runHealthCheck();

    controller.requestTurnSwitch();
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS);
    expect(controller.getState()).toBe('p2p');
    expect(controller.getStream()).toBe(displayed);
    expect(direct.closed).toBe(false);
    expect(controller.getTurnSwitchState()).toBe('failed');
    controller.requestTurnSwitch();
    expect(controller.getTurnSwitchState()).toBe('switching');
    controller.close();
  });

  it('clears the old TURN attempt before retrying after a signaling outage', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    let online = true, occupied = false, accepted = 0;
    signaling.supportsHandover = () => true;
    signaling.sendHandover = (_peer, message) => {
      if (!online) return false;
      if (message.action === 'select') occupied = false;
      else if (!occupied) { occupied = true; accepted++; }
      return true; // The signaling client only knows the message was sent.
    };
    await controller.acceptOffer('host', handoverOffer('auto'), 'direct');
    FakeRTCPeerConnection.instances[0].fireTrack('video', makeStream()).unmute();
    await runHealthCheck();
    controller.requestTurnSwitch();
    expect(accepted).toBe(1);
    online = false;
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS);
    expect(controller.getTurnSwitchState()).toBe('failed');
    expect(occupied).toBe(true);

    online = true;
    controller.requestTurnSwitch();
    expect(accepted).toBe(2);
    expect(controller.getState()).toBe('p2p');
    controller.close();
  });

  it('only promotes a nominated direct pair after new video decodes on it', async () => {
    const { controller, runHealthCheck } = makeHarness({ isRemoteControlEngaged: () => true });
    await controller.acceptOffer('host', handoverOffer('auto'), 'auto');
    const peer = FakeRTCPeerConnection.instances[0];
    peer.statsCandidateType = 'relay';
    peer.autoProgress = false;
    peer.fireTrack('video', makeStream()).unmute();
    await runHealthCheck();
    expect(controller.getState()).toBe('turn');

    peer.statsCandidateType = 'host';
    await runHealthCheck();
    expect(controller.getState()).toBe('turn');
    peer.statsBytes += 1_000;
    await runHealthCheck();
    expect(controller.getState()).toBe('turn');
    peer.statsFrames++;
    await runHealthCheck();
    expect(controller.getState()).toBe('p2p');
    expect(peer.closed).toBe(false);
    controller.close();
  });

  it('continues probing on a separate direct peer when the punch window arrives after TURN starts playing', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness({ isRemoteControlEngaged: () => true });
    signaling.supportsHandover = () => true;
    signaling.sendHandover = vi.fn(() => true);
    await controller.acceptOffer('host', handoverOffer('auto'), 'auto');
    const relay = FakeRTCPeerConnection.instances[0];
    relay.statsCandidateType = 'relay';
    const displayed = makeStream();
    relay.fireTrack('video', displayed).unmute();
    await runHealthCheck();
    expect(controller.getState()).toBe('turn');
    expect(controller.isImprovingRoute()).toBe(false);

    const until = Date.now() + 2_000;
    signaling.punchRoundWindow = () => ({ until, retryAt: until + 5_000 });
    await runHealthCheck();
    expect(controller.isImprovingRoute()).toBe(true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(signaling.sendHandover).toHaveBeenLastCalledWith('host', {
      action: 'prepare', generation: 'auto', route: 'ipv4-direct'
    });
    expect(controller.getStream()).toBe(displayed);
    expect(relay.closed).toBe(false);
    controller.close();
  });

  it('reports an active Auto probe behind naturally selected TURN only while it is running', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    signaling.supportsHandover = () => true;
    signaling.sendHandover = vi.fn(() => true);
    signaling.isPunchActive = vi.fn(() => true);
    const changes: Array<[ViewerP2pState, boolean]> = [];
    controller.subscribe(state => changes.push([state, controller.isImprovingRoute()]));
    await controller.acceptOffer('host', handoverOffer('auto'), 'auto');
    const original = FakeRTCPeerConnection.instances[0];
    original.statsCandidateType = 'relay';
    original.fireTrack('video', makeStream()).unmute();
    await runHealthCheck();
    expect(changes.at(-1)).toEqual(['turn', true]);
    const count = changes.length;
    await vi.advanceTimersByTimeAsync(5_000);
    await runHealthCheck();
    expect(changes).toHaveLength(count);
    expect(signaling.sendHandover).not.toHaveBeenCalled();
    vi.mocked(signaling.isPunchActive).mockReturnValue(false);
    await runHealthCheck();
    expect(changes).toHaveLength(count + 1);
    expect(changes.at(-1)).toEqual(['turn', false]);
    controller.close();
  });

  async function prepareBackgroundIpv4() {
    const detach = vi.fn();
    const attach = vi.fn(() => detach);
    const {controller, signaling, runHealthCheck} = makeHarness({attachRemoteControl: attach});
    signaling.supportsHandover = () => true;
    signaling.sendHandover = vi.fn(() => true);
    const withControl = (route: string, base?: string) => advertiseRemoteControl(handoverOffer(route, base));
    await controller.acceptOffer('host', withControl('auto'), 'six');
    const original = FakeRTCPeerConnection.instances[0];
    const live = makeStream();
    original.statsAddress = '2001:db8::8';
    original.fireTrack('video', live).unmute();
    await runHealthCheck();
    for (let i = 0; i < 8; i++) {
      original.statsPacketsReceived += 85;
      original.statsPacketsLost += 15;
      await vi.advanceTimersByTimeAsync(1_000);
      await runHealthCheck();
    }
    expect(signaling.sendHandover).toHaveBeenCalledExactlyOnceWith('host', {
      action: 'prepare', generation: 'six', route: 'ipv4-direct'
    });
    await controller.acceptOffer('host', withControl('ipv4-direct', 'six'), 'four');
    expect(controller.getStream()).toBe(live);
    expect(controller.getState()).toBe('p2p');
    expect(controller.isImprovingRoute()).toBe(true);
    expect(original.closed).toBe(false);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(detach).not.toHaveBeenCalled();
    return {controller, signaling, runHealthCheck, withControl, original, live, attach, detach};
  }

  it('keeps live IPv6 and control until the IPv4 candidate decodes video', async () => {
    const {controller, signaling, runHealthCheck, original, live, attach, detach} = await prepareBackgroundIpv4();
    const candidate = FakeRTCPeerConnection.instances[1];
    candidate.statsAddress = '192.0.2.8';
    candidate.autoProgress = false;
    candidate.statsFrames = 0;
    const next = makeStream();
    candidate.fireTrack('video', next).unmute();
    await runHealthCheck();
    expect(controller.getStream()).toBe(live);
    expect(original.closed).toBe(false);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(detach).not.toHaveBeenCalled();
    await controller.handleIce('host', v4, 'four');
    expect(candidate.addedIceCandidates[0]?.candidate).toBe(v4);
    expect(original.addedIceCandidates).toHaveLength(0);
    candidate.statsFrames = 1;
    await runHealthCheck();
    expect(signaling.sendMediaReady).toHaveBeenLastCalledWith('host', 'four');
    expect(signaling.sendHandover).toHaveBeenLastCalledWith('host', {action: 'select', generation: 'four'});
    expect(controller.getStream()).toBe(next);
    expect(controller.isImprovingRoute()).toBe(false);
    expect(original.closed).toBe(true);
    expect(detach).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenCalledTimes(2);
    controller.close();
  });

  it('waits for the bounded IPv4 worker round and stages TURN without replacing IPv6 until decode', async () => {
    const {controller, signaling, runHealthCheck, withControl, original, live, detach} = await prepareBackgroundIpv4();
    const until = Date.now() + P2P_ICE_NEGOTIATION_TIMEOUT_MS + 2_000;
    signaling.ipv4RecoveryUntil = vi.fn((_peer, generation) => generation === 'four' ? until : undefined);
    await vi.advanceTimersByTimeAsync(until - Date.now() - 1);
    expect(signaling.sendHandover).toHaveBeenCalledTimes(1);
    expect(original.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signaling.sendHandover).toHaveBeenLastCalledWith('host', {
      action: 'prepare', generation: 'six', route: 'turn'
    });
    await controller.acceptOffer('host', withControl('turn', 'six'), 'relay');
    const relay = FakeRTCPeerConnection.instances[2];
    relay.statsCandidateType = 'relay';
    const next = makeStream();
    const track = relay.fireTrack('video', next);
    await runHealthCheck();
    expect(controller.getStream()).toBe(live);
    expect(detach).not.toHaveBeenCalled();
    track.unmute();
    await runHealthCheck();
    expect(controller.getStream()).toBe(next);
    expect(controller.getState()).toBe('turn');
    expect(original.closed).toBe(true);
    expect(signaling.sendHandover).toHaveBeenLastCalledWith('host', {action: 'select', generation: 'relay'});
    controller.close();
  });

  it('plays degraded IPv6 until TURN decodes, then exhausts two fresh IPv4 attempts on stable TURN', async () => {
    const {controller, signaling, runHealthCheck, withControl, original, live} = await prepareBackgroundIpv4();
    const firstUntil = Date.now() + 20_000;
    const windows = new Map([['four', {until: firstUntil, retryAt: firstUntil + 5_000}]]);
    signaling.punchRoundWindow = (_peer, generation) => windows.get(generation);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(original.closed).toBe(false);
    expect(controller.getStream()).toBe(live);
    await controller.acceptOffer('host', withControl('turn', 'six'), 'relay');
    const relayPeer = FakeRTCPeerConnection.instances[2];
    relayPeer.statsCandidateType = 'relay';
    const displayed = makeStream();
    relayPeer.fireTrack('video', displayed).unmute();
    await runHealthCheck();
    expect(original.closed).toBe(true);
    expect(controller.getStream()).toBe(displayed);
    expect(controller.isImprovingRoute()).toBe(true);

    await vi.advanceTimersByTimeAsync(6_000);
    expect(signaling.sendHandover).toHaveBeenLastCalledWith('host', {action: 'prepare', route: 'ipv4-direct', generation: 'relay'});
    await controller.acceptOffer('host', withControl('ipv4-direct', 'relay'), 'round-two');
    const secondUntil = Date.now() + 20_000;
    windows.set('round-two', {until: secondUntil, retryAt: secondUntil + 5_000});
    await vi.advanceTimersByTimeAsync(26_000);
    expect(FakeRTCPeerConnection.instances[3].closed).toBe(true);
    expect(signaling.sendHandover).toHaveBeenLastCalledWith('host', {action: 'prepare', route: 'ipv4-direct', generation: 'relay'});
    await controller.acceptOffer('host', withControl('ipv4-direct', 'relay'), 'round-three');
    const thirdUntil = Date.now() + 20_000;
    windows.set('round-three', {until: thirdUntil, retryAt: thirdUntil + 5_000});
    await vi.advanceTimersByTimeAsync(22_000);
    expect(FakeRTCPeerConnection.instances[4].closed).toBe(true);
    expect(controller.getStream()).toBe(displayed);
    expect(controller.getState()).toBe('turn');
    expect(controller.isImprovingRoute()).toBe(false);
    expect(relayPeer.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(vi.mocked(signaling.sendHandover)?.mock.calls.filter(([, message]) =>
      message.action === 'prepare' && message.route === 'ipv4-direct')).toHaveLength(3);
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    controller.close();
  });

  it('repairs failed TURN immediately during the background direct cooldown', async () => {
    const {controller, signaling, runHealthCheck, withControl} = await prepareBackgroundIpv4();
    const until = Date.now() + 20_000;
    signaling.punchRoundWindow = (_peer, generation) =>
      generation === 'four' ? {until, retryAt: until + 120_000} : undefined;
    signaling.sendRouteRetry = vi.fn(() => true);
    await vi.advanceTimersByTimeAsync(20_000);
    await controller.acceptOffer('host', withControl('turn', 'six'), 'relay');
    const relayPeer = FakeRTCPeerConnection.instances[2];
    relayPeer.statsCandidateType = 'relay';
    const displayed = makeStream();
    relayPeer.fireTrack('video', displayed).unmute();
    await runHealthCheck();
    expect(controller.isImprovingRoute()).toBe(true);
    relayPeer.setIceConnectionState('failed');
    expect(signaling.sendRouteRetry).toHaveBeenCalledWith('host', 'relay', 'turn');
    expect(controller.getStream()).toBe(displayed);
    expect(controller.isImprovingRoute()).toBe(false);
    controller.close();
  });

  it.each(['native', 'browser'])('probes IPv4 after sustained selected IPv6 loss (%s) and pins a working direct pair', async engine => {
    const { controller, signaling, runHealthCheck } = makeHarness({ isRemoteControlEngaged: () => true });
    signaling.sendRouteRetry = vi.fn(() => true);
    const offer = (r: string) => engine === 'native' ? routeOffer(r) : routeOffer(r).replace('a=x-babagan-rtp-video-encoder:nvenc\r\n', '');
    await controller.acceptOffer('host', offer('auto'), 'six');
    const initial = FakeRTCPeerConnection.instances[0];
    initial.statsAddress = '2001:db8::8';
    initial.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(0);
    const sample = async (pc: FakeRTCPeerConnection, lost: number) => {
      pc.statsPacketsReceived += 85; pc.statsPacketsLost += lost;
      await vi.advanceTimersByTimeAsync(1000);
      await runHealthCheck();
    };
    for (let i = 0; i < 7; i++) await sample(initial, 15);
    await sample(initial, 0);
    for (let i = 0; i < 7; i++) await sample(initial, 15);
    expect(signaling.sendRouteRetry).not.toHaveBeenCalled();
    await sample(initial, 15);
    expect(signaling.sendRouteRetry).toHaveBeenCalledExactlyOnceWith('host', 'six', 'ipv4-direct');
    await sample(initial, 15);
    expect(signaling.sendRouteRetry).toHaveBeenCalledTimes(1);
    expect(initial.closed).toBe(false);
    controller.updateIceServers([{urls: ['stun:stun.test', 'turn:relay.test'], username: 'user', credential: 'secret'}]);
    await controller.acceptOffer('host', offer('ipv4-direct') + [v4,v6,relay].map(c => 'a=' + c + '\r\n').join(''), 'four');
    const direct = FakeRTCPeerConnection.instances[1];
    expect(direct.config.iceServers).toEqual([{ urls: ['stun:stun.test'] }]);
    expect(direct.remoteDescription?.sdp).toContain(v4);
    expect(direct.remoteDescription?.sdp).not.toContain(v6);
    expect(direct.remoteDescription?.sdp).not.toContain(relay);
    for (const c of [v6, relay, v4]) {
      await controller.handleIce('host', c, 'four');
      direct.onicecandidate?.(makeCandidate(c));
    }
    expect(direct.addedIceCandidates.map(c => c?.candidate)).toEqual([v4]);
    expect(vi.mocked(signaling.sendIce).mock.calls.map(call => JSON.parse(call[1]! as string).candidate)).toEqual([v4]);
    controller.updateIceServers([{urls: ['turn:other.test', 'stun:other.test']}]);
    expect(direct.setConfiguration).toHaveBeenLastCalledWith({iceServers:[{urls:['stun:other.test']}],iceTransportPolicy:'all'});
    direct.statsAddress = '192.0.2.8';
    direct.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 35; i++) await sample(direct, 25);
    expect(controller.getState()).toBe('p2p');
    expect(signaling.sendRouteRetry).toHaveBeenCalledTimes(1);
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    controller.setIceTransportPolicy('relay');
    await controller.acceptOffer('host', offer('auto'), 'manual');
    expect(FakeRTCPeerConnection.instances[2].config.iceTransportPolicy).toBe('relay');
    controller.close();
  });

  it.each(['ICE failure', 'timeout'])('tries TURN when the IPv4 probe cannot connect (%s)', async failure => {
    const {controller, signaling} = makeHarness();
    signaling.sendRouteRetry = vi.fn(() => true);
    await controller.acceptOffer('host', routeOffer('ipv4-direct'), 'four');
    const pc = FakeRTCPeerConnection.instances[0];
    if (failure === 'ICE failure') pc.setIceConnectionState('failed');
    else await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    expect(signaling.sendRouteRetry).toHaveBeenCalledExactlyOnceWith('host','four','turn');
    await controller.acceptOffer('host',routeOffer('turn'),'fallback');
    const turn = FakeRTCPeerConnection.instances[1];
    expect(turn.config.iceTransportPolicy).toBe('relay');
    turn.statsCandidateType = 'relay';
    turn.fireTrack('video',makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(controller.getState()).toBe('turn');
    expect(signaling.sendRouteRetry).toHaveBeenCalledTimes(1);
    expect((await controller.getQualitySource())?.ice).toMatchObject({requestedPolicy:'all',appliedPolicy:'relay',policyReason:'ipv6-loss'});
    controller.close();
  });

  it('moves to TURN if the IPv4 candidate pair connects without decoding any video', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    signaling.sendRouteRetry = vi.fn(() => true);
    await controller.acceptOffer('host', routeOffer('ipv4-direct'), 'four');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsAddress = '192.0.2.8';
    pc.setIceConnectionState('connected');
    await runHealthCheck();

    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    expect(signaling.sendRouteRetry).toHaveBeenCalledExactlyOnceWith('host', 'four', 'turn');
    controller.close();
  });

  it('keeps the IPv4 generation until a birthday candidate can deliver video after the old deadline', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    signaling.sendRouteRetry = vi.fn(() => true);
    await controller.acceptOffer('host', routeOffer('auto'), 'six');
    const original = FakeRTCPeerConnection.instances[0];
    original.statsAddress = '2001:db8::8';
    original.autoProgress = false;
    original.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(P2P_RTP_STALL_TIMEOUT_MS);
    await runHealthCheck();
    expect(signaling.sendRouteRetry).toHaveBeenCalledExactlyOnceWith('host', 'six', 'ipv4-direct');
    vi.mocked(signaling.sendRouteRetry).mockClear();

    await vi.advanceTimersByTimeAsync(2_000);
    const fullRound = Date.now() + 22_000;
    signaling.ipv4RecoveryUntil = vi.fn((_peer, generation) => generation === 'four' ? fullRound : undefined);
    await controller.acceptOffer('host', routeOffer('ipv4-direct'), 'four');
    const direct = FakeRTCPeerConnection.instances[1];

    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    expect(signaling.sendRouteRetry).not.toHaveBeenCalled();
    direct.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signaling.sendRouteRetry).not.toHaveBeenCalled();
    expect(direct.closed).toBe(false);

    direct.statsAddress = '192.0.2.8';
    direct.setIceConnectionState('connected');
    direct.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(controller.getState()).toBe('p2p');
    expect(signaling.sendRouteRetry).not.toHaveBeenCalled();
    controller.close();
  });

  it.each(['native terminates', 'first round expires'])('switches to TURN after IPv4 birthday recovery ends (%s)', async stop => {
    const { controller, signaling } = makeHarness();
    signaling.sendRouteRetry = vi.fn(() => true);
    let waiting = true;
    const until = Date.now() + 22_000;
    signaling.ipv4RecoveryUntil = vi.fn(() => waiting ? until : undefined);
    await controller.acceptOffer('host', routeOffer('ipv4-direct'), 'four');

    await vi.advanceTimersByTimeAsync(10_000);
    expect(signaling.sendRouteRetry).not.toHaveBeenCalled();
    if (stop === 'native terminates') waiting = false;
    await vi.advanceTimersByTimeAsync(stop === 'native terminates' ? 1000 : 12_000);
    expect(signaling.sendRouteRetry).toHaveBeenCalledExactlyOnceWith('host', 'four', 'turn');
    controller.close();
  });

  it('bounds an unanswered IPv4 request and retargets TURN when the late probe offer arrives', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    signaling.sendRouteRetry = vi.fn(() => true);
    await controller.acceptOffer('host', routeOffer('auto'), 'six');
    const original = FakeRTCPeerConnection.instances[0];
    original.statsAddress = '2001:db8::8';
    original.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(0);
    for (let sample = 0; sample < 8; sample++) {
      original.statsPacketsReceived += 75;
      original.statsPacketsLost += 25;
      await vi.advanceTimersByTimeAsync(1_000);
      await runHealthCheck();
    }
    expect(signaling.sendRouteRetry).toHaveBeenCalledExactlyOnceWith('host', 'six', 'ipv4-direct');

    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    expect(signaling.sendRouteRetry).toHaveBeenLastCalledWith('host', 'six', 'turn');
    await controller.acceptOffer('host', routeOffer('ipv4-direct'), 'four');
    expect(signaling.sendRouteRetry).toHaveBeenLastCalledWith('host', 'four', 'turn');
    expect(FakeRTCPeerConnection.instances).toEqual([original]);
    expect(original.closed).toBe(false);
    await controller.acceptOffer('host', routeOffer('turn'), 'relay');
    const relay = FakeRTCPeerConnection.instances[1];
    expect(relay.config.iceTransportPolicy).toBe('relay');
    relay.statsCandidateType = 'relay';
    relay.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(0);
    await controller.acceptOffer('host', routeOffer('ipv4-direct'), 'four');
    await controller.acceptOffer('host', routeOffer('auto'), 'six');
    expect(FakeRTCPeerConnection.instances).toEqual([original, relay]);
    expect(controller.getState()).toBe('turn');
    controller.close();
  });

  it('tries IPv4 after a selected IPv6 path stops delivering video', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    signaling.sendRouteRetry = vi.fn(() => true);
    await controller.acceptOffer('host', routeOffer('auto'), 'six');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsAddress = '2001:db8::8';
    pc.autoProgress = false;
    pc.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(P2P_RTP_STALL_TIMEOUT_MS);
    await runHealthCheck();

    expect(signaling.sendRouteRetry).toHaveBeenCalledExactlyOnceWith('host', 'six', 'ipv4-direct');
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    controller.close();
  });

  it('keeps the delivered TURN generation when an older offer arrives for the first time', async () => {
    const { controller, signaling } = makeHarness();
    signaling.sendRouteRetry = vi.fn(() => true);
    const bundle = 'share-0123456789abcdef0123456789abcdef-';
    await controller.acceptOffer('host', routeOffer('ipv4-direct'), bundle + '1');
    FakeRTCPeerConnection.instances[0].setIceConnectionState('failed');
    await controller.acceptOffer('host', routeOffer('turn'), bundle + '3');
    const relay = FakeRTCPeerConnection.instances[1];
    relay.statsCandidateType = 'relay';
    relay.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(0);

    await controller.acceptOffer('host', routeOffer('turn'), bundle + '2');
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    expect(relay.closed).toBe(false);
    expect(controller.getState()).toBe('turn');
    controller.close();
  });

  it('keeps native RTP while the decoder is progressing through recoverable packet loss', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    const sdp = 'v=0\r\na=x-babagan-rtp-video-encoder:nvenc\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    await controller.acceptOffer('sharer-1', sdp, 'native-generation');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.fireTrack('video', makeStream()).unmute();
    for (let i = 0; i < 9; i++) {
      pc.statsPacketsReceived += 80;
      pc.statsPacketsLost += 20;
      await vi.advanceTimersByTimeAsync(1_000);
      await runHealthCheck();
    }
    expect(controller.getState()).toBe('p2p');
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    controller.close();
  });

  it('scopes native RTP recovery to the offer generation while continuing to accept its ICE', async () => {
    const { controller, signaling } = makeHarness();
    signaling.sendIceRestart = vi.fn(() => true);
    const sdp = 'v=0\r\na=x-babagan-rtp-video-encoder:nvenc\r\na=x-babagan-native-rtp-retry:1\r\n'
      + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    await controller.acceptOffer('sharer-1', sdp, 'native-generation');
    const pc = FakeRTCPeerConnection.instances[0];
    await controller.handleIce('sharer-1', 'candidate:1 1 udp 1 192.0.2.1 5555 typ host', 'native-generation');
    expect(pc.addIceCandidate).toHaveBeenCalledOnce();
    expect(signaling.sendIceRestart).not.toHaveBeenCalled();

    pc.setIceConnectionState('failed');
    expect(signaling.sendIceRestart).toHaveBeenCalledExactlyOnceWith('sharer-1', 'native-generation');
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    controller.close();
  });

  it('retries unanswered peer recovery once per negotiation window and stops on close', async () => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer');
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    expect(controller.getState()).toBe('negotiating');
    expect(signaling.sendRetry).toHaveBeenCalledTimes(1);
    expect(signaling.sendRetry).toHaveBeenLastCalledWith('sharer-1');
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS - 1);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * P2P_ICE_NEGOTIATION_MAX_MS);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(4);
    expect(signaling.sendBye).not.toHaveBeenCalled();
    controller.close();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(4);
  });

  it('cancels peer recovery for explicit SFU and resumes when auto is selected again', async () => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer');
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    expect(signaling.sendRetry).toHaveBeenCalledOnce();
    controller.requestSfu();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(signaling.sendRetry).toHaveBeenCalledOnce();
    controller.setIceTransportPolicy('all');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(2);
  });

  it('does not interrupt a fresh negotiation with an old peer recovery retry', async () => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer');
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    expect(signaling.sendRetry).toHaveBeenCalledOnce();
    await controller.acceptOffer('sharer-1', 'new-offer');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signaling.sendRetry).toHaveBeenCalledOnce();
  });

  it('preserves recovery pacing across failed offers and cancels it after direct recovery', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer');
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS + 2_000);
    await controller.acceptOffer('sharer-1', 'failed-retry');
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS + 2_000);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(18_000);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(2);
    await controller.acceptOffer('sharer-1', 'recovered');
    const pc = FakeRTCPeerConnection.instances.at(-1)!;
    const track = new FakeTrack('video');
    track.muted = false;
    pc.ontrack?.({ track, streams: [makeStream()] } as unknown as RTCTrackEvent);
    await runHealthCheck();
    expect(controller.getState()).toBe('p2p');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(2);
    controller.close();
  });

  it('cancels auto recovery when the user switches to forced TURN', async () => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer');
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    expect(signaling.sendRetry).toHaveBeenCalledOnce();
    controller.setIceTransportPolicy('relay');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(signaling.sendRetry).toHaveBeenCalledOnce();
  });

  it('restores prompt recovery after direct video has been stable for thirty seconds', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer');
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS + 2_000);
    await controller.acceptOffer('sharer-1', 'recovered');
    const pc = FakeRTCPeerConnection.instances.at(-1)!;
    const track = new FakeTrack('video');
    track.muted = false;
    pc.ontrack?.({ track, streams: [makeStream()] } as unknown as RTCTrackEvent);
    await runHealthCheck();
    for (let second = 0; second < 30; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await runHealthCheck();
    }
    pc.iceConnectionState = 'failed';
    pc.oniceconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(2);
    controller.close();
  });

  it('continues direct probes when a failed TURN connection heals without a fresh offer', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    const track = new FakeTrack('video');
    track.muted = false;
    pc.ontrack?.({ track, streams: [makeStream()] } as unknown as RTCTrackEvent);
    await runHealthCheck();
    pc.iceConnectionState = 'failed';
    pc.oniceconnectionstatechange?.();
    expect(signaling.sendRetry).toHaveBeenCalledTimes(1);
    pc.iceConnectionState = 'connected';
    pc.oniceconnectionstatechange?.();
    await runHealthCheck();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.mocked(signaling.sendRetry).mock.calls.length).toBeGreaterThan(1);
    controller.close();
  });

  it.each(['all', 'relay'] as const)('only probes a healthy TURN path in auto mode (%s)', async (policy) => {
    const { controller, signaling, runHealthCheck } = makeHarness({ iceTransportPolicy: policy });
    await controller.acceptOffer('sharer-1', 'offer');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    const track = new FakeTrack('video');
    track.muted = false;
    pc.ontrack?.({ track, streams: [makeStream()] } as unknown as RTCTrackEvent);
    await runHealthCheck();
    expect(controller.getState()).toBe('turn');
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(policy === 'all' ? 1 : 0);
    const quality = await controller.getQualitySource();
    expect(quality?.ice?.lastRetryReason).toBe(policy === 'all' ? 'direct-probe' : undefined);
    controller.close();
  });

  it('probes a compatible healthy TURN session once and answers the ICE restart on its current peer', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    const sendIceRestart = vi.fn(() => true);
    Object.assign(signaling, { sendIceRestart });
    const offer = 'v=0\r\na=x-babagan-ice-restart:1\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    await controller.acceptOffer('sharer-1', offer, 'gen1');
    const pc = FakeRTCPeerConnection.instances[0];
    Object.assign(pc, { iceGatheringState: 'complete' });
    pc.statsCandidateType = 'relay';
    const track = new FakeTrack('video');
    track.muted = false;
    const stream = makeStream();
    pc.ontrack?.({ track, streams: [stream] } as unknown as RTCTrackEvent);
    await runHealthCheck();

    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS);
    expect(sendIceRestart).not.toHaveBeenCalled();
    pc.onicecandidate?.({ candidate: null } as RTCPeerConnectionIceEvent);
    vi.mocked(signaling.sendIce).mockClear();
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS);
    expect(sendIceRestart).toHaveBeenCalledExactlyOnceWith('sharer-1', 'gen1');
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    pc.createAnswer.mockResolvedValue({ type: 'answer', sdp: 'v=0\r\na=ice-ufrag:fresh\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' });
    await controller.acceptOffer('sharer-1', offer.replace('restart:1', 'restart:probe'), 'gen1-restart');
    const trickle = (usernameFragment: string) => {
      const init = { candidate: 'candidate:local', sdpMid: '0', usernameFragment };
      pc.onicecandidate?.({ candidate: { ...init, toJSON: () => init } } as unknown as RTCPeerConnectionIceEvent);
    };
    trickle('stale');
    trickle('fresh');
    expect(signaling.sendIce).toHaveBeenCalledExactlyOnceWith('sharer-1', expect.stringContaining('fresh'), 'gen1-restart');
    await controller.handleIce('sharer-1', 'candidate:stale', 'gen1');
    await controller.handleIce('sharer-1', JSON.stringify({ candidate: 'candidate:direct', sdpMid: '0' }), 'gen1-restart');
    expect(FakeRTCPeerConnection.instances).toEqual([pc]);
    expect(pc.closed).toBe(false);
    expect(controller.getStream()).toBe(stream);
    expect(pc.addIceCandidate).toHaveBeenCalledExactlyOnceWith({ candidate: 'candidate:direct', sdpMid: '0' });
    expect(signaling.sendAnswer).toHaveBeenLastCalledWith('sharer-1', expect.any(String), 'gen1-restart');

    await vi.advanceTimersByTimeAsync(120_000);
    expect(sendIceRestart).toHaveBeenCalledTimes(1);
    controller.requestRetry();
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    controller.close();
  });

  it.each([true, false])('sends fresh restart candidates in gather order even with an old IPv6-first offer (%s)', async markedRestart => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    signaling.sendIceRestart = vi.fn(() => true);
    const media = 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    const marker = 'a=x-babagan-ipv6-first:1\r\n';
    await controller.acceptOffer('sharer-1', `v=0\r\na=x-babagan-ice-restart:1\r\n${marker}${media}`, 'initial');
    const pc = FakeRTCPeerConnection.instances[0];
    Object.assign(pc, { iceGatheringState: 'complete' });
    pc.statsCandidateType = 'relay';
    pc.onicecandidate?.({ candidate: null } as RTCPeerConnectionIceEvent);
    const track = new FakeTrack('video');
    track.muted = false;
    pc.fireTrack('video', makeStream(), track);
    await runHealthCheck();
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS);
    expect(signaling.sendIceRestart).toHaveBeenCalledExactlyOnceWith('sharer-1', 'initial');

    vi.mocked(signaling.sendIce).mockClear();
    const answer = `v=0\r\na=ice-ufrag:fresh\r\n${media}`;
    pc.createAnswer.mockResolvedValue({ type: 'answer', sdp: answer });
    await controller.acceptOffer('sharer-1', `v=0\r\na=x-babagan-ice-restart:probe\r\n${markedRestart ? marker : ''}${media}`, 'initial-restart');
    expect(signaling.sendAnswer).toHaveBeenLastCalledWith('sharer-1', answer, 'initial-restart');

    const trickle = (raw: string, usernameFragment: string) => {
      const candidate = { candidate: raw, sdpMid: '0', usernameFragment };
      pc.onicecandidate?.({ candidate: { ...candidate, toJSON: () => candidate } } as unknown as RTCPeerConnectionIceEvent);
    };
    const ipv4 = 'candidate:1 1 udp 2130706431 192.0.2.1 51000 typ host';
    const ipv6 = 'candidate:2 1 udp 2130706431 2001:db8::1 51000 typ host';
    trickle(ipv6, 'stale');
    trickle(ipv4, 'fresh');
    expect(signaling.sendIce).toHaveBeenCalledTimes(1);
    trickle(ipv6, 'fresh');
    pc.onicecandidate?.({ candidate: null } as RTCPeerConnectionIceEvent);
    expect(vi.mocked(signaling.sendIce).mock.calls.map(([, candidate, generation]) => [
      candidate === null ? null : (JSON.parse(candidate) as RTCIceCandidateInit).candidate, generation
    ])).toEqual([ipv4, ipv6, null].map(candidate => [candidate, 'initial-restart']));
    expect(FakeRTCPeerConnection.instances).toEqual([pc]);
    controller.close();
  });

  it('lets a late direct candidate replace early TURN without restarting the ICE generation', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    const track = new FakeTrack('video');
    track.muted = false;
    pc.ontrack?.({ track, streams: [makeStream()] } as unknown as RTCTrackEvent);
    await runHealthCheck();
    expect(controller.getState()).toBe('turn');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    pc.statsCandidateType = 'srflx';
    await runHealthCheck();
    expect(controller.getState()).toBe('p2p');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    controller.close();
  });

  it('creates relay-only peer connections when the viewer chooses TURN', async () => {
    const signaling: P2pViewerSignaling = {
      sendAnswer: vi.fn(), sendIce: vi.fn(), sendMediaReady: vi.fn(), sendRetry: vi.fn(), sendBye: vi.fn()
    };
    const createPeerConnection = vi.fn((servers: RTCIceServer[], policy?: RTCIceTransportPolicy) =>
      new FakeRTCPeerConnection({ iceServers: servers, ...(policy ? { iceTransportPolicy: policy } : {}) }) as unknown as RTCPeerConnection);
    const controller = new P2pViewerController(signaling, iceServers, {
      createPeerConnection,
      iceTransportPolicy: 'relay'
    } as never);

    await controller.acceptOffer('sharer-1', 'offer-sdp');

    expect(createPeerConnection).toHaveBeenCalledWith(iceServers, 'relay');
    expect(FakeRTCPeerConnection.instances[0].config).toEqual({ iceServers, iceTransportPolicy: 'relay' });
  });

  it('requests an immediate LiveKit handover when the viewer chooses SFU', async () => {
    const onFallbackRequested = vi.fn();
    const { controller, signaling } = makeHarness({ onFallbackRequested });

    await controller.acceptOffer('sharer-1', 'offer-sdp');
    (controller as unknown as { requestSfu: () => void }).requestSfu();

    expect(controller.getState()).toBe('livekit');
    expect(signaling.sendBye).toHaveBeenCalledWith('sharer-1', 'fallback');
    expect(onFallbackRequested).toHaveBeenCalledOnce();
  });

  it('answers the sharer offer: remote description, local answer, and a negotiating state', async () => {
    const { controller, signaling } = makeHarness();

    await controller.acceptOffer('sharer-1', 'offer-sdp');

    const pc = FakeRTCPeerConnection.instances[0];
    expect(pc.config).toEqual({ iceServers, iceTransportPolicy: 'all' });
    expect(pc.remoteDescriptions).toEqual([{ type: 'offer', sdp: 'offer-sdp' }]);
    expect(pc.createAnswer).toHaveBeenCalledOnce();
    expect(pc.localDescriptions).toEqual([{ type: 'answer', sdp: 'answer-0' }]);
    expect(signaling.sendAnswer).toHaveBeenCalledOnce();
    expect(signaling.sendAnswer).toHaveBeenCalledWith('sharer-1', 'answer-0');
    expect(controller.getState()).toBe('negotiating');
    expect(controller.getStream()).toBeNull();
  });

  it('ignores offers from anyone else once a sharer is established', async () => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];

    await controller.acceptOffer('stranger', 'evil-offer');

    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    expect(pc.closed).toBe(false);
    expect(signaling.sendAnswer).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toBe('negotiating');
  });

  it('treats a new offer from the same sharer as renegotiation and rebuilds the session', async () => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-1');
    const first = FakeRTCPeerConnection.instances[0];
    const stream = makeStream();
    const videoTrack = first.fireTrack('video', stream);
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getState()).toBe('p2p');
    expect(signaling.sendMediaReady).toHaveBeenCalledWith('sharer-1');

    await controller.acceptOffer('sharer-1', 'offer-2');

    expect(first.closed).toBe(true);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    const second = FakeRTCPeerConnection.instances[1];
    expect(second.remoteDescriptions).toEqual([{ type: 'offer', sdp: 'offer-2' }]);
    expect(signaling.sendAnswer).toHaveBeenCalledTimes(2);
    expect(signaling.sendAnswer).toHaveBeenLastCalledWith('sharer-1', 'answer-1');
    expect(controller.getState()).toBe('negotiating');
    expect(controller.getStream()).toBe(stream); // keep the last frame until replacement media decodes
    const replacementStream = makeStream();
    const replacementTrack = second.fireTrack('video', replacementStream);
    expect(controller.getStream()).toBe(stream);
    replacementTrack.unmute();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getStream()).toBe(replacementStream);
  });

  it('ignores unsolicited peer offers while the user has explicitly selected SFU', async () => {
    const { controller, signaling, onFallback } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-1');
    controller.requestSfu();
    expect(controller.getState()).toBe('livekit');
    expect(onFallback).toHaveBeenCalledOnce();

    await controller.acceptOffer('sharer-1', 'offer-2');

    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    expect(signaling.sendAnswer).toHaveBeenCalledOnce();
    expect(controller.getState()).toBe('livekit');
  });

  it('queues remote candidates until the remote description is applied, then flushes them in order', async () => {
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => { resolveGate = resolve; });
    const { controller } = makeHarness({
      onPcCreated: (pc) => { pc.setRemoteDescriptionGate = gate; }
    });

    const acceptPromise = controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    await controller.handleIce('sharer-1', JSON.stringify({ candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 }));
    await controller.handleIce('sharer-1', JSON.stringify({ candidate: 'candidate:2', sdpMid: '1', sdpMLineIndex: 1 }));
    expect(pc.addIceCandidate).not.toHaveBeenCalled();

    resolveGate();
    await acceptPromise;

    expect(pc.addIceCandidate).toHaveBeenCalledTimes(2);
    expect(pc.addIceCandidate).toHaveBeenNthCalledWith(1, { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 });
    expect(pc.addIceCandidate).toHaveBeenNthCalledWith(2, { candidate: 'candidate:2', sdpMid: '1', sdpMLineIndex: 1 });

    await controller.handleIce('sharer-1', JSON.stringify({ candidate: 'candidate:3', sdpMid: '0', sdpMLineIndex: 0 }));
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(3);
  });

  it('associates a bare IPv6 candidate with the negotiated BUNDLE transport', async () => {
    const { controller } = makeHarness();
    const offer = 'v=0\r\na=group:BUNDLE screen audio\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:screen\r\n'
      + 'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:audio\r\n';
    const candidate = 'candidate:1 1 udp 2130706431 2001:db8::1 51000 typ host';
    await controller.acceptOffer('sharer-1', offer, 'dual-stack');
    await controller.handleIce('sharer-1', candidate, 'dual-stack');
    expect(FakeRTCPeerConnection.instances[0].addIceCandidate)
      .toHaveBeenCalledExactlyOnceWith({ candidate, sdpMLineIndex: 0 });
    controller.close();
  });

  it('applies end-of-candidates and bare-string candidates after the answer', async () => {
    const { controller } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];

    await controller.handleIce('sharer-1', null);
    await controller.handleIce('sharer-1', 'candidate:99 1 udp 1 1.2.3.4 99 typ host');

    expect(pc.addIceCandidate).toHaveBeenCalledTimes(2);
    expect(pc.addIceCandidate).toHaveBeenNthCalledWith(1, undefined); // end-of-candidates
    expect(pc.addIceCandidate).toHaveBeenNthCalledWith(2, { candidate: 'candidate:99 1 udp 1 1.2.3.4 99 typ host' });
  });

  it('ignores candidates from anyone other than the sharer', async () => {
    const { controller } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];

    await controller.handleIce('stranger', JSON.stringify({ candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 }));

    expect(pc.addIceCandidate).not.toHaveBeenCalled();
  });

  it('forwards local trickle candidates and end-of-candidates to signaling in the shared wire format', async () => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];

    pc.onicecandidate?.(makeCandidate('candidate:1 1 udp 2122260223 1.2.3.4 5000 typ host'));
    expect(signaling.sendIce).toHaveBeenLastCalledWith(
      'sharer-1',
      JSON.stringify({ candidate: 'candidate:1 1 udp 2122260223 1.2.3.4 5000 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'ufrag' })
    );

    pc.onicecandidate?.({ candidate: null } as unknown as RTCPeerConnectionIceEvent);
    expect(signaling.sendIce).toHaveBeenLastCalledWith('sharer-1', null);
  });

  it('answers before releasing candidates in gather order even with an old IPv6-first offer', async () => {
    const offer = 'v=0\r\na=x-babagan-ipv6-first:1\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    const answer = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    const ipv4 = 'candidate:1 1 udp 2130706431 192.0.2.1 51000 typ host';
    const ipv6 = 'candidate:2 1 udp 2130706431 2001:db8::1 51000 typ host';
    const relay = 'candidate:3 1 udp 1 2001:db8::2 51000 typ relay';
    const sent: string[] = [];
    const { controller, signaling } = makeHarness({
      onPcCreated: pc => {
        pc.createAnswer.mockResolvedValue({ type: 'answer', sdp: answer });
        pc.setLocalDescription.mockImplementation(async () => {
          for (const candidate of [ipv4, relay, ipv6]) pc.onicecandidate?.(makeCandidate(candidate));
          pc.onicecandidate?.({ candidate: null } as RTCPeerConnectionIceEvent);
        });
      }
    });
    vi.mocked(signaling.sendAnswer).mockImplementation(() => { sent.push('answer'); });
    vi.mocked(signaling.sendIce).mockImplementation((_to, candidate) => {
      sent.push(candidate === null ? 'end' : (JSON.parse(candidate) as RTCIceCandidateInit).candidate ?? '');
    });

    await controller.acceptOffer('sharer-1', offer, 'preferred');
    expect(signaling.sendAnswer).toHaveBeenCalledWith('sharer-1', answer, 'preferred');
    expect(sent).toEqual(['answer', ipv4, relay, ipv6, 'end']);
    expect(vi.mocked(signaling.sendIce).mock.calls.map(call => call[2])).toEqual(Array(4).fill('preferred'));
    controller.close();
  });

  it('does not delay TURN when this viewer forces relay even if the offer prefers IPv6', async () => {
    const offer = 'v=0\r\na=x-babagan-ipv6-first:1\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    const answer = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    const { controller, signaling } = makeHarness({ iceTransportPolicy: 'relay',
      onPcCreated: pc => pc.createAnswer.mockResolvedValue({ type: 'answer', sdp: answer }) });
    await controller.acceptOffer('sharer-1', offer, 'forced-relay');
    const pc = FakeRTCPeerConnection.instances[0];
    const relay = 'candidate:1 1 udp 1 192.0.2.1 51000 typ relay';
    pc.onicecandidate?.(makeCandidate(relay));
    expect(signaling.sendAnswer).toHaveBeenCalledExactlyOnceWith('sharer-1', answer, 'forced-relay');
    expect(signaling.sendIce).toHaveBeenCalledExactlyOnceWith('sharer-1', expect.stringContaining(relay), 'forced-relay');
    controller.close();
  });

  it('does not send queued local candidates from an answer superseded before publication', async () => {
    let releaseAnswer!: () => void;
    const { controller, signaling } = makeHarness({ onPcCreated: pc => {
      if (pc.id !== 0) return;
      pc.setLocalDescription.mockImplementation(async () => {
        pc.onicecandidate?.(makeCandidate('candidate:1 1 udp 2130706431 192.0.2.1 51000 typ host'));
        await new Promise<void>(resolve => { releaseAnswer = resolve; });
      });
    } });
    const oldAnswer = controller.acceptOffer('sharer-1', 'old-offer', 'old');
    await vi.advanceTimersByTimeAsync(0);
    expect(signaling.sendIce).not.toHaveBeenCalled();
    await controller.acceptOffer('sharer-1', 'new-offer', 'new');
    FakeRTCPeerConnection.instances[1].onicecandidate?.(makeCandidate('candidate:2 1 udp 2130706431 192.0.2.2 51000 typ host'));
    releaseAnswer();
    await oldAnswer;
    expect(signaling.sendIce).toHaveBeenCalledExactlyOnceWith('sharer-1', expect.stringContaining('192.0.2.2'), 'new');
    controller.close();
  });

  it('collects the ontrack stream and transitions to p2p once video media arrives', async () => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    const stream = makeStream();

    const videoTrack = pc.fireTrack('video', stream);
    const audioTrack = pc.fireTrack('audio', stream);
    expect(controller.getStream()).toBe(stream);
    expect(controller.getState()).toBe('negotiating'); // muted: no RTP yet

    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getState()).toBe('p2p');
    expect(audioTrack.muted).toBe(true); // audio alone does not count as media

    vi.advanceTimersByTime(60_000);
    expect(controller.getState()).toBe('p2p');
    expect(signaling.sendBye).not.toHaveBeenCalled();
  });

  it('treats a video track that is already unmuted at ontrack as media received', async () => {
    const { controller } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    const liveTrack = new FakeTrack('video');
    liveTrack.muted = false;

    pc.fireTrack('video', makeStream(), liveTrack);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(controller.getState()).toBe('p2p');
  });

  it('keeps the existing state when decoded media has an unclassifiable path', async () => {
    // getStats can transiently lack the selected pair or its candidate stats
    // (path 'unknown') even while RTP is flowing. Media that decodes is the
    // success signal; the missing classification must neither guess P2P nor
    // force an SFU fallback.
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsOmitPair = true;
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getState()).toBe('negotiating');
    expect(signaling.sendMediaReady).toHaveBeenCalledWith('sharer-1');

    // Decoded media cancels the no-media timer even while the selected pair is
    // temporarily unavailable.
    vi.advanceTimersByTime(P2P_ICE_NEGOTIATION_TIMEOUT_MS + 1);
    expect(controller.getState()).toBe('negotiating');
    expect(signaling.sendBye).not.toHaveBeenCalled();
  });

  it('marks decoded media as TURN when relay policy hides the selected pair', async () => {
    const { controller, signaling } = makeHarness({ iceTransportPolicy: 'relay' });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsOmitPair = true;
    pc.setIceConnectionState('connected');
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();

    await vi.advanceTimersByTimeAsync(1_000);

    expect(controller.getState()).toBe('turn');
    expect(signaling.sendMediaReady).toHaveBeenCalledWith('sharer-1');
    expect(signaling.sendBye).not.toHaveBeenCalled();
  });

  it('keeps an existing session tied to its creation-time relay policy', async () => {
    const { controller } = makeHarness({ iceTransportPolicy: 'relay' });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsOmitPair = true;
    controller.setIceTransportPolicy('all');
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();

    await vi.advanceTimersByTimeAsync(1_000);

    expect(controller.getState()).toBe('turn');
    expect(await controller.getQualitySource()).toMatchObject({ transport: 'turn', ice: {
      requestedPolicy: 'all', appliedPolicy: 'relay', policyReason: 'viewer-turn',
      attemptReason: 'initial', lastRetryReason: 'settings', ageMs: 1_000, lastRetryAgoMs: 1_000
    } });
    await controller.acceptOffer('sharer-1', 'new-offer');
    expect(await controller.getQualitySource()).toMatchObject({ transport: 'negotiating', ice: {
      requestedPolicy: 'all', appliedPolicy: 'all', policyReason: 'default', attemptReason: 'remote-offer', ageMs: 0
    } });
  });

  it('retains a candidate that arrives immediately before its offer', async () => {
    const { controller } = makeHarness();

    await controller.handleIce('sharer-1', JSON.stringify({
      candidate: 'candidate:early', sdpMid: '0', sdpMLineIndex: 0
    }));
    await controller.acceptOffer('sharer-1', 'offer-sdp');

    const pc = FakeRTCPeerConnection.instances[0];
    expect(pc.addIceCandidate).toHaveBeenCalledWith({
      candidate: 'candidate:early', sdpMid: '0', sdpMLineIndex: 0
    });
  });

  it('ignores candidates from an older offer generation after renegotiation', async () => {
    const { controller } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-1', 'generation-1');
    await controller.acceptOffer('sharer-1', 'offer-2', 'generation-2');
    const pc = FakeRTCPeerConnection.instances.at(-1)!;

    await controller.handleIce('sharer-1', JSON.stringify({ candidate: 'old-candidate' }), 'generation-1');
    await controller.handleIce('sharer-1', JSON.stringify({ candidate: 'new-candidate' }), 'generation-2');

    expect(pc.addedIceCandidates).toEqual([{ candidate: 'new-candidate' }]);
  });

  it('asks the sharer to re-drive a fresh offer on requestRetry', async () => {
    const { controller, signaling } = makeHarness();
    expect(controller.requestRetry()).toBeUndefined();
    expect(signaling.sendRetry).not.toHaveBeenCalled();

    await controller.acceptOffer('sharer-1', 'offer-sdp');
    controller.requestRetry();
    expect(signaling.sendRetry).toHaveBeenCalledWith('sharer-1');
    expect((await controller.getQualitySource())?.ice?.lastRetryReason).toBe('manual');

    controller.close();
    controller.requestRetry();
    expect(signaling.sendRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps healthy relay media and reports the TURN transport state', async () => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();

    await vi.advanceTimersByTimeAsync(1_000);

    // A relayed session stays on the TURN path: coturn forwards UDP at kernel
    // level, which measured smoother than the SFU on the small 2-core host.
    expect(controller.getState()).toBe('turn');
    expect(signaling.sendMediaReady).toHaveBeenCalledWith('sharer-1');
  });

  it('reports the provider used by a healthy relay session', async () => {
    const { controller } = makeHarness({ turnProvider: 'coturn' });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();

    await vi.advanceTimersByTimeAsync(1_000);

    expect(controller.getTurnProvider()).toBe('coturn');
  });

  it.each(['coturn', 'coturn'] as const)(
    'requests recovery of an established %s TURN session when ICE fails',
    async (turnProvider) => {
      const { controller, signaling, onFallback } = makeHarness({ turnProvider });
      await controller.acceptOffer('sharer-1', 'offer-sdp');
      const pc = FakeRTCPeerConnection.instances[0];
      pc.statsCandidateType = 'relay';
      const videoTrack = pc.fireTrack('video', makeStream());
      videoTrack.unmute();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(controller.getState()).toBe('turn');

      pc.setIceConnectionState('failed');

      expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
      expect(controller.getState()).toBe('turn');
      expect(signaling.sendBye).not.toHaveBeenCalledWith('sharer-1', 'fallback');
      expect(onFallback).not.toHaveBeenCalled();
      expect(pc.closed).toBe(false);
    }
  );

  it('keeps an established TURN session after the disconnect timeout', async () => {
    const { controller, signaling, onFallback } = makeHarness({ turnProvider: 'coturn' });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);

    pc.setIceConnectionState('disconnected');
    await vi.advanceTimersByTimeAsync(P2P_ICE_DISCONNECT_TIMEOUT_MS);

    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect((await controller.getQualitySource())?.ice?.lastRetryReason).toBe('ice-disconnected');
    expect(controller.getState()).toBe('turn');
    expect(signaling.sendBye).not.toHaveBeenCalledWith('sharer-1', 'fallback');
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('requests TURN recovery when RTP stalls without switching to SFU', async () => {
    let now = 0;
    const { controller, signaling, onFallback, runHealthCheck } = makeHarness({
      turnProvider: 'coturn',
      now: () => now
    });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);
    pc.autoProgress = false;

    for (let elapsed = 0; elapsed < P2P_RTP_STALL_TIMEOUT_MS + 1_000; elapsed += 1_000) {
      now += 1_000;
      await runHealthCheck();
    }

    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect((await controller.getQualitySource())?.ice?.lastRetryReason).toBe('media-stalled');
    expect(controller.getState()).toBe('turn');
    expect(signaling.sendBye).not.toHaveBeenCalledWith('sharer-1', 'fallback');
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('detects a decoder freeze even while video bytes keep arriving', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.autoProgress = false;
    pc.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(0);

    for (let elapsed = 0; elapsed < P2P_RTP_STALL_TIMEOUT_MS; elapsed += 1_000) {
      pc.statsBytes += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
      await runHealthCheck();
    }

    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    controller.close();
  });

  it('recovers a stalled TURN stream through a new offer and ignores the old connection', async () => {
    const { controller, signaling } = makeHarness({ iceTransportPolicy: 'relay', turnProvider: 'coturn' });
    await controller.acceptOffer('sharer-1', 'offer-sdp', 'generation-1');
    const oldPc = FakeRTCPeerConnection.instances[0];
    oldPc.statsCandidateType = 'relay';
    oldPc.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(0);
    oldPc.setIceConnectionState('failed');

    await controller.acceptOffer('sharer-1', 'new-offer', 'generation-2');
    const replacement = FakeRTCPeerConnection.instances[1];
    replacement.statsCandidateType = 'relay';
    const recoveredStream = makeStream();
    replacement.fireTrack('video', recoveredStream).unmute();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getState()).toBe('turn');
    expect(controller.getStream()).toBe(recoveredStream);
    expect(controller.getTurnProvider()).toBe('coturn');
    expect(signaling.sendMediaReady).toHaveBeenLastCalledWith('sharer-1', 'generation-2');
    expect(oldPc.closed).toBe(true);
    oldPc.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(1);
    controller.close();
  });

  it.each(['close', 'requestSfu'] as const)('cancels TURN recovery on %s', async (action) => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(0);
    pc.setIceConnectionState('failed');
    controller[action]();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps automatically retrying TURN when a recovery offer arrives before the network recovers', async () => {
    const { controller, signaling, onFallback } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(0);
    pc.setIceConnectionState('failed');
    await controller.acceptOffer('sharer-1', 'recovery-offer');
    FakeRTCPeerConnection.instances[1].setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(2);
    expect(onFallback).not.toHaveBeenCalled();
    expect(signaling.sendBye).not.toHaveBeenCalled();
    controller.close();
  });

  it('rate limits recovery requests across a burst of failed replacement offers', async () => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(0);
    pc.setIceConnectionState('failed');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await controller.acceptOffer('sharer-1', `recovery-${attempt}`);
      FakeRTCPeerConnection.instances.at(-1)!.setIceConnectionState('failed');
    }
    expect(signaling.sendRetry).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(2);
    controller.close();
  });

  it('requests recovery when stats keep failing after decoded video stops', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(0);
    pc.getStats.mockRejectedValue(new Error('stats temporarily unavailable'));
    await vi.advanceTimersByTimeAsync(P2P_RTP_STALL_TIMEOUT_MS);
    await runHealthCheck();
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    controller.close();
  });

  it.each(['all', 'relay'] as const)('retries unanswered %s recovery at a bounded rate and cancels it on new decoded media', async (policy: RTCIceTransportPolicy) => {
    const { controller, signaling, runHealthCheck } = makeHarness({ iceTransportPolicy: policy });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = policy === 'relay' ? 'relay' : 'srflx';
    pc.autoProgress = false;
    pc.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(0);
    pc.setIceConnectionState('failed');
    pc.setIceConnectionState('failed');
    expect(signaling.sendRetry).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(2);

    pc.setIceConnectionState('connected');
    pc.statsFrames += 1;
    await runHealthCheck();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signaling.sendRetry).toHaveBeenCalledTimes(2);
    controller.close();
  });

  it('keeps an established TURN session through sustained poor-quality samples', async () => {
    const { controller, signaling, onFallback, runHealthCheck } = makeHarness({ turnProvider: 'coturn' });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.statsPacketsReceived = 100;
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);

    for (let sample = 0; sample < 8; sample += 1) {
      pc.statsPacketsReceived += 17;
      pc.statsPacketsLost += 3;
      await runHealthCheck();
    }

    expect(controller.getState()).toBe('turn');
    expect(signaling.sendBye).not.toHaveBeenCalledWith('sharer-1', 'fallback');
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('still honors an explicit SFU request from an established TURN session', async () => {
    const { controller, signaling, onFallback } = makeHarness({ turnProvider: 'coturn' });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);

    controller.requestSfu();

    expect(controller.getState()).toBe('livekit');
    expect(signaling.sendBye).toHaveBeenCalledWith('sharer-1', 'fallback');
    expect(onFallback).toHaveBeenCalledOnce();
  });

  it('applies refreshed ICE credentials to the active peer connection', async () => {
    const { controller } = makeHarness({ turnProvider: 'coturn' });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    const freshServers: RTCIceServer[] = [{
      urls: ['turn:turn.example.test:3478?transport=udp'],
      username: 'fresh-user',
      credential: 'fresh-credential'
    }];

    controller.updateIceServers(freshServers, 'coturn');

    expect(pc.setConfiguration).toHaveBeenCalledWith({
      iceServers: freshServers,
      iceTransportPolicy: 'all'
    });
    expect(controller.getTurnProvider()).toBeUndefined();
  });

  it('keeps the established provider label until a new relay session is negotiated', async () => {
    const { controller } = makeHarness({ turnProvider: 'coturn' });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);

    controller.updateIceServers([{ urls: ['turn:turn.example.test:3478'] }], 'coturn');

    expect(controller.getTurnProvider()).toBe('coturn');
  });

  it('updates the provider when a direct session later migrates to relay', async () => {
    const { controller, runHealthCheck } = makeHarness({ turnProvider: 'coturn' });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getState()).toBe('p2p');

    controller.updateIceServers([{ urls: ['turn:turn.example.test:3478'] }], 'coturn');
    pc.statsCandidateType = 'relay';
    await runHealthCheck();

    expect(controller.getState()).toBe('turn');
    expect(controller.getTurnProvider()).toBe('coturn');
  });

  it('tracks selected-pair migration from direct to relay and back to direct', async () => {
    const { controller, runHealthCheck } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getState()).toBe('p2p');

    pc.statsCandidateType = 'relay';
    await runHealthCheck();
    expect(controller.getState()).toBe('turn');

    pc.statsOmitPair = true;
    await runHealthCheck();
    expect(controller.getState()).toBe('turn');

    pc.statsOmitPair = false;
    pc.statsCandidateType = 'srflx';
    await runHealthCheck();
    expect(controller.getState()).toBe('p2p');
  });

  it('exposes stats only while its peer connection session is active', async () => {
    const { controller } = makeHarness();
    expect(await controller.getStatsReport()).toBeUndefined();

    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const report = await controller.getStatsReport();
    expect(report?.get('transport')).toMatchObject({ selectedCandidatePairId: 'pair' });

    controller.close();
    expect(await controller.getStatsReport()).toBeUndefined();
  });

  it.each(['encoder-resumes-without-delivery', 'last-update-was-lost', 'stats-stop'] as const)(
    'keeps a still native desktop connected, then recovers when %s', async failure => {
      const canvas = document.createElement('canvas');
      const track = { kind: 'video', muted: false, requestFrame() {}, stop() {} };
      Object.assign(canvas, { captureStream: () => ({ getVideoTracks: () => [track], getTracks: () => [track] }),
        getContext: () => ({ drawImage() {} }) });
      const create = document.createElement.bind(document);
      const elements = vi.spyOn(document, 'createElement').mockImplementation((tag, options) =>
        tag === 'canvas' ? canvas : create(tag, options));
      vi.stubGlobal('EncodedVideoChunk', class {});
      vi.stubGlobal('VideoDecoder', class {
        static async isConfigSupported() { return { supported: true }; }
        state = 'configured'; decodeQueueSize = 0;
        constructor(private readonly init: VideoDecoderInit) {}
        configure() {}
        close() { this.state = 'closed'; }
        decode() { this.init.output({ displayWidth: 1920, displayHeight: 1080, close() {} } as VideoFrame); }
      });
      const { controller, signaling, runHealthCheck } = makeHarness();
      try {
        await controller.acceptOffer('sharer-1', 'offer');
        const pc = FakeRTCPeerConnection.instances[0];
        pc.setIceConnectionState('connected');
        const control = { label: CONTROL_LABEL, protocol: 'hevc_nvenc', readyState: 'open',
          close() {}, send: vi.fn(), onmessage: vi.fn() };
        const media = { label: MEDIA_LABEL, readyState: 'open', close() {}, onmessage: vi.fn() };
        pc.ondatachannel!({ channel: control } as unknown as RTCDataChannelEvent);
        pc.ondatachannel!({ channel: media } as unknown as RTCDataChannelEvent);
        const report = (message: Record<string, unknown>) => control.onmessage({ data: JSON.stringify({ generation: 2, ...message }) });
        report({ type: 'config', codec: 'hev1.1.6.L123.90', width: 1920, height: 1080, audio: false });
        await vi.advanceTimersByTimeAsync(0);
        const [picture] = fragmentFrame({ kind: 'video', id: 0, keyframe: true, timestampUs: 1000, data: new Uint8Array(64) }, 2, 12_288);
        media.onmessage({ data: picture });
        await runHealthCheck();
        expect(controller.getState()).toBe('p2p');
        const encodeReport = (encodedFrames: number) => report({ type: 'stats', encodedFrames, rawFrames: encodedFrames,
          encodedBytes: encodedFrames * 64, queueDrops: 0, expiredDrops: 0, encodeMs: 0, filter: 1, width: 1920, height: 1080 });
        for (let i = 0; i < 8; i++) {
          await vi.advanceTimersByTimeAsync(1000);
          encodeReport(1);
          await runHealthCheck();
        }
        expect(signaling.sendRetry).not.toHaveBeenCalled();
        for (let i = 0; i < 8; i++) {
          await vi.advanceTimersByTimeAsync(1000);
          if (failure === 'encoder-resumes-without-delivery') encodeReport(i + 2);
          else if (failure === 'last-update-was-lost') encodeReport(2);
          await runHealthCheck();
        }
        expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
      } finally {
        controller.close(); elements.mockRestore(); vi.unstubAllGlobals();
      }
    }
  );

  it('requests peer recovery after inbound video RTP stops growing for five seconds', async () => {
    let now = 0;
    const { controller, signaling, onFallback, runHealthCheck } = makeHarness({ now: () => now });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getState()).toBe('p2p');

    pc.autoProgress = false;
    for (let elapsed = 0; elapsed < P2P_RTP_STALL_TIMEOUT_MS + 1_000; elapsed += 1_000) {
      now += 1_000;
      await runHealthCheck();
    }

    expect(pc.getStats.mock.calls.length).toBeGreaterThanOrEqual(6);
    expect(controller.getState()).toBe('p2p');
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect(signaling.sendBye).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
    expect(pc.closed).toBe(false);
  });

  it('still detects a complete RTP stall after decoded media on an unknown path', async () => {
    let now = 0;
    const { controller, signaling, runHealthCheck } = makeHarness({ now: () => now });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsOmitPair = true;
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getState()).toBe('negotiating');

    pc.autoProgress = false;
    for (let elapsed = 0; elapsed < P2P_RTP_STALL_TIMEOUT_MS + 1_000; elapsed += 1_000) {
      now += 1_000;
      await runHealthCheck();
    }

    expect(controller.getState()).toBe('negotiating');
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect(signaling.sendBye).not.toHaveBeenCalled();
  });

  it('requests peer recovery after eight consecutive populated intervals at fifteen percent loss', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsPacketsReceived = 100;
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getState()).toBe('p2p');

    for (let sample = 1; sample <= 7; sample++) {
      pc.statsPacketsReceived += 17;
      pc.statsPacketsLost += 3;
      await runHealthCheck();
      expect(controller.getState()).toBe('p2p');
      expect(signaling.sendRetry).not.toHaveBeenCalled();
    }

    pc.statsPacketsReceived += 17;
    pc.statsPacketsLost += 3;
    await runHealthCheck();
    expect(controller.getState()).toBe('p2p');
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect(signaling.sendBye).not.toHaveBeenCalled();
  });

  it('keeps the live peer through repeated freezes and packet loss during remote control', async () => {
    let engaged = true;
    let controlledPeer: Parameters<NonNullable<P2pViewerControllerDependencies['attachRemoteControl']>>[1] | undefined;
    const { controller, signaling, runHealthCheck } = makeHarness({
      attachRemoteControl: (_channel, pc) => { controlledPeer = pc; return () => undefined; },
      isRemoteControlEngaged: pc => engaged && pc === controlledPeer
    });
    await controller.acceptOffer('sharer-1', advertiseRemoteControl('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n'));
    const pc = FakeRTCPeerConnection.instances[0];
    expect(controlledPeer).toBe(pc);
    const stream = makeStream();
    pc.fireTrack('video', stream).unmute();
    await vi.advanceTimersByTimeAsync(0);

    const samplePoorQuality = async (count: number) => {
      for (let sample = 0; sample < count; sample++) {
        pc.statsPacketsReceived += 17;
        pc.statsPacketsLost += 3;
        pc.statsFreezeCount++;
        await vi.advanceTimersByTimeAsync(1_000);
        await runHealthCheck();
      }
    };

    await samplePoorQuality(20);
    expect(controller.getState()).toBe('p2p');
    expect(controller.getStream()).toBe(stream);
    expect(signaling.sendRetry).not.toHaveBeenCalled();

    engaged = false;
    await samplePoorQuality(7);
    expect(signaling.sendRetry).not.toHaveBeenCalled();
    await samplePoorQuality(1);
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    controller.close();
  });

  it('recovers when decoding genuinely stops during remote control', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness({ isRemoteControlEngaged: () => true });
    await controller.acceptOffer('sharer-1', 'offer');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.autoProgress = false;
    pc.fireTrack('video', makeStream()).unmute();
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(P2P_RTP_STALL_TIMEOUT_MS);
    await runHealthCheck();
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect((await controller.getQualitySource())?.ice?.lastRetryReason).toBe('media-stalled');
    controller.close();
  });

  it('paces recovery requests during sustained loss even while frames continue decoding', async () => {
    const { controller, signaling, onFallback, runHealthCheck } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer');
    const pc = FakeRTCPeerConnection.instances[0];
    const stream = makeStream();
    pc.fireTrack('video', stream).unmute();
    await vi.advanceTimersByTimeAsync(0);

    for (let sample = 0; sample < 16; sample++) {
      pc.statsPacketsReceived += 17;
      pc.statsPacketsLost += 3;
      await vi.advanceTimersByTimeAsync(1_000);
      await runHealthCheck();
    }
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect(controller.getStream()).toBe(stream);
    expect(onFallback).not.toHaveBeenCalled();
    expect(signaling.sendBye).not.toHaveBeenCalled();

    pc.statsPacketsReceived += 20;
    await runHealthCheck();
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS);
    expect(signaling.sendRetry).toHaveBeenCalledOnce();
    controller.close();
  });

  it('resets the poor-quality streak after one healthy interval', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsPacketsReceived = 100;
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(0);

    for (let sample = 0; sample < 7; sample++) {
      pc.statsPacketsReceived += 17;
      pc.statsPacketsLost += 3;
      await runHealthCheck();
    }
    pc.statsPacketsReceived += 20;
    await runHealthCheck();

    for (let sample = 0; sample < 7; sample++) {
      pc.statsPacketsReceived += 17;
      pc.statsPacketsLost += 3;
      await runHealthCheck();
    }
    expect(controller.getState()).toBe('p2p');
    expect(signaling.sendRetry).not.toHaveBeenCalled();

    pc.statsPacketsReceived += 17;
    pc.statsPacketsLost += 3;
    await runHealthCheck();
    expect(controller.getState()).toBe('p2p');
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
  });

  it('ignores high loss percentages when an interval has fewer than twenty packets', async () => {
    const { controller, runHealthCheck } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(0);

    for (let sample = 0; sample < 12; sample++) {
      pc.statsPacketsReceived += 1;
      pc.statsPacketsLost += 1;
      await runHealthCheck();
    }

    expect(controller.getState()).toBe('p2p');
  });

  it('requests peer recovery after freezes grow for eight consecutive populated intervals', async () => {
    const { controller, signaling, runHealthCheck } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(0);

    for (let sample = 1; sample <= 7; sample++) {
      pc.statsPacketsReceived += 20;
      pc.statsFreezeCount += 1;
      await runHealthCheck();
      expect(controller.getState()).toBe('p2p');
      expect(signaling.sendRetry).not.toHaveBeenCalled();
    }

    pc.statsPacketsReceived += 20;
    pc.statsFreezeCount += 1;
    await runHealthCheck();
    expect(controller.getState()).toBe('p2p');
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect(signaling.sendBye).not.toHaveBeenCalled();
  });

  it('keeps the p2p stream and connection until an explicit SFU handover completes', async () => {
    let completeFallback: (() => void) | undefined;
    const { controller } = makeHarness({
      onFallbackRequested: (complete) => { completeFallback = complete; }
    });
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    const stream = makeStream();
    const videoTrack = pc.fireTrack('video', stream);
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);

    controller.requestSfu();

    expect(controller.getState()).toBe('livekit');
    expect(controller.getStream()).toBe(stream);
    expect(pc.closed).toBe(false);
    completeFallback?.();
    expect(controller.getStream()).toBeNull();
    expect(pc.closed).toBe(true);
  });

  it('requests peer recovery 8 seconds after the answer when no track ever arrives', async () => {
    const { controller, signaling, onFallback } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];

    vi.advanceTimersByTime(P2P_ICE_NEGOTIATION_TIMEOUT_MS - 1);
    expect(controller.getState()).toBe('negotiating');
    expect(signaling.sendRetry).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);

    expect(controller.getState()).toBe('negotiating');
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect(signaling.sendBye).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
    expect(pc.closed).toBe(false);
    expect(controller.getStream()).toBeNull();
  });

  it('requests peer recovery 8 seconds after the answer when the video track never receives RTP', async () => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    pc.fireTrack('video', makeStream()); // stays muted

    vi.advanceTimersByTime(P2P_ICE_NEGOTIATION_TIMEOUT_MS);

    expect(controller.getState()).toBe('negotiating');
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect(signaling.sendBye).not.toHaveBeenCalled();
  });

  it('extends the media deadline once while ICE is still checking before requesting peer recovery', async () => {
    const { controller, signaling, onFallback } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];

    vi.advanceTimersByTime(P2P_ICE_NEGOTIATION_TIMEOUT_MS - 1_000);
    pc.setIceConnectionState('checking'); // progress re-arms the deadline
    vi.advanceTimersByTime(P2P_ICE_NEGOTIATION_TIMEOUT_MS - 1_000); // 14s: a fixed 8s deadline would have fired
    expect(controller.getState()).toBe('negotiating');

    vi.advanceTimersByTime(1_000); // 15s: deadline fires while checking → one extension
    expect(controller.getState()).toBe('negotiating');
    expect(signaling.sendRetry).not.toHaveBeenCalled();

    vi.advanceTimersByTime(P2P_ICE_NEGOTIATION_TIMEOUT_MS); // 23s: extension elapsed → recovery
    expect(controller.getState()).toBe('negotiating');
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect(signaling.sendBye).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('uses freshly updated ICE servers for the next renegotiation', async () => {
    const { controller } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-1');
    expect(FakeRTCPeerConnection.instances[0].config).toEqual({ iceServers, iceTransportPolicy: 'all' });

    const fresh: RTCIceServer[] = [
      { urls: ['turn:turn.example.test:3478'], username: '1785000000:sharer-1', credential: 'secret' }
    ];
    controller.updateIceServers(fresh);
    await controller.acceptOffer('sharer-1', 'offer-2');

    expect(FakeRTCPeerConnection.instances[1].config).toEqual({ iceServers: fresh, iceTransportPolicy: 'all' });
  });

  it('requests peer recovery when applying the remote offer fails', async () => {
    const { controller, signaling, onFallback } = makeHarness({
      onPcCreated: (pc) => { pc.failRemoteDescription = true; }
    });

    await controller.acceptOffer('sharer-1', 'offer-sdp');

    expect(controller.getState()).toBe('negotiating');
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect(signaling.sendBye).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('is idempotent on close, clears timers and state, and ignores later offers', async () => {
    const { controller, signaling, onFallback } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    const stream = makeStream();
    const videoTrack = pc.fireTrack('video', stream);
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);

    controller.close();

    expect(pc.closed).toBe(true);
    expect(controller.getState()).toBe('idle');
    expect(controller.getStream()).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(onFallback).not.toHaveBeenCalled();
    expect(signaling.sendBye).not.toHaveBeenCalled();

    controller.close(); // idempotent
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
  });

  it('does not fire a phantom fallback when close races an in-flight acceptOffer', async () => {
    let rejectRemoteDescription!: (reason: Error) => void;
    const gate = new Promise<void>((_, reject) => { rejectRemoteDescription = reject; });
    const { controller, onFallback } = makeHarness({
      onPcCreated: (pc) => { pc.setRemoteDescriptionGate = gate; }
    });

    const acceptPromise = controller.acceptOffer('sharer-1', 'offer-sdp');
    controller.close();
    rejectRemoteDescription(new Error('pc closed'));
    await acceptPromise;

    expect(onFallback).not.toHaveBeenCalled();
    expect(controller.getState()).toBe('idle');
  });

  it('requests peer recovery 5 seconds after ICE stays disconnected while media is flowing', async () => {
    const { controller, signaling, onFallback } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    const stream = makeStream();
    const videoTrack = pc.fireTrack('video', stream);
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getState()).toBe('p2p');

    pc.setIceConnectionState('disconnected');
    vi.advanceTimersByTime(P2P_ICE_DISCONNECT_TIMEOUT_MS - 1);
    expect(controller.getState()).toBe('p2p');
    expect(signaling.sendRetry).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);

    expect(controller.getState()).toBe('p2p');
    expect(controller.getStream()).toBe(stream);
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect(signaling.sendBye).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
    expect(pc.closed).toBe(false);
  });

  it('requests peer recovery from negotiating when ICE stays disconnected', async () => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];

    pc.setIceConnectionState('disconnected');
    vi.advanceTimersByTime(P2P_ICE_DISCONNECT_TIMEOUT_MS);

    expect(controller.getState()).toBe('negotiating');
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect(signaling.sendBye).not.toHaveBeenCalled();
    expect(pc.closed).toBe(false);
  });

  it('requests peer recovery immediately when ICE reaches failed', async () => {
    const { controller, signaling, onFallback } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    const stream = makeStream();
    const videoTrack = pc.fireTrack('video', stream);
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);

    pc.setIceConnectionState('failed');

    expect(controller.getState()).toBe('p2p');
    expect(controller.getStream()).toBe(stream);
    expect(signaling.sendRetry).toHaveBeenCalledExactlyOnceWith('sharer-1');
    expect(signaling.sendBye).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
    expect(pc.closed).toBe(false);
  });

  it('does not fall back when ICE reconnects within the 5s window', async () => {
    const { controller, signaling, onFallback } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];
    const stream = makeStream();
    const videoTrack = pc.fireTrack('video', stream);
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getState()).toBe('p2p');

    pc.setIceConnectionState('disconnected');
    vi.advanceTimersByTime(4_000);
    pc.setIceConnectionState('connected');

    vi.advanceTimersByTime(P2P_ICE_DISCONNECT_TIMEOUT_MS + 5_000);
    expect(controller.getState()).toBe('p2p');
    expect(signaling.sendBye).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('ignores ICE connection events once the session is closed', async () => {
    const { controller, signaling } = makeHarness();
    await controller.acceptOffer('sharer-1', 'offer-sdp');
    const pc = FakeRTCPeerConnection.instances[0];

    controller.close();
    pc.setIceConnectionState('disconnected');
    vi.advanceTimersByTime(P2P_ICE_DISCONNECT_TIMEOUT_MS + 5_000);

    expect(controller.getState()).toBe('idle');
    expect(signaling.sendBye).not.toHaveBeenCalled();
  });

  it('exposes the current sharer identity and clears it on close', async () => {
    const { controller } = makeHarness();
    expect(controller.getSharerIdentity()).toBeUndefined();

    await controller.acceptOffer('sharer-1', 'offer-sdp');
    expect(controller.getSharerIdentity()).toBe('sharer-1');

    controller.close();
    expect(controller.getSharerIdentity()).toBeUndefined();
  });

  it('emits state snapshots on subscribe and on every transition', async () => {
    const { controller } = makeHarness();
    const seen: ViewerP2pState[] = [];
    const unsubscribe = controller.subscribe((state) => seen.push(state));

    expect(seen).toEqual(['idle']);

    await controller.acceptOffer('sharer-1', 'offer-sdp');
    expect(seen.at(-1)).toBe('negotiating');

    const pc = FakeRTCPeerConnection.instances[0];
    const videoTrack = pc.fireTrack('video', makeStream());
    videoTrack.unmute();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seen.at(-1)).toBe('p2p');

    unsubscribe();
    vi.advanceTimersByTime(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    expect(seen.at(-1)).toBe('p2p'); // no further emissions after unsubscribe
  });
});
