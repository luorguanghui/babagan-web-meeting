import Qmux from '@moq/qmux';
import type { ScreenMoqProgress } from '@meeting/contracts';

import { getClientSnapshot } from '../client/client-host.js';
import type { MoqRoute } from './screen-moq-stats.js';

export interface MediaGrant {
  url: string;
  namespace: string;
  slug?: string;
  shareId?: string;
  preferBridge?: boolean;
  report?: (progress: ScreenMoqProgress) => void;
}

export const protocol = 'moqt-18';
const subprotocol = 'qmux-02.' + protocol;
const relay = /^https:\/\/draft-18\.cloudflare\.mediaoverquic\.com\/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,3999})$/;

export function mediaRoutes(grant: MediaGrant): MoqRoute[] {
  const { host, info } = getClientSnapshot();
  const routes: MoqRoute[] = [];
  if (host?.platform === 'windows' && info?.physicalMoq === 1) routes.push('physical');
  else if (typeof WebTransport === 'function' && 'protocol' in WebTransport.prototype) routes.push('direct');
  if (grant.slug && grant.shareId && typeof WebSocket === 'function') routes.push('bridge');
  return grant.preferBridge && routes.includes('bridge') ? routes.reverse() : routes;
}

// Return the opening transport immediately so its owner can close it on
// cancellation, even when neither ready nor closed has settled yet.
export async function createMoqTransport(grant: MediaGrant, route: MoqRoute, signal: AbortSignal): Promise<WebTransport> {
  signal.throwIfAborted();
  const token = relay.exec(grant.url)?.[1];
  if (!token) throw new Error('Invalid MoQ grant');
  if (route === 'direct') {
    return new WebTransport(grant.url, {
      allowPooling: false, congestionControl: 'low-latency', protocols: [protocol]
    } as WebTransportOptions);
  }
  if (route === 'physical') {
    const { host } = getClientSnapshot();
    if (host?.platform !== 'windows') throw new Error('Physical route unavailable');
    const local = await host.request<{ port: number; credential: string }>('meeting.moq', { token }, { signal, timeoutMs: 5_500 });
    signal.throwIfAborted();
    if (!Number.isInteger(local?.port) || local.port < 1024 || local.port > 65535
        || !/^[\w-]{43}$/.test(local.credential)) throw new Error('Invalid physical MoQ route');
    // The single-use loopback credential never appears in a URL. The native
    // process uses the Cloudflare grant exclusively on its TLS connection.
    const socket = new WebSocket(`ws://127.0.0.1:${local.port}/moq`, [subprotocol, 'auth.' + local.credential]);
    // QMux's structural WebSocketLike types its handler inputs as unknown,
    // while lib.dom types the corresponding browser callbacks as Event.
    return new Qmux(socket as unknown as ConstructorParameters<typeof Qmux>[0]);
  }
  if (!grant.slug || !grant.shareId) throw new Error('Missing MoQ publication');
  const slug = encodeURIComponent(grant.slug);
  const id = encodeURIComponent(grant.shareId);
  const endpoint = new URL(`/api/v1/meetings/${slug}/screen-moq/publications/${id}/transport`, location.origin);
  endpoint.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return new Qmux(endpoint, { protocols: [subprotocol], requireProtocol: true });
}
