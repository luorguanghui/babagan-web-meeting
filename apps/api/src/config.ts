import { isIP } from 'node:net';
import type { P2pTurnProvider } from '@meeting/contracts';
import { validateCloudflareSfuGateway } from './services/cloudflare-sfu-gateway.js';

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  publicBaseUrl: URL;
  livekitUrl: URL;
  livekitInternalUrl: URL;
  livekitApiKey: string;
  livekitApiSecret: string;
  adminPasswordHash: string;
  accountAdminPasswordHash?: string;
  cookieSecret: string;
  databasePath: string;
  p2pStunUrls: string[];
  p2pPunch?: { witnessUrl?: string; directSocket: boolean; stunUrls?: string[];
    alternateWitness?: { url: string; key: Buffer } };
  p2pTurnUrls: string[];
  p2pTurnSecret: string;
  p2pTurnTtlSeconds: number;
  p2pTurnProvider?: P2pTurnProvider;
  cloudflareSfuAppId?: string;
  cloudflareSfuAppSecret?: string;
  cloudflareSfuGatewayUrl?: string;
  cloudflareSfuGatewayToken?: string;
  cloudflareMoqAccountId?: string;
  cloudflareMoqApiToken?: string;
  meetingTtlMs: 86_400_000;
  emptyGraceMs: 600_000;
  reconnectGraceMs: 30_000;
  reservationTtlMs: 60_000;
  maxParticipants: 5;
}

type Environment = Record<string, string | undefined>;

function requireValue(env: Environment, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function parseUrl(env: Environment, name: string, protocols: readonly string[]): URL {
  const value = requireValue(env, name);
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }

  if (!protocols.includes(url.protocol)) {
    throw new Error(`${name} must use ${protocols.join(' or ')}`);
  }

  return url;
}

function parseStunUrls(env: Environment): string[] {
  const urls = requireValue(env, 'P2P_STUN_URLS')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (urls.length === 0 || urls.some((value) => !/^stuns?:/i.test(value))) {
    throw new Error('P2P_STUN_URLS must contain only stun: or stuns: URLs');
  }
  if (urls.some(url => !validIceUrl(url, false))) throw new Error('P2P_STUN_URLS contains an invalid ICE server address');
  return urls;
}

function parsePunchConfig(env: Environment): AppConfig['p2pPunch'] {
  const witnessUrl = env.P2P_PUNCH_WITNESS_URL?.trim().toLowerCase() || undefined;
  if (witnessUrl && (!/^stun:/i.test(witnessUrl) || !validIceUrl(witnessUrl, false) || witnessUrl.length > 512)) {
    throw new Error('P2P_PUNCH_WITNESS_URL must be a UDP stun: URL');
  }
  const alternateUrl = env.P2P_PUNCH_ALTERNATE_WITNESS_URL?.trim().toLowerCase() || undefined;
  const alternateKey = env.P2P_PUNCH_ALTERNATE_WITNESS_KEY?.trim() || undefined;
  if (alternateUrl || alternateKey) {
    if (!witnessUrl || !alternateUrl || !/^stun:/.test(alternateUrl) || !validIceUrl(alternateUrl, false)
      || alternateUrl.length > 512 || alternateUrl === witnessUrl || !/^[a-f0-9]{64}$/i.test(alternateKey ?? '')) {
      throw new Error('P2P_PUNCH_ALTERNATE_WITNESS_URL and P2P_PUNCH_ALTERNATE_WITNESS_KEY require a distinct UDP STUN endpoint and a 32-byte hex key alongside the primary witness');
    }
  }
  const source = env.P2P_PUNCH_DIRECT_SOCKET?.trim() || 'false';
  if (!['true', 'false'].includes(source)) throw new Error('P2P_PUNCH_DIRECT_SOCKET must be true or false');
  const override = env.P2P_PUNCH_STUN_URLS?.trim();
  const stunUrls = override?.split(',').map(url => url.trim().toLowerCase());
  if (stunUrls && (stunUrls.length > 8 || new Set(stunUrls).size !== stunUrls.length || stunUrls.some(url =>
    url.length > 512 || !/^stun:/.test(url) || !/:\d+$/.test(url) || !validIceUrl(url, false)))) {
    throw new Error('P2P_PUNCH_STUN_URLS must contain 1 to 8 distinct UDP stun:host:port URLs');
  }
  if (stunUrls && !witnessUrl && source !== 'true') throw new Error('P2P_PUNCH_STUN_URLS requires an enabled punch address verifier');
  return witnessUrl || source === 'true' ? { witnessUrl, directSocket: source === 'true', ...(stunUrls && { stunUrls }),
    ...(alternateUrl && alternateKey && { alternateWitness: { url: alternateUrl, key: Buffer.from(alternateKey, 'hex') } }) } : undefined;
}

function validIceUrl(url: string, allowTransport: boolean): boolean {
  const match = /^[a-z]+:(\[[a-f0-9:.]+\]|[a-z0-9_.-]+)(?::([0-9]{1,5}))?(\?transport=(?:tcp|udp))?$/i.exec(url);
  if (!match) return false;
  const [, host = '', port, transport] = match;
  return (!host.startsWith('[') || isIP(host.slice(1, -1)) === 6)
    && (!port || (Number(port) > 0 && Number(port) <= 65535))
    && (!transport || allowTransport);
}

function parseTurnUrls(env: Environment): string[] {
  const urls = requireValue(env, 'P2P_TURN_URLS')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (urls.length === 0 || urls.some((value) => !/^turns?:/i.test(value))) {
    throw new Error('P2P_TURN_URLS must contain only turn: or turns: URLs');
  }
  if (urls.some(url => !validIceUrl(url, true))) throw new Error('P2P_TURN_URLS contains an invalid ICE server address');
  const externalIpv6 = env.TURN_EXTERNAL_IPV6?.trim();
  if (!externalIpv6) return urls;
  if (!/^[23][a-f0-9]{3}:[a-f0-9:]+$/i.test(externalIpv6) || isIP(externalIpv6) !== 6) {
    throw new Error('TURN_EXTERNAL_IPV6 must be a bare global IPv6 address');
  }
  const ipv6Host = new URL(`http://[${externalIpv6}]`).hostname;
  if (/^\[2001:2:(?:0:|:)/.test(ipv6Host)) {
    throw new Error('TURN_EXTERNAL_IPV6 must be a bare global IPv6 address');
  }
  return [...new Set([...urls, `turn:[${externalIpv6}]:3478?transport=udp`])];
}

function parseTurnTtlSeconds(env: Environment): number {
  const raw = requireValue(env, 'P2P_TURN_TTL_SECONDS');
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error('P2P_TURN_TTL_SECONDS must be an integer');
  if (value < 60 || value > 3_600) {
    throw new Error('P2P_TURN_TTL_SECONDS must be between 60 and 3600');
  }
  return value;
}

function parseTurnProvider(env: Environment): P2pTurnProvider {
  const value = env.P2P_TURN_PROVIDER?.trim() || 'coturn';
  if (value !== 'coturn') throw new Error('P2P_TURN_PROVIDER must be coturn');
  return value;
}

function parseCloudflareSfu(env: Environment) {
  const cloudflareSfuAppId = env.CLOUDFLARE_SFU_APP_ID?.trim() || undefined;
  const cloudflareSfuAppSecret = env.CLOUDFLARE_SFU_APP_SECRET?.trim() || undefined;
  if (!!cloudflareSfuAppId !== !!cloudflareSfuAppSecret) throw new Error('CLOUDFLARE_SFU_APP_ID and CLOUDFLARE_SFU_APP_SECRET must both be set or both be empty');
  if (cloudflareSfuAppId && !/^[A-Za-z0-9_-]+$/.test(cloudflareSfuAppId)) throw new Error('CLOUDFLARE_SFU_APP_ID must be an identifier');
  const cloudflareSfuGatewayUrl = validateCloudflareSfuGateway(env.CLOUDFLARE_SFU_GATEWAY_URL);
  const cloudflareSfuGatewayToken = env.CLOUDFLARE_SFU_GATEWAY_TOKEN?.trim() || undefined;
  if (cloudflareSfuGatewayUrl && !/^[A-Za-z0-9_-]{43,128}$/.test(cloudflareSfuGatewayToken ?? '')) throw new Error('CLOUDFLARE_SFU_GATEWAY_TOKEN is required and must be a strong token');
  if (cloudflareSfuGatewayToken && !cloudflareSfuGatewayUrl) throw new Error('CLOUDFLARE_SFU_GATEWAY_TOKEN requires CLOUDFLARE_SFU_GATEWAY_URL');
  return { cloudflareSfuAppId, cloudflareSfuAppSecret, cloudflareSfuGatewayUrl, cloudflareSfuGatewayToken };
}
export function loadConfig(env: Environment): AppConfig {
  const nodeEnv = env.NODE_ENV ?? 'development';
  if (nodeEnv !== 'development' && nodeEnv !== 'test' && nodeEnv !== 'production') {
    throw new Error('NODE_ENV must be development, test, or production');
  }

  const publicBaseUrl = parseUrl(env, 'PUBLIC_BASE_URL', ['http:', 'https:']);
  if (nodeEnv === 'production' && publicBaseUrl.protocol !== 'https:') {
    throw new Error('PUBLIC_BASE_URL must use https in production');
  }

  const cookieSecret = requireValue(env, 'COOKIE_SECRET');
  if (Buffer.byteLength(cookieSecret, 'utf8') < 32) {
    throw new Error('COOKIE_SECRET must be at least 32 bytes');
  }

  const p2pTurnSecret = requireValue(env, 'P2P_TURN_SECRET');
  if (Buffer.byteLength(p2pTurnSecret, 'utf8') < 32) {
    throw new Error('P2P_TURN_SECRET must be at least 32 bytes');
  }

  const accountAdminPasswordHash = env.ACCOUNT_ADMIN_PASSWORD_HASH?.trim() || undefined;
  if (accountAdminPasswordHash && !accountAdminPasswordHash.startsWith('$argon2id$')) {
    throw new Error('ACCOUNT_ADMIN_PASSWORD_HASH must be an Argon2id hash');
  }
  const p2pTurnProvider = parseTurnProvider(env);
  const cloudflareMoqAccountId = env.CLOUDFLARE_MOQ_ACCOUNT_ID?.trim() || undefined;
  const cloudflareMoqApiToken = env.CLOUDFLARE_MOQ_API_TOKEN?.trim() || undefined;
  if (!!cloudflareMoqAccountId !== !!cloudflareMoqApiToken) {
    throw new Error('CLOUDFLARE_MOQ_ACCOUNT_ID and CLOUDFLARE_MOQ_API_TOKEN must both be configured to enable MoQ');
  }
  if (cloudflareMoqAccountId && !/^[A-Za-z0-9_-]{1,128}$/.test(cloudflareMoqAccountId)) {
    throw new Error('CLOUDFLARE_MOQ_ACCOUNT_ID is invalid');
  }
  if (cloudflareMoqApiToken && !/^[A-Za-z0-9_-]+$/.test(cloudflareMoqApiToken)) {
    throw new Error('CLOUDFLARE_MOQ_API_TOKEN is invalid');
  }
  return {
    nodeEnv,
    publicBaseUrl,
    livekitUrl: parseUrl(env, 'LIVEKIT_URL', ['wss:']),
    livekitInternalUrl: parseUrl(env, 'LIVEKIT_INTERNAL_URL', ['ws:', 'wss:']),
    livekitApiKey: requireValue(env, 'LIVEKIT_API_KEY'),
    livekitApiSecret: requireValue(env, 'LIVEKIT_API_SECRET'),
    adminPasswordHash: requireValue(env, 'ADMIN_PASSWORD_HASH'),
    accountAdminPasswordHash,
    cookieSecret,
    databasePath: requireValue(env, 'DATABASE_PATH'),
    p2pStunUrls: parseStunUrls(env),
    p2pPunch: parsePunchConfig(env),
    p2pTurnUrls: parseTurnUrls(env),
    p2pTurnSecret,
    p2pTurnTtlSeconds: parseTurnTtlSeconds(env),
    p2pTurnProvider,
    ...parseCloudflareSfu(env),
    cloudflareMoqAccountId,
    cloudflareMoqApiToken,
    meetingTtlMs: 86_400_000,
    emptyGraceMs: 600_000,
    reconnectGraceMs: 30_000,
    reservationTtlMs: 60_000,
    maxParticipants: 5
  };
}
