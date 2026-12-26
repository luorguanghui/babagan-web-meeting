import {
  allowsDirectRouteTrickle, directRouteSdp, isDirectRouteCandidate, P2P_NATIVE_ONLY_HANDOVER_ATTRIBUTE,
  P2P_QUALITY_HANDOVER_ATTRIBUTE, type P2pHandoverRoute, type P2pTurnProvider
} from '@meeting/contracts';
export { allowsDirectRouteTrickle, directRouteFamily, directRouteSdp, stripHandoverIceCandidates } from '@meeting/contracts';

import { iceCredentialsExpireSoon } from './ice-credentials.js';
import { normalizedIpAddress, type P2pDirectPath } from './p2p-media-health.js';

const ICE_RESTART_ATTRIBUTE = 'a=x-babagan-ice-restart:';

/** Preserve the media ID and index across the string-only signaling envelope. */
export function serializeIceCandidate(candidate: RTCIceCandidate): string {
  return JSON.stringify(candidate.toJSON());
}

export function deserializeIceCandidate(raw: string): RTCIceCandidateInit {
  if (raw.startsWith('candidate:')) return { candidate: raw };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && typeof (parsed as { candidate?: unknown }).candidate === 'string') {
      return parsed as RTCIceCandidateInit;
    }
  } catch {
    // Older peers may send the candidate attribute without a JSON envelope.
  }
  return { candidate: raw };
}

type CandidateSide = 'local' | 'remote';
const globalIPv6Prefix = /^[23][\da-f]{3}:/;
export interface IPv6Exclusion {
  side: CandidateSide;
  address: string;
}

/** Local evidence for one ICE generation. An extra port at the same IP is not another route. */
export class IPv6RouteCandidates {
  private readonly local = new Set<string>();
  private readonly remote = new Set<string>();

  constructor(private readonly exclude?: IPv6Exclusion) {}

  alternative(path: P2pDirectPath): IPv6Exclusion | undefined {
    if (path.addressFamily !== 'IPv6') return;
    // Change just one endpoint so a second address isn't required on both peers.
    for (const side of ['remote', 'local'] as const) {
      // Behind NAT66 the ULA of the physical interface and its advertised
      // public mapping are not evidence of two different routes.
      const address = side === 'remote' ? path.remoteAddress : path.localAddress ?? path.localInterfaceAddress;
      if (address && globalIPv6Prefix.test(address) && [...this[side]].some(ip => ip !== address)) return { side, address };
    }
  }

  allowAddress(side: CandidateSide, address: string): boolean {
    const ip = normalizedIpAddress(address);
    if (ip?.family !== 'IPv6' || !globalIPv6Prefix.test(ip.ip)) return true;
    if (this[side].size < 16) this[side].add(ip.ip);
    return this.exclude?.side !== side || this.exclude.address !== ip.ip;
  }

  allowCandidate(side: CandidateSide, candidate?: string): boolean {
    if (!candidate || !isDirectRouteCandidate(candidate, 'IPv6')) return true;
    const fields = candidate.trim().split(/\s+/);
    return fields[1] !== '1' || fields[2].toLowerCase() !== 'udp' || this.allowAddress(side, fields[4]);
  }

  filterSdp(side: CandidateSide, sdp: string): string {
    return sdp.replace(/^a=(candidate:[^\r\n]*)(?:\r?\n|$)/gm,
      (line, candidate: string) => this.allowCandidate(side, candidate) ? line : '');
  }
}

const RECOVERY_ROUTE_ATTRIBUTE = 'a=x-babagan-ice-route:';
const HANDOVER_CAPABILITY = 'a=x-babagan-handover:1';
const HANDOVER_ATTEMPT_CAPABILITY = 'a=x-babagan-handover-attempts:1';
const HANDOVER_BASE_ATTRIBUTE = 'a=x-babagan-handover-from:';
const HANDOVER_ATTEMPT_ATTRIBUTE = 'a=x-babagan-handover-attempt:';

export function advertiseRouteHandover(sdp: string, quality = false): string {
  const attributes = [HANDOVER_CAPABILITY, HANDOVER_ATTEMPT_CAPABILITY];
  if (quality) attributes.push(P2P_QUALITY_HANDOVER_ATTRIBUTE);
  return sdp.replace(/(\r?\n)(?=m=)/, newline => newline + attributes.join(newline) + newline);
}

export function supportsRouteHandover(sdp: string): boolean {
  return sdp.split(/\r?\nm=/, 1)[0].split(/\r?\n/).includes(HANDOVER_CAPABILITY);
}

export function supportsHandoverAttempts(sdp: string): boolean {
  return sdp.split(/\r?\nm=/, 1)[0].split(/\r?\n/).includes(HANDOVER_ATTEMPT_CAPABILITY);
}

export function supportsQualityHandover(sdp: string): boolean {
  return sdp.split(/\r?\nm=/, 1)[0].split(/\r?\n/).includes(P2P_QUALITY_HANDOVER_ATTRIBUTE);
}

export function isNativeOnlyHandover(sdp: string): boolean {
  return sdp.split(/\r?\nm=/, 1)[0].split(/\r?\n/).includes(P2P_NATIVE_ONLY_HANDOVER_ATTRIBUTE);
}

export function markHandoverOffer(sdp: string, baseGeneration: string, attemptId?: string, nativeOnly?: true): string {
  const attributes = [HANDOVER_BASE_ATTRIBUTE + baseGeneration];
  if (attemptId) attributes.push(HANDOVER_ATTEMPT_ATTRIBUTE + attemptId);
  if (nativeOnly) attributes.push(P2P_NATIVE_ONLY_HANDOVER_ATTRIBUTE);
  return sdp.replace(/(\r?\n)(?=m=)/, (newline) => newline + attributes.join(newline) + newline);
}

export function handoverAttemptId(sdp: string): string | undefined {
  const line = sdp.split(/\r?\nm=/, 1)[0].split(/\r?\n/).find(value => value.startsWith(HANDOVER_ATTEMPT_ATTRIBUTE));
  return line?.slice(HANDOVER_ATTEMPT_ATTRIBUTE.length);
}

export function handoverBaseGeneration(sdp: string): string | undefined {
  const line = sdp.split(/\r?\nm=/, 1)[0].split(/\r?\n/).find(value => value.startsWith(HANDOVER_BASE_ATTRIBUTE));
  const generation = line?.slice(HANDOVER_BASE_ATTRIBUTE.length);
  return generation && /^(?:[\w.-]{1,128})$/.test(generation) ? generation : undefined;
}

export function markRecoveryRoute(sdp: string, route: P2pHandoverRoute | 'auto'): string {
  return sdp.replace(/(\r?\n)(?=m=)/, `$1${RECOVERY_ROUTE_ATTRIBUTE}${route}$1`);
}

export function readRecoveryRoute(sdp: string): P2pHandoverRoute | 'auto' | undefined {
  const session = sdp.split(/\r?\nm=/, 1)[0].split(/\r?\n/);
  return (['auto', 'ipv4-direct', 'ipv6-direct', 'turn'] as const).find(route => session.includes(RECOVERY_ROUTE_ATTRIBUTE + route));
}

/** Direct routes omit TURN allocations. IPv6 also accepts a literal STUN server address. */
export function directIceServers(servers: RTCIceServer[], route?: P2pHandoverRoute): RTCIceServer[] {
  return servers.flatMap(server => {
    const urls = (Array.isArray(server.urls) ? server.urls : [server.urls]).filter(url =>
      /^stuns?:(?:\/\/)?[a-z0-9]/i.test(url) || (route === 'ipv6-direct' && /^stuns?:(?:\/\/)?\[[\da-f:]+\]/i.test(url)));
    return urls.length ? [{ urls }] : [];
  });
}

export function isIpv4DirectCandidate(candidate: string): boolean {
  return isDirectRouteCandidate(candidate, 'IPv4');
}

export function allowsIpv4DirectTrickle(raw: string | null): boolean {
  return allowsDirectRouteTrickle(raw, 'ipv4-direct');
}

export function ipv4DirectSdp(sdp: string): string {
  return directRouteSdp(sdp, 'ipv4-direct');
}

export function iceCandidateMediaIndex(init: RTCIceCandidateInit, sdp?: string): number | undefined {
  if (init.sdpMLineIndex != null) return init.sdpMLineIndex;
  if (!sdp) return;
  const [session, ...sections] = sdp.split(/\r?\nm=/);
  const mids = sections.map(section => /^a=mid:(\S+)\r?$/m.exec(section)?.[1]);
  if (init.sdpMid != null) {
    const index = mids.indexOf(init.sdpMid);
    return index < 0 ? undefined : index;
  }
  if (sections.length === 1) return 0;
  const bundle = /^a=group:BUNDLE[ \t]+([^\r\n]+)/m.exec(session)?.[1].trim().split(/[ \t]+/);
  // A legacy bare candidate can identify the only negotiated ICE transport.
  if (bundle && mids.includes(bundle[0]) && mids.every(mid => mid !== undefined && bundle.includes(mid))) {
    return mids.indexOf(bundle[0]);
  }
}

export function withDefaultIceMediaLine(init: RTCIceCandidateInit, sdp?: string): RTCIceCandidateInit {
  if (!init.candidate || init.sdpMid != null || init.sdpMLineIndex != null) return init;
  const sdpMLineIndex = iceCandidateMediaIndex(init, sdp);
  return sdpMLineIndex === undefined ? init : { ...init, sdpMLineIndex };
}

export function markIceRestartSdp(sdp: string, value: '1' | 'probe'): string {
  return sdp.replace(/(\r?\n)(?=m=)/, `$1${ICE_RESTART_ATTRIBUTE}${value}$1`);
}

export function hasIceRestartSdp(sdp: string, value: '1' | 'probe'): boolean {
  return sdp.split(/\r?\n/).includes(ICE_RESTART_ATTRIBUTE + value);
}

export function iceRestartGeneration(generation: string): string {
  return generation + '-restart';
}

export function iceUsernameFragments(sdp: string): Set<string> {
  return new Set([...sdp.matchAll(/^a=ice-ufrag:(\S+)\r?$/gm)].map(match => match[1]));
}

export function belongsToIceGather(peer: Pick<RTCPeerConnection, 'iceGatheringState'>,
  event: Pick<RTCPeerConnectionIceEvent, 'candidate'>, fragments?: Set<string>): boolean {
  if (!fragments) return false;
  const candidate = event.candidate;
  if (!candidate) return peer.iceGatheringState === 'complete';
  return !candidate.usernameFragment || fragments.has(candidate.usernameFragment);
}

export interface P2pIceServerConfiguration {
  iceServers: RTCIceServer[];
  turnProvider: P2pTurnProvider;
  availableTurnProviders?: P2pTurnProvider[];
  turnCredentialsExpiresAt?: number;
}

export function normalizeP2pIceServerConfiguration(
  value: RTCIceServer[] | P2pIceServerConfiguration
): P2pIceServerConfiguration {
  return Array.isArray(value)
    ? { iceServers: value, turnProvider: 'coturn', availableTurnProviders: ['coturn'] }
    : {
      iceServers: value.iceServers,
      turnProvider: value.turnProvider ?? 'coturn',
      availableTurnProviders: value.availableTurnProviders ?? ['coturn'],
      turnCredentialsExpiresAt: value.turnCredentialsExpiresAt
    };
}

export function iceConfigurationExpiresSoon(
  configuration: P2pIceServerConfiguration,
  nowSeconds = Date.now() / 1_000
): boolean {
  if (configuration.turnCredentialsExpiresAt !== undefined) {
    return configuration.turnCredentialsExpiresAt <= nowSeconds + 60;
  }
  return iceCredentialsExpireSoon(configuration.iceServers, nowSeconds);
}
