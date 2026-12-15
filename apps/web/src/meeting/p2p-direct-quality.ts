import type { P2pDirectPath, P2pMediaHealth } from './p2p-media-health.js';
import type { ProjectStats } from './software-media/encoder.js';
import { sameCounter } from './webrtc-stats.js';

const REQUIRED_WINS = 3;
const MIN_RTP_PACKETS = 20;
const MIN_FRAME_RATE = 2;

type ProjectDeliveryCounters = Pick<ProjectStats, 'receivedBytes' | 'decodedFrames' | 'renderedFrames' | 'droppedFrames'>
  & Partial<Pick<ProjectStats, 'codec' | 'width' | 'height' | 'receiveGeneration'>>;

export interface DirectMediaObservation {
  sampledAt: number;
  health: P2pMediaHealth;
  project?: ProjectDeliveryCounters;
  sourceId?: string | number;
}

/** Diagnostic values are interval deltas/rates, with no endpoint or counter identities. */
export interface DirectMediaInterval {
  decodedFps: number;
  bytesReceived: number;
  renderedFps?: number;
  lossRatio?: number;
  nackRatio?: number;
  nackPressure?: boolean;
  bufferMs?: number;
  dropRatio?: number;
  freezeCount?: number;
  jitterMs?: number;
  iceRoundTripTimeMs?: number;
  remoteRoundTripTimeMs?: number;
}

type ComparisonReason = 'collecting' | 'stale' | 'non-direct' | 'unverified-path' | 'same-path' | 'media-mismatch'
  | 'reset' | 'insufficient-media' | 'frozen' | 'worse' | 'tie' | 'improved';

export interface DirectMediaComparisonResult {
  decision: 'waiting' | 'keep' | 'switch';
  reason: ComparisonReason;
  consecutiveWins: number;
  baseline?: DirectMediaInterval;
  candidate?: DirectMediaInterval;
}

// NACKs are feedback messages, not lost packets. A sustained, high request
// rate can reveal a damaged path even when FEC/RTX hides the loss counter.
export function repairPressure(was: P2pMediaHealth['inboundVideo'], now: P2pMediaHealth['inboundVideo'], ms: number) {
  if (!now || !was || !sameCounter(now, was) || ms <= 0) return;
  const nacks = delta(was.nackCount, now.nackCount);
  const received = delta(was.packetsReceived, now.packetsReceived);
  if (nacks === undefined || !received || received < MIN_RTP_PACKETS) return;
  const nackRatio = nacks / received;
  return { nackRatio, nackPressure: nacks * 1000 >= 5 * ms && nackRatio >= .03 };
}

/** Compares observations taken concurrently while the established receiver remains active. */
export class DirectMediaQualityComparison {
  private previous?: { baseline: DirectMediaObservation; candidate: DirectMediaObservation };
  private consecutiveWins = 0;
  private winningMs = 0;

  constructor(private readonly sampleIntervalMs = 1_000) {}

  observe(baseline: DirectMediaObservation, candidate: DirectMediaObservation): DirectMediaComparisonResult {
    if (!Number.isFinite(baseline.sampledAt) || !Number.isFinite(candidate.sampledAt)
      || Math.abs(baseline.sampledAt - candidate.sampledAt) > this.sampleIntervalMs * .75) {
      return this.keep('stale');
    }
    const previous = this.previous;
    if (previous && (baseline.sampledAt <= previous.baseline.sampledAt || candidate.sampledAt <= previous.candidate.sampledAt)) {
      return this.keep('stale');
    }
    if (baseline.health.path !== 'direct' || candidate.health.path !== 'direct') return this.keep('non-direct');
    if (!baseline.health.directPath || !candidate.health.directPath) return this.keep('unverified-path');
    const paths = comparePaths(baseline.health.directPath, candidate.health.directPath);
    if (paths !== 'distinct') return this.keep(paths);
    if (Boolean(baseline.project) !== Boolean(candidate.project)) return this.keep('media-mismatch');
    if (!previous) {
      this.previous = { baseline, candidate };
      return { decision: 'waiting', reason: 'collecting', consecutiveWins: 0 };
    }

    const baselineMs = baseline.sampledAt - previous.baseline.sampledAt;
    const candidateMs = candidate.sampledAt - previous.candidate.sampledAt;
    const sharedMs = Math.min(baseline.sampledAt, candidate.sampledAt)
      - Math.max(previous.baseline.sampledAt, previous.candidate.sampledAt);
    if (Math.max(baselineMs, candidateMs) > this.sampleIntervalMs * 2.5) {
      this.previous = { baseline, candidate };
      return this.keep('stale');
    }
    const elapsed = Math.min(baselineMs, candidateMs);
    if (elapsed < this.sampleIntervalMs * .75) {
      return { decision: 'waiting', reason: 'collecting', consecutiveWins: this.consecutiveWins };
    }
    this.previous = { baseline, candidate };
    if (sharedMs < elapsed * .5) return this.keep('stale');

    const before = mediaInterval(previous.baseline, baseline, baselineMs);
    const after = mediaInterval(previous.candidate, candidate, candidateMs);
    if (typeof before === 'string') return this.keep(before);
    if (typeof after === 'string') return this.keep(after, before);
    if (after.decodedFps < MIN_FRAME_RATE || (after.renderedFps ?? Infinity) < MIN_FRAME_RATE || (after.freezeCount ?? 0) > 0) {
      return this.keep('frozen', before, after);
    }
    if (before.decodedFps < MIN_FRAME_RATE || (before.renderedFps ?? Infinity) < MIN_FRAME_RATE) {
      return this.keep('insufficient-media', before, after);
    }
    if ((before.nackPressure && after.nackRatio === undefined)
      || (before.bufferMs !== undefined && after.bufferMs === undefined)
      || (before.dropRatio !== undefined && after.dropRatio === undefined)) {
      return this.keep('insufficient-media', before, after);
    }
    if (after.bytesReceived / candidateMs < before.bytesReceived / baselineMs * .75
      || higher(after.bufferMs, before.bufferMs, 12)
      || higher(after.nackRatio, before.nackRatio, .01)
      || (after.nackPressure && !before.nackPressure)
      || after.decodedFps < before.decodedFps * .9 || lower(after.renderedFps, before.renderedFps, 1, .9)
      || higher(after.lossRatio, before.lossRatio, .005) || higher(after.dropRatio, before.dropRatio, .005)
      || higher(after.jitterMs, before.jitterMs, 3) || higher(after.iceRoundTripTimeMs, before.iceRoundTripTimeMs, 10)
      || higher(after.remoteRoundTripTimeMs, before.remoteRoundTripTimeMs, 10)) return this.keep('worse', before, after);

    const freshIceRtt = progressed(previous.baseline.health.iceResponsesReceived, baseline.health.iceResponsesReceived)
      && progressed(previous.candidate.health.iceResponsesReceived, candidate.health.iceResponsesReceived);
    const freshRemoteRtt = progressed(previous.baseline.health.remoteRttMeasurements, baseline.health.remoteRttMeasurements)
      && progressed(previous.candidate.health.remoteRttMeasurements, candidate.health.remoteRttMeasurements);
    const improved = lower(after.lossRatio, before.lossRatio, .025, .75)
      || (before.nackPressure && lower(after.nackRatio, before.nackRatio, .015, .5))
      || lower(after.dropRatio, before.dropRatio, .025, .75)
      || lower(after.jitterMs, before.jitterMs, 5, .8)
      || (freshIceRtt && lower(after.iceRoundTripTimeMs, before.iceRoundTripTimeMs, 20, .8))
      || (freshRemoteRtt && lower(after.remoteRoundTripTimeMs, before.remoteRoundTripTimeMs, 20, .8))
      || lower(before.decodedFps, after.decodedFps, 2, .85)
      || lower(before.renderedFps, after.renderedFps, 2, .85)
      || ((before.freezeCount ?? 0) > 0 && after.freezeCount === 0);
    if (!improved) return this.keep('tie', before, after);

    this.consecutiveWins++;
    this.winningMs += elapsed;
    const sustained = this.consecutiveWins >= REQUIRED_WINS && this.winningMs >= REQUIRED_WINS * this.sampleIntervalMs;
    return { decision: sustained ? 'switch' : 'waiting', reason: 'improved', consecutiveWins: this.consecutiveWins,
      baseline: before, candidate: after };
  }

  private keep(reason: ComparisonReason, baseline?: DirectMediaInterval, candidate?: DirectMediaInterval): DirectMediaComparisonResult {
    if (reason === 'non-direct' || reason === 'unverified-path' || reason === 'same-path' || reason === 'media-mismatch') {
      this.previous = undefined;
    }
    this.consecutiveWins = 0;
    this.winningMs = 0;
    return { decision: 'keep', reason, consecutiveWins: 0, baseline, candidate };
  }
}

function comparePaths(baseline: P2pDirectPath, candidate: P2pDirectPath): 'distinct' | 'same-path' | 'unverified-path' {
  if (baseline.addressFamily !== candidate.addressFamily) return 'distinct';
  const remoteKnown = baseline.remoteAddress !== undefined && candidate.remoteAddress !== undefined;
  if (remoteKnown && baseline.remoteAddress !== candidate.remoteAddress) return 'distinct';

  const baselineInterface = baseline.localInterfaceAddress;
  const candidateInterface = candidate.localInterfaceAddress;
  const interfacesKnown = baselineInterface !== undefined && candidateInterface !== undefined;
  const localEndpointsKnown = baseline.localAddress !== undefined && candidate.localAddress !== undefined;
  // A physical interface and an advertised NAT mapping are different kinds of evidence.
  if (interfacesKnown && baselineInterface !== candidateInterface) return 'distinct';
  if (localEndpointsKnown && baselineInterface === undefined && candidateInterface === undefined
    && baseline.localAddress !== candidate.localAddress) return 'distinct';
  const sameLocal = interfacesKnown || (localEndpointsKnown && baseline.localAddress === candidate.localAddress);
  return sameLocal && remoteKnown ? 'same-path' : 'unverified-path';
}

function samePath(previous?: P2pDirectPath, current?: P2pDirectPath): boolean {
  return !!previous && !!current && previous.addressFamily === current.addressFamily
    && previous.localAddress === current.localAddress && previous.localInterfaceAddress === current.localInterfaceAddress
    && previous.remoteAddress === current.remoteAddress && previous.remotePort === current.remotePort;
}

function mediaInterval(previous: DirectMediaObservation, current: DirectMediaObservation,
  elapsedMs: number): DirectMediaInterval | 'reset' | 'insufficient-media' {
  const before = previous.health;
  const after = current.health;
  if (!samePath(before.directPath, after.directPath) || !after.pairId || before.pairId !== after.pairId
    || before.pairCounterId !== after.pairCounterId || previous.sourceId !== current.sourceId
    || regressed(before.pairBytesReceived, after.pairBytesReceived) || regressed(before.pairPacketsReceived, after.pairPacketsReceived)
    || regressed(before.iceResponsesReceived, after.iceResponsesReceived)
    || regressed(before.remoteRttMeasurements, after.remoteRttMeasurements)) return 'reset';
  const intervalRtt = { iceRoundTripTimeMs: after.iceRoundTripTimeMs, remoteRoundTripTimeMs: after.remoteRoundTripTimeMs };
  const fps = (frames: number) => frames * 1_000 / elapsedMs;

  if (previous.project && current.project) {
    const was = previous.project;
    const now = current.project;
    if (was.receiveGeneration !== now.receiveGeneration || was.codec !== now.codec || was.width !== now.width
      || was.height !== now.height) return 'reset';
    const bytes = delta(was.receivedBytes, now.receivedBytes);
    const decoded = delta(was.decodedFrames, now.decodedFrames);
    const rendered = delta(was.renderedFrames, now.renderedFrames);
    const dropped = delta(was.droppedFrames, now.droppedFrames);
    if (bytes === undefined || decoded === undefined || rendered === undefined || dropped === undefined) return 'reset';
    if (bytes === 0) return 'insufficient-media';
    return { ...intervalRtt, bytesReceived: bytes, decodedFps: fps(decoded), renderedFps: fps(rendered),
      dropRatio: rendered + dropped > 0 ? dropped / (rendered + dropped) : undefined };
  }
  if (previous.project || current.project) return 'reset';

  const was = before.inboundVideo;
  const now = after.inboundVideo;
  if (!was || !now) return 'insufficient-media';
  if (!sameCounter(now, was) || was.trackIdentifier !== now.trackIdentifier) return 'reset';
  const bytes = delta(was.bytesReceived, now.bytesReceived);
  const decoded = delta(was.framesDecoded, now.framesDecoded);
  const received = delta(was.packetsReceived, now.packetsReceived);
  const lost = delta(was.packetsLost, now.packetsLost);
  const freezeCount = delta(was.freezeCount, now.freezeCount);
  const freezeMs = delta(was.totalFreezesMs, now.totalFreezesMs);
  if (regressed(was.nackCount, now.nackCount) || regressed(was.framesDropped, now.framesDropped)
    || regressed(was.jitterBufferDelay, now.jitterBufferDelay) || regressed(was.jitterBufferEmittedCount, now.jitterBufferEmittedCount)
    || regressed(was.bytesReceived, now.bytesReceived) || regressed(was.framesDecoded, now.framesDecoded)
    || regressed(was.packetsReceived, now.packetsReceived) || regressed(was.packetsLost, now.packetsLost)
    || regressed(was.freezeCount, now.freezeCount) || regressed(was.totalFreezesMs, now.totalFreezesMs)) return 'reset';
  if (!bytes || !received || lost === undefined || decoded === undefined || received + lost < MIN_RTP_PACKETS) return 'insufficient-media';
  const dropped = delta(was.framesDropped, now.framesDropped);
  const delay = delta(was.jitterBufferDelay, now.jitterBufferDelay);
  const emitted = delta(was.jitterBufferEmittedCount, now.jitterBufferEmittedCount);
  return { ...intervalRtt, ...repairPressure(was, now, elapsedMs),
    bufferMs: emitted && delay !== undefined ? delay * 1000 / emitted : undefined,
    dropRatio: dropped !== undefined && decoded + dropped > 0 ? dropped / (decoded + dropped) : undefined,
    bytesReceived: bytes, decodedFps: fps(decoded), lossRatio: lost / (received + lost),
    freezeCount: freezeMs ? Math.max(freezeCount ?? 0, 1) : freezeCount, jitterMs: now.jitterMs };
}

function delta(previous: number | undefined, current: number | undefined): number | undefined {
  return previous !== undefined && current !== undefined && Number.isFinite(previous) && Number.isFinite(current)
    && current >= previous ? current - previous : undefined;
}

function regressed(previous: number | undefined, current: number | undefined): boolean {
  return previous !== undefined && (current === undefined || current < previous);
}

function progressed(previous: number | undefined, current: number | undefined): boolean {
  return (delta(previous, current) ?? 0) > 0;
}

function lower(value: number | undefined, other: number | undefined, minimum: number, ratio: number): boolean {
  return value !== undefined && other !== undefined && other - value >= minimum && value <= other * ratio;
}

function higher(value: number | undefined, other: number | undefined, tolerance: number): boolean {
  return value !== undefined && other !== undefined && value - other > tolerance;
}
