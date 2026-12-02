import type { P2pRecoveryRoute, P2pTurnProvider } from '@meeting/contracts';

import { iceCredentialsExpireSoon } from './ice-credentials.js';

const ICE_RESTART_ATTRIBUTE = 'a=x-babagan-ice-restart:';
const IPV6_FIRST_ATTRIBUTE = 'a=x-babagan-ipv6-first:1';
const IPV6_FIRST_GRACE_MS = 750;
const IPV6_FIRST_MAX_PENDING = 120;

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

export function hasIpv6FirstSdp(sdp: string): boolean {
  return sdp.split(/\r?\nm=/, 1)[0].split(/\r?\n/).includes(IPV6_FIRST_ATTRIBUTE);
}

export function markIpv6FirstSdp(sdp: string): string {
  if (hasIpv6FirstSdp(sdp)) return sdp;
  return sdp.replace(/(\r?\n)(?=m=)/, `$1${IPV6_FIRST_ATTRIBUTE}$1`);
}

const RECOVERY_ROUTE_ATTRIBUTE = 'a=x-babagan-ice-route:';

export function markRecoveryRoute(sdp: string, route: P2pRecoveryRoute | 'auto'): string {
  return sdp.replace(/(\r?\n)(?=m=)/, `$1${RECOVERY_ROUTE_ATTRIBUTE}${route}$1`);
}

export function readRecoveryRoute(sdp: string): P2pRecoveryRoute | 'auto' | undefined {
  const session = sdp.split(/\r?\nm=/, 1)[0].split(/\r?\n/);
  return (['auto', 'ipv4-direct', 'turn'] as const).find(route => session.includes(RECOVERY_ROUTE_ATTRIBUTE + route));
}

/** Both peers omit TURN allocations and signal only literal IPv4 direct endpoints for this generation. */
export function directIceServers(servers: RTCIceServer[]): RTCIceServer[] {
  return servers.flatMap(server => {
    const urls = (Array.isArray(server.urls) ? server.urls : [server.urls]).filter(url => /^stuns?:/i.test(url));
    return urls.length ? [{ urls }] : [];
  });
}

export function isIpv4DirectCandidate(candidate: string): boolean {
  const parts = candidate.trim().split(/\s+/);
  return parts.length >= 8 && parts[0].startsWith('candidate:') && parts[6] === 'typ'
    && ['host', 'srflx', 'prflx'].includes(parts[7]) && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(parts[4])
    && parts[4].split('.').every(octet => Number(octet) <= 255);
}

export function allowsIpv4DirectTrickle(raw: string | null): boolean {
  if (raw === null) return true;
  const attribute = deserializeIceCandidate(raw).candidate;
  return attribute === '' || (attribute !== undefined && isIpv4DirectCandidate(attribute));
}

export function ipv4DirectSdp(sdp: string): string {
  return sdp.replace(/^a=(candidate:[^\r\n]*|remote-candidates:[^\r\n]*)(?:\r?\n|$)/gm,
    (line, candidate: string) => isIpv4DirectCandidate(candidate) ? line : '');
}

function preferredIpv6Candidate(candidate: string): boolean {
  const parts = deserializeIceCandidate(candidate).candidate?.trim().split(/\s+/);
  if (!parts || parts.length < 8 || !parts[0].startsWith('candidate:') || parts[2].toLowerCase() !== 'udp'
    || parts[6] !== 'typ' || (parts[7] !== 'host' && parts[7] !== 'srflx' && parts[7] !== 'prflx')) return false;
  // Global and unique-local addresses can make direct IPv6 pairs.
  return /^(?:[23][a-f0-9]{3}|f[cd][a-f0-9]{2}):[a-f0-9:]+$/i.test(parts[4]);
}

/** Gives direct IPv6 checks a bounded head start within a single ICE generation. */
export class Ipv6FirstTrickle {
  private readonly pending: Array<string | null> = [];
  private timer?: ReturnType<typeof setTimeout>;
  private prefersIpv6 = false;
  private released = false;
  private closed = false;

  constructor(private readonly send: (candidate: string | null) => void) {}

  push(candidate: string | null): void {
    if (this.closed) return;
    if (this.released) {
      this.send(candidate);
      return;
    }
    if (candidate !== null && preferredIpv6Candidate(candidate)) {
      this.prefersIpv6 = true;
      this.timer ??= setTimeout(() => this.release(), IPV6_FIRST_GRACE_MS);
      this.send(candidate);
      return;
    }
    this.pending.push(candidate);
    if ((candidate === null && !this.prefersIpv6) || this.pending.length >= IPV6_FIRST_MAX_PENDING) this.release();
    else this.timer ??= setTimeout(() => this.release(), IPV6_FIRST_GRACE_MS);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.pending.length = 0;
  }

  private release(): void {
    clearTimeout(this.timer);
    this.released = true;
    for (const candidate of this.pending.splice(0)) {
      if (this.closed) break;
      this.send(candidate);
    }
  }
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

export function belongsToIceGather(peer: RTCPeerConnection, event: RTCPeerConnectionIceEvent, fragments?: Set<string>): boolean {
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
