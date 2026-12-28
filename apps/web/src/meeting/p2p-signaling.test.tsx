import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { P2P_CLOSE_PARTICIPANT_SESSION } from '@meeting/contracts';
import { P2pViewerController } from './p2p-viewer-controller.js';

import {
  buildP2pSignalingUrl,
  createP2pSignalingClient,
  type P2pSignalingEvents,
  type P2pWebSocket
} from './p2p-signaling.js';

class FakeWebSocket implements P2pWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly sent: unknown[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: ((event: { code?: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(code?: number): void {
    this.onclose?.({ code });
  }

  open(): void {
    this.onopen?.();
  }

  /** Delivers one JSON-encoded server frame. */
  message(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) });
  }

  /** Simulates the server dropping the connection (optionally after an error). */
  fail(code = 1006): void {
    this.onerror?.(new Error('socket error'));
    this.onclose?.({ code });
  }
}

function lastSocket(): FakeWebSocket {
  return FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
}

function eventHandlers(): P2pSignalingEvents {
  return {
    onWelcome: vi.fn(),
    onPeerJoined: vi.fn(),
    onPeerLeft: vi.fn(),
    onOffer: vi.fn(),
    onAnswer: vi.fn(),
    onIce: vi.fn(),
    onMediaReady: vi.fn(),
    onRetry: vi.fn(),
    onBye: vi.fn(),
    onShareGone: vi.fn(),
    onError: vi.fn()
  };
}

const pageLocation = { protocol: 'https:', host: 'meet.example.test' };

const clients: Array<{ close(): void }> = [];

function createClient(handlers: P2pSignalingEvents = eventHandlers()) {
  const client = createP2pSignalingClient('meeting-slug', 'participant-1', handlers, {
    createWebSocket: (url) => new FakeWebSocket(url),
    location: pageLocation
  });
  clients.push(client);
  return client;
}

/** Connects and returns after the server has delivered the welcome. */
async function connectClient(client = createClient()): Promise<FakeWebSocket> {
  const connected = client.connect();
  const socket = lastSocket();
  socket.open();
  socket.message({ type: 'welcome', peers: [] });
  await connected;
  return socket;
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.useFakeTimers();
});

afterEach(() => {
  for (const client of clients) client.close();
  clients.length = 0;
  vi.useRealTimers();
});

describe('p2p signaling client', () => {
  it('only accepts a host refresh notification without any embedded identity or permission', async () => {
    const onHostChanged = vi.fn();
    const socket = await connectClient(createClient({ ...eventHandlers(), onHostChanged }));
    socket.message({ type: 'host-changed', hostIdentity: 'participant-1' });
    expect(onHostChanged).not.toHaveBeenCalled();
    socket.message({ type: 'host-changed' });
    expect(onHostChanged).toHaveBeenCalledOnce();
  });

  it('dispatches chat invalidations without accepting embedded content', async () => {
    const onChatChanged = vi.fn();
    const socket = await connectClient(createClient({ ...eventHandlers(), onChatChanged }));
    socket.message({ type: 'chat-changed', text: 'untrusted' });
    expect(onChatChanged).not.toHaveBeenCalled();
    socket.message({ type: 'chat-changed' });
    expect(onChatChanged).toHaveBeenCalledOnce();
  });

  it('replays standard SDP when a failed enhanced offer reconnects to an older signaling service', async () => {
    const client = createClient();
    const socket = await connectClient(client);
    socket.message({ type: 'welcome', peers: [], punch: true });
    vi.spyOn(client.punch, 'registered').mockReturnValue(true);
    vi.spyOn(socket, 'send').mockImplementationOnce(() => { throw new Error('connection dropped'); });
    client.sendOffer('viewer', 'sdp', 'g');
    socket.fail();
    await vi.advanceTimersByTimeAsync(1_000);
    const replacement = lastSocket();
    replacement.open();
    replacement.message({ type: 'welcome', peers: [] });
    expect(replacement.sent).toContainEqual({ type: 'offer', to: 'viewer', sdp: 'sdp', generation: 'g' });
  });
  it('recovers SFU discovery from welcome and forwards withdrawal', async () => {
    const events = eventHandlers(); events.onScreenSfu = vi.fn(); const client = createClient(events);
    const connecting = client.connect(); const socket = lastSocket(); socket.open();
    const publication = { shareId: 'share', sessionId: 'session', sharerIdentity: 'Ada', sharerName: 'Ada', tracks: [{ kind: 'video', trackName: 'screen' }] };
    socket.message({ type: 'welcome', peers: [], screenSfu: publication }); await connecting;
    expect(events.onScreenSfu).toHaveBeenCalledWith(publication);
    socket.message({ type: 'screen-sfu', publication: null }); expect(events.onScreenSfu).toHaveBeenLastCalledWith(null);
  });
  it('sends a screen transport request without selecting or trusting a sharer identity', async () => {
    const client = createClient();
    const socket = await connectClient(client);
    client.sendScreenTransport('sfu');
    client.sendScreenTransport('peer');
    expect(socket.sent.slice(1)).toEqual([
      { type: 'screen-transport', transport: 'sfu' },
      { type: 'screen-transport', transport: 'peer' }
    ]);
  });

  it('queues screen transport changes across reconnect until the new welcome', async () => {
    const client = createClient();
    const first = await connectClient(client);
    first.fail();
    client.sendScreenTransport('sfu');
    client.sendScreenTransport('peer');
    vi.advanceTimersByTime(1_000);
    const second = lastSocket();
    second.open();
    expect(second.sent).toEqual([{ type: 'hello', participantIdentity: 'participant-1' }]);
    second.message({ type: 'welcome', peers: [] });
    expect(second.sent.slice(1)).toEqual([
      { type: 'screen-transport', transport: 'sfu' },
      { type: 'screen-transport', transport: 'peer' }
    ]);
  });

  it('dispatches valid screen transport envelopes and ignores malformed ones', async () => {
    const onScreenTransport = vi.fn();
    const socket = await connectClient(createClient({ ...eventHandlers(), onScreenTransport }));
    socket.message({ type: 'screen-transport', from: 'viewer', transport: 'sfu' });
    socket.message({ type: 'screen-transport', from: 'viewer', transport: 'peer' });
    socket.message({ type: 'screen-transport', transport: 'sfu' });
    socket.message({ type: 'screen-transport', from: '', transport: 'sfu' });
    socket.message({ type: 'screen-transport', from: 1, transport: 'sfu' });
    socket.message({ type: 'screen-transport', from: 'viewer', transport: 'turn' });
    socket.message({ type: 'screen-transport', from: 'viewer', transport: 'sfu', to: 'sharer' });
    expect(onScreenTransport.mock.calls).toEqual([['viewer', 'sfu'], ['viewer', 'peer']]);
  });

  it('accepts screen transport envelopes when no optional callback is registered', async () => {
    const socket = await connectClient();
    expect(() => socket.message({ type: 'screen-transport', from: 'viewer', transport: 'sfu' })).not.toThrow();
  });

  it.each([false, true])('reconnects a socket that never receives welcome (open: %s)', async (opened) => {
    const client = createClient();
    const connected = client.connect();
    const rejected = expect(connected).rejects.toThrow('timed out');
    const first = lastSocket();
    if (opened) first.open();
    // A broken network path may never deliver close, even after the server
    // has expired this participant from its P2P roster.
    first.close = vi.fn();
    vi.advanceTimersByTime(10_000);
    await rejected;
    vi.advanceTimersByTime(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const recovered = lastSocket();
    recovered.open();
    recovered.message({ type: 'welcome', peers: [] });
    vi.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('negotiates route retries and binds the IPv4 request to the current generation', async () => {
    const events = eventHandlers();
    const client = createClient(events);
    expect(client.sendRouteRetry('sharer', 'generation', 'ipv4-direct')).toBe(false);
    const connecting = client.connect();
    const socket = lastSocket();
    socket.open();
    socket.message({ type: 'welcome', peers: [], iceRestart: true, routeRetry: true });
    await connecting;
    expect(client.sendRouteRetry('sharer', 'generation', 'ipv4-direct')).toBe(true);
    expect(socket.sent).toContainEqual({ type: 'retry', to: 'sharer', iceRestartGeneration: 'generation', route: 'ipv4-direct' });
    socket.message({ type: 'retry', from: 'viewer', iceRestartGeneration: 'generation', route: 'turn' });
    expect(events.onRetry).toHaveBeenCalledExactlyOnceWith('viewer', 'generation', 'turn');
  });

  it('sends a generation-bound ICE restart only to a compatible server', async () => {
    const events = eventHandlers();
    const client = createClient(events);
    const connecting = client.connect();
    const first = lastSocket();
    first.open();
    expect(client.sendIceRestart('sharer', 'gen-1')).toBe(false);
    first.message({ type: 'welcome', peers: [], iceRestart: true });
    await connecting;
    expect(client.sendIceRestart('sharer', 'gen-1')).toBe(true);
    expect(first.sent).toContainEqual({ type: 'retry', to: 'sharer', iceRestartGeneration: 'gen-1' });
    first.message({ type: 'retry', from: 'viewer', iceRestartGeneration: 'gen-1' });
    expect(events.onRetry).toHaveBeenCalledExactlyOnceWith('viewer', 'gen-1');

    first.fail();
    expect(client.sendIceRestart('sharer', 'gen-2')).toBe(true);
    const reconnected = client.connect();
    const second = lastSocket();
    second.open();
    second.message({ type: 'welcome', peers: [] });
    await reconnected;
    expect(client.sendIceRestart('sharer', 'gen-2')).toBe(false);
    expect(second.sent).not.toContainEqual({ type: 'retry', to: 'sharer', iceRestartGeneration: 'gen-2' });
  });

  it('allows an explicit viewer retry after automatic reconnect attempts are exhausted', async () => {
    const client = createClient();
    await connectClient(client);
    for (let i = 0; i < 6; i += 1) {
      lastSocket().fail();
      vi.advanceTimersByTime(30_000);
    }
    const count = FakeWebSocket.instances.length;
    client.sendRetry('sharer');
    expect(FakeWebSocket.instances).toHaveLength(count);
    client.retryConnection();
    expect(FakeWebSocket.instances).toHaveLength(count + 1);
    lastSocket().open();
    lastSocket().message({ type: 'welcome', peers: [] });
    expect(lastSocket().sent).toContainEqual({ type: 'retry', to: 'sharer' });
  });

  it('resumes exhausted signaling from auto P2P recovery without resetting its reconnect budget', async () => {
    const client = createClient();
    await connectClient(client);
    for (let i = 0; i < 6; i++) {
      lastSocket().fail();
      await vi.advanceTimersByTimeAsync(30_000);
    }
    const count = FakeWebSocket.instances.length;
    const viewer = new P2pViewerController(client, [], {
      createPeerConnection: () => ({
        setRemoteDescription: async () => { throw new Error('negotiation failed'); },
        close: vi.fn()
      }) as unknown as RTCPeerConnection
    });
    clients.push(viewer);
    await viewer.acceptOffer('sharer', 'offer');
    // Peer recovery now starts immediately; later attempts retain the 30s pace.
    expect(FakeWebSocket.instances).toHaveLength(count + 1);
    lastSocket().fail();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(FakeWebSocket.instances).toHaveLength(count + 1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeWebSocket.instances).toHaveLength(count + 2);
    lastSocket().open();
    lastSocket().message({ type: 'welcome', peers: [] });
    expect(lastSocket().sent).toContainEqual({ type: 'retry', to: 'sharer' });
  });

  it('builds the wss endpoint from the current page origin', async () => {
    const client = createClient();
    const connected = client.connect();

    const url = new URL(lastSocket().url);
    expect(url.origin + url.pathname).toBe('wss://meet.example.test/api/v1/meetings/meeting-slug/p2p');
    expect(url.searchParams.get('handover')).toBe('1');
    expect(url.searchParams.get('quality-handover')).toBe('1');
    expect(url.searchParams.get('network-resume')).toMatch(/^[0-9a-f-]{36}$/);
    lastSocket().open();
    expect(lastSocket().sent[0]).toEqual({ type: 'hello', participantIdentity: 'participant-1' });
    lastSocket().message({ type: 'welcome', peers: [] });
    await connected;
  });

  it('uses ws on http pages', () => {
    expect(buildP2pSignalingUrl('meeting-slug', { protocol: 'http:', host: 'meet.example.test' }))
      .toBe('ws://meet.example.test/api/v1/meetings/meeting-slug/p2p');
  });

  it('only exchanges direct probe suggestions on a live, compatible socket', async () => {
    const handlers = { ...eventHandlers(), onDirectProbe: vi.fn() };
    const client = createClient(handlers);
    const connected = client.connect();
    const socket = lastSocket();
    socket.open();
    socket.message({ type: 'welcome', peers: [], routeHandover: true, directProbe: true });
    await connected;
    client.sendDirectProbe('viewer', 'base');
    expect(socket.sent).toContainEqual({ type: 'direct-probe', to: 'viewer', generation: 'base' });
    socket.message({ type: 'direct-probe', from: 'host' });
    socket.message({ type: 'direct-probe', from: 'host', generation: 'base' });
    expect(handlers.onDirectProbe).toHaveBeenCalledExactlyOnceWith('host', 'base');
    socket.fail();
    client.sendDirectProbe('viewer', 'base');
    await vi.advanceTimersByTimeAsync(1_000);
    lastSocket().open();
    lastSocket().message({ type: 'welcome', peers: [], routeHandover: true });
    client.sendDirectProbe('viewer', 'base');
    expect(lastSocket().sent).not.toContainEqual(expect.objectContaining({ type: 'direct-probe' }));
  });

  it('negotiates handover support and does not replay a route selection after reconnecting', async () => {
    const handlers = { ...eventHandlers(), onHandover: vi.fn() };
    const client = createClient(handlers);
    const connected = client.connect();
    const socket = lastSocket();
    socket.open();
    expect(client.sendHandover('sharer', { action: 'prepare', generation: 'a', route: 'turn' })).toBe(false);
    socket.message({ type: 'welcome', peers: [], routeHandover: true });
    await connected;

    expect(client.sendHandover('sharer', { action: 'prepare', generation: 'a', route: 'turn' })).toBe(true);
    expect(socket.sent).toContainEqual({ type: 'route-handover', to: 'sharer', action: 'prepare', generation: 'a', route: 'turn' });
    const prepare = { action: 'prepare', generation: 'a', route: 'ipv4-direct',
      attemptId: '99101010-a101-4101-8101-010101010102' } as const;
    expect(client.sendHandover('sharer', { ...prepare, qualityProbe: true })).toBe(false);
    expect(client.sendHandover('sharer', prepare)).toBe(true);
    expect(socket.sent).toContainEqual({ type: 'route-handover', to: 'sharer', ...prepare });
    socket.message({ type: 'route-handover', from: 'viewer', ...prepare });
    socket.message({ type: 'route-handover', from: 'viewer', action: 'select', generation: 'b', keepProbing: true });
    socket.message({ type: 'route-handover', from: 'viewer', action: 'select', generation: 'b', keepProbing: false });
    expect(handlers.onHandover.mock.calls).toEqual([
      ['viewer', prepare], ['viewer', { action: 'select', generation: 'b', keepProbing: true }]
    ]);

    socket.fail();
    expect(client.sendHandover('sharer', { action: 'select', generation: 'b' })).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    lastSocket().open();
    lastSocket().message({ type: 'welcome', peers: [], routeHandover: true });
    expect(lastSocket().sent).not.toContainEqual(expect.objectContaining({ type: 'route-handover' }));
  });

  it('preserves quality and native-only handover flags on an upgraded socket', async () => {
    const handlers = { ...eventHandlers(), onHandover: vi.fn() };
    const client = createClient(handlers);
    const connected = client.connect();
    const socket = lastSocket();
    socket.open();
    socket.message({ type: 'welcome', peers: [], routeHandover: true, qualityHandover: true });
    await connected;
    const prepare = { action: 'prepare', generation: 'a', route: 'ipv4-direct', qualityProbe: true, nativeOnly: true,
      attemptId: '99101010-a101-4101-8101-010101010102' } as const;
    expect(client.sendHandover('sharer', prepare)).toBe(true);
    expect(socket.sent).toContainEqual({ type: 'route-handover', to: 'sharer', ...prepare });
    socket.message({ type: 'route-handover', from: 'viewer', ...prepare });
    expect(handlers.onHandover).toHaveBeenCalledWith('viewer', prepare);
  });

  it('resolves connect() once the server welcomes the client with the roster', async () => {
    const handlers = eventHandlers();
    const client = createClient(handlers);
    const connected = client.connect();
    const socket = lastSocket();
    socket.open();
    socket.message({
      type: 'welcome',
      peers: [{ identity: 'p2', nickname: 'Bob' }, { identity: 'p3', nickname: 'Carol' }]
    });
    await connected;

    expect(handlers.onWelcome).toHaveBeenCalledWith([
      { identity: 'p2', nickname: 'Bob' },
      { identity: 'p3', nickname: 'Carol' }
    ]);
    await expect(client.connect()).resolves.toBeUndefined();
  });

  it('strips the forwarded sender envelope and routes messages to the matching callbacks', async () => {
    const handlers = eventHandlers();
    const socket = await connectClient(createClient(handlers));
    const sdp = 'v=0\r\no=- 1 1 IN IP4 0.0.0.0';

    socket.message({ type: 'offer', to: 'participant-1', sdp, turnProvider: 'coturn', from: 'sharer' });
    socket.message({ type: 'answer', to: 'participant-1', sdp, from: 'sharer' });
    socket.message({ type: 'ice', to: 'participant-1', candidate: 'candidate:1', from: 'sharer' });
    socket.message({ type: 'ice', to: 'participant-1', candidate: null, from: 'sharer' });
    socket.message({ type: 'media-ready', to: 'participant-1', from: 'viewer' });
    socket.message({ type: 'bye', to: 'participant-1', from: 'sharer' });
    socket.message({ type: 'bye', to: 'participant-1', reason: 'stopped', from: 'sharer' });
    socket.message({ type: 'peer-joined', peer: { identity: 'p2', nickname: 'Bob' } });
    socket.message({ type: 'peer-left', peer: { identity: 'p2' } });
    socket.message({ type: 'pong' });
    socket.message({ type: 'share-gone', reason: 'sharer left', sharerIdentity: 'sharer' });
    socket.message({ type: 'error', code: 'RATE_LIMITED', message: 'slow down' });

    expect(handlers.onOffer).toHaveBeenCalledWith('sharer', sdp, undefined, 'coturn');
    expect(handlers.onAnswer).toHaveBeenCalledWith('sharer', sdp);
    expect(handlers.onIce).toHaveBeenCalledWith('sharer', 'candidate:1');
    expect(handlers.onIce).toHaveBeenCalledWith('sharer', null);
    expect(handlers.onMediaReady).toHaveBeenCalledWith('viewer');
    expect(handlers.onBye).toHaveBeenCalledWith('sharer', undefined);
    expect(handlers.onBye).toHaveBeenCalledWith('sharer', 'stopped');
    expect(handlers.onPeerJoined).toHaveBeenCalledWith({ identity: 'p2', nickname: 'Bob' });
    expect(handlers.onPeerLeft).toHaveBeenCalledWith({ identity: 'p2' });
    expect(handlers.onShareGone).toHaveBeenCalledOnce();
    expect(handlers.onShareGone).toHaveBeenCalledWith('sharer');
    expect(handlers.onError).toHaveBeenCalledWith('RATE_LIMITED');
    expect(handlers.onOffer).toHaveBeenCalledOnce();
  });

  it('ignores forwarded signaling frames that lack a sender identity', async () => {
    const handlers = eventHandlers();
    const socket = await connectClient(createClient(handlers));

    socket.message({ type: 'offer', to: 'participant-1', sdp: 'sdp' });
    socket.message({ type: 'ice', to: 'participant-1', candidate: 'candidate:1' });

    expect(handlers.onOffer).not.toHaveBeenCalled();
    expect(handlers.onIce).not.toHaveBeenCalled();
  });

  it('ignores malformed and unrecognized frames', async () => {
    const handlers = eventHandlers();
    const socket = await connectClient(createClient(handlers));

    socket.onmessage?.({ data: 'not json' });
    socket.message({ type: 'warp-drive' });
    socket.message(null);

    expect(handlers.onPeerJoined).not.toHaveBeenCalled();
    expect(handlers.onError).not.toHaveBeenCalled();
  });

  it('pings the server every 25 seconds', async () => {
    const socket = await connectClient();

    expect(socket.sent).toEqual([{ type: 'hello', participantIdentity: 'participant-1' }]);
    vi.advanceTimersByTime(24_999);
    expect(socket.sent).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(socket.sent[1]).toEqual({ type: 'ping' });
    vi.advanceTimersByTime(25_000);
    expect(socket.sent[2]).toEqual({ type: 'ping' });
  });

  it('expires remote control signaling if the open socket no longer replies', async () => {
    const onDisconnected = vi.fn();
    const client = createClient({ ...eventHandlers(), onDisconnected });
    const socket = await connectClient(client);
    const stop = client.watchRemoteLiveness();
    expect(socket.sent.at(-1)).toEqual({ type: 'ping' });
    vi.advanceTimersByTime(4_000);
    socket.message({ type: 'pong' });
    vi.advanceTimersByTime(4_000);
    expect(onDisconnected).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(onDisconnected).toHaveBeenCalledOnce();
    stop();
  });

  it('stops automatic reconnect when a newer socket has displaced the participant session', async () => {
    const onDisconnected = vi.fn();
    const client = createClient({ ...eventHandlers(), onDisconnected });
    const socket = await connectClient(client);
    socket.fail(P2P_CLOSE_PARTICIPANT_SESSION);
    vi.advanceTimersByTime(30_000);
    expect(onDisconnected).toHaveBeenCalledOnce();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('reconnects with exponential backoff and restores the roster from the new welcome', async () => {
    const handlers = eventHandlers();
    const client = createClient(handlers);
    const connected = client.connect();
    const first = lastSocket();
    first.open();
    first.message({ type: 'welcome', peers: [{ identity: 'p2', nickname: 'Bob' }] });
    await connected;
    expect(handlers.onWelcome).toHaveBeenCalledTimes(1);

    first.fail(4001);
    expect(FakeWebSocket.instances).toHaveLength(1); // no immediate reconnect
    vi.advanceTimersByTime(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const second = lastSocket();
    second.open();
    second.message({ type: 'welcome', peers: [] }); // server restarted: an empty roster is fine
    expect(handlers.onWelcome).toHaveBeenCalledTimes(2);
    expect(handlers.onWelcome).toHaveBeenLastCalledWith([]);

    vi.advanceTimersByTime(25_000); // heartbeat is re-armed on the new socket
    expect(second.sent[1]).toEqual({ type: 'ping' });

    second.fail(4001);
    vi.advanceTimersByTime(2_000);
    expect(FakeWebSocket.instances).toHaveLength(3);
    const third = lastSocket();
    third.open();
    third.message({
      type: 'welcome',
      peers: [{ identity: 'p2', nickname: 'Bob' }, { identity: 'p3', nickname: 'Carol' }]
    });
    expect(handlers.onWelcome).toHaveBeenLastCalledWith([
      { identity: 'p2', nickname: 'Bob' },
      { identity: 'p3', nickname: 'Carol' }
    ]);
  });

  it('pings immediately when the tab visibility changes', async () => {
    // Chrome throttles background-tab timers, so a backgrounded client's 25 s
    // heartbeat can drift to ~60 s. The client re-pings on visibility changes
    // so a returning tab immediately refreshes the server heartbeat timer.
    const client = createClient();
    const socket = await connectClient(client);

    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));

    const pings = socket.sent.filter((message) => (message as { type?: string }).type === 'ping');
    expect(pings).toHaveLength(2);
  });

  it('doubles the reconnect delay and gives up after five consecutive failures', async () => {
    // Five consecutive failures mean the session is gone (expired or revoked):
    // keep retrying would only fan a 401 storm against the server forever.
    const client = createClient();
    const connected = client.connect();
    const first = lastSocket();
    first.open();
    first.message({ type: 'welcome', peers: [] });
    await connected;
    first.fail();

    const delays = [1_000, 2_000, 4_000, 8_000, 16_000];
    delays.forEach((delay, index) => {
      vi.advanceTimersByTime(delay - 1);
      expect(FakeWebSocket.instances).toHaveLength(index + 1);
      vi.advanceTimersByTime(1);
      expect(FakeWebSocket.instances).toHaveLength(index + 2);
      lastSocket().fail();
    });

    // Five consecutive failures: the client stops reconnecting.
    vi.advanceTimersByTime(120_000);
    expect(FakeWebSocket.instances).toHaveLength(delays.length + 1);
  });

  it('resets the failure count once the server welcomes the client again', async () => {
    const client = createClient();
    const connected = client.connect();
    const first = lastSocket();
    first.open();
    first.message({ type: 'welcome', peers: [] });
    await connected;

    // Four failures, then a successful reconnect: the counter resets, so five
    // more failures are allowed before the client gives up.
    for (let i = 0; i < 4; i += 1) {
      lastSocket().fail();
      vi.advanceTimersByTime(16_000);
    }
    const recovered = lastSocket();
    recovered.open();
    recovered.message({ type: 'welcome', peers: [] });

    for (let i = 0; i < 5; i += 1) {
      lastSocket().fail();
      vi.advanceTimersByTime(16_000);
    }
    const afterTenFailures = FakeWebSocket.instances.length;
    vi.advanceTimersByTime(120_000);
    expect(FakeWebSocket.instances).toHaveLength(afterTenFailures);
  });

  it('rejects connect() when the first connection closes before the welcome', async () => {
    const client = createClient();
    const connected = client.connect();
    lastSocket().fail();

    await expect(connected).rejects.toThrow('P2P signaling');
  });

  it('sends signaling messages as typed JSON frames', async () => {
    const client = createClient();
    const socket = await connectClient(client);

    client.sendOffer('sharer', 'offer-sdp');
    client.sendOffer('viewer-1', 'offer-sdp-turn', undefined, 'coturn');
    client.sendAnswer('sharer', 'answer-sdp');
    client.sendIce('sharer', 'candidate:1');
    client.sendIce('sharer', null);
    client.sendMediaReady('sharer');
    client.sendRetry('sharer');
    client.sendBye('sharer');
    client.sendBye('sharer', 'leaving');

    expect(socket.sent).toEqual([
      { type: 'hello', participantIdentity: 'participant-1' },
      { type: 'offer', to: 'sharer', sdp: 'offer-sdp' },
      { type: 'offer', to: 'viewer-1', sdp: 'offer-sdp-turn', turnProvider: 'coturn' },
      { type: 'answer', to: 'sharer', sdp: 'answer-sdp' },
      { type: 'ice', to: 'sharer', candidate: 'candidate:1' },
      { type: 'ice', to: 'sharer', candidate: null },
      { type: 'media-ready', to: 'sharer' },
      { type: 'retry', to: 'sharer' },
      { type: 'bye', to: 'sharer' },
      { type: 'bye', to: 'sharer', reason: 'leaving' }
    ]);
  });

  it('queues outbound signaling during reconnect and flushes it in order after welcome', async () => {
    const client = createClient();
    const first = await connectClient(client);

    first.fail();
    client.sendOffer('viewer-1', 'offer-sdp');
    client.sendAnswer('sharer-1', 'answer-sdp');
    client.sendIce('sharer-1', 'candidate:1');
    client.sendBye('sharer-1', 'fallback');

    vi.advanceTimersByTime(1_000);
    const second = lastSocket();
    second.open();
    expect(second.sent).toEqual([{ type: 'hello', participantIdentity: 'participant-1' }]);

    second.message({ type: 'welcome', peers: [] });

    expect(second.sent).toEqual([
      { type: 'hello', participantIdentity: 'participant-1' },
      { type: 'offer', to: 'viewer-1', sdp: 'offer-sdp' },
      { type: 'answer', to: 'sharer-1', sdp: 'answer-sdp' },
      { type: 'ice', to: 'sharer-1', candidate: 'candidate:1' },
      { type: 'bye', to: 'sharer-1', reason: 'fallback' }
    ]);
  });

  it('bounds the reconnect queue and retains the newest signaling messages', async () => {
    const client = createClient();
    const first = await connectClient(client);

    first.fail();
    for (let index = 0; index < 130; index += 1) {
      client.sendIce('sharer-1', `candidate:${index}`);
    }

    vi.advanceTimersByTime(1_000);
    const second = lastSocket();
    second.open();
    second.message({ type: 'welcome', peers: [] });

    // Keep headroom under the server's 120-message/minute connection limit for
    // hello, heartbeat and any messages produced immediately after reconnect.
    expect(second.sent).toHaveLength(97); // hello plus the 96-message queue
    expect(second.sent[1]).toEqual({ type: 'ice', to: 'sharer-1', candidate: 'candidate:34' });
    expect(second.sent.at(-1)).toEqual({ type: 'ice', to: 'sharer-1', candidate: 'candidate:129' });
  });

  it('keeps the offer and end-of-candidates when an ICE burst fills the reconnect queue', async () => {
    const client = createClient();
    const first = await connectClient(client);
    first.fail();

    client.sendOffer('viewer-1', 'offer-sdp');
    for (let index = 0; index < 130; index += 1) {
      client.sendIce('viewer-1', `candidate:${index}`);
    }
    client.sendIce('viewer-1', null);

    vi.advanceTimersByTime(1_000);
    const second = lastSocket();
    second.open();
    second.message({ type: 'welcome', peers: [] });

    expect(second.sent).toContainEqual({ type: 'offer', to: 'viewer-1', sdp: 'offer-sdp' });
    expect(second.sent).toContainEqual({ type: 'ice', to: 'viewer-1', candidate: null });
  });

  it('retains the only IPv6 direct and TURN candidates during an IPv4 trickle burst', async () => {
    const client = createClient();
    const first = await connectClient(client);
    first.fail();
    const viewer = 'viewer-1';
    const generation = 'share-1';
    client.sendOffer(viewer, 'offer-sdp', generation);
    const ipv6 = JSON.stringify({ candidate: 'candidate:1 1 udp 2130706431 2001:db8::1 51000 typ host', sdpMid: '0' });
    const relay = 'candidate:2 1 udp 16777215 192.0.2.20 51001 typ relay';
    client.sendIce(viewer, ipv6, generation);
    client.sendIce(viewer, relay, generation);
    for (let index = 0; index < 130; index++) {
      client.sendIce(viewer, `candidate:${index + 3} 1 udp 2130706431 192.0.2.1 ${51002 + index} typ host`, generation);
    }
    client.sendIce(viewer, null, generation);
    vi.advanceTimersByTime(1_000);
    const second = lastSocket();
    second.open();
    second.message({ type: 'welcome', peers: [] });

    expect(second.sent).toHaveLength(97);
    expect(second.sent).toContainEqual({ type: 'ice', to: viewer, candidate: ipv6, generation });
    expect(second.sent).toContainEqual({ type: 'ice', to: viewer, candidate: relay, generation });
    expect(second.sent.at(-1)).toEqual({ type: 'ice', to: viewer, candidate: null, generation });
  });

  it('discards queued signaling when the client closes before welcome', async () => {
    const client = createClient();
    const connected = client.connect();
    const socket = lastSocket();

    client.sendAnswer('sharer-1', 'answer-sdp');
    client.sendIce('sharer-1', 'candidate:1');
    client.close();
    await expect(connected).rejects.toThrow('closed');
    socket.open();
    socket.message({ type: 'welcome', peers: [] });

    expect(socket.sent).toEqual([]);
  });

  it('stops reconnecting once close() is called', async () => {
    const handlers = eventHandlers();
    const client = createClient(handlers);
    const socket = await connectClient(client);
    socket.fail(); // schedules a reconnect in 1s
    client.close();

    vi.advanceTimersByTime(60_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(handlers.onWelcome).toHaveBeenCalledTimes(1);
  });

  it('does not reconnect when the server closes the socket after close()', async () => {
    const client = createClient();
    const socket = await connectClient(client);
    client.close();
    socket.fail(1006);

    vi.advanceTimersByTime(60_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('ignores connect() after close()', async () => {
    const client = createClient();
    await connectClient(client);
    client.close();

    await expect(client.connect()).resolves.toBeUndefined();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});
