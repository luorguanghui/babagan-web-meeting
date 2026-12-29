import type { ScreenShareRtcQuality } from '@meeting/contracts';

type StatsRecord = Record<string, unknown> & { id?: string; type?: string };

const playoutStrategies = ['view', 'view-repair', 'control', 'control-repair', 'sfu', 'sfu-repair'] as const;

interface VideoFrameCounters {
  id?: string;
  ssrc?: number;
  timestamp: number;
  framesSent?: number;
  framesEncoded?: number;
  totalEncodeTime?: number;
  framesReceived?: number;
  framesDecoded?: number;
  framesRendered?: number;
  decodeTimeSamples?: number;
  presentationSamples?: number;
  totalPresentationWait?: number;
  totalDecodeTime?: number;
  totalAssemblyTime?: number;
  framesAssembledFromMultiplePackets?: number;
  qpSum?: number;
  frames?: number;
  jitterBufferDelay?: number;
  jitterBufferMinimumDelay?: number;
  jitterBufferTargetDelay?: number;
  jitterBufferEmittedCount?: number;
}

export interface WebRtcMediaStats {
  codec?: string;
  codecProfile?: string;
  width?: number;
  height?: number;
  framesPerSecond?: number;
  /** Actual media-source output, distinct from configured capture constraints. */
  sourceFramesPerSecond?: number;
  averageIntervalEncodeTimeMs?: number;
  encoderImplementation?: string;
  powerEfficientEncoder?: boolean;
  sentFramesPerSecond?: number;
  receivedFramesPerSecond?: number;
  encodedFramesPerSecond?: number;
  decodedFramesPerSecond?: number;
  renderedFramesPerSecond?: number;
  nativeAudioVideoOffsetMs?: number;
  audioPacketsLost?: number;
  nativeAudioLatePackets?: number;
  nativeAudioRecoveredPackets?: number;
  nativeAudioUnrecoveredPackets?: number;
  audioConcealedSamples?: number;
  audioConcealmentEvents?: number;
  nativeAudioConcealedMs?: number;
  nativeAudioQueueOverruns?: number;
  presentationWaitMs?: number;
  playoutTargetMs?: number;
  playoutStrategy?: typeof playoutStrategies[number];
  sfuBufferTargetMs?: number;
  sfuRenderDelayMs?: number;
  sfuRetransmissionRttMs?: number;
  averageIntervalQp?: number;
  totalFreezesMs?: number;
  /** Averages over the latest stats interval, not the entire session. */
  averageDecodeTimeMs?: number;
  averageAssemblyTimeMs?: number;
  decoderImplementation?: string;
  powerEfficientDecoder?: boolean;
  bitrateMbps?: number;
  framesEncoded?: number;
  framesSent?: number;
  framesDecoded?: number;
  framesDropped?: number;
  freezeCount?: number;
  averageEncodeTimeMs?: number;
  qualityLimitationReason?: string;
  packetsLost?: number;
  packetsReceived?: number;
  roundTripTimeMs?: number;
  jitterMs?: number;
  averageJitterBufferDelayMs?: number;
  averageIntervalJitterBufferDelayMs?: number;
  playout?: ScreenShareRtcQuality['playout'];
  availableOutgoingBitrateMbps?: number;
  /** Encoder-reported instantaneous target; distinct from the RTC estimate. */
  encoderTargetBitrateMbps?: number;
  encoderOutputMbps?: number;
  packetsDiscardedOnSend?: number;
  selectedCandidateType?: string;
  selectedCandidateAddressFamily?: 'IPv4' | 'IPv6';
  selectedCandidateUrl?: string;
  relayProtocol?: string;
  nackCount?: number;
  pliCount?: number;
  firCount?: number;
  retransmittedBytes?: number;
}

export interface WebRtcStatsSnapshot {
  sampledAt: number;
  sender?: WebRtcMediaStats;
  receiver?: WebRtcMediaStats;
  connection?: WebRtcMediaStats;
  counters: {
    outbound?: { bytes: number; timestamp: number };
    inbound?: { bytes: number; timestamp: number };
    outboundFrames?: VideoFrameCounters;
    inboundFrames?: VideoFrameCounters;
    inboundAudio?: VideoFrameCounters;
    sourceFrames?: VideoFrameCounters;
  };
}

export function summarizeWebRtcStats(
  reports: RTCStatsReport[],
  previous?: WebRtcStatsSnapshot,
  sampledAt = Date.now()
): WebRtcStatsSnapshot {
  const reportsEntries: StatsRecord[][] = reports.map((report) => {
    const values: StatsRecord[] = [];
    report.forEach((value) => values.push(value as unknown as StatsRecord));
    return values;
  });
  // Stats ids are scoped to one RTCPeerConnection and commonly repeat across
  // the sharer's per-viewer reports. Mixing reports lets a video stream from
  // one viewer accidentally resolve the candidate pair of another. Present
  // one complete representative connection so every row has one provenance.
  const entries = reportsEntries.find((values) => values.some((value) =>
    (value.type === 'outbound-rtp' || value.type === 'inbound-rtp')
      && mediaKind(value) === 'video'
  )) ?? reportsEntries[0] ?? [];
  const byId = new Map(entries.filter((value) => value.id).map((value) => [value.id!, value]));
  const outbound = entries.find((value) => value.type === 'outbound-rtp' && mediaKind(value) === 'video');
  const inbound = entries.find((value) => value.type === 'inbound-rtp' && mediaKind(value) === 'video');
  const remoteInbound = byId.get(stringValue(outbound?.remoteId) ?? '')
    ?? entries.find((value) => value.type === 'remote-inbound-rtp' && mediaKind(value) === 'video'
      && (value.localId === undefined || value.localId === outbound?.id));
  const videoTransport = byId.get(stringValue(outbound?.transportId ?? inbound?.transportId) ?? '');
  const transport = videoTransport ?? entries.find((value) => value.type === 'transport');
  const selectedCandidatePairId = stringValue(transport?.selectedCandidatePairId);
  const candidatePair = (selectedCandidatePairId === undefined
    ? undefined
    : byId.get(selectedCandidatePairId)) ?? entries.find((value) => value.type === 'candidate-pair'
    && value.state === 'succeeded' && (value.nominated === true || value.selected === true)
    && (videoTransport === undefined || value.transportId === videoTransport.id));
  const localCandidate = typeof candidatePair?.localCandidateId === 'string'
    ? byId.get(candidatePair.localCandidateId)
    : undefined;
  const remoteCandidate = typeof candidatePair?.remoteCandidateId === 'string'
    ? byId.get(candidatePair.remoteCandidateId)
    : undefined;
  const connection: WebRtcMediaStats | undefined = candidatePair && compact({
    roundTripTimeMs: secondsToMilliseconds(candidatePair.currentRoundTripTime),
    packetsDiscardedOnSend: numberValue(candidatePair.packetsDiscardedOnSend),
    selectedCandidateType: stringValue(localCandidate?.candidateType),
    selectedCandidateAddressFamily: selectedCandidateAddressFamily(localCandidate, remoteCandidate),
    relayProtocol: stringValue(localCandidate?.relayProtocol),
    availableOutgoingBitrateMbps: toMbps(candidatePair.availableOutgoingBitrate)
  });
  const counters: WebRtcStatsSnapshot['counters'] = {};

  let sender: WebRtcMediaStats | undefined;
  if (outbound) {
    const bytes = numberValue(outbound.bytesSent);
    const timestamp = numberValue(outbound.timestamp) ?? sampledAt;
    if (bytes !== undefined) counters.outbound = { bytes, timestamp };
    const frames = frameCounters(outbound, timestamp);
    counters.outboundFrames = frames;
    const sourceId = stringValue(outbound.mediaSourceId);
    const source = sourceId ? byId.get(sourceId)
      : entries.find((value) => value.type === 'media-source' && mediaKind(value) === 'video');
    const sourceFrames = source && frameCounters(source, numberValue(source.timestamp) ?? timestamp);
    if (sourceFrames) counters.sourceFrames = sourceFrames;
    const encodedDelta = frameDelta(frames, previous?.counters.outboundFrames, 'framesEncoded');
    const qpDelta = frameDelta(frames, previous?.counters.outboundFrames, 'qpSum');
    sender = compact({
      ...connection,
      codec: codecName(byId.get(stringValue(outbound.codecId) ?? '')),
      codecProfile: h264Profile(byId.get(stringValue(outbound.codecId) ?? '')),
      width: numberValue(outbound.frameWidth),
      height: numberValue(outbound.frameHeight),
      framesPerSecond: numberValue(outbound.framesPerSecond),
      sourceFramesPerSecond: (sourceFrames && frameRate(sourceFrames, previous?.counters.sourceFrames, 'frames'))
        ?? numberValue(source?.framesPerSecond),
      encodedFramesPerSecond: frameRate(frames, previous?.counters.outboundFrames, 'framesEncoded'),
      averageIntervalQp: encodedDelta && qpDelta !== undefined ? round(qpDelta / encodedDelta, 2) : undefined,
      averageIntervalEncodeTimeMs: intervalMilliseconds(frames, previous?.counters.outboundFrames,
        'totalEncodeTime', 'framesEncoded'),
      encoderImplementation: stringValue(outbound.encoderImplementation),
      powerEfficientEncoder: typeof outbound.powerEfficientEncoder === 'boolean'
        ? outbound.powerEfficientEncoder : undefined,
      sentFramesPerSecond: frameRate(frames, previous?.counters.outboundFrames, 'framesSent'),
      bitrateMbps: bitrate(bytes, timestamp,
        !previous?.counters.outboundFrames || sameCounter(frames, previous.counters.outboundFrames) ? previous?.counters.outbound : undefined),
      framesEncoded: numberValue(outbound.framesEncoded),
      framesSent: numberValue(outbound.framesSent),
      averageEncodeTimeMs: averageMilliseconds(outbound.totalEncodeTime, outbound.framesEncoded),
      qualityLimitationReason: stringValue(outbound.qualityLimitationReason),
      packetsLost: numberValue(remoteInbound?.packetsLost),
      packetsReceived: numberValue(remoteInbound?.packetsReceived),
      roundTripTimeMs: secondsToMilliseconds(remoteInbound?.roundTripTime ?? candidatePair?.currentRoundTripTime),
      // The encoder's own instantaneous target, kept separate from the RTC estimate.
      encoderTargetBitrateMbps: toMbps(outbound.targetBitrate),
      selectedCandidateUrl: stringValue(localCandidate?.url),
      nackCount: numberValue(outbound.nackCount),
      pliCount: numberValue(outbound.pliCount),
      firCount: numberValue(outbound.firCount),
      retransmittedBytes: numberValue(outbound.retransmittedBytesSent)
    });
  }

  let receiver: WebRtcMediaStats | undefined;
  if (inbound) {
    const bytes = numberValue(inbound.bytesReceived);
    const timestamp = numberValue(inbound.timestamp) ?? sampledAt;
    if (bytes !== undefined) counters.inbound = { bytes, timestamp };
    const frames = frameCounters(inbound, timestamp);
    counters.inboundFrames = frames;
    // Never combine unrelated audio, multiple tracks or different peer reports.
    const audioTracks = entries.filter(item => item.type === 'inbound-rtp' && mediaKind(item) === 'audio'
      && item.transportId === inbound.transportId);
    const audio = audioTracks.length === 1 ? audioTracks[0] : undefined;
    if (audio) counters.inboundAudio = frameCounters(audio, numberValue(audio.timestamp) ?? sampledAt);
    const playout = compact({
      videoMinimumMs: intervalMilliseconds(frames, previous?.counters.inboundFrames,
        'jitterBufferMinimumDelay', 'jitterBufferEmittedCount'),
      videoTargetMs: intervalMilliseconds(frames, previous?.counters.inboundFrames,
        'jitterBufferTargetDelay', 'jitterBufferEmittedCount'),
      audioMs: counters.inboundAudio && intervalMilliseconds(counters.inboundAudio, previous?.counters.inboundAudio,
        'jitterBufferDelay', 'jitterBufferEmittedCount'),
      audioMinimumMs: counters.inboundAudio && intervalMilliseconds(counters.inboundAudio, previous?.counters.inboundAudio,
        'jitterBufferMinimumDelay', 'jitterBufferEmittedCount'),
      audioTargetMs: counters.inboundAudio && intervalMilliseconds(counters.inboundAudio, previous?.counters.inboundAudio,
        'jitterBufferTargetDelay', 'jitterBufferEmittedCount')
    });
    receiver = compact({
      playout: Object.keys(playout).length ? playout : undefined,
      ...connection,
      codec: codecName(byId.get(stringValue(inbound.codecId) ?? '')),
      codecProfile: h264Profile(byId.get(stringValue(inbound.codecId) ?? '')),
      width: numberValue(inbound.frameWidth),
      height: numberValue(inbound.frameHeight),
      framesPerSecond: numberValue(inbound.framesPerSecond),
      receivedFramesPerSecond: frameRate(frames, previous?.counters.inboundFrames, 'framesReceived'),
      decodedFramesPerSecond: frameRate(frames, previous?.counters.inboundFrames, 'framesDecoded'),
      renderedFramesPerSecond: frameRate(frames, previous?.counters.inboundFrames, 'framesRendered'),
      nativeAudioVideoOffsetMs: numberValue(inbound.nativeAudioVideoOffsetMs),
      audioPacketsLost: numberValue(audio?.packetsLost),
      nativeAudioLatePackets: numberValue(audio?.nativeAudioLatePackets),
      nativeAudioRecoveredPackets: numberValue(audio?.nativeAudioRecoveredPackets),
      nativeAudioUnrecoveredPackets: numberValue(audio?.nativeAudioUnrecoveredPackets),
      audioConcealedSamples: numberValue(audio?.concealedSamples),
      audioConcealmentEvents: numberValue(audio?.concealmentEvents),
      nativeAudioConcealedMs: numberValue(audio?.nativeAudioConcealedMs),
      nativeAudioQueueOverruns: numberValue(audio?.nativeAudioQueueOverruns),
      presentationWaitMs: intervalMilliseconds(frames, previous?.counters.inboundFrames,
        'totalPresentationWait', 'presentationSamples'),
      playoutTargetMs: numberValue(inbound.playoutTargetMs),
      playoutStrategy: playoutStrategies.find(mode => mode === inbound.playoutStrategy),
      sfuBufferTargetMs: numberValue(inbound.sfuBufferTargetMs),
      sfuRenderDelayMs: numberValue(inbound.sfuRenderDelayMs),
      sfuRetransmissionRttMs: numberValue(inbound.sfuRetransmissionRttMs),
      totalFreezesMs: secondsToMilliseconds(inbound.totalFreezesDuration),
      averageDecodeTimeMs: intervalMilliseconds(frames, previous?.counters.inboundFrames,
        'totalDecodeTime', frames?.decodeTimeSamples === undefined ? 'framesDecoded' : 'decodeTimeSamples'),
      averageAssemblyTimeMs: intervalMilliseconds(frames, previous?.counters.inboundFrames,
        'totalAssemblyTime', 'framesAssembledFromMultiplePackets'),
      decoderImplementation: stringValue(inbound.decoderImplementation),
      powerEfficientDecoder: typeof inbound.powerEfficientDecoder === 'boolean'
        ? inbound.powerEfficientDecoder : undefined,
      bitrateMbps: bitrate(bytes, timestamp,
        !previous?.counters.inboundFrames || sameCounter(frames, previous.counters.inboundFrames) ? previous?.counters.inbound : undefined),
      framesDecoded: numberValue(inbound.framesDecoded),
      framesDropped: numberValue(inbound.framesDropped),
      freezeCount: numberValue(inbound.freezeCount),
      packetsLost: numberValue(inbound.packetsLost),
      packetsReceived: numberValue(inbound.packetsReceived),
      jitterMs: secondsToMilliseconds(inbound.jitter),
      averageJitterBufferDelayMs: averageMilliseconds(inbound.jitterBufferDelay, inbound.jitterBufferEmittedCount),
      averageIntervalJitterBufferDelayMs: intervalMilliseconds(frames, previous?.counters.inboundFrames,
        'jitterBufferDelay', 'jitterBufferEmittedCount'),
      nackCount: numberValue(inbound.nackCount),
      pliCount: numberValue(inbound.pliCount),
      firCount: numberValue(inbound.firCount),
      retransmittedBytes: numberValue(inbound.retransmittedBytesReceived)
    });
  }

  return { sampledAt, ...(sender ? { sender } : {}), ...(receiver ? { receiver } : {}),
    ...(connection ? { connection } : {}), counters };
}

export function hasScreenVideoStats(report: RTCStatsReport, type: 'outbound-rtp' | 'inbound-rtp'): boolean {
  let found = false;
  report.forEach((value: StatsRecord) => { if (value.type === type && mediaKind(value) === 'video') found = true; });
  return found;
}

function mediaKind(value: StatsRecord): unknown {
  return value.kind ?? value.mediaType;
}

function frameCounters(value: StatsRecord, timestamp: number): VideoFrameCounters {
  return {
    id: stringValue(value.id), ssrc: numberValue(value.ssrc), timestamp,
    framesSent: numberValue(value.framesSent),
    framesEncoded: numberValue(value.framesEncoded),
    totalEncodeTime: numberValue(value.totalEncodeTime),
    framesReceived: numberValue(value.framesReceived),
    framesDecoded: numberValue(value.framesDecoded),
    framesRendered: numberValue(value.framesRendered),
    decodeTimeSamples: numberValue(value.decodeTimeSamples),
    presentationSamples: numberValue(value.presentationSamples),
    totalPresentationWait: numberValue(value.totalPresentationWait),
    totalDecodeTime: numberValue(value.totalDecodeTime),
    totalAssemblyTime: numberValue(value.totalAssemblyTime),
    framesAssembledFromMultiplePackets: numberValue(value.framesAssembledFromMultiplePackets),
    qpSum: numberValue(value.qpSum),
    frames: numberValue(value.frames),
    jitterBufferDelay: numberValue(value.jitterBufferDelay),
    jitterBufferMinimumDelay: numberValue(value.jitterBufferMinimumDelay),
    jitterBufferTargetDelay: numberValue(value.jitterBufferTargetDelay),
    jitterBufferEmittedCount: numberValue(value.jitterBufferEmittedCount)
  };
}

type FrameCounterKey = Exclude<keyof VideoFrameCounters, 'id' | 'ssrc' | 'timestamp'>;

export function sameCounter(current: VideoFrameCounters | undefined, previous: VideoFrameCounters | undefined): boolean {
  return Boolean(current && previous && current.timestamp > previous.timestamp
    && current.id === previous.id && current.ssrc === previous.ssrc);
}

function frameDelta(current: VideoFrameCounters, previous: VideoFrameCounters | undefined,
  key: FrameCounterKey): number | undefined {
  // A replacement stream must establish its own baseline, even if a new PC
  // reuses the same stats id and its counters happen to be larger.
  if (!previous || !sameCounter(current, previous)) return undefined;
  const value = current[key];
  const before = previous[key];
  return value === undefined || before === undefined || value < before ? undefined : value - before;
}

function frameRate(current: VideoFrameCounters, previous: VideoFrameCounters | undefined,
  key: 'framesSent' | 'framesReceived' | 'framesEncoded' | 'framesDecoded' | 'framesRendered' | 'frames'): number | undefined {
  const count = frameDelta(current, previous, key);
  return count === undefined || !previous ? undefined
    : round(count * 1_000 / (current.timestamp - previous.timestamp), 1);
}

function intervalMilliseconds(current: VideoFrameCounters, previous: VideoFrameCounters | undefined,
  total: 'totalEncodeTime' | 'totalDecodeTime' | 'totalPresentationWait' | 'totalAssemblyTime' | 'jitterBufferDelay' | 'jitterBufferMinimumDelay' | 'jitterBufferTargetDelay',
  count: 'framesEncoded' | 'framesDecoded' | 'decodeTimeSamples' | 'presentationSamples' | 'framesAssembledFromMultiplePackets' | 'jitterBufferEmittedCount'): number | undefined {
  return averageMilliseconds(frameDelta(current, previous, total), frameDelta(current, previous, count));
}

function codecName(value?: StatsRecord): string | undefined {
  const mimeType = stringValue(value?.mimeType);
  return mimeType?.split('/').at(-1)?.toUpperCase();
}

function h264Profile(value?: StatsRecord): string | undefined {
  if (codecName(value) !== 'H264') return undefined;
  return stringValue(value?.sdpFmtpLine)?.match(/(?:^|;)\s*profile-level-id\s*=\s*([0-9a-f]{6})(?:;|$)/i)?.[1].toLowerCase();
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function selectedCandidateAddressFamily(local?: StatsRecord, remote?: StatsRecord): WebRtcMediaStats['selectedCandidateAddressFamily'] {
  const localFamily = candidateAddressFamily(local);
  const remoteFamily = candidateAddressFamily(remote);
  return localFamily && remoteFamily && localFamily !== remoteFamily ? undefined : localFamily ?? remoteFamily;
}

function candidateAddressFamily(candidate?: StatsRecord): WebRtcMediaStats['selectedCandidateAddressFamily'] {
  const address = stringValue(candidate?.address) ?? stringValue(candidate?.ip);
  if (!address) return;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(address) && address.split('.').every(part => Number(part) < 256)) return 'IPv4';
  if (!address.includes(':') || !/^[0-9a-f:.]+$/i.test(address)) return;
  try {
    const literal = new URL(`http://[${address}]`).hostname;
    return literal.startsWith('[::ffff:') ? 'IPv4' : 'IPv6';
  } catch { return undefined; }
}

function secondsToMilliseconds(value: unknown): number | undefined {
  const number = numberValue(value);
  return number === undefined ? undefined : round(number * 1_000, 1);
}

function averageMilliseconds(total: unknown, count: unknown): number | undefined {
  const totalNumber = numberValue(total);
  const countNumber = numberValue(count);
  return totalNumber === undefined || !countNumber ? undefined : round(totalNumber * 1_000 / countNumber, 2);
}

export function toMbps(value: unknown): number | undefined {
  const bitsPerSecond = numberValue(value);
  return bitsPerSecond === undefined ? undefined : round(bitsPerSecond / 1_000_000, 2);
}

function bitrate(
  bytes: number | undefined,
  timestamp: number,
  previous?: { bytes: number; timestamp: number }
): number | undefined {
  if (bytes === undefined || !previous || timestamp <= previous.timestamp || bytes < previous.bytes) return undefined;
  return round((bytes - previous.bytes) * 8 / ((timestamp - previous.timestamp) * 1_000), 2);
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
