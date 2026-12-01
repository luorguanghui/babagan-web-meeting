import {
  SCREEN_SHARE_ICE_AGE_MAX_MS,
  SCREEN_SHARE_ICE_COUNTER_MAX,
  type ScreenShareIceQuality
} from '@meeting/contracts';
import { selectedCandidateAddressFamily } from './webrtc-stats.js';

export type ScreenIceRetryReason = NonNullable<ScreenShareIceQuality['lastRetryReason']>;
export type ScreenIceAttemptReason = ScreenShareIceQuality['attemptReason'];
export type ScreenIcePolicyReason = ScreenShareIceQuality['policyReason'];
export type ScreenIceSource = Pick<ScreenShareIceQuality,
  'requestedPolicy' | 'appliedPolicy' | 'policyReason' | 'state' | 'gatheringState' | 'ageMs' | 'attemptReason'
  | 'lastRetryReason' | 'lastRetryAgoMs' | 'localCandidateErrors' | 'remoteCandidateErrors'> & {
  iceServerUnreachableErrors?: number;
  selectedPair?: Pick<ScreenShareIceQuality, 'localCandidateType' | 'remoteCandidateType'> & {
    addressFamily?: IceEvidence['selectedAddressFamily'];
  };
};

type Stat = RTCStats & Record<string, unknown>;
type IceEvidence = NonNullable<ScreenShareIceQuality['evidence']>;
type IceAdapter = NonNullable<IceEvidence['selectedLocalAdapter']>;

export function iceElapsedMs(now: number, then: number): number {
  return Math.min(SCREEN_SHARE_ICE_AGE_MAX_MS, Math.max(0, Math.round(now - then)));
}

export function incrementIceCounter(count: number): number {
  return Math.min(SCREEN_SHARE_ICE_COUNTER_MAX, count + 1);
}

function candidateType(stat?: Stat): RTCIceCandidateType | undefined {
  switch (stat?.candidateType) {
    case 'host':
    case 'srflx':
    case 'prflx':
    case 'relay':
      return stat.candidateType;
  }
}

function candidateAdapter(stat?: Stat): IceAdapter | undefined {
  switch (stat?.networkType) {
    case 'wifi':
    case 'ethernet':
    case 'cellular':
    case 'vpn':
    case 'bluetooth':
      return stat.networkType;
  }
}

function relayProtocol(stat?: Stat): IceEvidence['selectedRelayProtocol'] {
  if (candidateType(stat) !== 'relay') return undefined;
  const protocol = stat?.relayProtocol;
  if (protocol === 'udp' || protocol === 'tcp' || protocol === 'tls') return protocol;
}

function addCounter(total: number | undefined, value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? Math.min(SCREEN_SHARE_ICE_COUNTER_MAX, (total ?? 0) + value)
    : total;
}

export function readScreenIceQuality(
  source: ScreenIceSource,
  report: RTCStatsReport | undefined,
  transport: string
): ScreenShareIceQuality {
  const get = (id: unknown): Stat | undefined => typeof id === 'string' ? report?.get(id) as Stat | undefined : undefined;
  let localDirectCandidates: number | undefined;
  let remoteDirectCandidates: number | undefined;
  let directChecksSent: number | undefined;
  let directResponsesReceived: number | undefined;
  const evidence: IceEvidence = { iceServerUnreachableErrors: source.iceServerUnreachableErrors };
  const directLocalAdapters = new Set<IceAdapter>();
  let transportPairId: unknown;
  let videoTransportId: unknown;
  let fallbackPair: Stat | undefined;
  const nominatedPairsByTransport = new Map<string, Stat>();
  report?.forEach(entry => {
    const stat = entry as Stat;
    if (stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string') {
      transportPairId ??= stat.selectedCandidatePairId;
    }
    if ((stat.type === 'inbound-rtp' || stat.type === 'outbound-rtp')
      && (stat.kind === 'video' || stat.mediaType === 'video')) {
      videoTransportId ??= stat.transportId;
    }
    if (stat.type === 'local-candidate' || stat.type === 'remote-candidate') {
      const type = candidateType(stat);
      if (type === undefined) return;
      const direct = type === 'relay' ? 0 : 1;
      if (stat.type === 'local-candidate') {
        localDirectCandidates = addCounter(localDirectCandidates, direct);
        const adapter = candidateAdapter(stat);
        if (direct && adapter !== undefined) directLocalAdapters.add(adapter);
      } else remoteDirectCandidates = addCounter(remoteDirectCandidates, direct);
    }
    if (stat.type !== 'candidate-pair') return;
    if (stat.state === 'succeeded' && (stat.nominated === true || stat.selected === true)) {
      fallbackPair ??= stat;
      if (typeof stat.transportId === 'string' && !nominatedPairsByTransport.has(stat.transportId)) {
        nominatedPairsByTransport.set(stat.transportId, stat);
      }
    }
    const local = get(stat.localCandidateId);
    const remote = get(stat.remoteCandidateId);
    const localType = candidateType(local);
    const remoteType = candidateType(remote);
    if (!localType || !remoteType || localType === 'relay' || remoteType === 'relay') return;
    directChecksSent = addCounter(directChecksSent, stat.requestsSent);
    directResponsesReceived = addCounter(directResponsesReceived, stat.responsesReceived);
    evidence.directChecksReceived = addCounter(evidence.directChecksReceived, stat.requestsReceived);
    const protocol = local?.protocol;
    if (protocol === remote?.protocol && (protocol === 'udp' || protocol === 'tcp')) {
      evidence.directUdpPairs = addCounter(evidence.directUdpPairs, Number(protocol === 'udp'));
      evidence.directTcpPairs = addCounter(evidence.directTcpPairs, Number(protocol === 'tcp'));
    }
    if (typeof stat.state === 'string') {
      evidence.directSucceededPairs = addCounter(evidence.directSucceededPairs, Number(stat.state === 'succeeded'));
    }
  });

  const pair = typeof videoTransportId === 'string'
    ? get(get(videoTransportId)?.selectedCandidatePairId) ?? nominatedPairsByTransport.get(videoTransportId)
    : get(transportPairId) ?? fallbackPair;
  const selectedLocal = get(pair?.localCandidateId);
  const selectedRemote = get(pair?.remoteCandidateId);
  evidence.selectedLocalAdapter = candidateAdapter(selectedLocal);
  evidence.selectedRelayProtocol = relayProtocol(selectedLocal);
  evidence.selectedAddressFamily = source.selectedPair?.addressFamily ?? selectedCandidateAddressFamily(selectedLocal, selectedRemote);
  if (directLocalAdapters.size > 0) evidence.directLocalAdapters = [...directLocalAdapters].sort();
  const localCandidateType = source.selectedPair?.localCandidateType ?? candidateType(selectedLocal);
  const remoteCandidateType = source.selectedPair?.remoteCandidateType ?? candidateType(selectedRemote);
  const selectedReason = localCandidateType === 'relay' || remoteCandidateType === 'relay' ? 'relay-pair'
    : localCandidateType && remoteCandidateType ? 'direct-pair'
    : transport === 'turn' && source.appliedPolicy === 'relay' ? 'relay-policy' : 'unknown';
  return {
    requestedPolicy: source.requestedPolicy,
    appliedPolicy: source.appliedPolicy,
    policyReason: source.policyReason,
    state: source.state,
    gatheringState: source.gatheringState,
    ageMs: source.ageMs,
    attemptReason: source.attemptReason,
    lastRetryReason: source.lastRetryReason,
    lastRetryAgoMs: source.lastRetryAgoMs,
    localCandidateErrors: source.localCandidateErrors,
    remoteCandidateErrors: source.remoteCandidateErrors,
    selectedReason,
    localCandidateType,
    remoteCandidateType,
    localDirectCandidates,
    remoteDirectCandidates,
    directChecksSent,
    directResponsesReceived,
    evidence: Object.values(evidence).some(value => value !== undefined) ? evidence : undefined
  };
}
