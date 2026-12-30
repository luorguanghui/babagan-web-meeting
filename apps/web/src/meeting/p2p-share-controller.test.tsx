import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  NATIVE_RTP_PROTOCOL,
  P2P_ICE_DISCONNECT_TIMEOUT_MS,
  P2P_ICE_NEGOTIATION_MAX_MS,
  P2P_ICE_NEGOTIATION_TIMEOUT_MS,
  type NativeVideoCodec,
  type P2pScreenBitrate
} from '@meeting/contracts';

import type { Peer } from './p2p-signaling.js';
import { deserializeIceCandidate, serializeIceCandidate } from './p2p-ice.js';
import * as nativeCapture from './native-capture.js';
import { androidScreenSender } from '../client/android-screen-sender.js';
import { NativeClientBridge } from '../client/host-bridge.js';
import type { ClientHostRequest } from '@meeting/contracts';
import { NativeRtpPeer } from './native-rtp-peer.js';
import { ProjectAudioCapture } from './software-media/audio.js';
import { advertiseRemoteControl } from './remote-control-protocol.js';
import {
  computeResolutionScale,
  configureOpusSdp,
  createP2pShareController,
  type NativeEncodingDiagnostic,
  type P2pShareOptions,
  type P2pShareSignaling,
  type ViewerSessionState
} from './p2p-share-controller.js';

const bitrate: P2pScreenBitrate = 8_000_000;

const shareOptions: P2pShareOptions = {
  maxBitrate: bitrate,
  frameRate: 30,
  degradationPreference: 'maintain-framerate',
  codec: 'h264'
};

class FakeRtpSender {
  track: MediaStreamTrack;
  activeParameterWrites = 0;
  concurrentParameterWrites = 0;
  rejectNextParameterWrite = false;
  setParametersGate?: Promise<void>;
  private parameters: RTCRtpSendParameters = {
    transactionId: 'tx-id',
    codecs: [],
    headerExtensions: [],
    rtcp: { reducedSize: false },
    encodings: [{ maxBitrate: 0 }]
  };
  readonly getParameters = vi.fn(() => this.parameters);
  readonly replaceTrack = vi.fn(async (track: MediaStreamTrack) => { this.track = track; });
  seedParameters(parameters: RTCRtpSendParameters): void {
    this.parameters = parameters;
  }
  readonly setParameters = vi.fn(async (parameters: RTCRtpSendParameters) => {
    if (this.activeParameterWrites > 0) {
      this.concurrentParameterWrites += 1;
      throw new Error('stale transactionId from a concurrent setParameters call');
    }
    this.activeParameterWrites += 1;
    try {
      if (this.rejectNextParameterWrite) {
        this.rejectNextParameterWrite = false;
        throw new Error('transient setParameters failure');
      }
      if (this.setParametersGate) await this.setParametersGate;
      this.parameters = parameters;
    } finally {
      this.activeParameterWrites -= 1;
    }
  });

  constructor(track: MediaStreamTrack) {
    this.track = track;
  }
}

class FakeRtpTransceiver {
  readonly sender: FakeRtpSender;
  readonly setCodecPreferences = vi.fn(() => undefined);
  readonly options?: RTCRtpTransceiverInit;

  constructor(track: MediaStreamTrack, options?: RTCRtpTransceiverInit) {
    this.sender = new FakeRtpSender(track);
    this.options = options;
  }
}

let pcCounter = 0;

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];
  readonly id = pcCounter++;
  readonly config: RTCConfiguration;
  readonly addedTracks: MediaStreamTrack[] = [];
  readonly addedTrackStreams: Array<MediaStream[] | undefined> = [];
  readonly transceivers: FakeRtpTransceiver[] = [];
  readonly senders: FakeRtpSender[] = [];
  readonly remoteDescriptions: RTCSessionDescriptionInit[] = [];
  readonly localDescriptions: RTCSessionDescriptionInit[] = [];
  readonly addedIceCandidates: Array<RTCIceCandidateInit | undefined> = [];
  closed = false;
  failRemoteDescription = false;
  /** Test hooks: a pending (possibly rejecting) promise that parks the matching in-flight operation. */
  createOfferGate?: Promise<void>;
  setRemoteDescriptionGate?: Promise<void>;
  emitCandidateDuringSetLocalDescription = false;
  iceConnectionState: RTCIceConnectionState = 'new';
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  statsCandidateType: RTCIceCandidateType = 'srflx';
  readonly createOffer = vi.fn(async () => {
    if (this.createOfferGate) await this.createOfferGate;
    return { type: 'offer', sdp: `offer-${this.id}` };
  });
  readonly setLocalDescription = vi.fn(async (description: RTCSessionDescriptionInit) => {
    if (this.emitCandidateDuringSetLocalDescription) {
      this.onicecandidate?.(makeCandidate('candidate:early 1 udp 1 1.2.3.4 5000 typ host'));
    }
    this.localDescriptions.push(description);
  });
  readonly setRemoteDescription = vi.fn(async (description: RTCSessionDescriptionInit) => {
    if (this.failRemoteDescription) throw new Error('bad sdp');
    if (this.setRemoteDescriptionGate) await this.setRemoteDescriptionGate;
    this.remoteDescriptions.push(description);
  });
  readonly addIceCandidate = vi.fn(async (candidate?: RTCIceCandidateInit | RTCIceCandidate) => {
    this.addedIceCandidates.push(candidate === undefined ? undefined : (candidate as RTCIceCandidateInit));
  });
  readonly setConfiguration = vi.fn();
  readonly getStats = vi.fn(async () => statsReport(this.statsCandidateType, this.senderStats));
  statsPathKnown = true;
  senderStats: {
    qualityLimitationReason?: string;
    framesPerSecond?: number;
    frameWidth?: number;
    frameHeight?: number;
    availableOutgoingBitrateBps?: number;
    selectedLocalCandidateUrl?: string;
    remotePacketsLost?: number;
    remotePacketsReceived?: number;
    bytesSent?: number;
    timestamp?: number;
  } = {};

  constructor(config: RTCConfiguration) {
    this.config = config;
    FakeRTCPeerConnection.instances.push(this);
  }

  get remoteDescription(): RTCSessionDescription | null {
    return (this.remoteDescriptions[this.remoteDescriptions.length - 1] ?? null) as RTCSessionDescription | null;
  }

  addTrack(track: MediaStreamTrack, ...streams: MediaStream[]): RTCRtpSender {
    this.addedTracks.push(track);
    this.addedTrackStreams.push(streams.length > 0 ? streams : undefined);
    const sender = new FakeRtpSender(track);
    this.senders.push(sender);
    return sender as unknown as RTCRtpSender;
  }

  addTransceiver(track: MediaStreamTrack, options?: RTCRtpTransceiverInit): RTCRtpTransceiver {
    this.addedTracks.push(track);
    const transceiver = new FakeRtpTransceiver(track, options);
    this.transceivers.push(transceiver);
    this.senders.push(transceiver.sender);
    return transceiver as unknown as RTCRtpTransceiver;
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

  setStatsPathKnown(known: boolean): void {
    this.statsPathKnown = known;
    this.getStats.mockImplementation(async () => known
      ? statsReport(this.statsCandidateType)
      : new Map() as unknown as RTCStatsReport);
  }
}

function statsReport(
  candidateType: RTCIceCandidateType,
  sender: {
    qualityLimitationReason?: string;
    framesPerSecond?: number;
    frameWidth?: number;
    frameHeight?: number;
    availableOutgoingBitrateBps?: number;
    selectedLocalCandidateUrl?: string;
    remotePacketsLost?: number;
    remotePacketsReceived?: number;
    bytesSent?: number;
    timestamp?: number;
  } = {}
): RTCStatsReport {
  const entries: Array<[string, RTCStats]> = [
    ['transport', { id: 'transport', type: 'transport', timestamp: 1, selectedCandidatePairId: 'pair' } as RTCStats],
    ['pair', {
      id: 'pair', type: 'candidate-pair', timestamp: 1, state: 'succeeded',
      localCandidateId: 'local', remoteCandidateId: 'remote',
      ...(sender.availableOutgoingBitrateBps === undefined
        ? {}
        : { availableOutgoingBitrate: sender.availableOutgoingBitrateBps })
    } as RTCStats],
    ['local', {
      id: 'local', type: 'local-candidate', timestamp: 1, candidateType,
      ...(sender.selectedLocalCandidateUrl === undefined ? {} : { url: sender.selectedLocalCandidateUrl })
    } as RTCStats],
    ['remote', { id: 'remote', type: 'remote-candidate', timestamp: 1, candidateType: 'host' } as RTCStats]
  ];
  if (sender.qualityLimitationReason !== undefined
    || sender.framesPerSecond !== undefined
    || sender.remotePacketsLost !== undefined
    || sender.remotePacketsReceived !== undefined
    || sender.bytesSent !== undefined
    || sender.timestamp !== undefined) {
    entries.push(['outbound', {
      id: 'outbound', type: 'outbound-rtp', timestamp: sender.timestamp ?? 1, kind: 'video',
      ...(sender.qualityLimitationReason !== undefined ? { qualityLimitationReason: sender.qualityLimitationReason } : {}),
      ...(sender.framesPerSecond !== undefined ? { framesPerSecond: sender.framesPerSecond } : {}),
      ...(sender.frameWidth !== undefined ? { frameWidth: sender.frameWidth } : {}),
      ...(sender.frameHeight !== undefined ? { frameHeight: sender.frameHeight } : {}),
      ...(sender.remotePacketsLost !== undefined ? { remotePacketsLost: sender.remotePacketsLost } : {}),
      ...(sender.remotePacketsReceived !== undefined ? { remotePacketsReceived: sender.remotePacketsReceived } : {}),
      ...(sender.remotePacketsLost !== undefined || sender.remotePacketsReceived !== undefined
        ? { remoteId: 'remote-inbound' }
        : {}),
      ...(sender.bytesSent !== undefined ? { bytesSent: sender.bytesSent } : {})
    } as RTCStats]);
    if (sender.remotePacketsLost !== undefined || sender.remotePacketsReceived !== undefined) {
      entries.push(['remote-inbound', {
        id: 'remote-inbound', type: 'remote-inbound-rtp', kind: 'video', timestamp: sender.timestamp ?? 1,
        ...(sender.remotePacketsLost === undefined ? {} : { packetsLost: sender.remotePacketsLost }),
        ...(sender.remotePacketsReceived === undefined ? {} : { packetsReceived: sender.remotePacketsReceived })
      } as RTCStats]);
    }
  }
  return new Map(entries) as unknown as RTCStatsReport;
}

function makeTrack(kind: 'video' | 'audio', settings?: { width?: number; height?: number }): MediaStreamTrack {
  return {
    kind,
    ...(settings === undefined ? {} : { getSettings: () => settings })
  } as unknown as MediaStreamTrack;
}

function makeStream(video = true, audio = true, videoSettings?: { width?: number; height?: number }): MediaStream {
  const videoTracks = video ? [makeTrack('video', videoSettings)] : [];
  const audioTracks = audio ? [makeTrack('audio')] : [];
  return {
    getVideoTracks: () => [...videoTracks],
    getAudioTracks: () => [...audioTracks]
  } as unknown as MediaStream;
}

function videoSender(pc: FakeRTCPeerConnection): FakeRtpSender {
  return pc.senders.find((sender) => sender.track.kind === 'video')!;
}

function senderMaxBitrate(pc: FakeRTCPeerConnection): number | undefined {
  return videoSender(pc).getParameters().encodings[0]?.maxBitrate;
}

const iceServers: RTCIceServer[] = [{ urls: ['stun:stun.example.test:3478'] }];

function makeCandidate(raw: string, sdpMid = '0', sdpMLineIndex = 0): RTCPeerConnectionIceEvent {
  return {
    candidate: {
      toJSON: () => ({ candidate: raw, sdpMid, sdpMLineIndex, usernameFragment: 'ufrag' })
    }
  } as unknown as RTCPeerConnectionIceEvent;
}

function makeHarness(options: {
  onPcCreated?: (pc: FakeRTCPeerConnection) => void;
  iceTransportPolicy?: RTCIceTransportPolicy;
  icePolicyReason?: 'cloudflare-recovery';
  turnProvider?: 'coturn';
  turnCredentialsExpiresAt?: number;
  isRemoteControlEngaged?: (peer: RTCPeerConnection) => boolean;
  allowRelayedControl?: boolean;
  onNativeEncoding?: (diagnostic: NativeEncodingDiagnostic) => void;
} = {}) {
  const signaling: P2pShareSignaling = { sendOffer: vi.fn(), sendIce: vi.fn(), sendBye: vi.fn() };
  const onViewerFallback = vi.fn();
  const onAllViewersClosed = vi.fn();
  const fetchIceServers = vi.fn(async () => options.turnProvider === undefined
    ? iceServers
    : {
      iceServers,
      turnProvider: options.turnProvider,
      ...(options.turnCredentialsExpiresAt === undefined
        ? {}
        : { turnCredentialsExpiresAt: options.turnCredentialsExpiresAt })
    });
  const transportChecks = new Set<() => Promise<void>>();
  const controller = createP2pShareController({
    slug: 'meeting-slug',
    signaling,
    iceTransportPolicy: options.iceTransportPolicy,
    icePolicyReason: options.icePolicyReason,
    allowRelayedControl: options.allowRelayedControl,
    onNativeEncoding: options.onNativeEncoding,
    createPeerConnection: (servers) => {
      const pc = new FakeRTCPeerConnection({ iceServers: servers });
      options.onPcCreated?.(pc);
      return pc as unknown as RTCPeerConnection;
    },
    fetchIceServers,
    scheduleTransportChecks: (check) => {
      transportChecks.add(check);
      return () => transportChecks.delete(check);
    },
    onViewerFallback,
    onAllViewersClosed,
    isRemoteControlEngaged: options.isRemoteControlEngaged
  });
  const runTransportChecks = async () => {
    await Promise.all([...transportChecks].map((check) => check()));
  };
  return { controller, signaling, onViewerFallback, onAllViewersClosed, fetchIceServers, runTransportChecks };
}


const nativeShareOptions: P2pShareOptions = { ...shareOptions, codec: 'auto', nativeCapture: true, encodingEngine: 'native-auto' };
const mediaSdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\n';
const rtpCandidate = { candidate: 'candidate:1 1 udp 123 192.0.2.1 9000 typ host', sdpMLineIndex: 0 };
const ipv6RtpCandidate = { candidate: 'candidate:2 1 udp 456 2606:4700:1::1 9000 typ host', sdpMLineIndex: 0 };
const connectedState = { type: 'state', connectionState: 'connected', iceConnectionState: 'completed',
  iceGatheringState: 'complete', direct: true, localCandidateType: 'host', remoteCandidateType: 'srflx' };

class FakeNativeRtpSocket extends EventTarget {
  readyState = 0;
  deferClose = false;
  protocol = NATIVE_RTP_PROTOCOL;
  bufferedAmount = 0;
  readonly commands: unknown[] = [];

  open(): void { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  receive(message: object): void { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
  send(message: string | ArrayBuffer): void { this.commands.push(typeof message === 'string' ? JSON.parse(message) : message); }
  close(): void { if (this.deferClose) this.readyState = 2; else this.finishClose(); }
  finishClose(): void { this.readyState = 3; this.dispatchEvent(new Event('close')); }
}

function mockNativeRtp(setRawFrameRate?: (rate: 15 | 'full') => Promise<void>, maxVideoHeight?: 1080 | 2160,
  hevcDataChannel?: true, codecs: readonly NativeVideoCodec[] = ['h264', 'h265', 'av1']) {
  const sockets: FakeNativeRtpSocket[] = [];
  const binding = vi.spyOn(nativeCapture, 'getNativeRtpSource').mockReturnValue({
    codecs, signal: new AbortController().signal, setRawFrameRate, maxVideoHeight, hevcDataChannel,
    open: () => { const socket = new FakeNativeRtpSocket(); sockets.push(socket); return socket; }
  });
  return { sockets, binding };
}

const viewers: Peer[] = [
  { identity: 'viewer-1', nickname: 'Ada' },
  { identity: 'viewer-2', nickname: 'Ben' },
  { identity: 'viewer-3', nickname: 'Carol' },
  { identity: 'viewer-4', nickname: 'Dan' }
];

beforeEach(() => {
  FakeRTCPeerConnection.instances = [];
  pcCounter = 0;
  vi.unstubAllGlobals();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('p2p share controller', () => {
  it('prefers the advertised browser audio RED codec for screen audio only and retains plain Opus', async () => {
    const opus = { mimeType: 'audio/opus', clockRate: 48000, channels: 2 };
    const red = { mimeType: 'audio/red', clockRate: 48000, channels: 2 };
    const other = { mimeType: 'audio/PCMU', clockRate: 8000 };
    vi.stubGlobal('RTCRtpSender', { getCapabilities: (kind: string) => ({ codecs: kind === 'audio' ? [opus, red, other] : [] }) });
    let audioOrder: unknown[] = [];
    const { controller } = makeHarness({ onPcCreated: pc => {
      Object.assign(pc, { getTransceivers: () => [...pc.transceivers, {
        sender: pc.senders.find(s => s.track.kind === 'audio'), setCodecPreferences(order: unknown[]) { audioOrder = order; }
      }] });
    } });
    try {
      await controller.start(makeStream(), shareOptions, [viewers[0]]);
      expect(audioOrder).toEqual([red, opus, other]);
      expect(senderMaxBitrate(FakeRTCPeerConnection.instances[0])).toBe(bitrate);
    } finally { await controller.stop(); }
  });

  it('tries NVENC even on a Cloudflare recovery while keeping ICE relay-only and control disabled', async () => {
    const { controller } = makeHarness({ iceTransportPolicy: 'relay', icePolicyReason: 'cloudflare-recovery', turnProvider: 'coturn' });
    const { sockets, binding } = mockNativeRtp();
    try {
      await controller.start(makeStream(true, false), { ...nativeShareOptions, codec: 'h264' }, [viewers[0]]);
      expect(sockets).toHaveLength(1);
      sockets[0].open();
      expect(sockets[0].commands[0]).toMatchObject({ type: 'start', codec: 'h264', remoteControl: false, iceTransportPolicy: 'relay' });
      expect(FakeRTCPeerConnection.instances).toHaveLength(0);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('tries native Android HEVC then native AVC at the selected cap before browser fallback', async () => {
    const { controller, signaling } = makeHarness();
    const sockets: FakeNativeRtpSocket[] = [];
    const stream = makeStream(true, false);
    nativeCapture.registerNativeCaptureTrack(stream.getVideoTracks()[0], {
      platform: 'android', signal: new AbortController().signal, codecs: ['h265', 'h264'],
      open: () => { const socket = new FakeNativeRtpSocket(); sockets.push(socket); return socket; }
    });
    try {
      await controller.start(stream, { ...nativeShareOptions, maxBitrate: 10_000_000 }, viewers.slice(0, 1));
      sockets[0].open();
      expect(sockets[0].commands[0]).toMatchObject({ type: 'start', codec: 'h265', maxBitrate: 10_000_000 });
      sockets[0].receive({ type: 'offer', sdp: mediaSdp });
      const [identity, , generation] = vi.mocked(signaling.sendOffer).mock.lastCall!;
      await controller.handleAnswer(identity, mediaSdp, generation);
      sockets[0].receive({ type: 'error' });
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets[0].readyState).toBe(3);
      sockets[1].open();
      expect(sockets[1].commands[0]).toMatchObject({ type: 'start', codec: 'h264', maxBitrate: 10_000_000 });
      expect(FakeRTCPeerConnection.instances).toHaveLength(0);
    } finally { await controller.stop(); }
  });

  it('sends Android H.264 and device audio natively, isolates peer events and returns to the browser on failure', async () => {
    const { controller, signaling } = makeHarness();
    let receive!: (event: unknown) => void;
    const sent: ClientHostRequest[] = [];
    const host = new NativeClientBridge({
      platform: 'android',
      listen(fn) { receive = fn; return () => {}; },
      send(request) { sent.push(request); queueMicrotask(() => receive({ v: 1, id: request.id, ok: true, result: {} })); }
    });
    const stream = makeStream(true, true);
    const signal = new AbortController();
    nativeCapture.registerNativeCaptureTrack(stream.getVideoTracks()[0], androidScreenSender(host, 'screen', signal.signal, ['h264']));
    const audio = vi.spyOn(ProjectAudioCapture.prototype, 'start');
    const sdp = mediaSdp + 'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n';
    const event = (data: object, sessionId = 'screen') => receive({ v: 1, event: 'capture.sender',
      sessionId, peerId: sent[0].params!.peerId, data });
    const commands = () => sent.map(item => item.params?.command);
    try {
      await controller.setExternalRawVideoDemand?.(false);
      await controller.start(stream, nativeShareOptions, viewers.slice(0, 1));
      await vi.advanceTimersByTimeAsync(0);
      expect(sent[0]).toMatchObject({ method: 'capture.sender', params: { sessionId: 'screen',
        command: { type: 'start', audio: true, codec: 'h264', remoteControl: false, iceServers, maxBitrate: bitrate } } });
      expect(audio).not.toHaveBeenCalled();
      event({ type: 'offer', sdp }, 'previous');
      expect(signaling.sendOffer).not.toHaveBeenCalled();
      event({ type: 'offer', sdp });
      const [identity, offer, generation] = vi.mocked(signaling.sendOffer).mock.lastCall!;
      expect(offer).toContain('a=x-babagan-rtp-video-encoder:android');
      expect(offer).not.toContain('nvenc');
      await controller.handleAnswer(identity, sdp, generation);
      await controller.handleIce(identity, JSON.stringify(rtpCandidate), generation);
      expect(commands()).toContainEqual({ type: 'candidate', candidate: rtpCandidate });
      event(connectedState);
      controller.handleMediaReady(identity, generation);
      expect(commands()).toContainEqual({ type: 'preview', reduce: true });
      event({ type: 'rtc-stats', entries: [{ type: 'outbound-rtp', id: 'v', timestamp: 1200, kind: 'video',
        retransmittedBytesSent: 7600, nackCount: 8 }], maxBitrate: 6400000, maxFramerate: 30 });
      const [source] = await controller.getQualitySources!();
      expect(source.actualVideo).toMatchObject({ codec: 'H264', encoder: 'android' });
      expect(source.report?.get('v')).toMatchObject({ retransmittedBytesSent: 7600, nackCount: 8 });
      expect(source.encoding).toEqual({ maxBitrate: 6400000, maxFramerate: 30 });
      await controller.setExternalRawVideoDemand?.(true);
      expect(commands()).toContainEqual({ type: 'preview', reduce: false });
      event({ type: 'error' });
      await vi.advanceTimersByTimeAsync(0);
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);
      expect(commands()).toContainEqual({ type: 'close' });
      expect(stream.getVideoTracks()[0].readyState).not.toBe('ended');
      event({ type: 'offer', sdp });
      expect(signaling.sendOffer).toHaveBeenCalledTimes(2);
    } finally {
      await controller.stop(); signal.abort(); audio.mockRestore(); host.dispose();
    }
  });

  it('keeps Auto and temporary TURN running until a media-verified selection settles the handover', async () => {
    const { controller, signaling, onViewerFallback } = makeHarness({ onPcCreated: pc => {
      pc.createOffer.mockResolvedValue({ type: 'offer', sdp: mediaSdp });
    } });
    signaling.supportsHandover = () => true;
    const identity = viewers[0].identity;
    try {
      await controller.start(makeStream(), shareOptions, viewers.slice(0, 1));
      const [[, originalOffer, original]] = vi.mocked(signaling.sendOffer).mock.calls;
      expect(originalOffer).toContain('a=x-babagan-handover:1');
      controller.handleHandover(identity, { action: 'prepare', generation: original!, route: 'turn' });
      controller.handleHandover(identity, { action: 'prepare', generation: original!, route: 'turn' });
      await vi.advanceTimersByTimeAsync(0);

      const [primary, relay] = FakeRTCPeerConnection.instances;
      expect(FakeRTCPeerConnection.instances).toHaveLength(2);
      const [, relayOffer, generation] = vi.mocked(signaling.sendOffer).mock.lastCall!;
      expect(relayOffer).toContain('a=x-babagan-ice-route:turn');
      expect(relayOffer).toContain('a=x-babagan-handover-from:' + original);
      await controller.handleIce(identity, JSON.stringify(rtpCandidate), generation);
      await controller.handleAnswer(identity, mediaSdp, generation);
      expect(relay.addedIceCandidates).toEqual([rtpCandidate]);
      expect(primary.addedIceCandidates).toEqual([]);
      expect(primary.remoteDescriptions).toEqual([]);

      controller.handleHandover(identity, { action: 'select', generation: generation! });
      expect(primary.closed).toBe(false);
      relay.statsCandidateType = 'relay';
      relay.setIceConnectionState('connected');
      controller.handleMediaReady(identity, generation);
      controller.handleHandover(identity, { action: 'select', generation: generation!, keepProbing: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.getViewerStates().get(identity)).toBe('turn');
      expect(primary.closed).toBe(false);

      await controller.handleAnswer(identity, mediaSdp, original);
      primary.setIceConnectionState('connected');
      controller.handleMediaReady(identity, original);
      controller.handleHandover(identity, { action: 'select', generation: original! });
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.getViewerStates().get(identity)).toBe('p2p');
      expect(relay.closed).toBe(true);
      expect(primary.closed).toBe(false);
      expect(onViewerFallback).not.toHaveBeenCalled();
    } finally { await controller.stop(); }
  });

  it('runs an independent native IPv4 sender and discards it without closing the selected sender', async () => {
    const { controller, signaling, onViewerFallback } = makeHarness();
    signaling.supportsHandover = () => true;
    const { sockets, binding } = mockNativeRtp();
    const identity = viewers[0].identity;
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, viewers.slice(0, 1));
      sockets[0].open();
      sockets[0].receive({ type: 'offer', sdp: mediaSdp });
      const original = vi.mocked(signaling.sendOffer).mock.lastCall![2]!;
      await controller.handleAnswer(identity, mediaSdp, original);
      sockets[0].receive(connectedState);
      controller.handleMediaReady(identity, original);

      controller.handleHandover(identity, { action: 'prepare', generation: original, route: 'ipv4-direct' });
      await vi.advanceTimersByTimeAsync(0);
      const direct = sockets[1];
      direct.open();
      direct.receive({ type: 'offer', sdp: mediaSdp });
      const [, offer, generation] = vi.mocked(signaling.sendOffer).mock.lastCall!;
      expect(offer).toContain('a=x-babagan-handover-from:' + original);
      expect(sockets[0].readyState).toBe(1);
      await controller.handleIce(identity, JSON.stringify(rtpCandidate), generation);
      await controller.handleAnswer(identity, mediaSdp, generation);
      expect(direct.commands).toContainEqual({ type: 'candidate', candidate: rtpCandidate });
      expect(sockets[0].commands).not.toContainEqual({ type: 'candidate', candidate: rtpCandidate });

      controller.handleHandover(identity, { action: 'select', generation: original });
      expect(direct.readyState).toBe(3);
      expect(sockets[0].readyState).toBe(1);
      expect(controller.getViewerStates().get(identity)).toBe('p2p');
      expect(onViewerFallback).not.toHaveBeenCalled();
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('opens an IPv6-only native quality sender with ICE and verified host punching', async () => {
    const { controller, signaling } = makeHarness();
    signaling.supportsHandover = () => true;
    signaling.supportsQualityHandover = () => true;
    signaling.registerPunch = vi.fn();
    const { sockets, binding } = mockNativeRtp();
    const identity = viewers[0].identity;
    const candidateSdp = mediaSdp + [rtpCandidate, ipv6RtpCandidate].map(({ candidate }) => 'a=' + candidate + '\r\n').join('');
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, viewers.slice(0, 1));
      const [active] = sockets;
      active.open();
      active.receive({ type: 'offer', sdp: candidateSdp });
      const [, originalOffer, original] = vi.mocked(signaling.sendOffer).mock.lastCall!;
      expect(originalOffer).toContain('a=x-babagan-handover-quality:1');
      await controller.handleAnswer(identity, mediaSdp, original);
      active.receive(connectedState);
      controller.handleMediaReady(identity, original);

      controller.refreshIceServers?.({ iceServers: [{ urls: ['turn:relay.test', 'stun:[2606:4700::1]:3478'] }], turnProvider: 'coturn' });
      controller.handleHandover(identity, { action: 'prepare', generation: original!, route: 'ipv6-direct', qualityProbe: true,
        attemptId: '99101010-a101-4101-8101-010101010103' });
      await vi.advanceTimersByTimeAsync(0);
      const direct = sockets[1];
      direct.open();
      expect(active.commands).toContainEqual({ type: 'bitrate', maxBitrate: 4_000_000 });
      expect(direct.commands[0]).toMatchObject({ maxBitrate: 4_000_000,
        iceServers: [{ urls: ['stun:[2606:4700::1]:3478'] }] });
      direct.receive({ type: 'offer', sdp: candidateSdp });
      const [, offer, generation] = vi.mocked(signaling.sendOffer).mock.lastCall!;
      expect(offer).toContain('a=x-babagan-ice-route:ipv6-direct');
      expect(offer).toContain(ipv6RtpCandidate.candidate);
      expect(offer).not.toContain(rtpCandidate.candidate);
      expect(offer).toContain('a=x-babagan-ipv6-punch:1');
      expect(signaling.registerPunch).toHaveBeenCalledTimes(2);
      await controller.handleIce(identity, JSON.stringify(rtpCandidate), generation);
      await controller.handleIce(identity, JSON.stringify(ipv6RtpCandidate), generation);
      await controller.handleAnswer(identity, candidateSdp, generation);
      expect(direct.commands).toContainEqual({ type: 'candidate', candidate: ipv6RtpCandidate });
      expect(direct.commands).not.toContainEqual({ type: 'candidate', candidate: rtpCandidate });
      expect(direct.commands).toContainEqual({ type: 'answer', sdp: mediaSdp + 'a=' + ipv6RtpCandidate.candidate + '\r\n' });
      expect(active.readyState).toBe(1);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('keeps regular ICE candidates off a browser native-only quality probe', async () => {
    const candidateSdp = mediaSdp + 'a=' + rtpCandidate.candidate + '\r\na=end-of-candidates\r\n';
    const { controller, signaling } = makeHarness({ onPcCreated: pc => {
      pc.createOffer.mockResolvedValue({ type: 'offer', sdp: candidateSdp });
    } });
    signaling.supportsHandover = () => true;
    signaling.supportsQualityHandover = () => true;
    signaling.registerPunch = vi.fn();
    const identity = viewers[0].identity;
    try {
      await controller.start(makeStream(), shareOptions, viewers.slice(0, 1));
      const [, , original] = vi.mocked(signaling.sendOffer).mock.lastCall!;
      const [primary] = FakeRTCPeerConnection.instances;
      await controller.handleAnswer(identity, mediaSdp, original);
      primary.setIceConnectionState('connected');
      controller.handleMediaReady(identity, original);
      controller.handleHandover(identity, { action: 'prepare', generation: original!, route: 'ipv4-direct',
        qualityProbe: true, nativeOnly: true, attemptId: '99101010-a101-4101-8101-010101010103' });
      await vi.advanceTimersByTimeAsync(0);

      const [, offer, generation] = vi.mocked(signaling.sendOffer).mock.lastCall!;
      expect(offer).toContain('a=x-babagan-handover-native-only:1');
      expect(offer).not.toContain('a=candidate:');
      expect(offer).not.toContain('a=end-of-candidates');
      const [, alternate] = FakeRTCPeerConnection.instances;
      alternate.onicecandidate?.(makeCandidate(rtpCandidate.candidate));
      expect(signaling.sendIce).not.toHaveBeenCalled();
      await controller.handleIce(identity, JSON.stringify(rtpCandidate), generation);
      await controller.handleAnswer(identity, candidateSdp, generation);
      expect(alternate.addedIceCandidates).toEqual([]);
      expect(alternate.remoteDescriptions[0].sdp).toBe(mediaSdp);
      expect(signaling.registerPunch).toHaveBeenLastCalledWith(identity, generation, 'sharer', offer, expect.any(Object), true);
      expect(primary.closed).toBe(false);
    } finally { await controller.stop(); }
  });

  it('shares one viewer bitrate cap between simultaneous browser routes and restores it after selection', async () => {
    const { controller, signaling } = makeHarness({ onPcCreated: pc => {
      pc.createOffer.mockResolvedValue({ type: 'offer', sdp: mediaSdp });
    } });
    signaling.supportsHandover = () => true;
    signaling.supportsQualityHandover = () => true;
    const [{ identity }] = viewers;
    try {
      await controller.start(makeStream(), shareOptions, viewers.slice(0, 2));
      const generation = vi.mocked(signaling.sendOffer).mock.calls.find(([peer]) => peer === identity)?.[2];
      if (!generation) throw new Error('No offer for the first viewer');
      controller.handleHandover(identity, { action: 'prepare', generation, route: 'ipv6-direct', qualityProbe: true,
        attemptId: '99101010-a101-4101-8101-010101010103' });
      await vi.advanceTimersByTimeAsync(0);

      const [selected, otherViewer, alternate] = FakeRTCPeerConnection.instances;
      expect([selected, otherViewer, alternate].map(senderMaxBitrate)).toEqual([4_000_000, 8_000_000, 4_000_000]);

      controller.handleHandover(identity, { action: 'select', generation });
      await vi.advanceTimersByTimeAsync(0);
      expect(alternate.closed).toBe(true);
      expect([selected, otherViewer].map(senderMaxBitrate)).toEqual([8_000_000, 8_000_000]);
    } finally { await controller.stop(); }
  });

  it('changes the authenticated personal output height by opening a new native peer on the same capture', async () => {
    const { controller, signaling } = makeHarness({ allowRelayedControl: true });
    const { sockets, binding } = mockNativeRtp(undefined, 2160);
    const [{ identity }] = viewers;
    try {
      await controller.start(makeStream(true, false), { ...nativeShareOptions, maxVideoHeight: 1080 }, [viewers[0]]);
      sockets[0].open();
      expect(sockets[0].commands[0]).toMatchObject({ type: 'start', codec: 'av1', maxVideoHeight: 1080 });
      sockets[0].receive({ type: 'offer', sdp: mediaSdp });

      await expect(controller.setPersonalVideoHeight!(identity, 2160)).resolves.toBe(true);
      expect(sockets[0].readyState).toBe(3);
      expect(sockets).toHaveLength(2);
      sockets[1].open();
      expect(sockets[1].commands[0]).toMatchObject({ type: 'start', codec: 'av1', maxVideoHeight: 2160 });
      expect(FakeRTCPeerConnection.instances).toHaveLength(0);
      expect(signaling.sendBye).not.toHaveBeenCalled();
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('exposes the native encoder target and wire estimate through the normal loopback session', async () => {
    const { controller } = makeHarness();
    const { sockets, binding } = mockNativeRtp();
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      const socket = sockets[0];
      socket.open();
      socket.receive({ type: 'offer', sdp: mediaSdp });
      socket.receive({ ...connectedState, selectedAddressFamily: 'IPv6' });
      socket.receive({ type: 'gpu-stats', encoderBitrateBps: 625_664, congestionEstimateBps: 912_000,
        capturedFrames: 108, encodedFrames: 100, encodedBytes: 98_765, encoderAdapterLuid: 'private-adapter' });
      expect((await controller.getQualitySources!())[0]).toMatchObject({
        encoding: { maxBitrate: bitrate },
        ice: { selectedPair: { addressFamily: 'IPv6', localCandidateType: 'host', remoteCandidateType: 'srflx' } },
        nativeRtpStats: { encoderBitrateBps: 625_664, congestionEstimateBps: 912_000, capturedFrames: 108,
          encodedFrames: 100, encodedBytes: 98_765 }
      });
      expect((await controller.getQualitySources!())[0].nativeRtpStats).not.toHaveProperty('encoderAdapterLuid');
      expect(controller.getEncodingDiagnostics!().get(viewers[0].identity)).toMatchObject({
        encoderTargetBitrateBps: 625_664, rtcEstimateBps: 912_000, selectedAddressFamily: 'IPv6'
      });
      socket.receive({ type: 'gpu-stats', encoderBitrateBps: -1, congestionEstimateBps: '900000', capturedFrames: 1.9 });
      expect((await controller.getQualitySources!())[0].nativeRtpStats).toMatchObject({ capturedFrames: 108 });
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('does not create offers for a share that stopped before its initial ICE credentials arrived', async () => {
    const { controller, fetchIceServers, signaling } = makeHarness();
    const waiting = Promise.withResolvers<RTCIceServer[]>();
    fetchIceServers.mockReturnValueOnce(waiting.promise);
    const starting = controller.start(makeStream(), shareOptions, [viewers[0]]);
    expect(fetchIceServers).toHaveBeenCalledOnce();

    await controller.stop();
    waiting.resolve(iceServers);
    await starting;

    expect(FakeRTCPeerConnection.instances).toHaveLength(0);
    expect(signaling.sendOffer).not.toHaveBeenCalled();
  });

  it('does not create a connection for a viewer who left while ICE credentials were pending', async () => {
    const { controller, fetchIceServers, signaling } = makeHarness();
    const waiting = Promise.withResolvers<RTCIceServer[]>();
    fetchIceServers.mockReturnValueOnce(waiting.promise);
    const starting = controller.start(makeStream(), shareOptions, viewers.slice(0, 2));
    expect(fetchIceServers).toHaveBeenCalledOnce();

    controller.handleViewerLeft(viewers[0].identity);
    waiting.resolve(iceServers);
    await starting;

    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    expect(vi.mocked(signaling.sendOffer).mock.calls.map(([identity]) => identity)).toEqual([viewers[1].identity]);
  });

  it('does not replace a newer roster when a delayed manual retry receives ICE credentials', async () => {
    const { controller, fetchIceServers, signaling } = makeHarness();
    const stream = makeStream();
    await controller.start(stream, shareOptions, [viewers[0]]);
    const waiting = Promise.withResolvers<RTCIceServer[]>();
    fetchIceServers.mockReturnValueOnce(waiting.promise);
    const retrying = controller.retryAll([viewers[0]]);

    controller.handleViewerLeft(viewers[0].identity);
    await controller.start(stream, shareOptions, [viewers[1]]);
    const latestPeer = FakeRTCPeerConnection.instances[1];
    waiting.resolve(iceServers);
    await retrying;

    expect(latestPeer.closed).toBe(false);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    expect(vi.mocked(signaling.sendOffer).mock.calls.map(([identity]) => identity)).toEqual([viewers[0].identity, viewers[1].identity]);
  });


  it('does not consume Android sender limits or frame counters on a Windows native share', async () => {
    const { binding, sockets } = mockNativeRtp();
    const { controller, signaling } = makeHarness();
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, viewers.slice(0, 1));
      const [socket] = sockets;
      Object.assign(socket, { limits: { maxBitrate: 300000, maxFramerate: 24 },
        report: new Map([['v', { type: 'outbound-rtp', kind: 'video', framesSent: 300 }]]) });
      socket.open();
      socket.receive({ type: 'offer', sdp: mediaSdp });
      const [identity, offer, generation] = vi.mocked(signaling.sendOffer).mock.calls[0];
      await controller.handleAnswer(identity, mediaSdp, generation);
      socket.receive(connectedState);
      controller.handleMediaReady(identity, generation);
      const [source] = await controller.getQualitySources!();
      expect(offer).toContain('a=x-babagan-rtp-video-encoder:nvenc');
      expect(source.actualVideo?.encoder).toBe('nvenc');
      expect(source.encoding).toEqual({ maxBitrate: bitrate });
      expect(source.report).toBeUndefined();
      expect(await controller.getStatsReports()).toEqual([]);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('keeps Android GPU preview free of loopback input during negotiation, retry and viewer departure', async () => {
    const { controller } = makeHarness();
    const rate = vi.fn<(rate: 15 | 'full') => Promise<void>>().mockResolvedValue(undefined);
    const { binding } = mockNativeRtp(rate);
    const stream = makeStream(true, false);
    const source = nativeCapture.getNativeRtpSource(stream.getVideoTracks()[0])!;
    binding.mockReturnValue({ ...source, platform: 'android', texturePreview: true });
    try {
      await controller.setExternalRawVideoDemand?.(false);
      await controller.start(stream, nativeShareOptions, viewers.slice(0, 1));
      await controller.retryAll(viewers.slice(0, 1));
      controller.handleViewerLeft(viewers[0].identity);
      expect(rate).toHaveBeenCalledWith(15);
      expect(rate).not.toHaveBeenCalledWith('full');
      await controller.setExternalRawVideoDemand?.(true);
      expect(rate).toHaveBeenLastCalledWith('full');
      await controller.setExternalRawVideoDemand?.(false);
      expect(rate).toHaveBeenLastCalledWith(15);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('keeps raw preview leased only for native RTP and restores browser delivery before a fallback offer', async () => {
    let releaseFull!: () => void;
    const fullReady = new Promise<void>(resolve => { releaseFull = resolve; });
    let holdFull = false;
    const setRawFrameRate = vi.fn((rate: 15 | 'full') =>
      holdFull && rate === 'full' ? fullReady : Promise.resolve());
    const { binding, sockets } = mockNativeRtp(setRawFrameRate);
    const { controller, signaling } = makeHarness();
    try {
      await controller.setExternalRawVideoDemand?.(false);
      await controller.start(makeStream(true, false), nativeShareOptions, viewers.slice(0, 2));
      expect(FakeRTCPeerConnection.instances).toHaveLength(0);
      expect(setRawFrameRate).not.toHaveBeenCalledWith(15);
      for (const socket of sockets) { socket.open(); socket.receive({ type: 'offer', sdp: mediaSdp }); }

      const [identity, , generation] = vi.mocked(signaling.sendOffer).mock.calls[0];
      expect(signaling.sendOffer).toHaveBeenCalledWith(identity, expect.stringContaining('a=x-babagan-rtp-video-encoder:nvenc'), generation, expect.any(String));
      expect((await controller.getQualitySources!())[0].actualVideo).toBeUndefined();
      await controller.handleAnswer(identity, mediaSdp, generation);
      sockets[0].receive(connectedState);
      controller.handleMediaReady(identity, generation);
      expect(setRawFrameRate).toHaveBeenLastCalledWith(15);
      expect(controller.getViewerStates().get(identity)).toBe('p2p');
      expect((await controller.getQualitySources!())[0]).toMatchObject({ transport: 'p2p',
        actualVideo: { codec: 'AV1', encoder: 'nvenc', mediaTransport: 'webrtc-rtp' } });

      holdFull = true;
      sockets[1].receive({ type: 'error', message: 'Sender interrupted' });
      await vi.advanceTimersByTimeAsync(0);
      expect(setRawFrameRate).toHaveBeenLastCalledWith('full');
      expect(signaling.sendOffer).toHaveBeenCalledTimes(2);
      expect(sockets[0].readyState).toBe(1);
      expect(sockets[1].readyState).toBe(3);
      releaseFull();
      await vi.advanceTimersByTimeAsync(0);
      expect(signaling.sendOffer).toHaveBeenCalledTimes(3);
      expect(FakeRTCPeerConnection.instances[0].transceivers).toHaveLength(1);

      holdFull = false;
      controller.handleViewerLeft(viewers[1].identity);
      expect(setRawFrameRate).toHaveBeenLastCalledWith(15);
      await controller.setExternalRawVideoDemand?.(true);
      expect(setRawFrameRate).toHaveBeenLastCalledWith('full');
    } finally { releaseFull(); await controller.stop(); binding.mockRestore(); }
  });

  it('limits a generation-bound IPv4 retry to one native viewer and restores TURN for its next route', async () => {
    const {controller, signaling} = makeHarness();
    signaling.supportsRouteRetry = () => true;
    const {sockets, binding} = mockNativeRtp();
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, viewers.slice(0, 2));
      for (const s of sockets) { s.open(); s.receive({type:'offer',sdp:mediaSdp}); }
      const gen = vi.mocked(signaling.sendOffer).mock.calls[0][2]!;
      const mixed = [{urls:['turn:relay.test','stun:stun.test'], username:'u', credential:'pw'}];
      controller.refreshIceServers?.({iceServers:mixed,turnProvider:'coturn'});
      controller.handleRetry(viewers[0].identity,'stale','ipv4-direct');
      expect(sockets).toHaveLength(2);
      controller.handleRetry(viewers[0].identity,gen,'ipv4-direct');
      await vi.advanceTimersByTimeAsync(0);
      const direct=sockets[2];
      direct.open();
      expect(direct.commands[0]).toMatchObject({iceServers:[{urls:['stun:stun.test']}], iceTransportPolicy:'all'});
      expect(sockets[1].readyState).toBe(1);
      direct.receive({type:'offer',sdp:mediaSdp+'a='+ipv6RtpCandidate.candidate+'\r\n'});
      const [,sdp,newGen]=vi.mocked(signaling.sendOffer).mock.lastCall!;
      expect(sdp).toContain('a=x-babagan-ice-route:ipv4-direct');
      expect(sdp).not.toContain(ipv6RtpCandidate.candidate);
      direct.receive({type:'candidate',candidate:ipv6RtpCandidate});
      direct.receive({type:'candidate',candidate:rtpCandidate});
      expect(vi.mocked(signaling.sendIce).mock.calls.map(call=>call[1])).toEqual([JSON.stringify(rtpCandidate)]);
      controller.handleRetry(viewers[0].identity,newGen,'turn');
      await vi.advanceTimersByTimeAsync(0);
      sockets[3].open();
      expect(sockets[3].commands[0]).toMatchObject({iceServers:mixed});
      expect(sockets[1].readyState).toBe(1);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('flushes native RTP candidates in gather order after the offer', async () => {
    const { binding, sockets } = mockNativeRtp();
    const { controller, signaling } = makeHarness();
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      const [socket] = sockets;
      socket.open();
      socket.receive({ type: 'candidate', candidate: rtpCandidate });
      socket.receive({ type: 'candidate', candidate: ipv6RtpCandidate });
      expect(signaling.sendIce).not.toHaveBeenCalled();

      socket.receive({ type: 'offer', sdp: mediaSdp });
      const [identity, offer, generation] = vi.mocked(signaling.sendOffer).mock.calls[0];
      expect(offer).not.toContain('a=x-babagan-ipv6-first:1');
      socket.receive({ type: 'candidate', candidate: null });

      expect(vi.mocked(signaling.sendIce).mock.calls).toEqual([
        [identity, JSON.stringify(rtpCandidate), generation], [identity, JSON.stringify(ipv6RtpCandidate), generation],
        [identity, null, generation]
      ]);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it.each([
    { engine: 'native-auto', codecs: ['av1', 'h265', 'h264'], chosen: 'av1' },
    { engine: 'native-auto', codecs: ['h265', 'h264'], chosen: 'h265' },
    { engine: 'native-hevc-first', codecs: ['av1', 'h265', 'h264'], chosen: 'h265' }
  ] as const)('flushes a WebView2 candidate with an empty MID for $engine using NVENC $chosen', async ({ engine, codecs, chosen }) => {
    const { binding, sockets } = mockNativeRtp(undefined, undefined, undefined, codecs);
    const { controller, signaling } = makeHarness();
    const identity = viewers[0].identity;
    try {
      await controller.start(makeStream(true, false), { ...nativeShareOptions, encodingEngine: engine }, [viewers[0]]);
      const [socket] = sockets;
      socket.open();
      expect(socket.commands[0]).toMatchObject({ type: 'start', codec: chosen });
      socket.receive({ type: 'offer', sdp: mediaSdp });
      const [, , generation] = vi.mocked(signaling.sendOffer).mock.calls[0];
      // WebView2 returns empty strings when constructed from a media index alone.
      await controller.handleIce(identity, JSON.stringify({
        ...rtpCandidate, sdpMid: '', usernameFragment: ''
      }), generation);
      await controller.handleAnswer(identity, mediaSdp.replace('sendonly', 'recvonly'), generation);
      expect(socket.commands.slice(-2)).toEqual([
        { type: 'answer', sdp: mediaSdp.replace('sendonly', 'recvonly') },
        { type: 'candidate', candidate: rtpCandidate }
      ]);
      expect(socket.readyState).toBe(1);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('drops trickle from a retired native codec peer', async () => {
    const { binding, sockets } = mockNativeRtp();
    const { controller, signaling } = makeHarness();
    const identity = viewers[0].identity;
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      const [socket] = sockets;
      socket.open();
      socket.receive({ type: 'offer', sdp: mediaSdp });
      const [, , generation] = vi.mocked(signaling.sendOffer).mock.calls[0];
      await controller.handleAnswer(identity, mediaSdp.replace('video 9', 'video 0'), generation);
      socket.receive({ type: 'candidate', candidate: rtpCandidate });

      expect(sockets).toHaveLength(2);
      expect(signaling.sendIce).not.toHaveBeenCalled();
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it.each(['native-auto', 'native-hevc-first'] as const)('tries the next native codec only when the browser rejects SDP video in %s mode', async engine => {
    const expected = engine === 'native-auto' ? ['av1', 'h265', 'h264'] : ['h265', 'h264', 'av1'];
    const { binding, sockets } = mockNativeRtp();
    const { controller, signaling } = makeHarness();
    const identity = viewers[0].identity;
    try {
      await controller.start(makeStream(true, false), { ...nativeShareOptions, encodingEngine: engine }, [viewers[0]]);
      for (const [index, codec] of expected.entries()) {
        const socket = sockets[index];
        socket.open();
        expect(socket.commands[0]).toMatchObject({ type: 'start', codec, maxBitrate: bitrate, audio: false,
          remoteControl: false, iceServers, iceTransportPolicy: 'all' });
        socket.receive({ type: 'candidate', candidate: rtpCandidate });
        socket.receive({ type: 'offer', sdp: mediaSdp });
        const [, , generation] = vi.mocked(signaling.sendOffer).mock.calls[index];
        await vi.advanceTimersByTimeAsync(750);
        expect(signaling.sendIce).toHaveBeenLastCalledWith(identity, JSON.stringify(rtpCandidate), generation);
        await controller.handleIce(identity, JSON.stringify(rtpCandidate), generation);
        await controller.handleAnswer(identity, mediaSdp, 'stale-generation');
        expect(socket.commands).toHaveLength(1);
        const rejected = index === 1 ? mediaSdp.replace('a=sendonly', 'a=inactive') : mediaSdp.replace('video 9', 'video 0');
        await controller.handleAnswer(identity, rejected, generation);
        expect(socket.readyState).toBe(3);
        expect(socket.commands).toHaveLength(1);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(3);
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);
      expect(FakeRTCPeerConnection.instances[0].transceivers).toHaveLength(1);
      const keys = vi.mocked(signaling.sendOffer).mock.calls.map(([, , generation]) => generation);
      expect(new Set(keys).size).toBe(4);
      expect(new Set(keys.map(key => key?.split('-')[1])).size).toBe(1);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('sends the browser answer before its matching queued trickle candidates', async () => {
    const { binding, sockets } = mockNativeRtp();
    const { controller, signaling } = makeHarness();
    const identity = viewers[0].identity;
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      const socket = sockets[0];
      socket.open();
      socket.receive({ type: 'offer', sdp: mediaSdp });
      const [, , generation] = vi.mocked(signaling.sendOffer).mock.calls[0];
      await controller.handleIce(identity, JSON.stringify(rtpCandidate), 'stale-generation');
      await controller.handleIce(identity, JSON.stringify(rtpCandidate), generation);
      await controller.handleIce(identity, JSON.stringify({ candidate: '', sdpMLineIndex: 0 }), generation);
      await controller.handleIce(identity, null, generation);
      expect(socket.commands).toHaveLength(1);
      await controller.handleAnswer(identity, mediaSdp, generation);
      expect(socket.commands.slice(1)).toEqual([
        { type: 'answer', sdp: mediaSdp },
        { type: 'candidate', candidate: rtpCandidate },
        { type: 'candidate', candidate: null }
      ]);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('delivers an IPv6 trickle candidate identified only by the answer MID to native ICE', async () => {
    const { binding, sockets } = mockNativeRtp();
    const { controller, signaling } = makeHarness();
    const identity = viewers[0].identity;
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      const socket = sockets[0];
      socket.open();
      const offer = mediaSdp + 'a=mid:video0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:data1\r\n';
      socket.receive({ type: 'offer', sdp: offer });
      const generation = vi.mocked(signaling.sendOffer).mock.calls[0][2];
      const answer = offer.replace('sendonly', 'recvonly');
      const ipv6 = { candidate: 'candidate:1 1 udp 2130706431 2001:db8::1 49160 typ host', sdpMid: 'data1' };
      await controller.handleIce(identity, JSON.stringify(ipv6), generation);
      await controller.handleAnswer(identity, answer, generation);
      expect(socket.commands.slice(1)).toEqual([
        { type: 'answer', sdp: answer },
        { type: 'candidate', candidate: { ...ipv6, sdpMLineIndex: 1 } }
      ]);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('announces browser recovery before detaching a native control link when candidate signaling fails', async () => {
    const { binding, sockets } = mockNativeRtp();
    const events: string[] = [];
    const signaling: P2pShareSignaling = { sendOffer: vi.fn(), sendIce: vi.fn(), sendBye: vi.fn() };
    const controller = createP2pShareController({
      slug: 'meeting-slug', signaling, fetchIceServers: async () => iceServers,
      createPeerConnection: servers => new FakeRTCPeerConnection({ iceServers: servers }) as unknown as RTCPeerConnection,
      attachNativeRemoteControl: () => () => { events.push('detach'); },
      onPeerRecovery: () => { events.push('recover'); }
    });
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      const [socket] = sockets;
      socket.open();
      socket.receive({ type: 'offer', sdp: mediaSdp });
      const [identity, , generation] = vi.mocked(signaling.sendOffer).mock.lastCall!;
      await controller.handleAnswer(identity, advertiseRemoteControl(mediaSdp), generation);
      socket.receive(connectedState);
      controller.handleMediaReady(identity, generation);

      socket.bufferedAmount = 100_000;
      await controller.handleIce(identity, JSON.stringify(rtpCandidate), generation);
      await vi.advanceTimersByTimeAsync(0);
      expect(events).toEqual(['recover', 'detach']);
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);
      expect(signaling.sendOffer).toHaveBeenCalledTimes(2);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('retries an established H.264 NVENC peer before resorting to browser encoding', async () => {
    const { binding, sockets } = mockNativeRtp();
    const { controller, signaling } = makeHarness();
    const viewer = viewers[0];
    try {
      await controller.start(makeStream(true, false), { ...nativeShareOptions, codec: 'h264' }, [viewer]);
      const first = sockets[0];
      first.open();
      expect(first.commands[0]).toMatchObject({ type: 'start', codec: 'h264' });
      first.receive({ type: 'offer', sdp: mediaSdp });
      const generation = vi.mocked(signaling.sendOffer).mock.calls[0][2];
      await controller.handleAnswer(viewer.identity, mediaSdp, generation);
      first.receive(connectedState);
      controller.handleMediaReady(viewer.identity, generation);

      controller.handleRetry(viewer.identity, 'stale-generation');
      expect(first.readyState).toBe(1);
      controller.handleRetry(viewer.identity, generation);
      await vi.advanceTimersByTimeAsync(0);
      expect(first.readyState).toBe(3);
      expect(sockets).toHaveLength(2);
      expect(FakeRTCPeerConnection.instances).toHaveLength(0);
      sockets[1].open();
      expect(sockets[1].commands[0]).toMatchObject({ type: 'start', codec: 'h264' });
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('retries a failed live personal NVENC sender before opening browser TURN recovery', async () => {
    const { binding, sockets } = mockNativeRtp();
    const { controller, signaling, onViewerFallback } = makeHarness({
      allowRelayedControl: true, onPcCreated: pc => { pc.createOffer.mockResolvedValue({ type: 'offer', sdp: mediaSdp }); }
    });
    const { identity } = viewers[0];
    signaling.supportsRouteRetry = () => true;
    const relayState = { ...connectedState, direct: false, localCandidateType: 'relay' };
    try {
      await controller.start(makeStream(true, false), { ...nativeShareOptions, codec: 'h264' }, [viewers[0]]);
      sockets[0].open();
      sockets[0].receive({ type: 'offer', sdp: mediaSdp });
      const initial = vi.mocked(signaling.sendOffer).mock.lastCall![2];
      controller.handleRetry(identity, initial, 'turn');
      await vi.advanceTimersByTimeAsync(0);
      sockets[1].open();
      sockets[1].receive({ type: 'offer', sdp: mediaSdp });
      const generation = vi.mocked(signaling.sendOffer).mock.lastCall![2];
      await controller.handleAnswer(identity, mediaSdp, generation);
      sockets[1].receive(relayState);
      controller.handleMediaReady(identity, generation);
      expect(controller.getViewerStates().get(identity)).toBe('turn');

      sockets[1].receive({ type: 'error', message: 'GStreamer sender pipeline error' });
      await vi.advanceTimersByTimeAsync(0);
      expect(FakeRTCPeerConnection.instances).toHaveLength(0);
      expect(sockets).toHaveLength(3);
      sockets[2].open();
      expect(sockets[2].commands[0]).toMatchObject({ type: 'start', codec: 'h264' });
      sockets[2].receive({ type: 'offer', sdp: mediaSdp });
      expect(vi.mocked(signaling.sendOffer).mock.lastCall![1]).toContain('a=x-babagan-ice-route:turn');

      sockets[2].receive({ type: 'error', message: 'GStreamer sender pipeline error' });
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(3);
      const [browser] = FakeRTCPeerConnection.instances;
      expect(browser).toBeDefined();
      expect(vi.mocked(signaling.sendOffer).mock.lastCall![1]).toContain('a=x-babagan-rtp-video-encoder:browser');
      expect(vi.mocked(signaling.sendOffer).mock.lastCall![1]).toContain('a=x-babagan-ice-route:turn');
      browser.setIceConnectionState('failed');
      expect(onViewerFallback).not.toHaveBeenCalled();
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it.each(['no-answer', 'late-ice', 'ice-reconnected'] as const)(
    'keeps the personal AV1 preference across a network retry and TURN handover (%s)', async failure => {
      const { binding, sockets } = mockNativeRtp(undefined, undefined, undefined, ['h264', 'av1']);
      const { controller, signaling } = makeHarness({ allowRelayedControl: true });
      signaling.supportsHandover = () => true;
      const { identity } = viewers[0];
      try {
        await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
        const first = sockets[0];
        first.open();
        first.receive({ type: 'offer', sdp: mediaSdp });
        const generation = vi.mocked(signaling.sendOffer).mock.lastCall![2]!;
        if (failure === 'no-answer') {
          await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS);
        } else {
          await controller.handleAnswer(identity, mediaSdp, generation);
          if (failure === 'ice-reconnected') first.receive(connectedState);
          await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
          if (failure === 'ice-reconnected') first.receive({ ...connectedState, iceConnectionState: 'disconnected' });
          first.receive(connectedState);
          controller.handleRetry(identity, generation);
          await vi.advanceTimersByTimeAsync(0);
        }
        const retry = sockets[1];
        retry.open();
        expect(retry.commands[0]).toMatchObject({ type: 'start', codec: 'av1' });
        retry.receive({ type: 'offer', sdp: mediaSdp });
        const retriedGeneration = vi.mocked(signaling.sendOffer).mock.lastCall![2]!;
        controller.handleHandover(identity, { action: 'prepare', generation: retriedGeneration, route: 'turn' });
        await vi.advanceTimersByTimeAsync(0);
        sockets[2].open();
        expect(sockets[2].commands[0]).toMatchObject({ type: 'start', codec: 'av1' });
        expect(FakeRTCPeerConnection.instances).toHaveLength(0);
      } finally { await controller.stop(); binding.mockRestore(); }
    }
  );

  it('tries a compatible native codec when a connected viewer receives no decodable video', async () => {
    const { binding, sockets } = mockNativeRtp();
    const { controller, signaling } = makeHarness();
    const viewer = viewers[0];
    try {
      await controller.start(makeStream(true, false), { ...nativeShareOptions, encodingEngine: 'native-hevc-first' }, [viewer]);
      sockets[0].open();
      expect(sockets[0].commands[0]).toMatchObject({ type: 'start', codec: 'h265' });
      sockets[0].receive({ type: 'offer', sdp: mediaSdp });
      const generation = vi.mocked(signaling.sendOffer).mock.calls[0][2];
      await controller.handleAnswer(viewer.identity, mediaSdp, generation);
      sockets[0].receive(connectedState);
      await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
      controller.handleRetry(viewer.identity, generation);
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(2);
      sockets[1].open();
      expect(sockets[1].commands[0]).toMatchObject({ type: 'start', codec: 'h264' });
      expect(FakeRTCPeerConnection.instances).toHaveLength(0);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('keeps AV1 through two 8s personal sender start timeouts before the first offer and subsequent TURN handover', async () => {
    const { binding, sockets } = mockNativeRtp();
    const onNativeEncoding = vi.fn();
    const { controller, signaling } = makeHarness({ allowRelayedControl: true, onNativeEncoding });
    signaling.supportsHandover = () => true;
    const { identity } = viewers[0];
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      for (const index of [0, 1]) {
        const socket = sockets[index];
        socket.open();
        expect(socket.commands[0]).toMatchObject({ codec: 'av1' });
        await vi.advanceTimersByTimeAsync(8_000);
        socket.receive({ type: 'error', message: 'Native RTP offer timed out.' });
        await vi.advanceTimersByTimeAsync(0);
        expect(socket.readyState).toBe(3);
      }
      expect(onNativeEncoding).toHaveBeenCalledWith(expect.objectContaining({
        event: 'native-encoder-error', codec: 'av1', reason: 'offer-timeout'
      }));
      expect(signaling.sendOffer).not.toHaveBeenCalled();
      sockets[2].open();
      expect(sockets[2].commands[0]).toMatchObject({ codec: 'av1' });
      await vi.advanceTimersByTimeAsync(7_000);
      sockets[2].receive({ type: 'offer', sdp: mediaSdp });
      const generation = vi.mocked(signaling.sendOffer).mock.lastCall![2]!;
      await controller.handleAnswer(identity, mediaSdp, generation);
      controller.handleHandover(identity, { action: 'prepare', generation, route: 'turn' });
      await vi.advanceTimersByTimeAsync(0);
      sockets[3].open();
      expect(sockets[3].commands[0]).toMatchObject({ codec: 'av1' });
      expect(FakeRTCPeerConnection.instances).toHaveLength(0);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('preserves AV1 and the existing retry limit when the replacement helper times out', async () => {
    const { binding, sockets } = mockNativeRtp();
    const { controller, signaling } = makeHarness({ allowRelayedControl: true });
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      sockets[0].open();
      sockets[0].receive({ type: 'offer', sdp: mediaSdp });
      controller.handleRetry(viewers[0].identity, vi.mocked(signaling.sendOffer).mock.lastCall![2]);
      await vi.advanceTimersByTimeAsync(0);
      sockets[1].open();
      await vi.advanceTimersByTimeAsync(8_000);
      sockets[1].receive({ type: 'error', message: 'Native RTP offer timed out.' });
      await vi.advanceTimersByTimeAsync(0);
      sockets[2].open();
      expect(sockets[2].commands[0]).toMatchObject({ codec: 'av1' });
      sockets[2].receive({ type: 'offer', sdp: mediaSdp });
      await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS);
      expect(sockets).toHaveLength(3);
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it.each([[8_000, 3], [12_000, 2]])('bounds personal startup retries when each helper times out after %d ms', async (delay, attempts) => {
    const { binding, sockets } = mockNativeRtp();
    const { controller } = makeHarness({ allowRelayedControl: true });
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      for (let index = 0; index < attempts; index++) {
        sockets[index].open();
        expect(sockets[index].commands[0]).toMatchObject({ codec: 'av1' });
        await vi.advanceTimersByTimeAsync(delay);
        sockets[index].receive({ type: 'error', message: 'Native RTP offer timed out.' });
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(sockets).toHaveLength(attempts);
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it.each(['local-disconnect', 'ice-setup-error'])('shares the personal helper startup deadline after %s', async failure => {
    const { binding, sockets } = mockNativeRtp();
    const onNativeEncoding = vi.fn();
    const { controller } = makeHarness({ allowRelayedControl: true, onNativeEncoding });
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      sockets[0].open();
      await vi.advanceTimersByTimeAsync(4_000);
      if (failure === 'local-disconnect') sockets[0].finishClose();
      else sockets[0].receive({ type: 'error', message: 'Native RTP ICE setup failed.' });
      await vi.advanceTimersByTimeAsync(0);
      expect(onNativeEncoding).toHaveBeenCalledWith(expect.objectContaining({ event: 'native-encoder-error',
        reason: failure === 'local-disconnect' ? 'local-connection-lost' : 'ice-setup-error' }));
      sockets[1].open();
      expect(sockets[1].commands[0]).toMatchObject({ codec: 'av1' });
      await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_MAX_MS - 4_000);
      expect(sockets[1].readyState).toBe(3);
      expect(sockets).toHaveLength(2);
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('keeps native alternatives for an actual personal encoder pipeline failure before the offer', async () => {
    const { binding, sockets } = mockNativeRtp();
    const { controller } = makeHarness({ allowRelayedControl: true });
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      sockets[0].open();
      sockets[0].receive({ type: 'error', message: 'GStreamer sender pipeline error' });
      await vi.advanceTimersByTimeAsync(0);
      sockets[1].open();
      expect(sockets[1].commands[0]).toMatchObject({ codec: 'h265' });
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('keeps NVENC when the preferred codec fails before sending an offer', async () => {
    const { binding, sockets } = mockNativeRtp();
    const { controller } = makeHarness();
    try {
      await controller.start(makeStream(true, false), { ...nativeShareOptions, encodingEngine: 'native-hevc-first' }, [viewers[0]]);
      sockets[0].open();
      sockets[0].receive({ type: 'error', message: 'Native RTP offer timed out.' });
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(2);
      sockets[1].open();
      expect(sockets[1].commands[0]).toMatchObject({ type: 'start', codec: 'h264' });
      expect(FakeRTCPeerConnection.instances).toHaveLength(0);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('does not reopen native RTP if the viewer leaves during the local socket close handshake', async () => {
    const { binding, sockets } = mockNativeRtp();
    const { controller, signaling } = makeHarness();
    const viewer = viewers[0];
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewer]);
      sockets[0].open();
      sockets[0].receive({ type: 'offer', sdp: mediaSdp });
      const generation = vi.mocked(signaling.sendOffer).mock.calls[0][2];
      sockets[0].deferClose = true;
      const rejecting = controller.handleAnswer(viewer.identity, mediaSdp.replace('video 9', 'video 0'), generation);
      expect(sockets).toHaveLength(1);
      expect(sockets[0].readyState).toBe(2);
      controller.handleViewerLeft(viewer.identity);
      sockets[0].finishClose();
      await rejecting;
      expect(sockets).toHaveLength(1);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it.each([['level-id=93', false], ['level-id=123', true], ['level-id=93;max-recv-level-id=123', true]] as const)(
    'keeps the actual HEVC stream only when the receiver accepts its level (%s)', async (parameters, compatible) => {
      const { binding, sockets } = mockNativeRtp();
      const { controller, signaling } = makeHarness();
      const viewer = viewers[0];
      const hevc = mediaSdp + 'a=rtpmap:96 H265/90000\r\na=fmtp:96 profile-id=1;tier-flag=0;';
      try {
        await controller.start(makeStream(true, false), { ...nativeShareOptions, encodingEngine: 'native-hevc-first' }, [viewer]);
        sockets[0].open();
        sockets[0].receive({ type: 'offer', sdp: hevc + 'level-id=123\r\n' });
        const generation = vi.mocked(signaling.sendOffer).mock.calls[0][2];
        const answer = hevc.replace('sendonly', 'recvonly') + parameters + '\r\n';
        await controller.handleAnswer(viewer.identity, answer, generation);
        if (compatible) {
          expect(sockets).toHaveLength(1);
          expect(sockets[0].commands[1]).toEqual({ type: 'answer', sdp: answer });
        } else {
          expect(sockets).toHaveLength(2);
          sockets[1].open();
          expect(sockets[1].commands[0]).toMatchObject({ type: 'start', codec: 'h264' });
        }
      } finally { await controller.stop(); binding.mockRestore(); }
    }
  );

  it('switches only the viewer requesting HEVC over a data channel and falls back to H.264 if it fails', async () => {
    const { binding, sockets } = mockNativeRtp(undefined, undefined, true);
    const { controller, signaling } = makeHarness();
    const hevc = mediaSdp + 'a=rtpmap:96 H265/90000\r\na=fmtp:96 profile-id=1;level-id=123\r\n';
    const rejected = 'v=0\r\na=x-babagan-hevc-datachannel:1\r\nm=video 0 UDP/TLS/RTP/SAVPF 0\r\n';
    const data = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=sctp-port:5000\r\n';
    const [first, other] = viewers;
    try {
      await controller.start(makeStream(true, false), { ...nativeShareOptions, encodingEngine: 'native-hevc-first' }, [first, other]);
      for (const socket of sockets) {
        socket.open();
        socket.receive({ type: 'offer', sdp: hevc });
      }
      const [[, initialSdp, initialGeneration], [, , otherGeneration]] = vi.mocked(signaling.sendOffer).mock.calls;
      expect(initialSdp).toContain('a=x-babagan-hevc-datachannel:1');
      await controller.handleAnswer(other.identity, hevc, otherGeneration);
      await controller.handleAnswer(first.identity, rejected, initialGeneration);
      expect(sockets).toHaveLength(3);
      expect(sockets[1].readyState).toBe(1);
      const compatible = sockets[2];
      compatible.open();
      expect(compatible.commands[0]).toMatchObject({ type: 'start', codec: 'h265', hevcDataChannel: true });
      compatible.receive({ type: 'offer', sdp: data });
      const [, dataOffer, dataGeneration] = vi.mocked(signaling.sendOffer).mock.lastCall!;
      expect(dataOffer).toContain('a=x-babagan-hevc-datachannel:1');
      await controller.handleAnswer(first.identity, data, dataGeneration);
      compatible.receive(connectedState);
      controller.handleMediaReady(first.identity, dataGeneration);
      expect(controller.getEncodingDiagnostics!().get(first.identity)?.actualVideo).toMatchObject({
        codec: 'H265', encoder: 'nvenc', mediaTransport: 'webrtc-datachannel'
      });

      compatible.receive({ type: 'error', message: 'HEVC viewer rejected the video configuration.' });
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(4);
      sockets[3].open();
      expect(sockets[3].commands[0]).toMatchObject({ type: 'start', codec: 'h264' });
      expect(sockets[3].commands[0]).not.toHaveProperty('hevcDataChannel');
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('keeps using RTP after rejecting an HEVC offer in automatic mode', async () => {
    const { binding, sockets } = mockNativeRtp(undefined, undefined, true);
    const { controller, signaling } = makeHarness();
    const [viewer] = viewers;
    const rejected = 'v=0\r\na=x-babagan-hevc-datachannel:1\r\nm=video 0 UDP/TLS/RTP/SAVPF 0\r\n';
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewer]);
      for (let i = 0; i < 2; i++) {
        sockets[i].open();
        sockets[i].receive({ type: 'offer', sdp: mediaSdp });
        const [, offer, generation] = vi.mocked(signaling.sendOffer).mock.lastCall!;
        expect(offer).not.toContain('a=x-babagan-hevc-datachannel:1');
        await controller.handleAnswer(viewer.identity, rejected, generation);
      }
      sockets[2].open();
      expect(sockets[2].commands[0]).toMatchObject({ codec: 'h264' });
      expect(sockets[2].commands[0]).not.toHaveProperty('hevcDataChannel');
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('retains selected audio with one encoder for bundled native RTP offers', async () => {
    const { binding, sockets } = mockNativeRtp();
    const startAudio = vi.spyOn(ProjectAudioCapture.prototype, 'start').mockResolvedValue(undefined);
    const { controller, signaling } = makeHarness();
    const stream = makeStream();
    try {
      await controller.start(stream, nativeShareOptions, viewers.slice(0, 2));
      expect(startAudio).toHaveBeenCalledExactlyOnceWith(stream.getAudioTracks()[0]);
      const offer = mediaSdp + 'm=audio 0 UDP/TLS/RTP/SAVPF 111\r\na=bundle-only\r\na=sendonly\r\n';
      for (const socket of sockets) {
        socket.open();
        expect(socket.commands[0]).toMatchObject({ audio: true });
        socket.receive({ type: 'offer', sdp: offer });
      }
      expect(signaling.sendOffer).toHaveBeenCalledTimes(2);
      const [identity, , generation] = vi.mocked(signaling.sendOffer).mock.calls[0];
      const answer = offer.replace('audio 0', 'audio 9').replace('a=bundle-only\r\n', '').replaceAll('a=sendonly', 'a=recvonly');
      await controller.handleAnswer(identity, answer, generation);
      expect(sockets[0].commands[1]).toEqual({ type: 'answer', sdp: answer });
      expect(FakeRTCPeerConnection.instances).toHaveLength(0);
    } finally { await controller.stop(); binding.mockRestore(); startAudio.mockRestore(); }
  });

  it('absorbs short local Opus backpressure in order, expires stale audio and never flushes after close', () => {
    const socket = new FakeNativeRtpSocket();
    const peer = new NativeRtpPeer({ codecs: ['av1'], signal: new AbortController().signal, open: () => socket },
      { codec: 'av1', maxBitrate: bitrate, audio: true, remoteControl: true, iceServers, iceTransportPolicy: 'all' },
      { offer: vi.fn(), candidate: vi.fn(), state: vi.fn(), error: vi.fn() });
    const packet = (n: number) => peer.audio(Uint8Array.of(n).buffer, n * 20_000);
    const played = () => socket.commands.slice(1).map(frame => new Uint8Array(frame as ArrayBuffer)[8]);
    socket.open();
    try {
      socket.bufferedAmount = 5000;
      packet(1);
      vi.advanceTimersByTime(20);
      packet(2);
      expect(played()).toEqual([]);
      socket.bufferedAmount = 0;
      vi.advanceTimersByTime(10);
      expect(played()).toEqual([1, 2]);
      socket.bufferedAmount = 5000;
      packet(3);
      vi.advanceTimersByTime(80);
      socket.bufferedAmount = 0;
      packet(7);
      expect(played()).toEqual([1, 2, 7]);
      socket.receive({ type: 'gpu-stats', encodedFrames: 18, audioRedActive: true, audioInboxDrops: 2 });
      expect(peer.getVideoStats()).toMatchObject({ audioRedActive: true, audioInboxDrops: 2, audioSocketDrops: 1 });
      socket.bufferedAmount = 5000;
      packet(8);
      peer.close();
      socket.bufferedAmount = 0;
      vi.advanceTimersByTime(100);
      expect(played()).toEqual([1, 2, 7]);
    } finally { peer.close(); }
  });

  it('requires a verified direct pair and connected ICE before forwarding native control payloads', () => {
    const socket = new FakeNativeRtpSocket();
    const peer = new NativeRtpPeer({ codecs: ['av1'], signal: new AbortController().signal, open: () => socket },
      { codec: 'av1', maxBitrate: bitrate, audio: true, remoteControl: true, iceServers, iceTransportPolicy: 'all' },
      { offer: vi.fn(), candidate: vi.fn(), state: vi.fn(), error: vi.fn() });
    const message = vi.fn();
    const refresh = vi.fn();
    peer.control.subscribe(message, refresh);
    socket.open();
    socket.receive({ type: 'control-state', state: 'open' });
    const request = { type: 'control', message: '{"type":"request"}' };
    socket.receive(request);
    expect(message).not.toHaveBeenCalled();
    socket.receive(connectedState);
    socket.receive(request);
    expect(message).toHaveBeenCalledOnce();
    expect(peer.control.available()).toBe(true);

    socket.receive({ ...connectedState, localCandidateType: 'relay' });
    socket.receive(request);
    expect(peer.control.available()).toBe(false);
    socket.receive({ ...connectedState, iceConnectionState: 'disconnected' });
    socket.receive(request);
    expect(message).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledTimes(4);

    const timestamp = 1_796_000_000_000_000;
    peer.audio(new Uint8Array([0xf8, 0xff, 0xfe]).buffer, timestamp);
    const frame = socket.commands[1] as ArrayBuffer;
    expect(new DataView(frame).getBigUint64(0)).toBe(BigInt(timestamp));
    expect([...new Uint8Array(frame, 8)]).toEqual([0xf8, 0xff, 0xfe]);
    socket.bufferedAmount = 4097;
    peer.audio(new Uint8Array([0xf8, 0xff, 0xfe]).buffer, timestamp + 20_000);
    expect(socket.commands).toHaveLength(2);
    peer.close();
  });

  it('does not offer a personal D3D11 carrier as browser video before the real fallback track is ready', async () => {
    const { controller, signaling } = makeHarness();
    const { sockets, binding } = mockNativeRtp();
    const source = nativeCapture.getNativeRtpSource({} as MediaStreamTrack)!;
    const ready = Promise.withResolvers<MediaStreamTrack>();
    const captureFallback = vi.fn(() => ready.promise);
    binding.mockReturnValue({ ...source, openBrowserVideo: captureFallback });
    const frame = { kind: 'video', readyState: 'live', getSettings: () => ({ width: 1920, height: 1080 }) } as MediaStreamTrack;
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      const socket = sockets[0];
      socket.open();
      socket.receive({ type: 'offer', sdp: mediaSdp });
      expect(captureFallback).not.toHaveBeenCalled();
      socket.receive({ type: 'error', message: 'Original video encoder stopped' });
      await vi.waitFor(() => expect(captureFallback).toHaveBeenCalledOnce());
      const fallback = FakeRTCPeerConnection.instances[0];
      expect(fallback.createOffer).not.toHaveBeenCalled();
      ready.resolve(frame);
      await vi.waitFor(() => expect(fallback.createOffer).toHaveBeenCalledOnce());
      expect(videoSender(fallback).track).toBe(frame);
      expect(signaling.sendOffer).toHaveBeenCalledTimes(2);
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('uses browser RTP when a legacy helper only advertises NVENC DataChannel support', async () => {
    const legacyOpen = vi.fn();
    const binding = vi.spyOn(nativeCapture, 'getNativeNvencSource').mockReturnValue({
      width: 1920, height: 1080, codecs: ['av1'], signal: new AbortController().signal, open: legacyOpen
    });
    const { controller } = makeHarness();
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);
      expect(FakeRTCPeerConnection.instances[0].transceivers).toHaveLength(1);
      expect(legacyOpen).not.toHaveBeenCalled();
    } finally { await controller.stop(); binding.mockRestore(); }
  });

  it('migrates an obsolete Project engine setting to browser RTP before publishing', async () => {
    const { controller } = makeHarness();
    try {
      const oldEngine = 'project' as NonNullable<P2pShareOptions['encodingEngine']>;
      await controller.start(makeStream(true, true), { ...shareOptions, encodingEngine: oldEngine }, [viewers[0]]);
      const pc = FakeRTCPeerConnection.instances[0];
      expect(pc.transceivers).toHaveLength(1);
      expect(pc.senders.map(sender => sender.track.kind)).toEqual(['video', 'audio']);
      expect((await controller.getQualitySources!())[0].requestedEngine).toBe('browser');
    } finally { await controller.stop(); }
  });

  it('prefers native RTP when a viewer switches back from SFU to peer delivery', async () => {
    const { binding, sockets } = mockNativeRtp();
    const { controller, signaling } = makeHarness();
    const identity = viewers[0].identity;
    try {
      await controller.start(makeStream(true, false), nativeShareOptions, [viewers[0]]);
      sockets[0].open();
      sockets[0].receive({ type: 'offer', sdp: mediaSdp });
      controller.handleViewerLeft(identity);
      expect(sockets[0].readyState).toBe(3);

      controller.handleRetry(identity);
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(2);
      expect(FakeRTCPeerConnection.instances).toHaveLength(0);
      sockets[1].open();
      sockets[1].receive({ type: 'offer', sdp: mediaSdp });
      expect(signaling.sendOffer).toHaveBeenCalledTimes(2);
    } finally { await controller.stop(); binding.mockRestore(); }
  });
  it.each([30, 60])('keeps TURN at the SFU resolution-first policy through %i fps bandwidth pressure and path migration', async frameRate => {
    const { controller, runTransportChecks } = makeHarness({ turnProvider: 'coturn' });
    await controller.start(makeStream(true, true, { width: 1920, height: 1080 }), { ...shareOptions, frameRate }, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay'; pc.setIceConnectionState('connected'); controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getViewerStates().get('viewer-1')).toBe('turn');
    pc.senderStats = { qualityLimitationReason: 'bandwidth', framesPerSecond: 10,
      frameWidth: 1280, frameHeight: 720, availableOutgoingBitrateBps: 1_000_000 };
    for (let i = 0; i < 12; i++) await runTransportChecks();
    expect(videoSender(pc).getParameters()).toMatchObject({ degradationPreference: 'maintain-resolution',
      encodings: [{ maxBitrate: bitrate, maxFramerate: frameRate, scaleResolutionDownBy: 1 }] });
    pc.statsCandidateType = 'srflx'; await runTransportChecks();
    pc.statsCandidateType = 'relay'; await runTransportChecks();
    expect(videoSender(pc).getParameters().degradationPreference).toBe('maintain-resolution');
    expect(videoSender(pc).getParameters().encodings[0].scaleResolutionDownBy).toBe(1);
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    await controller.stop();
  });
  it('does not send a stale offer after stopping during hardware capability detection', async () => {
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=64001f;packetization-mode=1' }] }) });
    let release!: (result: { supported: boolean; powerEfficient: boolean }) => void;
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: () => new Promise(resolve => { release = resolve; }) } });
    const { controller, signaling, onViewerFallback } = makeHarness();
    const starting = controller.start(makeStream(), shareOptions, [viewers[0]]);
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toBeTypeOf('function');
    await controller.stop(); release({ supported: true, powerEfficient: true }); await starting;
    expect(FakeRTCPeerConnection.instances[0].createOffer).not.toHaveBeenCalled();
    expect(signaling.sendOffer).not.toHaveBeenCalled(); expect(onViewerFallback).not.toHaveBeenCalled();
  });
  it('preserves resolution from the first offer before the direct path is classified', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    expect(controller.getViewerStates().get('viewer-1')).toBe('negotiating');
    expect(videoSender(pc).getParameters()).toMatchObject({
      degradationPreference: 'maintain-resolution',
      encodings: [{ maxBitrate: 8_000_000, maxFramerate: 30, scaleResolutionDownBy: 1 }]
    });
  });

  it('retries sender settings after SDP when the browser rejects pre-negotiation parameters', async () => {
    const { controller } = makeHarness({ onPcCreated: (pc) => {
      const add = pc.addTransceiver.bind(pc);
      pc.addTransceiver = (track, options) => {
        const transceiver = add(track, options);
        const sender = transceiver.sender as unknown as FakeRtpSender;
        const write = sender.setParameters.getMockImplementation()!;
        sender.setParameters.mockImplementation(async (parameters: RTCRtpSendParameters) => {
          if (pc.localDescriptions.length === 0) throw new Error('No negotiated encodings yet');
          await write(parameters);
        });
        return transceiver;
      };
    } });
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, [viewers[0]]);
    expect(videoSender(FakeRTCPeerConnection.instances[0]).getParameters()).toMatchObject({
      degradationPreference: 'maintain-resolution',
      encodings: [{ maxBitrate: 8_000_000, scaleResolutionDownBy: 1 }]
    });
  });

  it('preserves negotiated encoding identity and priority when updating a sender', async () => {
    const { controller } = makeHarness();
    const stream = makeStream(true, false, { width: 1728, height: 1080 });
    await controller.start(stream, shareOptions, [viewers[0]]);
    const sender = videoSender(FakeRTCPeerConnection.instances[0]);
    const negotiatedEncoding: RTCRtpEncodingParameters & { networkPriority: string } = {
      ...sender.getParameters().encodings[0], rid: 'screen', active: true,
      priority: 'high', networkPriority: 'high'
    };
    sender.seedParameters({
      ...sender.getParameters(), encodings: [negotiatedEncoding]
    });
    await controller.start(stream, shareOptions, viewers.slice(0, 2));
    expect(sender.getParameters().encodings[0]).toMatchObject({
      rid: 'screen', active: true, priority: 'high', networkPriority: 'high', maxBitrate: 8_000_000
    });
  });

  it('does not send a stale offer when stopped during the post-SDP parameter retry', async () => {
    let enteredWrite = false;
    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const { controller, signaling } = makeHarness({ onPcCreated: (pc) => {
      const add = pc.addTransceiver.bind(pc);
      pc.addTransceiver = (track, options) => {
        const transceiver = add(track, options);
        const sender = transceiver.sender as unknown as FakeRtpSender;
        const write = sender.setParameters.getMockImplementation()!;
        sender.setParameters.mockImplementation(async (parameters: RTCRtpSendParameters) => {
          if (pc.localDescriptions.length === 0) throw new Error('No negotiated encodings yet');
          enteredWrite = true;
          await gate;
          await write(parameters);
        });
        return transceiver;
      };
    } });
    const start = controller.start(makeStream(), shareOptions, [viewers[0]]);
    await vi.waitFor(() => expect(enteredWrite).toBe(true));
    await controller.stop();
    releaseWrite();
    await start;
    expect(signaling.sendOffer).not.toHaveBeenCalled();
  });

  it.each(['bandwidth', 'none', 'cpu'])('repairs a direct 720p layer without waiting for a healthy limitation label (%s)', async (reason: string) => {
    const { controller, runTransportChecks } = makeHarness();
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await runTransportChecks();
    const sender = videoSender(pc);
    sender.seedParameters({
      ...sender.getParameters(), degradationPreference: 'maintain-framerate',
      encodings: [{ maxBitrate: 8_000_000, maxFramerate: 30, scaleResolutionDownBy: 1.5 }]
    });
    pc.senderStats = {
      qualityLimitationReason: reason, framesPerSecond: 30,
      frameWidth: 1152, frameHeight: 720, availableOutgoingBitrateBps: 20_000_000,
      bytesSent: 420_000, timestamp: 1_000
    };
    await runTransportChecks();
    expect(sender.getParameters()).toMatchObject({
      degradationPreference: 'maintain-resolution',
      encodings: [{ maxBitrate: 8_000_000, maxFramerate: 30, scaleResolutionDownBy: 1 }]
    });
  });

  it('detects a direct 720p output even when parameters already request native 1080p', async () => {
    const { controller, runTransportChecks } = makeHarness();
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await runTransportChecks();
    const sender = videoSender(pc);
    const writesBefore = sender.setParameters.mock.calls.length;
    pc.senderStats = { qualityLimitationReason: 'bandwidth', framesPerSecond: 30, frameWidth: 1152, frameHeight: 720 };
    await runTransportChecks();
    expect(sender.setParameters.mock.calls.length).toBeGreaterThan(writesBefore);
    expect(sender.getParameters().encodings[0]?.scaleResolutionDownBy).toBe(1);
  });

  it('automatically rebuilds a stuck direct encoder once without switching transport', async () => {
    const { controller, runTransportChecks } = makeHarness();
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, [viewers[0]]);
    const first = FakeRTCPeerConnection.instances[0];
    first.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await runTransportChecks();
    first.senderStats = { qualityLimitationReason: 'bandwidth', framesPerSecond: 30, frameWidth: 1152, frameHeight: 720 };
    for (let sample = 0; sample < 4; sample += 1) await runTransportChecks();
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    await runTransportChecks();
    await vi.waitFor(() => expect(FakeRTCPeerConnection.instances).toHaveLength(2));
    expect(first.closed).toBe(true);
    const replacement = FakeRTCPeerConnection.instances[1];
    expect(videoSender(replacement).getParameters()).toMatchObject({
      degradationPreference: 'maintain-resolution', encodings: [{ maxBitrate: 8_000_000, scaleResolutionDownBy: 1 }]
    });
    replacement.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    replacement.senderStats = { qualityLimitationReason: 'bandwidth', framesPerSecond: 30, frameWidth: 1152, frameHeight: 720 };
    for (let sample = 0; sample < 12; sample += 1) await runTransportChecks();
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
  });

  it('keeps the remote-control peer alive during in-place repairs and rebuilds it after control ends', async () => {
    let engagedPeer: RTCPeerConnection | undefined;
    const { controller, runTransportChecks } = makeHarness({
      isRemoteControlEngaged: peer => peer === engagedPeer
    });
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, viewers.slice(0, 2));
    const [controlled, other] = FakeRTCPeerConnection.instances;
    engagedPeer = controlled as unknown as RTCPeerConnection;
    controlled.setIceConnectionState('connected');
    other.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    controller.handleMediaReady('viewer-2');
    await runTransportChecks();
    const sender = videoSender(controlled);
    sender.seedParameters({
      ...sender.getParameters(), degradationPreference: 'maintain-framerate',
      encodings: [{ maxBitrate: 4_000_000, maxFramerate: 30, scaleResolutionDownBy: 1.5 }]
    });
    controlled.senderStats = other.senderStats = {
      qualityLimitationReason: 'bandwidth', framesPerSecond: 30, frameWidth: 1152, frameHeight: 720
    };
    for (let sample = 0; sample < 8; sample += 1) await runTransportChecks();
    await vi.waitFor(() => expect(other.closed).toBe(true));
    expect(controlled.closed).toBe(false);
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');
    expect(sender.getParameters()).toMatchObject({
      degradationPreference: 'maintain-resolution', encodings: [{ scaleResolutionDownBy: 1 }]
    });
    expect(FakeRTCPeerConnection.instances).toHaveLength(3);

    engagedPeer = undefined;
    for (let sample = 0; sample < 4; sample += 1) await runTransportChecks();
    expect(controlled.closed).toBe(false);
    await runTransportChecks();
    await vi.waitFor(() => expect(controlled.closed).toBe(true));
    expect(FakeRTCPeerConnection.instances).toHaveLength(4);
  });

  it.each(['ICE credentials', 'fresh stats'] as const)('keeps the peer when consent begins while recovery waits for %s', async stage => {
    let engaged = false;
    const { controller, fetchIceServers, runTransportChecks } = makeHarness({ isRemoteControlEngaged: () => engaged });
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await runTransportChecks();
    pc.senderStats = { qualityLimitationReason: 'bandwidth', framesPerSecond: 30, frameWidth: 1152, frameHeight: 720 };
    for (let sample = 0; sample < 4; sample += 1) await runTransportChecks();

    let enteredRecovery = false;
    let finishRecovery!: () => void;
    const gate = new Promise<void>(resolve => { finishRecovery = resolve; });
    if (stage === 'ICE credentials') {
      fetchIceServers.mockImplementationOnce(async () => { enteredRecovery = true; await gate; return iceServers; });
    } else {
      const report = () => statsReport(pc.statsCandidateType, pc.senderStats);
      pc.getStats.mockImplementationOnce(async () => report())
        .mockImplementationOnce(async () => { enteredRecovery = true; await gate; return report(); });
    }
    await runTransportChecks();
    await vi.waitFor(() => expect(enteredRecovery).toBe(true));
    const statsCalls = pc.getStats.mock.calls.length;
    engaged = true;
    finishRecovery();
    await vi.advanceTimersByTimeAsync(0);
    expect(pc.closed).toBe(false);
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    if (stage === 'ICE credentials') expect(pc.getStats).toHaveBeenCalledTimes(statsCalls);

    engaged = false;
    for (let sample = 0; sample < 5; sample += 1) await runTransportChecks();
    await vi.waitFor(() => expect(pc.closed).toBe(true));
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
  });

  it('does not rebuild a direct encoder while CPU pressure or missing output stats explains the layer', async () => {
    const { controller, runTransportChecks } = makeHarness();
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    pc.senderStats = { qualityLimitationReason: 'cpu', framesPerSecond: 10, frameWidth: 1152, frameHeight: 720 };
    for (let sample = 0; sample < 8; sample += 1) await runTransportChecks();
    pc.senderStats = {};
    for (let sample = 0; sample < 8; sample += 1) await runTransportChecks();
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    expect(videoSender(pc).getParameters().degradationPreference).toBe('maintain-resolution');
  });

  it('preserves the bounded resolution attempt across an automatic negotiation retry', async () => {
    const { controller, runTransportChecks } = makeHarness();
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, [viewers[0]]);
    const first = FakeRTCPeerConnection.instances[0];
    first.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    first.senderStats = { qualityLimitationReason: 'bandwidth', framesPerSecond: 30, frameWidth: 1152, frameHeight: 720 };
    for (let sample = 0; sample < 5; sample += 1) await runTransportChecks();
    await vi.waitFor(() => expect(FakeRTCPeerConnection.instances).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    expect(FakeRTCPeerConnection.instances).toHaveLength(3);
    const replacement = FakeRTCPeerConnection.instances[2];
    replacement.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    replacement.senderStats = { qualityLimitationReason: 'bandwidth', framesPerSecond: 30, frameWidth: 1152, frameHeight: 720 };
    for (let sample = 0; sample < 10; sample += 1) await runTransportChecks();
    expect(FakeRTCPeerConnection.instances).toHaveLength(3);
  });

  it('keeps usable low-resolution media and retries recovery after a temporary credential failure', async () => {
    const { controller, fetchIceServers, runTransportChecks } = makeHarness();
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, [viewers[0]]);
    const first = FakeRTCPeerConnection.instances[0];
    first.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    fetchIceServers.mockRejectedValueOnce(new Error('temporary unavailable'));
    first.senderStats = { qualityLimitationReason: 'bandwidth', framesPerSecond: 30, frameWidth: 1152, frameHeight: 720 };
    for (let sample = 0; sample < 5; sample += 1) await runTransportChecks();
    await vi.waitFor(() => expect(fetchIceServers).toHaveBeenCalledTimes(2));
    expect(first.closed).toBe(false);
    for (let sample = 0; sample < 8; sample += 1) await runTransportChecks();
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    await runTransportChecks();
    await vi.waitFor(() => expect(FakeRTCPeerConnection.instances).toHaveLength(2));
    expect(fetchIceServers).toHaveBeenCalledTimes(3);
  });

  it('retries a failed direct resolution repair on the next sample', async () => {
    const { controller, runTransportChecks } = makeHarness();
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await runTransportChecks();
    const sender = videoSender(pc);
    sender.seedParameters({
      ...sender.getParameters(), degradationPreference: 'maintain-framerate',
      encodings: [{ maxBitrate: 8_000_000, maxFramerate: 30, scaleResolutionDownBy: 1.5 }]
    });
    sender.rejectNextParameterWrite = true;
    pc.senderStats = { qualityLimitationReason: 'bandwidth', framesPerSecond: 30, frameWidth: 1152, frameHeight: 720 };
    await runTransportChecks();
    expect(sender.getParameters().encodings[0]?.scaleResolutionDownBy).toBe(1.5);
    await runTransportChecks();
    expect(sender.getParameters()).toMatchObject({
      degradationPreference: 'maintain-resolution', encodings: [{ scaleResolutionDownBy: 1 }]
    });
  });


  it('creates one PC per viewer with video and audio on the same connection and sends offers', async () => {
    const { controller, signaling, fetchIceServers } = makeHarness();
    const stream = makeStream();

    await controller.start(stream, shareOptions, viewers);

    expect(fetchIceServers).toHaveBeenCalledOnce();
    expect(FakeRTCPeerConnection.instances).toHaveLength(4);
    for (const pc of FakeRTCPeerConnection.instances) {
      expect(pc.config).toEqual({ iceServers });
      expect(pc.addedTracks.map((track) => track.kind)).toEqual(['video', 'audio']);
      expect(pc.transceivers[0]?.options).toEqual(expect.objectContaining({ streams: [stream] }));
      expect(pc.addedTrackStreams).toEqual([[stream]]);
      expect(pc.createOffer).toHaveBeenCalledOnce();
      expect(pc.localDescriptions[0]).toEqual({ type: 'offer', sdp: `offer-${pc.id}` });
    }
    expect(signaling.sendOffer).toHaveBeenCalledTimes(4);
    for (const [index, viewer] of viewers.entries()) {
      expect(signaling.sendOffer).toHaveBeenCalledWith(viewer.identity, `offer-${index}`, expect.any(String), 'coturn');
    }
    for (const viewer of viewers) {
      expect(controller.getViewerStates().get(viewer.identity)).toBe('negotiating');
    }
  });


  it('caps bitrate and frame rate and applies the degradation preference on the video sender only', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);

    const pc = FakeRTCPeerConnection.instances[0];
    const videoSender = pc.senders.find((sender) => sender.track.kind === 'video')!;
    const audioSender = pc.senders.find((sender) => sender.track.kind === 'audio')!;
    expect(videoSender.setParameters).toHaveBeenCalledWith(expect.objectContaining({
      encodings: [{ maxBitrate: bitrate, maxFramerate: 30, scaleResolutionDownBy: 1 }],
      degradationPreference: 'maintain-resolution'
    }));
    expect(audioSender.setParameters).not.toHaveBeenCalled();
  });

  it('applies an aspect-preserving scale for non-16:9 captures', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(true, false, { width: 1600, height: 1200 }), shareOptions, [viewers[0]]);

    const scale = videoSender(FakeRTCPeerConnection.instances[0]).getParameters().encodings[0]?.scaleResolutionDownBy;
    expect(scale).toBeCloseTo(10 / 9, 5);
  });

  it('prefers the selected codec on the video transceiver', async () => {
    const { controller } = makeHarness();
    const capabilities = {
      codecs: [
        { mimeType: 'video/VP8' },
        { mimeType: 'video/rtx' },
        { mimeType: 'video/H264' },
        { mimeType: 'video/red' },
        { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f' },
        { mimeType: 'video/ulpfec' },
        { mimeType: 'video/VP9' }
      ]
    };
    vi.stubGlobal('RTCRtpSender', { getCapabilities: vi.fn(() => capabilities) });

    await controller.start(makeStream(), { ...shareOptions, codec: 'h264' }, [viewers[0]]);

    const pc = FakeRTCPeerConnection.instances[0];
    const videoTransceiver = pc.transceivers.find((transceiver) => transceiver.sender.track.kind === 'video')!;
    expect(videoTransceiver.setCodecPreferences).toHaveBeenCalledWith([
      { mimeType: 'video/H264' },
      { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f' },
      { mimeType: 'video/VP8' },
      { mimeType: 'video/rtx' },
      { mimeType: 'video/red' },
      { mimeType: 'video/ulpfec' },
      { mimeType: 'video/VP9' }
    ]);
  });

  it('leaves codec preferences untouched for the auto codec', async () => {
    const { controller } = makeHarness();
    vi.stubGlobal('RTCRtpSender', {
      getCapabilities: vi.fn(() => ({ codecs: [{ mimeType: 'video/VP8' }] }))
    });

    await controller.start(makeStream(), { ...shareOptions, codec: 'auto' }, [viewers[0]]);

    const pc = FakeRTCPeerConnection.instances[0];
    const videoTransceiver = pc.transceivers.find((transceiver) => transceiver.sender.track.kind === 'video')!;
    expect(videoTransceiver.setCodecPreferences).not.toHaveBeenCalled();
  });

  it.each([false, true])('applies native startup and maximum SDP hints only to native sessions (%s), capped to each viewer budget', async nativeCapture => {
    const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 AV1/90000\r\n';
    const { controller, signaling } = makeHarness({ onPcCreated: pc => { pc.createOffer.mockResolvedValue({ type: 'offer', sdp }); } });
    await controller.start(makeStream(), { ...shareOptions, codec: 'auto', nativeCapture, maxBitrate: 20_000_000 }, viewers);
    const local = FakeRTCPeerConnection.instances[0].localDescriptions[0].sdp!;
    if (nativeCapture) { expect(local).toContain('x-google-start-bitrate=10000;x-google-max-bitrate=10000'); }
    else expect(local).toBe(sdp);
    expect(local).not.toContain('x-google-min-bitrate');
    const advertised = local.replace('v=0\r\n', 'v=0\r\na=x-babagan-rtp-video-encoder:browser\r\n');
    expect(signaling.sendOffer).toHaveBeenCalledWith(viewers[0].identity,
      advertised, expect.any(String), 'coturn');
    await controller.handleAnswer(viewers[0].identity, sdp);
    const remote = FakeRTCPeerConnection.instances[0].remoteDescriptions[0].sdp!;
    expect(remote).toBe(local);
    await controller.stop();
  });

  it.each([['AV1', true], ['AV1', false], ['H264', true], ['VP8', true]] as const)('sends the best common codec %s (AV1 hardware %s) even if the viewer lists VP8 first', async (negotiatedCodec, hardwareAv1) => {
    const av1 = { mimeType: 'video/AV1', clockRate: 90000, sdpFmtpLine: 'profile=0' };
    const high = { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=640032' };
    const vp8 = { mimeType: 'video/VP8', clockRate: 90000 };
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, high, av1] }) });
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: async (config: MediaEncodingConfiguration) => ({
      supported: true, powerEfficient: hardwareAv1 || config.video!.contentType.startsWith('video/H264')
    }) } });
    const answerCodecs = [{ ...vp8, payloadType: 96 }];
    if (negotiatedCodec !== 'VP8') answerCodecs.push({ ...high, payloadType: 98 });
    if (negotiatedCodec === 'AV1') answerCodecs.push({ ...av1, payloadType: 100 });
    const { controller } = makeHarness({ onPcCreated: pc => {
      pc.setRemoteDescription.mockImplementation(async description => {
        pc.remoteDescriptions.push(description);
        const sender = pc.transceivers[0].sender;
        sender.seedParameters({ ...sender.getParameters(), codecs: answerCodecs });
      });
    } });
    await controller.start(makeStream(), { ...shareOptions, nativeCapture: true, codec: 'auto', frameRate: 60 }, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    expect(pc.transceivers[0].setCodecPreferences).toHaveBeenCalledWith(hardwareAv1 ? [av1, high, vp8] : [high, av1, vp8]);
    await controller.handleAnswer(viewers[0].identity, 'answer');
    expect(pc.transceivers[0].sender.getParameters().encodings[0]).toMatchObject({
      codec: !hardwareAv1 ? answerCodecs.find(c => c.mimeType === 'video/H264') : answerCodecs.at(-1), maxBitrate: 8_000_000, maxFramerate: 60
    });
    expect((pc.transceivers[0].sender.getParameters().encodings[0] as RTCRtpEncodingParameters & { scalabilityMode?: string }).scalabilityMode).toBe(negotiatedCodec === 'AV1' && hardwareAv1 ? 'L1T1' : undefined);
    await controller.retryAll([viewers[0]]);
    expect(FakeRTCPeerConnection.instances[1].transceivers[0].setCodecPreferences).toHaveBeenCalledWith(hardwareAv1 ? [av1, high, vp8] : [high, av1, vp8]);
    await controller.stop();
  });

  it('prefers advertised H264 High packetization-mode 1 while retaining all fallbacks', async () => {
    const { controller } = makeHarness();
    const baseline = { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f;packetization-mode=1' };
    const high = { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=64001f;packetization-mode=1' };
    const constrainedHigh = { mimeType: 'video/h264', sdpFmtpLine: 'packetization-mode=1; profile-level-id=640C1F' };
    const highMode0 = { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=64001f;packetization-mode=0' };
    const vp8 = { mimeType: 'video/VP8' };
    const rtx = { mimeType: 'video/rtx' };
    const codecs = [vp8, baseline, rtx, highMode0, high, constrainedHigh];
    vi.stubGlobal('RTCRtpSender', { getCapabilities: vi.fn(() => ({ codecs })) });
    await controller.start(makeStream(), { ...shareOptions, frameRate: 60 }, [viewers[0]]);
    expect(FakeRTCPeerConnection.instances[0].transceivers[0].setCodecPreferences)
      .toHaveBeenCalledWith([high, constrainedHigh, baseline, highMode0, vp8, rtx]);
    expect(codecs).toEqual([vp8, baseline, rtx, highMode0, high, constrainedHigh]);
  });

  it('retains H264 and browser fallback order when High is not advertised', async () => {
    const { controller } = makeHarness();
    const codecs = [
      { mimeType: 'video/VP8' },
      { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f;packetization-mode=1' },
      { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=4d001f;packetization-mode=1' },
      { mimeType: 'video/rtx' }
    ];
    vi.stubGlobal('RTCRtpSender', { getCapabilities: vi.fn(() => ({ codecs })) });
    await controller.start(makeStream(), { ...shareOptions, frameRate: 60 }, [viewers[0]]);
    expect(FakeRTCPeerConnection.instances[0].transceivers[0].setCodecPreferences)
      .toHaveBeenCalledWith([codecs[1], codecs[2], codecs[0], codecs[3]]);
  });

  it('shares the total uplink budget across viewers at the 20 Mbps tier', async () => {
    const { controller } = makeHarness();
    const stream = makeStream();
    const options: P2pShareOptions = { ...shareOptions, maxBitrate: 20_000_000 };
    await controller.start(stream, options, viewers);
    expect(FakeRTCPeerConnection.instances.map(senderMaxBitrate)).toEqual([
      10_000_000, 10_000_000, 10_000_000, 10_000_000
    ]);
    for (const viewer of viewers.slice(1)) controller.handleViewerLeft(viewer.identity);
    await vi.waitFor(() => expect(senderMaxBitrate(FakeRTCPeerConnection.instances[0])).toBe(20_000_000));
  });

  it('adds only the video track when the stream has no audio', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(true, false), shareOptions, [viewers[0]]);

    expect(FakeRTCPeerConnection.instances[0].addedTracks.map((track) => track.kind)).toEqual(['video']);
  });

  it('forwards local trickle candidates and end-of-candidates to signaling', async () => {
    const { controller, signaling } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];

    pc.onicecandidate?.(makeCandidate('candidate:1 1 udp 2122260223 1.2.3.4 5000 typ host'));
    expect(signaling.sendIce).toHaveBeenLastCalledWith(
      'viewer-1',
      JSON.stringify({ candidate: 'candidate:1 1 udp 2122260223 1.2.3.4 5000 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'ufrag' }),
      expect.any(String)
    );

    pc.onicecandidate?.({ candidate: null } as unknown as RTCPeerConnectionIceEvent);
    expect(signaling.sendIce).toHaveBeenLastCalledWith('viewer-1', null, expect.any(String));
  });

  it('trickles both browser address families and the end marker in gather order', async () => {
    const { controller, signaling } = makeHarness({ onPcCreated: pc => {
      pc.createOffer.mockResolvedValue({ type: 'offer', sdp: mediaSdp });
    } });
    try {
      await controller.start(makeStream(true, false), shareOptions, [viewers[0]]);
      const pc = FakeRTCPeerConnection.instances[0];
      const [identity, offer, generation] = vi.mocked(signaling.sendOffer).mock.calls[0];
      expect(offer).not.toContain('a=x-babagan-ipv6-first:1');
      const ipv4 = makeCandidate(rtpCandidate.candidate);
      const ipv6 = makeCandidate(ipv6RtpCandidate.candidate);
      pc.onicecandidate?.(ipv4);
      expect(signaling.sendIce).toHaveBeenCalledExactlyOnceWith(identity, JSON.stringify(ipv4.candidate!.toJSON()), generation);
      pc.onicecandidate?.(ipv6);
      pc.onicecandidate?.({ candidate: null } as RTCPeerConnectionIceEvent);

      expect(vi.mocked(signaling.sendIce).mock.calls).toEqual([
        [identity, JSON.stringify(ipv4.candidate!.toJSON()), generation],
        [identity, JSON.stringify(ipv6.candidate!.toJSON()), generation], [identity, null, generation]
      ]);
    } finally { await controller.stop(); }
  });

  it.each(['ice failure', 'no rendered media'] as const)('offers TURN after a browser IPv4 probe fails with %s', async failure => {
    const { controller, signaling } = makeHarness({ onPcCreated: pc => {
      pc.createOffer.mockResolvedValue({ type: 'offer', sdp: mediaSdp });
    } });
    signaling.supportsRouteRetry = () => true;
    try {
      await controller.start(makeStream(), shareOptions, [viewers[0]]);
      const [identity, , original] = vi.mocked(signaling.sendOffer).mock.lastCall!;
      controller.handleRetry(identity, original, 'ipv4-direct');
      await vi.advanceTimersByTimeAsync(0);
      const [, ipv4Offer, ipv4Generation] = vi.mocked(signaling.sendOffer).mock.lastCall!;
      expect(ipv4Offer).toContain('a=x-babagan-ice-route:ipv4-direct');
      const pc = FakeRTCPeerConnection.instances[1];
      await controller.handleAnswer(identity, mediaSdp, ipv4Generation);
      if (failure === 'ice failure') pc.setIceConnectionState('failed');
      else pc.setIceConnectionState('connected');

      await vi.advanceTimersByTimeAsync(failure === 'ice failure' ? 0 : P2P_ICE_NEGOTIATION_TIMEOUT_MS);
      const [, turnOffer, turnGeneration] = vi.mocked(signaling.sendOffer).mock.lastCall!;
      expect(turnOffer).toContain('a=x-babagan-ice-route:turn');
      expect(turnGeneration).not.toBe(ipv4Generation);
      expect(controller.getViewerStates().get(identity)).toBe('negotiating');
      controller.handleRetry(identity, ipv4Generation, 'ipv4-direct');
      await vi.advanceTimersByTimeAsync(0);
      expect(signaling.sendOffer).toHaveBeenCalledTimes(3);
    } finally { await controller.stop(); }
  });

  it('signals browser ICE immediately on a relay-only connection', async () => {
    const { controller, signaling } = makeHarness({ iceTransportPolicy: 'relay', onPcCreated: pc => {
      pc.createOffer.mockResolvedValue({ type: 'offer', sdp: mediaSdp });
    } });
    try {
      await controller.start(makeStream(true, false), shareOptions, [viewers[0]]);
      const [identity, offer, generation] = vi.mocked(signaling.sendOffer).mock.calls[0];
      expect(offer).not.toContain('a=x-babagan-ipv6-first:1');
      const relay = makeCandidate('candidate:relay 1 udp 1 192.0.2.42 9000 typ relay');
      FakeRTCPeerConnection.instances[0].onicecandidate?.(relay);
      expect(signaling.sendIce).toHaveBeenCalledExactlyOnceWith(identity, JSON.stringify(relay.candidate!.toJSON()), generation);
    } finally { await controller.stop(); }
  });

  it('queues remote candidates until the answer is applied, then flushes them in order', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];

    await controller.handleIce('viewer-1', JSON.stringify({ candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 }));
    await controller.handleIce('viewer-1', JSON.stringify({ candidate: 'candidate:2', sdpMid: '1', sdpMLineIndex: 1 }));
    expect(pc.addIceCandidate).not.toHaveBeenCalled();

    await controller.handleAnswer('viewer-1', 'answer-sdp');

    expect(pc.remoteDescriptions).toEqual([{ type: 'answer', sdp: 'answer-sdp' }]);
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(2);
    expect(pc.addIceCandidate).toHaveBeenNthCalledWith(1, { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 });
    expect(pc.addIceCandidate).toHaveBeenNthCalledWith(2, { candidate: 'candidate:2', sdpMid: '1', sdpMLineIndex: 1 });

    await controller.handleIce('viewer-1', JSON.stringify({ candidate: 'candidate:3', sdpMid: '0', sdpMLineIndex: 0 }));
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(3);
  });

  it('delivers buffered direct candidates before an end marker received while applying the answer', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    const host = { candidate: 'candidate:1 1 udp 2130706431 192.0.2.1 5000 typ host', sdpMid: '0' };
    const srflx = { candidate: 'candidate:2 1 udp 1694498815 203.0.113.2 5001 typ srflx raddr 192.0.2.1 rport 5000', sdpMid: '0' };
    let releaseFirstCandidate!: () => void;
    pc.addIceCandidate.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseFirstCandidate = resolve; }));

    await controller.handleIce('viewer-1', JSON.stringify(host));
    await controller.handleIce('viewer-1', JSON.stringify(srflx));
    const answer = controller.handleAnswer('viewer-1', 'answer-sdp');
    await vi.waitFor(() => expect(pc.addIceCandidate).toHaveBeenCalledWith(host));
    const end = controller.handleIce('viewer-1', null);
    releaseFirstCandidate();
    await Promise.all([answer, end]);

    expect(pc.addIceCandidate.mock.calls.map(([candidate]) => candidate)).toEqual([host, srflx, undefined]);
  });

  it('applies end-of-candidates and bare-string candidates after the answer', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];

    await controller.handleIce('viewer-1', null);
    await controller.handleIce('viewer-1', 'candidate:99 1 udp 1 1.2.3.4 99 typ host');
    await controller.handleAnswer('viewer-1', 'answer-sdp');

    expect(pc.addIceCandidate).toHaveBeenCalledTimes(2);
    expect(pc.addIceCandidate).toHaveBeenNthCalledWith(1, undefined); // end-of-candidates
    expect(pc.addIceCandidate).toHaveBeenNthCalledWith(2, { candidate: 'candidate:99 1 udp 1 1.2.3.4 99 typ host' });
  });

  it('ignores signaling for unknown viewers and for viewers that already fell back', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];

    await controller.handleAnswer('ghost', 'answer-sdp');
    await controller.handleIce('ghost', JSON.stringify({ candidate: 'candidate:1' }));
    expect(pc.remoteDescriptions).toHaveLength(0);
    expect(pc.addIceCandidate).not.toHaveBeenCalled();

    pc.setIceConnectionState('failed');
    expect(controller.getViewerStates().get('viewer-1')).toBe('livekit-fallback');
    await controller.handleAnswer('viewer-1', 'answer-sdp');
    expect(pc.remoteDescriptions).toHaveLength(0);
  });

  it('re-drives the negotiation once with fresh ICE before falling back when ICE never connects', async () => {
    const { controller, onViewerFallback, fetchIceServers } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const firstPc = FakeRTCPeerConnection.instances[0];

    vi.advanceTimersByTime(P2P_ICE_NEGOTIATION_TIMEOUT_MS - 1);
    expect(controller.getViewerStates().get('viewer-1')).toBe('negotiating');
    expect(onViewerFallback).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1); // first deadline → automatic re-drive
    await vi.advanceTimersByTimeAsync(0);

    expect(firstPc.closed).toBe(true);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
    expect(controller.getViewerStates().get('viewer-1')).toBe('negotiating');

    vi.advanceTimersByTime(P2P_ICE_NEGOTIATION_TIMEOUT_MS); // second deadline → fallback
    await vi.advanceTimersByTimeAsync(0);

    expect(controller.getViewerStates().get('viewer-1')).toBe('livekit-fallback');
    expect(onViewerFallback).toHaveBeenCalledWith('viewer-1');
    expect(FakeRTCPeerConnection.instances[1].closed).toBe(true);
  });

  it('extends the negotiation deadline while ICE keeps making progress, capped at the maximum', async () => {
    const { controller, onViewerFallback, fetchIceServers } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];

    // Progress at 7s pushes the first deadline out to 15s.
    vi.advanceTimersByTime(7_000);
    pc.setIceConnectionState('checking');
    vi.advanceTimersByTime(7_000); // 14s: a fixed 8s deadline would have fired at 8s
    expect(controller.getViewerStates().get('viewer-1')).toBe('negotiating');
    expect(onViewerFallback).not.toHaveBeenCalled();
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);

    vi.advanceTimersByTime(1_000); // 15s deadline → automatic re-drive
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
  });

  it('does not re-drive or fall back when the share stops while the refresh is in flight', async () => {
    let resolveFetch!: (servers: RTCIceServer[]) => void;
    const { controller, onViewerFallback, fetchIceServers } = makeHarness();
    fetchIceServers.mockImplementationOnce(async () => iceServers);
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    fetchIceServers.mockImplementationOnce(() => new Promise((resolve) => { resolveFetch = resolve; }));

    vi.advanceTimersByTime(P2P_ICE_NEGOTIATION_TIMEOUT_MS); // auto-retry starts, parks on the fetch
    await controller.stop();
    resolveFetch(iceServers);
    await vi.advanceTimersByTimeAsync(0);

    expect(controller.getViewerStates().size).toBe(0);
    expect(onViewerFallback).not.toHaveBeenCalled();
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
  });

  it('keeps a confirmed connection even if its route stats are still pending when the timeout refresh returns', async () => {
    const { controller, fetchIceServers, signaling } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const peer = FakeRTCPeerConnection.instances[0];
    const refresh = Promise.withResolvers<RTCIceServer[]>();
    const stats = Promise.withResolvers<RTCStatsReport>();
    fetchIceServers.mockReturnValueOnce(refresh.promise);
    peer.getStats.mockReturnValueOnce(stats.promise);
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    expect(fetchIceServers).toHaveBeenCalledTimes(2);

    peer.setIceConnectionState('connected');
    controller.handleMediaReady(viewers[0].identity);
    refresh.resolve(iceServers);
    await vi.advanceTimersByTimeAsync(0);

    expect(peer.closed).toBe(false);
    expect(signaling.sendOffer).toHaveBeenCalledOnce();
    stats.resolve(new Map() as unknown as RTCStatsReport);
    await controller.stop();
  });

  it('marks a viewer p2p only after connected transport and media-ready', async () => {
    const { controller, onViewerFallback } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];

    vi.advanceTimersByTime(7_000);
    pc.setIceConnectionState('connected');

    expect(controller.getViewerStates().get('viewer-1')).toBe('negotiating');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');
    vi.advanceTimersByTime(P2P_ICE_NEGOTIATION_TIMEOUT_MS + 5_000);
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');
    expect(onViewerFallback).not.toHaveBeenCalled();
  });

  it('honors media-ready that arrives before the connected ICE state event', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];

    controller.handleMediaReady('viewer-1');
    expect(controller.getViewerStates().get('viewer-1')).toBe('negotiating');

    pc.setIceConnectionState('connected');
    await vi.waitFor(() => expect(controller.getViewerStates().get('viewer-1')).toBe('p2p'));
  });

  it('applies the selected tier per viewer while the total stays under the uplink budget', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, viewers.slice(0, 3));

    // 3 viewers × 8 Mbps tier = 24 Mbps, which fits under the 40 Mbps budget.
    expect(FakeRTCPeerConnection.instances.map(senderMaxBitrate)).toEqual([
      8_000_000,
      8_000_000,
      8_000_000
    ]);
    expect(FakeRTCPeerConnection.instances.reduce(
      (sum, pc) => sum + (senderMaxBitrate(pc) ?? 0),
      0
    )).toBe(24_000_000);
  });

  it('keeps a 10 Mbps cap for four viewers within the 40 Mbps budget', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), { ...shareOptions, maxBitrate: 10_000_000 }, viewers);

    expect(FakeRTCPeerConnection.instances.map(senderMaxBitrate)).toEqual([
      10_000_000,
      10_000_000,
      10_000_000,
      10_000_000
    ]);
  });

  it('always signals the offer before candidates gathered during setLocalDescription', async () => {
    const { controller, signaling } = makeHarness({
      onPcCreated: (pc) => { pc.emitCandidateDuringSetLocalDescription = true; }
    });

    await controller.start(makeStream(), shareOptions, [viewers[0]]);

    expect(signaling.sendOffer).toHaveBeenCalledOnce();
    expect(signaling.sendIce).toHaveBeenCalledOnce();
    expect(vi.mocked(signaling.sendOffer).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(signaling.sendIce).mock.invocationCallOrder[0]);
  });

  it('rebalances per-viewer caps when viewers join and leave', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    expect(senderMaxBitrate(FakeRTCPeerConnection.instances[0])).toBe(8_000_000);

    await controller.start(makeStream(), shareOptions, viewers.slice(0, 2));
    expect(FakeRTCPeerConnection.instances.map(senderMaxBitrate)).toEqual([8_000_000, 8_000_000]);

    await controller.start(makeStream(), shareOptions, viewers.slice(0, 3));
    expect(FakeRTCPeerConnection.instances.map(senderMaxBitrate)).toEqual([8_000_000, 8_000_000, 8_000_000]);

    controller.handleViewerLeft('viewer-3');
    await vi.waitFor(() => expect(senderMaxBitrate(FakeRTCPeerConnection.instances[0])).toBe(8_000_000));
    expect(senderMaxBitrate(FakeRTCPeerConnection.instances[1])).toBe(8_000_000);
  });

  it('serializes rebalance writes per sender while a second viewer joins', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const firstPc = FakeRTCPeerConnection.instances[0];
    const firstSender = videoSender(firstPc);
    let releaseWrite!: () => void;
    firstSender.setParametersGate = new Promise<void>((resolve) => { releaseWrite = resolve; });

    const joinPromise = controller.start(makeStream(), shareOptions, viewers.slice(0, 2));
    await vi.waitFor(() => expect(firstSender.activeParameterWrites).toBe(1));
    expect(firstSender.setParameters).toHaveBeenLastCalledWith(expect.objectContaining({
      encodings: [expect.objectContaining({ maxBitrate: 8_000_000 })]
    }));

    firstPc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(firstSender.concurrentParameterWrites).toBe(0);

    releaseWrite();
    await joinPromise;
    await vi.advanceTimersByTimeAsync(0);
    expect(senderMaxBitrate(firstPc)).toBe(8_000_000);
    expect(firstSender.concurrentParameterWrites).toBe(0);
  });

  it('keeps sender tuning best-effort and retries on the next rebalance', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const firstPc = FakeRTCPeerConnection.instances[0];
    const firstSender = videoSender(firstPc);
    firstSender.rejectNextParameterWrite = true;

    firstPc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');

    await controller.start(makeStream(), shareOptions, viewers.slice(0, 2));
    expect(FakeRTCPeerConnection.instances.map(senderMaxBitrate)).toEqual([8_000_000, 8_000_000]);
  });

  it('does not increase a session allocation after direct or unknown path classification', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, viewers.slice(0, 2));
    const [direct, unknown] = FakeRTCPeerConnection.instances;
    unknown.setStatsPathKnown(false);

    for (const [index, pc] of [direct, unknown].entries()) {
      pc.setIceConnectionState('connected');
      controller.handleMediaReady(viewers[index].identity);
    }
    await vi.advanceTimersByTimeAsync(0);

    expect([senderMaxBitrate(direct), senderMaxBitrate(unknown)]).toEqual([8_000_000, 8_000_000]);
  });

  it('reallocates a fallen-back viewer budget to the remaining active session', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, viewers.slice(0, 2));
    expect(FakeRTCPeerConnection.instances.map(senderMaxBitrate)).toEqual([8_000_000, 8_000_000]);

    FakeRTCPeerConnection.instances[1].setIceConnectionState('failed');

    await vi.waitFor(() => expect(senderMaxBitrate(FakeRTCPeerConnection.instances[0])).toBe(8_000_000));
  });

  it('reports TURN when the selected candidate pair uses a relay', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');

    controller.handleMediaReady('viewer-1');
    await vi.waitFor(() => expect(controller.getViewerStates().get('viewer-1')).toBe('turn'));
  });






















  it('preserves 1080p in direct P2P mode under bandwidth and frame-rate pressure', async () => {
    const { controller, runTransportChecks } = makeHarness();
    await controller.start(makeStream(true, false, { width: 1920, height: 1080 }), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.waitFor(() => expect(controller.getViewerStates().get('viewer-1')).toBe('p2p'));

    // Initial state: scale is 1
    const initialScale = videoSender(pc).getParameters().encodings[0]?.scaleResolutionDownBy ?? 1;
    expect(initialScale).toBe(1);

    // Sender experiences bandwidth pressure and frame rate drop
    pc.senderStats = {
      availableOutgoingBitrateBps: 800_000,
      qualityLimitationReason: 'bandwidth',
      framesPerSecond: 10,
      bytesSent: 1_000_000,
      timestamp: 1_000
    };
    await runTransportChecks();

    for (let sample = 0; sample < 2; sample += 1) {
      pc.senderStats = {
        availableOutgoingBitrateBps: 800_000,
        qualityLimitationReason: 'bandwidth',
        framesPerSecond: 10,
        bytesSent: 1_000_000 + (sample + 1) * 200_000,
        timestamp: 2_000 + sample * 1_000
      };
      await runTransportChecks();
    }

    // Congestion must not reduce a 1080p source below native resolution.
    const adaptedScale = videoSender(pc).getParameters().encodings[0]?.scaleResolutionDownBy ?? 1;
    expect(adaptedScale).toBe(1);
    expect(videoSender(pc).getParameters().degradationPreference).toBe('maintain-resolution');
  });




  it('tracks selected-pair migration from direct to relay and back to direct', async () => {
    const { controller, runTransportChecks } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.waitFor(() => expect(controller.getViewerStates().get('viewer-1')).toBe('p2p'));

    pc.statsCandidateType = 'relay';
    await runTransportChecks();
    expect(controller.getViewerStates().get('viewer-1')).toBe('turn');

    pc.setStatsPathKnown(false);
    await runTransportChecks();
    expect(controller.getViewerStates().get('viewer-1')).toBe('turn');

    pc.setStatsPathKnown(true);
    pc.statsCandidateType = 'srflx';
    await runTransportChecks();
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');
  });

  it('returns stats for active viewer sessions and omits closed sessions', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0], viewers[1]]);

    expect(await controller.getStatsReports()).toHaveLength(2);
    controller.handleViewerLeft('viewer-1');
    expect(await controller.getStatsReports()).toHaveLength(1);
    await controller.stop();
    expect(await controller.getStatsReports()).toEqual([]);
  });

  it('keeps direct P2P resolution protected during and after pressure', async () => {
    const { controller, runTransportChecks } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0); // session is p2p, monitor armed

    pc.senderStats = { qualityLimitationReason: 'bandwidth', framesPerSecond: 12 };
    await runTransportChecks();
    await runTransportChecks();
    expect(videoSender(pc).getParameters().degradationPreference).toBe('maintain-resolution');

    await runTransportChecks(); // third consecutive starved sample still preserves detail
    expect(videoSender(pc).getParameters().degradationPreference).toBe('maintain-resolution');

    pc.senderStats = { qualityLimitationReason: 'none', framesPerSecond: 30 };
    for (let sample = 0; sample < 4; sample += 1) await runTransportChecks();
    expect(videoSender(pc).getParameters().degradationPreference).toBe('maintain-resolution');

    await runTransportChecks(); // fifth unconstrained sample still preserves detail
    expect(videoSender(pc).getParameters().degradationPreference).toBe('maintain-resolution');
  });

  it('protects resolution when a direct P2P sender reports a 432x270 layer', async () => {
    const { controller, runTransportChecks } = makeHarness();
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.waitFor(() => expect(controller.getViewerStates().get('viewer-1')).toBe('p2p'));

    pc.senderStats = {
      qualityLimitationReason: 'bandwidth',
      framesPerSecond: 30,
      frameWidth: 432,
      frameHeight: 270
    };
    await runTransportChecks();

    expect(videoSender(pc).getParameters().degradationPreference).toBe('maintain-resolution');
  });

  it('protects resolution when a coturn relay sender reports a 432x270 layer', async () => {
    const { controller, runTransportChecks } = makeHarness({ turnProvider: 'coturn' });
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.waitFor(() => expect(controller.getViewerStates().get('viewer-1')).toBe('turn'));

    pc.senderStats = {
      qualityLimitationReason: 'bandwidth',
      framesPerSecond: 30,
      frameWidth: 432,
      frameHeight: 270
    };
    await runTransportChecks();

    expect(videoSender(pc).getParameters().degradationPreference).toBe('maintain-resolution');
  });

  it('keeps the degradation preference when a bandwidth limit does not collapse frame rate', async () => {
    const { controller, runTransportChecks } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);

    pc.senderStats = { qualityLimitationReason: 'bandwidth', framesPerSecond: 28 };
    await runTransportChecks();
    await runTransportChecks();
    await runTransportChecks();

    expect(videoSender(pc).getParameters().degradationPreference).toBe('maintain-resolution');
  });

  it('refreshes cached ICE credentials before use when their TURN expiry is near', async () => {
    const { controller, fetchIceServers } = makeHarness();
    const nearExpiryUsername = `${Math.floor(Date.now() / 1_000) + 5}:viewer-1`;
    fetchIceServers.mockImplementationOnce(async () => [
      { urls: ['turn:turn.example.test:3478'], username: nearExpiryUsername, credential: 'secret' }
    ]);
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    expect(FakeRTCPeerConnection.instances[0].config).toEqual({
      iceServers: [{ urls: ['turn:turn.example.test:3478'], username: nearExpiryUsername, credential: 'secret' }]
    });

    // A second share session reuses the controller cache; the credentials
    // expire within the refresh margin, so they must be refetched instead of
    // silently losing the relay candidates.
    fetchIceServers.mockImplementationOnce(async () => iceServers);
    await controller.start(makeStream(), shareOptions, [viewers[1]]);
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
    expect(FakeRTCPeerConnection.instances[1].config).toEqual({ iceServers });
  });

  it('falls back after ICE stays disconnected for 5 seconds', async () => {
    const { controller, onViewerFallback } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);

    pc.setIceConnectionState('disconnected');
    vi.advanceTimersByTime(P2P_ICE_DISCONNECT_TIMEOUT_MS - 1);
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');
    expect(onViewerFallback).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);

    expect(controller.getViewerStates().get('viewer-1')).toBe('livekit-fallback');
    expect(onViewerFallback).toHaveBeenCalledWith('viewer-1');
    expect(pc.closed).toBe(true);
  });

  it('does not fall back when ICE reconnects within the 5s window', async () => {
    const { controller, onViewerFallback } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);

    pc.setIceConnectionState('disconnected');
    vi.advanceTimersByTime(4_000);
    pc.setIceConnectionState('connected');

    vi.advanceTimersByTime(P2P_ICE_DISCONNECT_TIMEOUT_MS + 5_000);
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');
    expect(onViewerFallback).not.toHaveBeenCalled();
  });

  it('falls back immediately when ICE reaches failed', async () => {
    const { controller, onViewerFallback } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');

    pc.setIceConnectionState('failed');

    expect(controller.getViewerStates().get('viewer-1')).toBe('livekit-fallback');
    expect(onViewerFallback).toHaveBeenCalledWith('viewer-1');
  });


  it('falls back when applying the remote answer fails', async () => {
    const { controller, onViewerFallback } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.failRemoteDescription = true;

    await controller.handleAnswer('viewer-1', 'answer-sdp');

    expect(controller.getViewerStates().get('viewer-1')).toBe('livekit-fallback');
    expect(onViewerFallback).toHaveBeenCalledWith('viewer-1');
  });




  it('restores normal fallback after a TURN recovery negotiates a direct path', async () => {
    const { controller, onViewerFallback } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    pc.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(0);
    const replacement = FakeRTCPeerConnection.instances[1];
    replacement.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');
    replacement.setIceConnectionState('failed');
    expect(onViewerFallback).toHaveBeenCalledExactlyOnceWith('viewer-1');
    await controller.stop();
  });



  it('marks a departed viewer closed without sending a bye and notifies when all viewers are gone', async () => {
    const { controller, signaling, onAllViewersClosed } = makeHarness();
    await controller.start(makeStream(), shareOptions, viewers.slice(0, 2));
    const first = FakeRTCPeerConnection.instances[0];

    controller.handleViewerLeft('viewer-1');

    expect(first.closed).toBe(true);
    expect(controller.getViewerStates().get('viewer-1')).toBe('closed');
    expect(signaling.sendBye).not.toHaveBeenCalled();
    expect(onAllViewersClosed).not.toHaveBeenCalled();

    controller.handleViewerLeft('viewer-2');
    expect(controller.getViewerStates().get('viewer-2')).toBe('closed');
    expect(onAllViewersClosed).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(60_000);
    expect(controller.getViewerStates().get('viewer-1')).toBe('closed'); // no timers left to fire
  });

  it('stops all sessions with a bye for non-closed viewers, clears state, and is idempotent', async () => {
    const { controller, signaling, onViewerFallback } = makeHarness();
    await controller.start(makeStream(), shareOptions, viewers.slice(0, 2));
    const [pcA, pcB] = FakeRTCPeerConnection.instances;
    pcA.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1'); // viewer-1: p2p
    pcB.setIceConnectionState('failed'); // viewer-2: livekit-fallback

    await controller.stop();

    expect(signaling.sendBye).toHaveBeenCalledTimes(2);
    expect(signaling.sendBye).toHaveBeenCalledWith('viewer-1');
    expect(signaling.sendBye).toHaveBeenCalledWith('viewer-2');
    expect(pcA.closed).toBe(true);
    expect(pcB.closed).toBe(true);
    expect(controller.getViewerStates().size).toBe(0);

    await controller.stop(); // idempotent
    expect(signaling.sendBye).toHaveBeenCalledTimes(2);
    expect(onViewerFallback).toHaveBeenCalledTimes(1); // only viewer-2's failed

    vi.advanceTimersByTime(60_000);
    expect(onViewerFallback).toHaveBeenCalledTimes(1);
  });

  it('does not fire a phantom fallback when stop() races an in-flight offer', async () => {
    let rejectCreateOffer!: (reason: Error) => void;
    const offerGate = new Promise<void>((_, reject) => { rejectCreateOffer = reject; });
    const { controller, onViewerFallback } = makeHarness({
      onPcCreated: (pc) => { pc.createOfferGate = offerGate; }
    });

    const startPromise = controller.start(makeStream(), shareOptions, [viewers[0]]);
    await vi.advanceTimersByTimeAsync(0); // PC is created and establishSession parks on createOffer
    const stopPromise = controller.stop();
    rejectCreateOffer(new Error('pc closed'));
    await Promise.all([startPromise, stopPromise]);

    expect(onViewerFallback).not.toHaveBeenCalled();
    expect(controller.getViewerStates().size).toBe(0);
  });

  it('does not fire a phantom fallback when stop() races an in-flight answer', async () => {
    const { controller, onViewerFallback } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];

    let rejectRemoteDescription!: (reason: Error) => void;
    const gate = new Promise<void>((_, reject) => { rejectRemoteDescription = reject; });
    pc.setRemoteDescriptionGate = gate;

    const answerPromise = controller.handleAnswer('viewer-1', 'answer-sdp');
    await controller.stop();
    rejectRemoteDescription(new Error('pc closed'));
    await answerPromise;

    expect(onViewerFallback).not.toHaveBeenCalled();
    expect(controller.getViewerStates().size).toBe(0);
  });

  it('rebuilds negotiating sessions with fresh ICE on reconnect while adding new viewers', async () => {
    const { controller, signaling, fetchIceServers } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    expect(signaling.sendOffer).toHaveBeenCalledTimes(1);
    const oldPc = FakeRTCPeerConnection.instances[0];

    await controller.start(makeStream(), shareOptions, viewers.slice(0, 2), true);

    expect(oldPc.closed).toBe(true);
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
    expect(FakeRTCPeerConnection.instances).toHaveLength(3);
    expect(signaling.sendOffer).toHaveBeenCalledTimes(3); // original + fresh viewer-1 + viewer-2
    expect(signaling.sendOffer).toHaveBeenCalledWith('viewer-1', 'offer-0', expect.any(String), 'coturn');
    expect(signaling.sendOffer).toHaveBeenLastCalledWith('viewer-2', 'offer-2', expect.any(String), 'coturn');
    expect(controller.getViewerStates().get('viewer-1')).toBe('negotiating');
  });

  it('ignores answers, ICE and media-ready from an older negotiation generation', async () => {
    const { controller, signaling } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const oldGeneration = vi.mocked(signaling.sendOffer).mock.calls[0][2]!;

    await controller.start(makeStream(), shareOptions, [viewers[0]], true);
    const newPc = FakeRTCPeerConnection.instances.at(-1)!;
    const newGeneration = vi.mocked(signaling.sendOffer).mock.calls.at(-1)![2]!;
    newPc.setIceConnectionState('connected');

    await controller.handleAnswer('viewer-1', 'old-answer', oldGeneration);
    await controller.handleIce('viewer-1', JSON.stringify({ candidate: 'old-candidate' }), oldGeneration);
    controller.handleMediaReady('viewer-1', oldGeneration);
    expect(newPc.remoteDescriptions).toEqual([]);
    expect(newPc.addedIceCandidates).toEqual([]);
    expect(controller.getViewerStates().get('viewer-1')).toBe('negotiating');

    await controller.handleAnswer('viewer-1', 'new-answer', newGeneration);
    expect(newPc.remoteDescriptions).toEqual([{ type: 'answer', sdp: 'new-answer' }]);
  });

  it('replaces a closed session when the viewer returns in a later roster', async () => {
    const { controller, signaling } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    controller.handleViewerLeft('viewer-1');

    await controller.start(makeStream(), shareOptions, [viewers[0]]);

    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    expect(signaling.sendOffer).toHaveBeenCalledTimes(2);
    expect(controller.getViewerStates().get('viewer-1')).toBe('negotiating');
  });

  it('keeps first media that arrives during a viewer retry credential refresh', async () => {
    const { controller, fetchIceServers, signaling } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    const waiting = Promise.withResolvers<RTCIceServer[]>();
    fetchIceServers.mockReturnValueOnce(waiting.promise);
    controller.handleRetry('viewer-1');
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    waiting.resolve(iceServers);
    await vi.advanceTimersByTimeAsync(0);
    expect(pc.closed).toBe(false);
    expect(signaling.sendOffer).toHaveBeenCalledOnce();
    await controller.stop();
  });

  it('keeps the active TURN connection alive while a viewer retry waits for ICE credentials', async () => {
    const { controller, signaling, fetchIceServers } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    let resolveCredentials!: (servers: RTCIceServer[]) => void;
    fetchIceServers.mockImplementationOnce(() => new Promise((resolve) => { resolveCredentials = resolve; }));

    controller.handleRetry('viewer-1');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pc.closed).toBe(false);
    expect(controller.getViewerStates().get('viewer-1')).toBe('turn');
    expect(signaling.sendOffer).toHaveBeenCalledTimes(1);

    resolveCredentials(iceServers);
    await vi.advanceTimersByTimeAsync(0);
    expect(pc.closed).toBe(true);
    expect(signaling.sendOffer).toHaveBeenCalledTimes(2);
    await controller.stop();
  });

  it('preserves candidate checks and transport monitoring when a viewer retry cannot refresh credentials', async () => {
    const { controller, fetchIceServers, runTransportChecks, onViewerFallback } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    fetchIceServers.mockRejectedValueOnce(new Error('offline'));

    controller.handleRetry('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(pc.closed).toBe(false);
    pc.statsCandidateType = 'srflx';
    await runTransportChecks();
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');
    pc.setIceConnectionState('failed');
    expect(onViewerFallback).toHaveBeenCalledExactlyOnceWith('viewer-1');
    await controller.stop();
  });

  it.each(['leave', 'stop'] as const)('does not revive a viewer retry after %s while credentials are pending', async (action) => {
    const { controller, signaling, fetchIceServers } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    let resolveCredentials!: (servers: RTCIceServer[]) => void;
    fetchIceServers.mockImplementationOnce(() => new Promise((resolve) => { resolveCredentials = resolve; }));
    controller.handleRetry('viewer-1');
    if (action === 'leave') controller.handleViewerLeft('viewer-1');
    else await controller.stop();
    resolveCredentials(iceServers);
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    expect(signaling.sendOffer).toHaveBeenCalledTimes(1);
    await controller.stop();
  });

  it('does not replace a newer TURN recovery when an older viewer retry finally refreshes credentials', async () => {
    const { controller, signaling, fetchIceServers } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    let resolveCredentials!: (servers: RTCIceServer[]) => void;
    fetchIceServers.mockImplementationOnce(() => new Promise((resolve) => { resolveCredentials = resolve; }));
    controller.handleRetry('viewer-1');
    pc.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(0);
    const recovered = FakeRTCPeerConnection.instances[1];
    recovered.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');

    resolveCredentials(iceServers);
    await vi.advanceTimersByTimeAsync(0);
    expect(recovered.closed).toBe(false);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    expect(signaling.sendOffer).toHaveBeenCalledTimes(2);
    await controller.stop();
  });

  it('rebuilds a fallen-back viewer session with fresh credentials and offer on handleRetry', async () => {
    const { controller, signaling, fetchIceServers } = makeHarness();
    await controller.start(makeStream(), shareOptions, viewers.slice(0, 2));
    FakeRTCPeerConnection.instances[1].setIceConnectionState('failed'); // livekit-fallback
    expect(controller.getViewerStates().get('viewer-2')).toBe('livekit-fallback');
    await vi.waitFor(() => expect(senderMaxBitrate(FakeRTCPeerConnection.instances[0])).toBe(8_000_000));
    const oldPc = FakeRTCPeerConnection.instances[1];
    const offersBefore = (signaling.sendOffer as ReturnType<typeof vi.fn>).mock.calls.length;

    controller.handleRetry('viewer-2');
    await vi.waitFor(() => expect(FakeRTCPeerConnection.instances.length).toBeGreaterThan(2));
    const newPc = FakeRTCPeerConnection.instances.at(-1)!;

    expect(oldPc.closed).toBe(true);
    expect(newPc.closed).toBe(false);
    expect(controller.getViewerStates().get('viewer-2')).toBe('negotiating');
    expect([senderMaxBitrate(FakeRTCPeerConnection.instances[0]), senderMaxBitrate(newPc)])
      .toEqual([8_000_000, 8_000_000]);
    expect((signaling.sendOffer as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(offersBefore);
    expect(signaling.sendOffer).toHaveBeenLastCalledWith('viewer-2', expect.any(String), expect.any(String), 'coturn');
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
  });

  it('keeps only the newest retry when credential refreshes overlap', async () => {
    const { controller, signaling, fetchIceServers } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    let resolveFirstRetry!: (servers: RTCIceServer[]) => void;
    let resolveSecondRetry!: (servers: RTCIceServer[]) => void;
    fetchIceServers
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirstRetry = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecondRetry = resolve; }));

    controller.handleRetry('viewer-1');
    controller.handleRetry('viewer-1');
    resolveFirstRetry(iceServers);
    resolveSecondRetry(iceServers);
    await vi.waitFor(() => expect(fetchIceServers).toHaveBeenCalledTimes(3));

    await vi.waitFor(() => expect(signaling.sendOffer).toHaveBeenCalledTimes(2));
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    expect(FakeRTCPeerConnection.instances[0].closed).toBe(true);
    expect(FakeRTCPeerConnection.instances[1].closed).toBe(false);
  });

  it('preserves playing peers on retryAll, asks TURN to probe and replaces only unfinished connections', async () => {
    const { controller, signaling } = makeHarness();
    const sendDirectProbe = vi.fn();
    Object.assign(signaling, { supportsHandover: () => true, sendDirectProbe });
    const roster = viewers.slice(0, 3);
    await controller.start(makeStream(), shareOptions, roster);
    const [direct, relay, waiting] = FakeRTCPeerConnection.instances;
    relay.statsCandidateType = 'relay';
    for (const [i, pc] of [direct, relay].entries()) {
      pc.setIceConnectionState('connected');
      controller.handleMediaReady(roster[i].identity, vi.mocked(signaling.sendOffer).mock.calls[i][2]);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getViewerStates().get('viewer-2')).toBe('turn');
    await controller.retryAll(roster);
    expect(direct.closed).toBe(false);
    expect(relay.closed).toBe(false);
    expect(waiting.closed).toBe(true);
    expect(sendDirectProbe).toHaveBeenCalledExactlyOnceWith('viewer-2', vi.mocked(signaling.sendOffer).mock.calls[1][2]);
    expect(FakeRTCPeerConnection.instances).toHaveLength(4);
    await controller.stop();
  });

  it('does not replace a peer that started playing while retryAll awaited credentials', async () => {
    const { controller, fetchIceServers } = makeHarness();
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    const waiting = Promise.withResolvers<RTCIceServer[]>();
    fetchIceServers.mockReturnValueOnce(waiting.promise);
    const retry = controller.retryAll([viewers[0]]);
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    waiting.resolve(iceServers);
    await retry;
    expect(pc.closed).toBe(false);
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');
    await controller.stop();
  });

  it('re-drives negotiating viewers with fresh credentials and sessions on retryAll', async () => {
    const { controller, signaling, fetchIceServers } = makeHarness();
    await controller.start(makeStream(), shareOptions, viewers.slice(0, 2));
    const oldPcs = [...FakeRTCPeerConnection.instances];
    const offersBefore = (signaling.sendOffer as ReturnType<typeof vi.fn>).mock.calls.length;

    await controller.retryAll(viewers.slice(0, 2));

    expect(oldPcs.every((pc) => pc.closed)).toBe(true);
    expect(FakeRTCPeerConnection.instances.length).toBe(oldPcs.length + 2);
    expect((signaling.sendOffer as ReturnType<typeof vi.fn>).mock.calls.length).toBe(offersBefore + 2);
    expect(controller.getViewerStates().get('viewer-1')).toBe('negotiating');
    expect(controller.getViewerStates().get('viewer-2')).toBe('negotiating');
    expect(FakeRTCPeerConnection.instances.slice(-2).map(senderMaxBitrate)).toEqual([8_000_000, 8_000_000]);
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
    expect(await controller.getQualitySources?.()).toMatchObject([
      { ice: { requestedPolicy: 'all', appliedPolicy: 'all', attemptReason: 'manual' } },
      { ice: { requestedPolicy: 'all', appliedPolicy: 'all', attemptReason: 'manual' } }
    ]);
  });

  it('reports gathering error 701 on only the affected viewer connection', async () => {
    const { controller } = makeHarness();
    await controller.start(makeStream(), shareOptions, viewers.slice(0, 2));
    const pc = FakeRTCPeerConnection.instances[0] as unknown as RTCPeerConnection;

    pc.onicecandidateerror?.({ errorCode: 701 } as RTCPeerConnectionIceErrorEvent);
    const sources = await controller.getQualitySources?.();
    expect(sources?.[0].ice).toMatchObject({ localCandidateErrors: 1, iceServerUnreachableErrors: 1 });
    expect(sources?.[1].ice?.iceServerUnreachableErrors).toBeUndefined();
  });

  it.each(['answer', 'delayed answer', 'rejected answer', 'unsent timeout'] as const)('keeps the current relay peer through a generation-bound ICE restart with %s', async outcome => {
    const restartIce = vi.fn();
    const { controller, runTransportChecks, signaling } = makeHarness({ onPcCreated: pc => {
      Object.assign(pc, { restartIce, iceGatheringState: 'complete', signalingState: 'stable' });
      pc.createOffer.mockResolvedValue({ type: 'offer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' });
    } });
    Object.assign(signaling, { supportsIceRestart: () => true });
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    const [viewer, firstOffer, firstGeneration] = vi.mocked(signaling.sendOffer).mock.calls[0];
    await controller.handleAnswer(viewer, 'first-answer', firstGeneration);
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady(viewer, firstGeneration);
    await runTransportChecks();
    expect(firstOffer).toContain('a=x-babagan-ice-restart:1');
    pc.onicecandidate?.({ candidate: null } as RTCPeerConnectionIceEvent);

    if (outcome === 'unsent timeout') {
      let releaseOffer!: () => void;
      pc.setLocalDescription.mockImplementationOnce(async () => {
        Object.assign(pc, { signalingState: 'have-local-offer' });
        await new Promise<void>(resolve => { releaseOffer = resolve; });
      });
      controller.handleRetry(viewer, firstGeneration);
      await vi.waitFor(() => expect(pc.setLocalDescription).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
      expect(pc.setLocalDescription).toHaveBeenLastCalledWith({ type: 'rollback' });
      Object.assign(pc, { signalingState: 'stable' });
      releaseOffer();
      await vi.advanceTimersByTimeAsync(0);
      expect(signaling.sendOffer).toHaveBeenCalledTimes(1);
      expect(pc.closed).toBe(false);
      expect(controller.getViewerStates().get(viewer)).toBe('turn');
      await controller.stop();
      return;
    }

    controller.handleRetry(viewer, firstGeneration);
    await vi.waitFor(() => expect(signaling.sendOffer).toHaveBeenCalledTimes(2));
    const [, offer, generation] = vi.mocked(signaling.sendOffer).mock.calls[1];
    expect(offer).toContain('a=x-babagan-ice-restart:probe');
    expect(offer).not.toContain('a=x-babagan-ipv6-first:1');
    expect(restartIce).toHaveBeenCalledOnce();
    expect(generation).toBe(firstGeneration + '-restart');
    expect(FakeRTCPeerConnection.instances).toEqual([pc]);

    const direct = { candidate: 'candidate:direct', sdpMid: '0' };
    await controller.handleIce(viewer, JSON.stringify(direct), generation);
    await controller.handleAnswer(viewer, 'stale-answer', firstGeneration);
    expect(pc.addIceCandidate).not.toHaveBeenCalled();
    if (outcome === 'delayed answer') {
      Object.assign(pc, { signalingState: 'have-local-offer' });
      await vi.advanceTimersByTimeAsync(2 * P2P_ICE_NEGOTIATION_TIMEOUT_MS);
      expect(pc.setLocalDescription).not.toHaveBeenCalledWith({ type: 'rollback' });
      expect(pc.closed).toBe(false);
    }
    if (outcome === 'rejected answer') {
      Object.assign(pc, { signalingState: 'have-local-offer' });
      pc.failRemoteDescription = true;
      await controller.handleAnswer(viewer, 'invalid-restart-answer', generation);
      expect(pc.setLocalDescription).not.toHaveBeenCalledWith({ type: 'rollback' });
      expect(pc.addIceCandidate).not.toHaveBeenCalled();
      pc.failRemoteDescription = false;
    }
    await controller.handleAnswer(viewer, 'restart-answer', generation);
    expect(pc.addIceCandidate).toHaveBeenCalledExactlyOnceWith(direct);
    controller.handleRetry(viewer, generation);
    await vi.advanceTimersByTimeAsync(P2P_ICE_NEGOTIATION_TIMEOUT_MS);
    expect(restartIce).toHaveBeenCalledOnce();
    expect(pc.closed).toBe(false);
    expect(controller.getViewerStates().get(viewer)).toBe('turn');
    await controller.stop();
  });

  it('emits state snapshots on subscribe and on every transition', async () => {
    const { controller } = makeHarness();
    const seen: Array<ReadonlyMap<string, ViewerSessionState>> = [];
    const unsubscribe = controller.subscribe((states) => seen.push(states));

    expect(seen).toHaveLength(1); // immediate snapshot
    expect(seen[0].size).toBe(0);

    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    expect(seen.at(-1)?.get('viewer-1')).toBe('negotiating');

    FakeRTCPeerConnection.instances[0].setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.at(-1)?.get('viewer-1')).toBe('p2p');

    unsubscribe();
    FakeRTCPeerConnection.instances[0].setIceConnectionState('failed');
    expect(seen.at(-1)?.get('viewer-1')).toBe('p2p'); // no further emissions after unsubscribe
  });
  it('sends the actual TURN provider with a sharer offer', async () => {
    const sendOffer = vi.fn();
    const coturnIceServers: RTCIceServer[] = [{
      urls: ['turn:turn.example.test:3478'],
      username: 'u',
      credential: 'c'
    }];
    const controller = createP2pShareController({
      slug: 'meeting-slug',
      signaling: { sendOffer, sendIce: vi.fn(), sendBye: vi.fn() },
      fetchIceServers: async () => ({
        iceServers: coturnIceServers,
        turnProvider: 'coturn',
        turnCredentialsExpiresAt: 9_999_999_999
      }),
      createPeerConnection: (servers) =>
        new FakeRTCPeerConnection({ iceServers: servers }) as unknown as RTCPeerConnection
    });

    await controller.start(makeStream(), shareOptions, [{ identity: 'viewer-1', nickname: 'Bob' }]);

    expect(FakeRTCPeerConnection.instances[0]?.config).toEqual({ iceServers: coturnIceServers });
    expect(sendOffer).toHaveBeenCalledWith(
      'viewer-1',
      expect.any(String),
      expect.any(String),
      'coturn'
    );
  });
  it('reports the provider used by each TURN viewer', async () => {
    const { controller } = makeHarness({ turnProvider: 'coturn' });
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');

    await vi.waitFor(() => expect(controller.getViewerStates().get('viewer-1')).toBe('turn'));
    expect(controller.getViewerTurnProviders?.().get('viewer-1')).toBe('coturn');
  });
  it('updates the provider when a direct viewer later migrates to relay', async () => {
    const { controller, runTransportChecks } = makeHarness({ turnProvider: 'coturn' });
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.waitFor(() => expect(controller.getViewerStates().get('viewer-1')).toBe('p2p'));

    const refreshIceServers = (controller as unknown as {
      refreshIceServers(configuration: {
        iceServers: RTCIceServer[];
        turnProvider: 'coturn';
        turnCredentialsExpiresAt?: number;
      }): void;
    }).refreshIceServers;
    refreshIceServers.call(controller, {
      iceServers: [{ urls: ['turn:turn.example.test:3478'] }],
      turnProvider: 'coturn'
    });
    pc.statsCandidateType = 'relay';
    await runTransportChecks();

    expect(controller.getViewerStates().get('viewer-1')).toBe('turn');
    expect(controller.getViewerTurnProviders?.().get('viewer-1')).toBe('coturn');
  });
  it('schedules an active-session credential refresh before expiry', async () => {
    const expiresAt = Math.floor(Date.now() / 1_000) + 61;
    const { controller } = makeHarness({ turnProvider: 'coturn', turnCredentialsExpiresAt: expiresAt });
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];

    await vi.advanceTimersByTimeAsync(2_000);

    expect(pc.setConfiguration).toHaveBeenCalledWith({ iceServers });
  });
  it('retries TURN recovery after a failed credential refresh and resumes decoded media', async () => {
    const { controller, signaling, fetchIceServers, onViewerFallback } = makeHarness({ turnProvider: 'coturn' });
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    fetchIceServers.mockRejectedValueOnce(new Error('offline'));
    pc.setIceConnectionState('failed');
    pc.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchIceServers).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(P2P_ICE_DISCONNECT_TIMEOUT_MS);
    expect(fetchIceServers).toHaveBeenCalledTimes(3);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    const replacement = FakeRTCPeerConnection.instances[1];
    replacement.statsCandidateType = 'relay';
    replacement.setIceConnectionState('connected');
    const generation = vi.mocked(signaling.sendOffer).mock.calls.at(-1)![2];
    controller.handleMediaReady('viewer-1', generation);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getViewerStates().get('viewer-1')).toBe('turn');
    expect(onViewerFallback).not.toHaveBeenCalled();
    await controller.stop();
  });
  it.each(['hardware', 'compatible'] as const)('keeps %s preference when a TURN session is rebuilt after an ICE failure', async encodingPreference => {
    const baseline = { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f;packetization-mode=1' };
    const high = { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=64001f;packetization-mode=1' };
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [baseline, high] }) });
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: async (config: MediaEncodingConfiguration) => ({
      supported: true, powerEfficient: config.video!.contentType.includes('64001f')
    }) } });
    const expected = encodingPreference === 'hardware' ? [high] : [high, baseline];
    const { controller } = makeHarness({ turnProvider: 'coturn' });
    await controller.start(makeStream(), { ...shareOptions, frameRate: 60, encodingPreference }, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getViewerStates().get('viewer-1')).toBe('turn');
    expect(pc.transceivers[0].setCodecPreferences).toHaveBeenCalledWith(expected);
    pc.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    expect(FakeRTCPeerConnection.instances[1].transceivers[0].setCodecPreferences)
      .toHaveBeenCalledWith(expected);
    await controller.stop();
  });
  it.each(['leave', 'stop'] as const)('does not revive TURN recovery after %s', async (action) => {
    const { controller, signaling, fetchIceServers } = makeHarness({ turnProvider: 'coturn' });
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    let resolveCredentials!: (servers: RTCIceServer[]) => void;
    fetchIceServers.mockImplementationOnce(() => new Promise((resolve) => { resolveCredentials = resolve; }));
    pc.setIceConnectionState('failed');
    if (action === 'leave') controller.handleViewerLeft('viewer-1');
    else await controller.stop();
    resolveCredentials(iceServers);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    expect(signaling.sendOffer).toHaveBeenCalledTimes(1);
  });
  it('keeps TURN recovery active when the replacement ICE connection also fails', async () => {
    const { controller, onViewerFallback } = makeHarness({ turnProvider: 'coturn' });
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    pc.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(0);
    FakeRTCPeerConnection.instances[1].setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(P2P_ICE_DISCONNECT_TIMEOUT_MS);
    expect(FakeRTCPeerConnection.instances).toHaveLength(3);
    expect(onViewerFallback).not.toHaveBeenCalled();
    await controller.stop();
  });
  it('retains TURN recovery intent across a failed viewer-requested credential refresh', async () => {
    const { controller, fetchIceServers, onViewerFallback } = makeHarness({ turnProvider: 'coturn' });
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    fetchIceServers.mockRejectedValueOnce(new Error('offline'));
    controller.handleRetry('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    controller.handleRetry('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    FakeRTCPeerConnection.instances[1].setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(P2P_ICE_DISCONNECT_TIMEOUT_MS);
    expect(FakeRTCPeerConnection.instances).toHaveLength(3);
    expect(onViewerFallback).not.toHaveBeenCalled();
    await controller.stop();
  });
  it('keeps transport monitoring when the old TURN connection heals after credential refresh fails', async () => {
    const { controller, fetchIceServers, runTransportChecks } = makeHarness({ turnProvider: 'coturn' });
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.advanceTimersByTimeAsync(0);
    fetchIceServers.mockRejectedValueOnce(new Error('offline'));
    pc.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(0);
    pc.setIceConnectionState('connected');
    pc.statsCandidateType = 'srflx';
    await runTransportChecks();
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');
    await controller.stop();
  });

  it.each(['coturn'] as const)('clears relay sampling when the connection returns to direct P2P (%s)', async (provider: 'coturn') => {
    const { controller, runTransportChecks } = makeHarness({ turnProvider: provider });
    await controller.start(makeStream(true, false, { width: 1728, height: 1080 }), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await runTransportChecks();
    const sender = videoSender(pc);
    sender.seedParameters({
      ...sender.getParameters(), degradationPreference: 'maintain-framerate',
      encodings: [{ maxBitrate: 4_000_000, maxFramerate: 30, scaleResolutionDownBy: 1.5 }]
    });
    pc.statsCandidateType = 'srflx';
    pc.senderStats = { qualityLimitationReason: 'bandwidth', framesPerSecond: 30, frameWidth: 1152, frameHeight: 720 };
    await runTransportChecks();
    expect(controller.getViewerStates().get('viewer-1')).toBe('p2p');
    expect(sender.getParameters()).toMatchObject({
      degradationPreference: 'maintain-resolution',
      encodings: [{ maxBitrate: 8_000_000, scaleResolutionDownBy: 1 }]
    });
  });
  it.each(['coturn'] as const)(
    'rebuilds an established %s TURN viewer when ICE fails',
    async (turnProvider) => {
      const { controller, onViewerFallback } = makeHarness({ turnProvider });
      await controller.start(makeStream(), shareOptions, [viewers[0]]);
      const pc = FakeRTCPeerConnection.instances[0];
      pc.statsCandidateType = 'relay';
      pc.setIceConnectionState('connected');
      controller.handleMediaReady('viewer-1');
      await vi.waitFor(() => expect(controller.getViewerStates().get('viewer-1')).toBe('turn'));

      pc.setIceConnectionState('failed');

      await vi.waitFor(() => expect(FakeRTCPeerConnection.instances).toHaveLength(2));
      expect(controller.getViewerStates().get('viewer-1')).toBe('negotiating');
      expect(onViewerFallback).not.toHaveBeenCalled();
      expect(pc.closed).toBe(true);
    }
  );

  it('rebuilds an established TURN viewer after the disconnect timeout', async () => {
    const { controller, onViewerFallback } = makeHarness({ turnProvider: 'coturn' });
    await controller.start(makeStream(), shareOptions, [viewers[0]]);
    const pc = FakeRTCPeerConnection.instances[0];
    pc.statsCandidateType = 'relay';
    pc.setIceConnectionState('connected');
    controller.handleMediaReady('viewer-1');
    await vi.waitFor(() => expect(controller.getViewerStates().get('viewer-1')).toBe('turn'));

    pc.setIceConnectionState('disconnected');
    await vi.advanceTimersByTimeAsync(P2P_ICE_DISCONNECT_TIMEOUT_MS);

    await vi.waitFor(() => expect(FakeRTCPeerConnection.instances).toHaveLength(2));
    expect(controller.getViewerStates().get('viewer-1')).toBe('negotiating');
    expect(onViewerFallback).not.toHaveBeenCalled();
    expect(pc.closed).toBe(true);
  });

});

describe('computeResolutionScale', () => {
  it('scales oversized captures down to 1080p', () => {
    expect(computeResolutionScale({ width: 2560, height: 1440 })).toBeCloseTo(4 / 3, 5);
    expect(computeResolutionScale({ width: 3840, height: 2160 })).toBe(2);
  });

  it('keeps 1080p detail for a 4:3 capture whose short side exceeds 1080', () => {
    expect(computeResolutionScale({ width: 1600, height: 1200 })).toBeCloseTo(10 / 9, 5);
  });

  it('fits a wide capture to the 1080p bound without forcing a 16:9 output', () => {
    expect(computeResolutionScale({ width: 2560, height: 1080 })).toBeUndefined();
  });

  it('handles portrait captures using portrait bounds', () => {
    expect(computeResolutionScale({ width: 1440, height: 2560 })).toBeCloseTo(4 / 3, 5);
  });

  it('keeps a source below 1080p at its native resolution', () => {
    expect(computeResolutionScale({ width: 1536, height: 864 })).toBeUndefined();
  });

  it('leaves native 1080p and 720p captures unscaled', () => {
    expect(computeResolutionScale({ width: 1920, height: 1080 })).toBeUndefined();
    expect(computeResolutionScale({ width: 1280, height: 720 })).toBeUndefined();
  });

  it('never scales up and tolerates missing dimensions', () => {
    expect(computeResolutionScale({ width: 800, height: 600 })).toBeUndefined();
    // Smaller sources keep all available detail without upscaling.
    expect(computeResolutionScale({ width: 1366, height: 768 })).toBeUndefined();
    expect(computeResolutionScale({})).toBeUndefined();
    expect(computeResolutionScale({ width: 1920 })).toBeUndefined();
  });
});

describe('ice candidate serialization', () => {
  it('serializes to a JSON string that deserializes back to the same init', () => {
    const event = makeCandidate('candidate:1 1 udp 2122260223 1.2.3.4 5000 typ host', '0', 0);
    const serialized = serializeIceCandidate(event.candidate!);
    expect(typeof serialized).toBe('string');
    expect(deserializeIceCandidate(serialized)).toEqual({
      candidate: 'candidate:1 1 udp 2122260223 1.2.3.4 5000 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
      usernameFragment: 'ufrag'
    });
  });

  it('treats non-JSON strings as bare candidates', () => {
    expect(deserializeIceCandidate('candidate:99 1 udp 1 1.2.3.4 99 typ host'))
      .toEqual({ candidate: 'candidate:99 1 udp 1 1.2.3.4 99 typ host' });
  });

  it('falls back to a bare candidate for JSON that is not an init', () => {
    expect(deserializeIceCandidate('{"not":"an init"}')).toEqual({ candidate: '{"not":"an init"}' });
  });
});
describe('Opus SDP configuration for high-fidelity screen audio', () => {
  it('leaves non-Opus and mock SDP untouched', () => {
    expect(configureOpusSdp('offer-pc-1')).toBe('offer-pc-1');
    expect(configureOpusSdp('v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=rtpmap:0 PCMU/8000')).toBe(
      'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=rtpmap:0 PCMU/8000'
    );
  });

  it('injects stereo, sprop-stereo, and maxaveragebitrate into existing Opus fmtp line', () => {
    const sdp = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1';
    const modified = configureOpusSdp(sdp);
    expect(modified).toContain('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000');
  });

  it('does not duplicate parameters if already present', () => {
    const sdp = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 stereo=1;sprop-stereo=1;maxaveragebitrate=128000';
    const modified = configureOpusSdp(sdp);
    expect(modified).toBe(sdp);
  });
});
