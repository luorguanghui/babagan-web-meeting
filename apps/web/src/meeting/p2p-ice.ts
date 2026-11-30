import type { P2pTurnProvider } from '@meeting/contracts';

import { iceCredentialsExpireSoon } from './ice-credentials.js';

const ICE_RESTART_ATTRIBUTE = 'a=x-babagan-ice-restart:';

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
