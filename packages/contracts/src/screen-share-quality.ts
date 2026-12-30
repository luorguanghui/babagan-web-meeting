import { Type, type Static } from '@sinclair/typebox';
import { RtpLossWindowsSchema } from './rtp-loss.js';

const textEnum = <T extends string>(...values: T[]) => Type.Union(values.map(value => Type.Literal(value)));
const number = () => Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const optionalNumber = () => Type.Optional(number());
const key = Type.String({ pattern: '^[a-f0-9]{32}$' });

/** This per-share random label follows one peer across renegotiations. */
export function viewerLinkKey(generation?: string): string | undefined {
  return /^share-([a-f0-9]{32})-\d+(?:-restart)?$/.exec(generation ?? '')?.[1];
}

const VideoCodecSchema = textEnum('H264', 'H265', 'AV1', 'VP8', 'VP9');
const ActualVideoSchema = Type.Object({
  codec: VideoCodecSchema,
  encoder: Type.Optional(textEnum('nvenc', 'browser', 'android', 'legacy-project')),
  mediaTransport: textEnum('webrtc-rtp', 'webrtc-datachannel')
}, { additionalProperties: false });

const rtpPacketCount = () => Type.Optional(Type.Integer({ minimum: 0, maximum: 65_535 }));
const rtpMtuBytes = () => Type.Integer({ minimum: 12, maximum: 65_535 });
export const ScreenShareRtpPacketizationSchema = Type.Object({
  mtuBytes: rtpMtuBytes(),
  windowMtuBytes: Type.Optional(rtpMtuBytes()),
  smallSent: rtpPacketCount(),
  smallLost: rtpPacketCount(),
  largeSent: rtpPacketCount(),
  largeLost: rtpPacketCount()
}, { additionalProperties: false });
export type ScreenShareRtpPacketization = Static<typeof ScreenShareRtpPacketizationSchema>;

const recoveryRate = () => Type.Integer({ minimum: 0, maximum: 100_000_000 });
const recoveryCount = () => Type.Integer({ minimum: 0, maximum: 65_535 });
const recoveryMilliseconds = () => Type.Integer({ minimum: -60_000, maximum: 60_000 });
export const ScreenShareRtpRateRecoverySchema = Type.Object({
  phase: textEnum('inactive', 'waiting-feedback', 'collecting', 'probing', 'confirming', 'holding', 'cooldown'),
  reason: Type.Optional(textEnum('path-ineligible', 'no-feedback', 'stale-feedback', 'insufficient-packets',
    'insufficient-acks', 'window-gap', 'collecting-baseline', 'loss-too-low', 'loss-too-high', 'queue-growth',
    'baseline-rate-low', 'unstable-baseline', 'estimate-sufficient', 'cap-headroom', 'probe-running',
    'needs-confirmation', 'floor-raised', 'floor-withdrawn', 'feedback-timeout', 'proof-expired',
    'loss-cleared', 'retry-delay')),
  floorBps: recoveryRate(),
  pathChanges: recoveryCount(),
  feedbackBatches: recoveryCount(),
  validWindows: recoveryCount(),
  trialsStarted: recoveryCount(),
  rateIncreases: recoveryCount(),
  vbvResets: recoveryCount(),
  window: Type.Optional(Type.Object({
    sentBps: recoveryRate(), ackedBps: recoveryRate(), packets: recoveryCount(), lostPackets: recoveryCount(),
    queueGrowthMs: recoveryMilliseconds()
  }, { additionalProperties: false })),
  lastTrial: Type.Optional(Type.Object({
    outcome: textEnum('no-rtx', 'start-blocked', 'timed-out', 'queue-pressure', 'loss-increased', 'offered-gain-low',
      'acked-gain-low', 'rate-gain-low', 'needs-confirmation', 'confirmed', 'path-reset', 'cap-change',
      'loss-cleared', 'proof-expired'),
    requestedBps: recoveryRate(),
    requests: recoveryCount(),
    chargedBytes: Type.Integer({ minimum: 0, maximum: 65_536 }),
    rtxPackets: Type.Optional(recoveryCount()),
    baselineSentBps: Type.Optional(recoveryRate()),
    baselineAckedBps: Type.Optional(recoveryRate()),
    sentBps: Type.Optional(recoveryRate()),
    ackedBps: Type.Optional(recoveryRate()),
    delayRiseMs: Type.Optional(recoveryMilliseconds())
  }, { additionalProperties: false }))
}, { additionalProperties: false });
export type ScreenShareRtpRateRecovery = Static<typeof ScreenShareRtpRateRecoverySchema>;

const RtcQualitySchema = Type.Object({
  codec: Type.Optional(VideoCodecSchema),
  codecProfile: Type.Optional(Type.String({ pattern: '^[a-fA-F0-9]{6}$' })),
  powerEfficient: Type.Optional(Type.Boolean()),
  width: optionalNumber(),
  height: optionalNumber(),
  sourceFps: optionalNumber(),
  reportedFps: optionalNumber(),
  encodedFps: optionalNumber(),
  sentFps: optionalNumber(),
  receivedFps: optionalNumber(),
  decodedFps: optionalNumber(),
  averageQp: optionalNumber(),
  encodeMs: optionalNumber(),
  decodeMs: optionalNumber(),
  assemblyMs: optionalNumber(),
  bitrateMbps: optionalNumber(),
  encoderTargetMbps: optionalNumber(),
  encoderOutputMbps: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
  availableOutgoingMbps: optionalNumber(),
  rtpPacketization: Type.Optional(ScreenShareRtpPacketizationSchema),
  rtpRateRecovery: Type.Optional(ScreenShareRtpRateRecoverySchema),
  limitation: Type.Optional(textEnum('none', 'cpu', 'bandwidth', 'other')),
  packetsLost: optionalNumber(),
  packetsReceived: optionalNumber(),
  retransmittedBytes: optionalNumber(),
  nackCount: optionalNumber(),
  pliCount: optionalNumber(),
  droppedFrames: optionalNumber(),
  freezes: optionalNumber(),
  freezeMs: optionalNumber(),
  rttMs: optionalNumber(),
  jitterMs: optionalNumber(),
  jitterBufferMs: optionalNumber(),
  playout: Type.Optional(Type.Object({
    matchedVideoTargetMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 4000 })),
    videoMinimumMs: optionalNumber(), videoTargetMs: optionalNumber(),
    audioMs: optionalNumber(), audioMinimumMs: optionalNumber(), audioTargetMs: optionalNumber()
  }, { additionalProperties: false })),
  candidateType: Type.Optional(textEnum('host', 'srflx', 'prflx', 'relay')),
  relayProtocol: Type.Optional(textEnum('udp', 'tcp', 'tls'))
}, { additionalProperties: false });

const EncodingSchema = Type.Object({
  maxBitrate: optionalNumber(),
  maxFramerate: optionalNumber(),
  scaleResolutionDownBy: optionalNumber(),
  degradationPreference: Type.Optional(textEnum('balanced', 'maintain-framerate', 'maintain-resolution'))
}, { additionalProperties: false });

const counter = () => Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const FrameCadenceSchema = Type.Object({
  maxGapMs: number(),
  gapsOver50Ms: counter()
}, { additionalProperties: false });

const NativeCadenceSchema = Type.Object({
  capture: Type.Optional(FrameCadenceSchema),
  encoded: Type.Optional(FrameCadenceSchema),
  dispatched: Type.Optional(FrameCadenceSchema),
  submitted: Type.Optional(FrameCadenceSchema),
  receiveStart: Type.Optional(FrameCadenceSchema),
  received: Type.Optional(FrameCadenceSchema),
  decoded: Type.Optional(FrameCadenceSchema),
  drawn: Type.Optional(FrameCadenceSchema)
}, { additionalProperties: false });

const KeyframeRepairSchema = Type.Object({
  requested: Type.Optional(counter()),
  resentFragments: Type.Optional(counter()),
  completedAfterRequest: Type.Optional(counter()),
  suppressed: Type.Optional(counter()),
  pressure: Type.Optional(textEnum('unknown', 'congested', 'random-loss')),
  correlation: Type.Optional(Type.Number({ minimum: -1, maximum: 1 }))
}, { additionalProperties: false });

const ProjectQualitySchema = Type.Object({
  codec: textEnum('h264', 'vp8', 'h265', 'av1'),
  implementation: Type.Optional(textEnum('h264_nvenc', 'hevc_nvenc', 'av1_nvenc')),
  nativeCadence: Type.Optional(NativeCadenceSchema),
  keyframeRepair: Type.Optional(KeyframeRepairSchema),
  nativeEncoderReconnects: Type.Optional(counter()),
  encodedFrames: optionalNumber(), encodedBytes: optionalNumber(), encodedBps: optionalNumber(),
  channelFrames: optionalNumber(), channelFps: optionalNumber(), channelBytes: optionalNumber(),
  receivedBytes: optionalNumber(), decodedFrames: optionalNumber(), renderedFrames: optionalNumber(),
  viewerDecodedFps: optionalNumber(), viewerReceivedBps: optionalNumber(),
  mediaBufferedBytes: optionalNumber(), keyframeRequests: optionalNumber(), firstDecodeAfterChannelMs: optionalNumber(),
  videoTargetBps: optionalNumber(), effectiveVideoBps: optionalNumber(), wireBudgetBps: optionalNumber(), userCapBps: optionalNumber(),
  rateRecoveryRemainingMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 3000 })),
  width: number(), height: number(), captureFps: optionalNumber(), encodedFps: optionalNumber(),
  decodedFps: optionalNumber(), renderedFps: optionalNumber(), encodeMs: optionalNumber(),
  sentBps: optionalNumber(), queueDrops: number(), expiredDrops: number(), droppedFrames: number()
}, { additionalProperties: false });

export const SCREEN_SHARE_ICE_COUNTER_MAX = 65_535;
export const SCREEN_SHARE_ICE_AGE_MAX_MS = 86_400_000;
const iceCounter = () => Type.Optional(Type.Integer({ minimum: 0, maximum: SCREEN_SHARE_ICE_COUNTER_MAX }));
const iceAge = () => Type.Integer({ minimum: 0, maximum: SCREEN_SHARE_ICE_AGE_MAX_MS });
const icePolicy = textEnum('all', 'relay');
const iceCandidate = textEnum('host', 'srflx', 'prflx', 'relay');
const iceRetryReason = textEnum('manual', 'settings', 'direct-probe', 'media-stalled', 'media-quality',
  'ipv4-probe', 'ipv4-unreachable', 'negotiation-timeout', 'description-error', 'ice-disconnected', 'ice-failed');
const iceAdapter = textEnum('wifi', 'ethernet', 'cellular', 'vpn', 'bluetooth');
const IceEvidenceSchema = Type.Object({
  directChecksReceived: iceCounter(),
  directUdpPairs: iceCounter(),
  directTcpPairs: iceCounter(),
  directSucceededPairs: iceCounter(),
  selectedRelayProtocol: Type.Optional(textEnum('udp', 'tcp', 'tls')),
  selectedAddressFamily: Type.Optional(textEnum('IPv4', 'IPv6')),
  selectedLocalAdapter: Type.Optional(iceAdapter),
  directLocalAdapters: Type.Optional(Type.Array(iceAdapter, { minItems: 1, maxItems: 5, uniqueItems: true })),
  iceServerUnreachableErrors: iceCounter()
}, { additionalProperties: false });
const IceQualitySchema = Type.Object({
  requestedPolicy: icePolicy,
  appliedPolicy: icePolicy,
  policyReason: textEnum('default', 'viewer-turn', 'cloudflare-recovery', 'ipv6-loss'),
  state: Type.Optional(textEnum('new', 'checking', 'connected', 'completed', 'disconnected', 'failed', 'closed')),
  gatheringState: Type.Optional(textEnum('new', 'gathering', 'complete')),
  ageMs: iceAge(),
  attemptReason: Type.Union([textEnum('initial', 'remote-offer', 'viewer-request', 'encoder-recovery'), iceRetryReason]),
  lastRetryReason: Type.Optional(iceRetryReason),
  lastRetryAgoMs: Type.Optional(iceAge()),
  selectedReason: textEnum('direct-pair', 'relay-pair', 'relay-policy', 'unknown'),
  localCandidateType: Type.Optional(iceCandidate),
  remoteCandidateType: Type.Optional(iceCandidate),
  localDirectCandidates: iceCounter(),
  remoteDirectCandidates: iceCounter(),
  directChecksSent: iceCounter(),
  directResponsesReceived: iceCounter(),
  localCandidateErrors: iceCounter(),
  remoteCandidateErrors: iceCounter(),
  evidence: Type.Optional(IceEvidenceSchema)
}, { additionalProperties: false });

const LinkSchema = Type.Object({
  viewerLinkKey: Type.Optional(key),
  actualVideo: Type.Optional(ActualVideoSchema),
  requestedEngine: Type.Optional(textEnum('browser', 'project', 'native-auto', 'native-hevc-first')),
  requestedCodec: Type.Optional(textEnum('auto', 'h264', 'vp8')),
  nativeFallback: Type.Optional(textEnum('sender-delivery', 'viewer-playback', 'codec-options-exhausted')),
  nativeFailure: Type.Optional(textEnum('loopback-interrupted', 'decoder-no-output', 'decoder-rejected', 'channel-closed', 'handshake-timeout', 'other')),
  previousNativeCodec: Type.Optional(textEnum('av1', 'h265', 'h264')),
  rejectedNativeCodecs: Type.Optional(Type.Array(textEnum('av1', 'h265', 'h264'), { maxItems: 3, uniqueItems: true })),
  link: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  transport: textEnum('p2p', 'turn', 'sfu', 'cloudflare-sfu', 'negotiating'),
  turnProvider: Type.Optional(textEnum('coturn', 'cloudflare')),
  ice: Type.Optional(IceQualitySchema),
  rtc: Type.Optional(RtcQualitySchema),
  rtpLossWindows: Type.Optional(RtpLossWindowsSchema),
  encoding: Type.Optional(EncodingSchema),
  project: Type.Optional(ProjectQualitySchema)
}, { additionalProperties: false });

const CaptureSchema = Type.Object({
  source: textEnum('browser', 'windows-native', 'android-native'),
  displaySurface: Type.Optional(textEnum('monitor', 'window', 'browser')),
  contentHint: Type.Optional(textEnum('motion', 'detail', 'text')),
  constraint: Type.Optional(textEnum('applied', 'fallback', 'failed')),
  requestedFps: optionalNumber(),
  configuredFps: optionalNumber(),
  requestedBitrate: optionalNumber(),
  width: optionalNumber(),
  height: optionalNumber(),
  muted: Type.Boolean(),
  native: Type.Optional(Type.Object({
    receivedFps: optionalNumber(), submittedFps: optionalNumber(), refreshFps: optionalNumber(),
    droppedFrames: optionalNumber(), queuedFrames: number(), inFlightFrames: number(),
    mode: textEnum('local', 'worker'), scheduler: textEnum('atomics', 'timer'),
    pipeline: Type.Optional(Type.Object({
      intervalMs: number(), dxgiFps: optionalNumber(), filteredFps: optionalNumber(), helperFps: optionalNumber(),
      contentChangedFps: optionalNumber(), loopbackSentFps: optionalNumber(), loopbackDroppedFrames: optionalNumber()
    }, { additionalProperties: false }))
  }, { additionalProperties: false }))
}, { additionalProperties: false });

export const SCREEN_SHARE_QUALITY_MAX_LINKS = 5;
const MoqStage = textEnum('transport', 'setup', 'encoder', 'announce', 'catalog', 'frame', 'ready');
const MoqProgressSchema = Type.Object({
  route: textEnum('physical', 'direct', 'bridge'),
  stage: MoqStage,
  previousFailure: Type.Optional(MoqStage),
  encoder: Type.Optional(textEnum('nvenc', 'browser')),
  encodedFrames: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
}, { additionalProperties: false });
export type ScreenMoqProgress = Static<typeof MoqProgressSchema>;
const SampleSchema = Type.Object({
  at: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  mode: textEnum('p2p', 'turn', 'sfu', 'cloudflare-sfu', 'cloudflare-moq', 'negotiating', 'mixed', 'waiting'),
  hidden: Type.Optional(Type.Boolean()),
  recovering: Type.Optional(Type.Boolean()),
  moq: Type.Optional(MoqProgressSchema),
  capture: Type.Optional(CaptureSchema),
  playback: Type.Optional(Type.Object({
    renderedFps: optionalNumber(), droppedFrames: optionalNumber(),
    cadence: Type.Optional(FrameCadenceSchema),
    paused: Type.Boolean(), readyState: Type.Integer({ minimum: 0, maximum: 4 })
  }, { additionalProperties: false })),
  links: Type.Array(LinkSchema, { maxItems: SCREEN_SHARE_QUALITY_MAX_LINKS })
}, { additionalProperties: false });

export const SCREEN_SHARE_QUALITY_BATCH_SIZE = 8;
export const SCREEN_SHARE_QUALITY_BODY_LIMIT = 48 * 1024;
export const ScreenShareQualityReportSchema = Type.Object({
  version: Type.Literal(1),
  sourceKey: key,
  traceId: key,
  role: textEnum('sender', 'viewer'),
  sequence: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  final: Type.Boolean(),
  browser: Type.Optional(Type.String({ pattern: '^(edge|chrome|firefox|safari)/[0-9]{1,4}$' })),
  client: Type.Optional(Type.String({ pattern: '^(windows|android)/[0-9]{1,5}(\\.[0-9]{1,5}){1,3}$' })),
  samples: Type.Array(SampleSchema, { minItems: 1, maxItems: SCREEN_SHARE_QUALITY_BATCH_SIZE })
}, { additionalProperties: false });

export type ScreenShareQualityReport = Static<typeof ScreenShareQualityReportSchema>;
export type ScreenShareQualitySample = Static<typeof SampleSchema>;
export type ScreenShareQualityLink = Static<typeof LinkSchema>;
export type ScreenShareActualVideo = Static<typeof ActualVideoSchema>;
export type ScreenShareEncoding = Static<typeof EncodingSchema>;
export type ScreenShareRtcQuality = Static<typeof RtcQualitySchema>;
export type ScreenShareIceQuality = Static<typeof IceQualitySchema>;
export type ScreenShareFrameCadence = Static<typeof FrameCadenceSchema>;
export type ScreenShareNativeCadence = Static<typeof NativeCadenceSchema>;
export type ScreenShareKeyframeRepair = Static<typeof KeyframeRepairSchema>;
