import { selectedCandidateAddressFamily } from './webrtc-stats.js';

export type P2pTransportPath = 'direct' | 'relay' | 'unknown';

export interface P2pDirectPath {
  addressFamily: 'IPv4' | 'IPv6';
  protocol: 'udp';
  localAddress?: string;
  /** Local host or base address, when exposed. Comparable to a native socket's local interface. */
  localInterfaceAddress?: string;
  remoteAddress?: string;
  /** Port of the selected remote endpoint. Excluded when comparing distinct paths. */
  remotePort?: number;
}

interface InboundVideoCounters {
  id: string;
  timestamp: number;
  ssrc: number;
  trackIdentifier?: string;
  bytesReceived?: number;
  framesDecoded?: number;
  packetsReceived?: number;
  packetsLost?: number;
  nackCount?: number;
  retransmittedPackets?: number;
  framesDropped?: number;
  jitterBufferDelay?: number;
  jitterBufferEmittedCount?: number;
  freezeCount?: number;
  totalFreezesMs?: number;
  jitterMs?: number;
}

export interface P2pMediaHealth {
  path: P2pTransportPath;
  addressFamily?: 'IPv4' | 'IPv6';
  pairId?: string;
  bytesReceived: number;
  framesDecoded: number;
  packetsReceived: number;
  packetsLost: number;
  freezeCount: number;
  /** Selected UDP endpoints for local comparison only. Never include these in telemetry. */
  directPath?: P2pDirectPath;
  pairCounterId?: string;
  pairBytesReceived?: number;
  pairPacketsReceived?: number;
  iceRoundTripTimeMs?: number;
  iceResponsesReceived?: number;
  remoteRoundTripTimeMs?: number;
  remoteRttMeasurements?: number;
  /** Positive when the displayed video is ahead of the same source's sound. */
  videoLeadMs?: number;
  inboundAudio?: { id: string; ssrc?: number; packetsLost?: number; jitterMs?: number; discarded?: number;
    recoveredPackets?: number; unrecoveredPackets?: number; concealedMs?: number; latePackets?: number; queueOverruns?: number };
  inboundVideo?: InboundVideoCounters;
}

/** Sender-side encoder telemetry used for degradation adaptation. */
export interface SenderVideoStats {
  qualityLimitationReason?: string;
  framesPerSecond?: number;
  frameWidth?: number;
  frameHeight?: number;
  availableOutgoingBitrateBps?: number;
  /** Encoder-reported instantaneous target bitrate; read-only evidence. */
  encoderTargetBitrateBps?: number;
  /** Frames the ICE layer dropped on send; growth signals real send pressure. */
  packetsDiscardedOnSend?: number;
  roundTripTimeMs?: number;
  remotePacketsLost?: number;
  remotePacketsReceived?: number;
  selectedLocalCandidateType?: string;
  selectedLocalCandidateUrl?: string;
  selectedRelayProtocol?: string;
  bytesSent?: number;
  timestamp?: number;
}

type StatsRecord = RTCStats & Record<string, unknown>;

export function inspectP2pMediaHealth(report: RTCStatsReport): P2pMediaHealth {
  let selectedPairId: string | undefined;
  let videoTransportId: string | undefined;
  let selectedTransportCount = 0;
  const nominatedPairs: StatsRecord[] = [];
  const inboundVideo: StatsRecord[] = [];
  const inboundAudio: StatsRecord[] = [];
  let bytesReceived = 0;
  let framesDecoded = 0;
  let packetsReceived = 0;
  let packetsLost = 0;
  let freezeCount = 0;

  report.forEach((entry) => {
    const stat = entry as StatsRecord;
    if (stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string') {
      selectedPairId = stat.selectedCandidatePairId;
      selectedTransportCount++;
    }
    if (stat.type === 'candidate-pair'
      && stat.state === 'succeeded'
      && (stat.nominated === true || stat.selected === true)) {
      nominatedPairs.push(stat);
    }
    if (stat.type === 'inbound-rtp' && stat.isRemote !== true && (stat.kind ?? stat.mediaType) === 'audio') {
      inboundAudio.push(stat);
    }
    if (stat.type === 'inbound-rtp'
      && stat.isRemote !== true
      && (stat.kind === 'video' || stat.mediaType === 'video')) {
      inboundVideo.push(stat);
      if (typeof stat.transportId === 'string') videoTransportId = stat.transportId;
      if (typeof stat.bytesReceived === 'number') bytesReceived += stat.bytesReceived;
      if (typeof stat.framesDecoded === 'number') framesDecoded += stat.framesDecoded;
      if (typeof stat.packetsReceived === 'number') packetsReceived += stat.packetsReceived;
      if (typeof stat.packetsLost === 'number') packetsLost += stat.packetsLost;
      if (typeof stat.freezeCount === 'number') freezeCount += stat.freezeCount;
    }
  });

  if (videoTransportId) {
    const videoPairId = (report.get(videoTransportId) as StatsRecord | undefined)?.selectedCandidatePairId;
    selectedPairId = typeof videoPairId === 'string' ? videoPairId : undefined;
  }
  const counters = { bytesReceived, framesDecoded, packetsReceived, packetsLost, freezeCount };
  if (!videoTransportId && selectedTransportCount > 1) return { path: 'unknown', ...counters };
  let pair: StatsRecord | undefined;
  if (selectedPairId !== undefined) pair = report.get(selectedPairId) as StatsRecord | undefined;
  else {
    const nominated = nominatedPairs.filter(stat => !videoTransportId || stat.transportId === videoTransportId);
    const selected = nominated.filter(stat => stat.selected === true);
    const candidates = selected.length ? selected : nominated;
    if (candidates.length === 1) pair = candidates[0];
  }
  if (!pair) return { path: 'unknown', ...counters };
  if (pair.type !== 'candidate-pair' || (pair.state !== undefined && pair.state !== 'succeeded')) {
    return { path: 'unknown', ...counters };
  }

  const local = typeof pair.localCandidateId === 'string'
    ? report.get(pair.localCandidateId) as StatsRecord | undefined
    : undefined;
  const remote = typeof pair.remoteCandidateId === 'string'
    ? report.get(pair.remoteCandidateId) as StatsRecord | undefined
    : undefined;
  if (local === undefined || remote === undefined) {
    return { path: 'unknown', ...counters };
  }
  let path: P2pTransportPath = 'unknown';
  if (local.candidateType === 'relay' || remote.candidateType === 'relay') path = 'relay';
  else if ([local, remote].every(candidate => candidate.candidateType === 'host' || candidate.candidateType === 'srflx'
    || candidate.candidateType === 'prflx')) path = 'direct';
  const result: P2pMediaHealth = { path, pairId: pair.id,
    addressFamily: selectedCandidateAddressFamily(local, remote), ...counters };
  if (pair.state !== 'succeeded') return result;

  const directPath = path === 'direct' ? selectedUdpPath(local, remote) : undefined;
  if (directPath) {
    result.directPath = directPath;
    result.addressFamily = directPath.addressFamily;
  }
  const pairBytesReceived = nonnegative(pair.bytesReceived);
  if (pairBytesReceived !== undefined) result.pairBytesReceived = pairBytesReceived;
  const pairPacketsReceived = nonnegative(pair.packetsReceived);
  if (pairPacketsReceived !== undefined) result.pairPacketsReceived = pairPacketsReceived;
  const iceRtt = milliseconds(pair.currentRoundTripTime);
  if (iceRtt) result.iceRoundTripTimeMs = iceRtt;
  const iceResponses = nonnegative(pair.responsesReceived);
  if (iceResponses !== undefined) result.iceResponsesReceived = iceResponses;
  // Browser stats IDs, candidate ports and SSRCs are local counter identities. An ICE
  // restart can replace them even if the address path remains the same.
  if (directPath || path === 'relay') result.pairCounterId = JSON.stringify([pair.id, local.id, local.port, remote.id, remote.port]);

  // Some receivers also expose repair SSRCs. Only one decoded stream may
  // supply quality deltas, never combine unrelated video counters.
  const decoded = inboundVideo.filter(v => typeof v.framesDecoded === 'number' && v.framesDecoded > 0);
  const video = inboundVideo.length === 1 ? inboundVideo[0] : decoded.length === 1 ? decoded[0] : undefined;
  const ssrc = nonnegative(video?.ssrc);
  const timestamp = nonnegative(video?.timestamp);
  if (video && ssrc !== undefined && timestamp !== undefined) {
    const audio = inboundAudio.length === 1 ? inboundAudio[0] : undefined;
    if (audio) result.inboundAudio = {
      id: audio.id, ssrc: nonnegative(audio.ssrc), packetsLost: finite(audio.packetsLost),
      jitterMs: milliseconds(audio.jitter), discarded: nonnegative(audio.packetsDiscarded),
      recoveredPackets: nonnegative(audio.nativeAudioRecoveredPackets), concealedMs: nonnegative(audio.nativeAudioConcealedMs),
      unrecoveredPackets: nonnegative(audio.nativeAudioUnrecoveredPackets),
      latePackets: nonnegative(audio.nativeAudioLatePackets), queueOverruns: nonnegative(audio.nativeAudioQueueOverruns)
    };
    const audioTime = finite(audio?.estimatedPlayoutTimestamp);
    const videoTime = finite(video.estimatedPlayoutTimestamp);
    const nativeOffset = finite(video.nativeAudioVideoOffsetMs);
    result.videoLeadMs = nativeOffset !== undefined ? -nativeOffset
      : videoTime && audioTime ? videoTime - audioTime : undefined;
    result.inboundVideo = { id: video.id, timestamp, ssrc,
      trackIdentifier: typeof video.trackIdentifier === 'string' ? video.trackIdentifier : undefined,
      bytesReceived: nonnegative(video.bytesReceived), framesDecoded: nonnegative(video.framesDecoded),
      packetsReceived: nonnegative(video.packetsReceived), packetsLost: finite(video.packetsLost),
      nackCount: nonnegative(video.nackCount), framesDropped: nonnegative(video.framesDropped),
      retransmittedPackets: nonnegative(video.retransmittedPacketsReceived),
      jitterBufferDelay: nonnegative(video.jitterBufferDelay), jitterBufferEmittedCount: nonnegative(video.jitterBufferEmittedCount),
      freezeCount: nonnegative(video.freezeCount), totalFreezesMs: milliseconds(video.totalFreezesDuration),
      jitterMs: milliseconds(video.jitter) };
    const remoteVideo = typeof video.remoteId === 'string' ? report.get(video.remoteId) as StatsRecord | undefined
      : Array.from(report.values()).find((stat: StatsRecord) => stat.type === 'remote-outbound-rtp' && stat.localId === video.id) as StatsRecord | undefined;
    if (remoteVideo?.type === 'remote-outbound-rtp') {
      const remoteRtt = milliseconds(remoteVideo.roundTripTime);
      if (remoteRtt) result.remoteRoundTripTimeMs = remoteRtt;
      const remoteMeasurements = nonnegative(remoteVideo.roundTripTimeMeasurements);
      if (remoteMeasurements !== undefined) result.remoteRttMeasurements = remoteMeasurements;
    }
  }
  return result;
}

function selectedUdpPath(local: StatsRecord, remote: StatsRecord): P2pDirectPath | undefined {
  if (typeof local.protocol !== 'string' || local.protocol.toLowerCase() !== 'udp'
    || typeof remote.protocol !== 'string' || remote.protocol.toLowerCase() !== 'udp') return;
  const localAddress = normalizedIpAddress(local.address) ?? normalizedIpAddress(local.ip);
  const remoteAddress = normalizedIpAddress(remote.address) ?? normalizedIpAddress(remote.ip);
  if (localAddress && remoteAddress && localAddress.family !== remoteAddress.family) return;
  const addressFamily = localAddress?.family ?? remoteAddress?.family;
  if (!addressFamily) return;
  const localInterface = local.candidateType === 'host' ? localAddress : normalizedIpAddress(local.relatedAddress);
  const remotePort = typeof remote.port === 'number' && Number.isInteger(remote.port) && remote.port > 0 && remote.port <= 65_535
    ? remote.port : undefined;
  return { addressFamily, protocol: 'udp', localAddress: localAddress?.ip,
    localInterfaceAddress: localInterface?.family === addressFamily ? localInterface.ip : undefined,
    remoteAddress: remoteAddress?.ip, remotePort };
}

export function normalizedIpAddress(value: unknown): { family: P2pDirectPath['addressFamily']; ip: string } | undefined {
  // Obfuscated or missing addresses cannot prove distinct paths on two connections.
  if (typeof value !== 'string') return;
  const literal = value.trim().replace(/^\[(.+)\]$/, '$1');
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(literal)) {
    const octets = literal.split('.').map(Number);
    if (octets.every(octet => octet <= 255) && octets.some(octet => octet > 0)) return { family: 'IPv4', ip: octets.join('.') };
  }
  if (!literal.includes(':') || !/^[0-9a-f:.]+$/i.test(literal)) return;
  try {
    const ip = new URL(`http://[${literal}]`).hostname.slice(1, -1);
    if (ip === '::' || ip === '::ffff:0:0') return;
    const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(ip);
    if (!mapped) return { family: 'IPv6', ip };
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    return { family: 'IPv4', ip: [high >> 8, high & 255, low >> 8, low & 255].join('.') };
  } catch { return undefined; }
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonnegative(value: unknown): number | undefined {
  const number = finite(value);
  return number === undefined || number < 0 ? undefined : number;
}

function milliseconds(value: unknown): number | undefined {
  const seconds = nonnegative(value);
  return seconds === undefined ? undefined : Math.round(seconds * 100_000) / 100;
}

/**
 * Reads the local video sender's encoder limitation from a stats report.
 * `qualityLimitationReason` is `'none'` when unconstrained; `'bandwidth'` means
 * the encoder is constrained by the link. Resolution-first sessions may then
 * collapse frame rate, while frame-rate-first 1080p sessions are allowed to
 * reduce resolution instead.
 */
export function inspectSenderVideoStats(report: RTCStatsReport): SenderVideoStats {
  const result: SenderVideoStats = {};
  let selectedPairId: string | undefined;
  let fallbackPair: StatsRecord | undefined;
  let outbound: StatsRecord | undefined;
  report.forEach((entry) => {
    const stat = entry as StatsRecord;
    if (stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string') {
      selectedPairId = stat.selectedCandidatePairId;
    }
    if (stat.type === 'candidate-pair'
      && stat.state === 'succeeded'
      && (stat.nominated === true || stat.selected === true)) {
      fallbackPair = stat;
    }
    if (stat.type !== 'outbound-rtp'
      || stat.isRemote === true
      || (stat.kind !== 'video' && stat.mediaType !== 'video')) return;
    outbound = stat;
    if (typeof stat.qualityLimitationReason === 'string') {
      result.qualityLimitationReason = stat.qualityLimitationReason;
    }
    if (typeof stat.framesPerSecond === 'number') {
      result.framesPerSecond = stat.framesPerSecond;
    }
    if (typeof stat.frameWidth === 'number') {
      result.frameWidth = stat.frameWidth;
    }
    if (typeof stat.frameHeight === 'number') {
      result.frameHeight = stat.frameHeight;
    }
    if (typeof stat.bytesSent === 'number') {
      result.bytesSent = stat.bytesSent;
    }
    if (typeof stat.targetBitrate === 'number' && stat.targetBitrate > 0) {
      result.encoderTargetBitrateBps = stat.targetBitrate;
    }
    if (typeof stat.timestamp === 'number') {
      result.timestamp = stat.timestamp;
    }
  });
  const pair = (selectedPairId === undefined ? undefined : report.get(selectedPairId) as StatsRecord | undefined)
    ?? fallbackPair;
  if (pair) {
    if (typeof pair.availableOutgoingBitrate === 'number' && pair.availableOutgoingBitrate > 0) {
      result.availableOutgoingBitrateBps = pair.availableOutgoingBitrate;
    }
    // Missing fields stay undefined so absent stats cannot look like zero pressure.
    if (typeof pair.packetsDiscardedOnSend === 'number') {
      result.packetsDiscardedOnSend = pair.packetsDiscardedOnSend;
    }
    const local = typeof pair.localCandidateId === 'string'
      ? report.get(pair.localCandidateId) as StatsRecord | undefined
      : undefined;
    if (local) {
      if (typeof local.candidateType === 'string') result.selectedLocalCandidateType = local.candidateType;
      if (typeof local.url === 'string') result.selectedLocalCandidateUrl = local.url;
      if (typeof local.relayProtocol === 'string') result.selectedRelayProtocol = local.relayProtocol;
    }
  }
  const remoteInbound = findRemoteInbound(report, outbound);
  if (remoteInbound) {
    // roundTripTime is reported in seconds.
    if (typeof remoteInbound.roundTripTime === 'number' && remoteInbound.roundTripTime >= 0) {
      result.roundTripTimeMs = remoteInbound.roundTripTime * 1_000;
    }
    if (typeof remoteInbound.packetsLost === 'number') {
      result.remotePacketsLost = remoteInbound.packetsLost;
    }
    if (typeof remoteInbound.packetsReceived === 'number') {
      result.remotePacketsReceived = remoteInbound.packetsReceived;
    }
  }
  return result;
}

/** Prefers the remote report bound to this outbound stream via `remoteId`. */
function findRemoteInbound(
  report: RTCStatsReport,
  outbound: StatsRecord | undefined
): StatsRecord | undefined {
  const remoteId = typeof outbound?.remoteId === 'string' ? outbound.remoteId : undefined;
  if (remoteId !== undefined) {
    const bound = report.get(remoteId) as StatsRecord | undefined;
    if (bound && bound.type === 'remote-inbound-rtp') return bound;
  }
  let fallback: StatsRecord | undefined;
  report.forEach((entry) => {
    const stat = entry as StatsRecord;
    if (stat.type === 'remote-inbound-rtp'
      && (stat.kind === 'video' || stat.mediaType === 'video')
      && fallback === undefined) {
      fallback = stat;
    }
  });
  return fallback;
}
