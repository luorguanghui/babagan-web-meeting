import { createHmac } from 'node:crypto';

import type { AppConfig } from '../config.js';

export function configuredStunUrls(config: Pick<AppConfig, 'p2pTurnUrls' | 'p2pStunUrls'>): string[] {
  const ownStunUrls = config.p2pTurnUrls.flatMap((url) => {
    const match = /^turn:([^?]+)(?:\?transport=udp)?$/i.exec(url);
    return match ? ['stun:' + match[1]] : [];
  });
  return [...new Set([...ownStunUrls, ...config.p2pStunUrls])];
}

export function createTurnCredentials(input: {
  secret: string;
  participantIdentity: string;
  ttlSeconds: number;
  nowSeconds: number;
}): { username: string; credential: string } {
  const expiry = Math.floor(input.nowSeconds) + input.ttlSeconds;
  const username = `${expiry}:${input.participantIdentity}`;
  const credential = createHmac('sha1', input.secret).update(username).digest('base64');
  return { username, credential };
}
