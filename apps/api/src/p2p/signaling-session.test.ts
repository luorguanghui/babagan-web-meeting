import { P2P_CLOSE_PARTICIPANT_SESSION, P2P_MESSAGE_MAX_BYTES } from '@meeting/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { P2pRoomRegistry, type P2pSocket } from './room-registry.js';
import {
  P2P_CLOSE_HEARTBEAT_TIMEOUT,
  P2P_CLOSE_POLICY_VIOLATION,
  P2pSignalingSession
} from './signaling-session.js';

class FakeSocket implements P2pSocket {
  readonly sent: string[] = [];
  closeCode: number | undefined;
  closed = false;

  send(raw: string): void {
    this.sent.push(raw);
  }

  close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
  }

  messages(): unknown[] {
    return this.sent.map((raw) => JSON.parse(raw));
  }
}

interface Harness {
  registry: P2pRoomRegistry;
  now: number;
  shareIdentity: string | null;
  sockets: Map<string, FakeSocket>;
  sessions: Map<string, P2pSignalingSession>;
}

function createHarness(): Harness {
  return {
    registry: new P2pRoomRegistry(),
    now: 0,
    shareIdentity: null,
    sockets: new Map(),
    sessions: new Map()
  };
}

function createSession(
  harness: Harness,
  identity: string,
  nickname: string,
  overrides: Partial<ConstructorParameters<typeof P2pSignalingSession>[0]> = {}
): { session: P2pSignalingSession; socket: FakeSocket } {
  const socket = new FakeSocket();
  const session = new P2pSignalingSession({
    registry: harness.registry,
    slug: 'meeting-a',
    identity,
    nickname,
    socket,
    getShareIdentity: () => harness.shareIdentity,
    clock: { now: () => harness.now },
    ...overrides
  });
  harness.sockets.set(identity, socket);
  harness.sessions.set(identity, session);
  session.start();
  return { session, socket };
}

const ping = JSON.stringify({ type: 'ping' });
const errorMessage = (code: string) => expect.objectContaining({ type: 'error', code });

describe('P2pSignalingSession', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const resume = (identity: string) => ({
    networkResumeId: identity, sessionKey: identity, routeHandover: true, isSessionActive: () => true
  });

  it('ends revoked signaling before an ordinary transport request can affect the sharer', () => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const sharer = createSession(harness, 'ada', 'Ada');
    let valid = true;
    const viewer = createSession(harness, 'bob', 'Bob', { isSessionActive: () => valid });
    valid = false;
    viewer.session.handleMessage(JSON.stringify({ type: 'screen-transport', transport: 'sfu' }));
    expect(viewer.socket.closeCode).toBe(P2P_CLOSE_PARTICIPANT_SESSION);
    expect(sharer.socket.messages()).not.toContainEqual(expect.objectContaining({ type: 'screen-transport' }));
    expect(sharer.socket.messages().at(-1)).toEqual({ type: 'peer-left', peer: { identity: 'bob' } });
  });

  it('keeps revoked viewers out of discovery and stops offers before their next heartbeat', () => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const sharer = createSession(harness, 'ada', 'Ada');
    let valid = true;
    const viewer = createSession(harness, 'bob', 'Bob', { isSessionActive: () => valid });
    valid = false;
    const fresh = createSession(harness, 'carol', 'Carol');
    expect(fresh.socket.messages()[0]).toMatchObject({ peers: [{ identity: 'ada', nickname: 'Ada' }] });
    sharer.session.handleMessage(JSON.stringify({ type: 'offer', to: 'bob', sdp: 'offer' }));
    expect(viewer.socket.messages().map(message => (message as { type: string }).type)).toEqual(['welcome']);
    expect(viewer.socket.closeCode).toBe(P2P_CLOSE_PARTICIPANT_SESSION);
    expect(sharer.socket.messages().at(-1)).toEqual(errorMessage('P2P_PEER_NOT_FOUND'));
  });

  it('allows only the sharer to suggest a direct probe for an answered current generation', () => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const sharer = createSession(harness, 'ada', 'Ada', resume('ada'));
    const viewer = createSession(harness, 'bob', 'Bob', resume('bob'));
    const suggest = (generation: string) => sharer.session.handleMessage(JSON.stringify({
      type: 'direct-probe', to: 'bob', generation
    }));
    const sdp = 'v=0\r\na=x-babagan-handover:1\r\nm=video 9 RTP/AVP 96\r\n';
    sharer.session.handleMessage(JSON.stringify({ type: 'offer', to: 'bob', generation: 'base', sdp }));
    suggest('base');
    viewer.session.handleMessage(JSON.stringify({ type: 'answer', to: 'ada', generation: 'base', sdp }));
    suggest('stale');
    suggest('base');
    expect(viewer.socket.messages().filter(m => (m as {type: string}).type === 'direct-probe')).toEqual([
      { type: 'direct-probe', from: 'ada', generation: 'base' }
    ]);
    expect(sharer.socket.messages()[0]).toMatchObject({ directProbe: true });
    viewer.session.handleMessage(JSON.stringify({ type: 'direct-probe', to: 'ada', generation: 'base' }));
    expect(viewer.socket.messages().at(-1)).toEqual(errorMessage('P2P_FORBIDDEN'));
  });

  it('preserves the route state across a transient close and rejects signaling while detached', () => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const sharer = createSession(harness, 'ada', 'Ada', resume('ada'));
    const old = createSession(harness, 'bob', 'Bob', resume('bob'));
    const state = harness.registry.handover('meeting-a', 'ada', 'bob');
    expect(state).toBeDefined();
    old.session.teardown(1006);
    expect(sharer.socket.messages().at(-1)).toEqual({
      type: 'peer-network', peer: { identity: 'bob' }, state: 'reconnecting'
    });
    sharer.session.handleMessage(JSON.stringify({ type: 'offer', to: 'bob', sdp: 'offer' }));
    expect(old.socket.messages()).not.toContainEqual(expect.objectContaining({ type: 'offer' }));
    expect(sharer.socket.messages().at(-1)).toEqual(errorMessage('P2P_PEER_NOT_FOUND'));

    const fresh = createSession(harness, 'bob', 'Bob', resume('bob'));
    expect(fresh.socket.messages()[0]).toMatchObject({ type: 'welcome', peerResumed: true });
    expect(sharer.socket.messages().at(-1)).toEqual({
      type: 'peer-network', peer: { identity: 'bob' }, state: 'resumed'
    });
    vi.advanceTimersByTime(8_001);
    expect(harness.registry.handover('meeting-a', 'ada', 'bob')).toBe(state);
    expect(harness.registry.current('meeting-a', 'bob', fresh.socket)).toBe(true);
  });

  it('does not resume stale media when a peer took over the same identity during the outage', () => {
    const harness = createHarness();
    const sharer = createSession(harness, 'ada', 'Ada', resume('ada'));
    sharer.session.teardown(1006);
    createSession(harness, 'bob', 'Bob', resume('bob'));
    createSession(harness, 'bob', 'Bob', { ...resume('bob'), networkResumeId: 'new-page' });

    const fresh = createSession(harness, 'ada', 'Ada', resume('ada'));
    expect(fresh.socket.messages()[0]).not.toHaveProperty('peerResumed');
  });

  it('replaces an unclosed socket from the same page without letting its close evict the new one', () => {
    const harness = createHarness();
    const sharer = createSession(harness, 'ada', 'Ada', resume('ada'));
    const old = createSession(harness, 'bob', 'Bob', resume('bob'));
    const fresh = createSession(harness, 'bob', 'Bob', resume('bob'));
    old.session.teardown(1006);

    expect(fresh.socket.messages()[0]).toHaveProperty('peerResumed', true);
    expect(old.socket.closeCode).toBe(P2P_CLOSE_PARTICIPANT_SESSION);
    expect(sharer.socket.messages().slice(-2)).toEqual([
      { type: 'peer-network', peer: { identity: 'bob' }, state: 'reconnecting' },
      { type: 'peer-network', peer: { identity: 'bob' }, state: 'resumed' }
    ]);
    expect(harness.registry.current('meeting-a', 'bob', fresh.socket)).toBe(true);
  });

  it('performs terminal cleanup on auth close, intentional close and grace expiry', () => {
    const harness = createHarness();
    const sharer = createSession(harness, 'ada', 'Ada', resume('ada'));
    for (const code of [P2P_CLOSE_PARTICIPANT_SESSION, 1000, 1006]) {
      const old = createSession(harness, 'bob', 'Bob', resume('bob'));
      old.session.teardown(code);
      vi.advanceTimersByTime(code === 1006 ? 8_001 : 0);
      expect(sharer.socket.messages().at(-1)).toEqual({ type: 'peer-left', peer: { identity: 'bob' } });
      expect(harness.registry.listPeers('meeting-a').map(peer => peer.identity)).toEqual(['ada']);
    }
    const fresh = createSession(harness, 'bob', 'Bob', resume('bob'));
    expect(fresh.socket.messages()[0]).not.toHaveProperty('peerResumed');
  });

  it('routes screen transport requests to the current sharer with the authenticated viewer identity', () => {
    const harness = createHarness();
    const { socket: adaSocket } = createSession(harness, 'ada', 'Ada');
    const { socket: carolSocket } = createSession(harness, 'carol', 'Carol');
    const { session: bobSession, socket: bobSocket } = createSession(harness, 'bob', 'Bob');
    harness.shareIdentity = 'ada';

    bobSession.handleMessage(JSON.stringify({ type: 'screen-transport', transport: 'sfu' }));
    harness.shareIdentity = 'carol';
    bobSession.handleMessage(JSON.stringify({ type: 'screen-transport', transport: 'peer' }));

    expect(adaSocket.messages().filter((message) => message.type === 'screen-transport')).toEqual([
      { type: 'screen-transport', transport: 'sfu', from: 'bob' }
    ]);
    expect(carolSocket.messages().filter((message) => message.type === 'screen-transport')).toEqual([
      { type: 'screen-transport', transport: 'peer', from: 'bob' }
    ]);
    expect(bobSocket.closed).toBe(false);
  });

  it('silently ignores screen transport requests when no share is active', () => {
    const harness = createHarness();
    const { session, socket } = createSession(harness, 'bob', 'Bob');
    session.handleMessage(JSON.stringify({ type: 'screen-transport', transport: 'sfu' }));
    expect(socket.messages()).toEqual([{ type: 'welcome', iceRestart: true, routeRetry: true, screenSfu: null, peers: [] }]);
    expect(socket.closed).toBe(false);
  });

  it('forbids the sharer from requesting its own screen transport', () => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const { session, socket } = createSession(harness, 'ada', 'Ada');
    session.handleMessage(JSON.stringify({ type: 'screen-transport', transport: 'sfu' }));
    expect(socket.messages().at(-1)).toEqual(errorMessage('P2P_FORBIDDEN'));
    expect(socket.messages().filter((message) => message.type === 'screen-transport')).toEqual([]);
  });

  it('reports an offline current sharer for screen transport requests', () => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const { session, socket } = createSession(harness, 'bob', 'Bob');
    session.handleMessage(JSON.stringify({ type: 'screen-transport', transport: 'sfu' }));
    expect(socket.messages().at(-1)).toEqual(errorMessage('P2P_PEER_NOT_FOUND'));
  });

  it.each([
    { type: 'screen-transport', transport: 'sfu', from: 'other' },
    { type: 'screen-transport', transport: 'sfu', to: 'other' },
    { type: 'screen-transport', transport: 'turn' }
  ])('rejects a forged or invalid screen transport request %j', (message: unknown) => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const { socket: adaSocket } = createSession(harness, 'ada', 'Ada');
    const { session, socket } = createSession(harness, 'bob', 'Bob');
    session.handleMessage(JSON.stringify(message));
    expect(socket.messages().at(-1)).toEqual(errorMessage('INVALID_MESSAGE'));
    expect(socket.closeCode).toBe(P2P_CLOSE_POLICY_VIOLATION);
    expect(adaSocket.messages().filter((message) => message.type === 'screen-transport')).toEqual([]);
  });

  it('applies the connection rate limit to screen transport requests', () => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const { socket: adaSocket } = createSession(harness, 'ada', 'Ada');
    const { session, socket } = createSession(harness, 'bob', 'Bob', { messageRateLimit: { max: 1, windowMs: 60_000 } });
    session.handleMessage(JSON.stringify({ type: 'screen-transport', transport: 'sfu' }));
    session.handleMessage(JSON.stringify({ type: 'screen-transport', transport: 'peer' }));
    expect(adaSocket.messages().filter((message) => message.type === 'screen-transport')).toEqual([
      { type: 'screen-transport', transport: 'sfu', from: 'bob' }
    ]);
    expect(socket.messages().at(-1)).toEqual(errorMessage('RATE_LIMITED'));
    expect(socket.closeCode).toBe(P2P_CLOSE_POLICY_VIOLATION);
  });

  it('welcomes a new peer with the existing members and announces it to the others', () => {
    const harness = createHarness();
    createSession(harness, 'bob', 'Bob');
    const { socket: adaSocket } = createSession(harness, 'ada', 'Ada');

    expect(adaSocket.messages()).toContainEqual({
      type: 'welcome',
      iceRestart: true, routeRetry: true,
      screenSfu: null,
      peers: [{ identity: 'bob', nickname: 'Bob' }]
    });
    expect(harness.sockets.get('bob')!.messages()).toContainEqual({
      type: 'peer-joined',
      peer: { identity: 'ada', nickname: 'Ada' }
    });
  });

  it('does not list the joining peer itself in its own welcome', () => {
    const harness = createHarness();
    const { socket } = createSession(harness, 'ada', 'Ada');

    expect(socket.messages()).toContainEqual({ type: 'welcome', iceRestart: true, routeRetry: true, screenSfu: null, peers: [] });
    expect(socket.messages().filter((message) => message.type === 'peer-joined')).toEqual([]);
  });

  it('includes current publication for late join and reconnect and broadcasts withdrawal', () => {
    const harness = createHarness();
    const publication = { shareId: 'share-1', sessionId: 'cf-publisher', sharerIdentity: 'ada', sharerName: 'Ada', tracks: [{ kind: 'video' as const, trackName: 'screen-video' }] };
    harness.registry.setScreenSfu('meeting-a', publication);
    const first = createSession(harness, 'bob', 'Bob');
    expect(first.socket.messages()[0]).toMatchObject({ type: 'welcome', screenSfu: publication });
    const second = createSession(harness, 'bob', 'Bob');
    first.session.teardown();
    expect(second.socket.messages()[0]).toMatchObject({ type: 'welcome', screenSfu: publication });
    harness.registry.setScreenSfu('meeting-a', null);
    expect(second.socket.messages().at(-1)).toEqual({ type: 'screen-sfu', publication: null });
    expect(harness.registry.getScreenSfu('meeting-b')).toBeNull();
  });
  it('answers ping with pong', () => {
    const harness = createHarness();
    const { session, socket } = createSession(harness, 'ada', 'Ada');

    session.handleMessage(ping);

    expect(socket.messages()).toContainEqual({ type: 'pong' });
  });

  it('accepts a hello that matches the session identity', () => {
    const harness = createHarness();
    const { session, socket } = createSession(harness, 'ada', 'Ada');

    session.handleMessage(JSON.stringify({ type: 'hello', participantIdentity: 'ada' }));

    expect(socket.closed).toBe(false);
    expect(socket.messages().filter((message) => message.type === 'error')).toEqual([]);
  });

  it('disconnects when hello identity does not match the session identity', () => {
    const harness = createHarness();
    const { session, socket } = createSession(harness, 'ada', 'Ada');

    session.handleMessage(JSON.stringify({ type: 'hello', participantIdentity: 'other' }));

    expect(socket.closed).toBe(true);
    expect(socket.closeCode).toBe(P2P_CLOSE_POLICY_VIOLATION);
    expect(socket.messages().at(-1)).toEqual(errorMessage('P2P_FORBIDDEN'));
  });

  it('closes: removes the peer from the room and announces peer-left', () => {
    const harness = createHarness();
    const { session: adaSession } = createSession(harness, 'ada', 'Ada');
    const { socket: bobSocket } = createSession(harness, 'bob', 'Bob');

    adaSession.close();

    expect(bobSocket.messages()).toContainEqual({ type: 'peer-left', peer: { identity: 'ada' } });
    expect(harness.registry.listPeers('meeting-a')).toEqual([{ identity: 'bob', nickname: 'Bob' }]);
  });

  it('close is idempotent', () => {
    const harness = createHarness();
    const { session } = createSession(harness, 'ada', 'Ada');

    session.close();
    session.close();

    expect(harness.registry.listPeers('meeting-a')).toEqual([]);
  });

  it('forwards an offer sent by the sharer, injecting the sender identity', () => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const { session: adaSession } = createSession(harness, 'ada', 'Ada');
    const { socket: bobSocket } = createSession(harness, 'bob', 'Bob');

    adaSession.handleMessage(JSON.stringify({ type: 'offer', to: 'bob', sdp: 'sdp-offer' }));

    expect(bobSocket.messages()).toContainEqual({
      type: 'offer', to: 'bob', sdp: 'sdp-offer', from: 'ada'
    });
  });

  it('rejects an offer from a non-sharer with P2P_FORBIDDEN and does not forward it', () => {
    const harness = createHarness();
    const { session: adaSession, socket: adaSocket } = createSession(harness, 'ada', 'Ada');
    const { socket: bobSocket } = createSession(harness, 'bob', 'Bob');

    adaSession.handleMessage(JSON.stringify({ type: 'offer', to: 'bob', sdp: 'sdp-offer' }));

    expect(adaSocket.messages().at(-1)).toEqual(errorMessage('P2P_FORBIDDEN'));
    expect(bobSocket.messages().filter((message) => message.type === 'offer')).toEqual([]);
  });

  it('forwards answer, ice and bye from a viewer to the sharer', () => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const { socket: adaSocket } = createSession(harness, 'ada', 'Ada');
    const { session: bobSession } = createSession(harness, 'bob', 'Bob');

    bobSession.handleMessage(JSON.stringify({ type: 'answer', to: 'ada', sdp: 'sdp-answer' }));
    bobSession.handleMessage(JSON.stringify({ type: 'ice', to: 'ada', candidate: 'candidate:1' }));
    bobSession.handleMessage(JSON.stringify({ type: 'bye', to: 'ada', reason: 'done' }));

    expect(adaSocket.messages()).toContainEqual({
      type: 'answer', to: 'ada', sdp: 'sdp-answer', from: 'bob'
    });
    expect(adaSocket.messages()).toContainEqual({
      type: 'ice', to: 'ada', candidate: 'candidate:1', from: 'bob'
    });
    expect(adaSocket.messages()).toContainEqual({ type: 'bye', to: 'ada', reason: 'done', from: 'bob' });
  });

  it('forwards media-ready only from a viewer to the current sharer', () => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const { session: adaSession, socket: adaSocket } = createSession(harness, 'ada', 'Ada');
    const { session: bobSession } = createSession(harness, 'bob', 'Bob');

    bobSession.handleMessage(JSON.stringify({ type: 'media-ready', to: 'ada' }));
    expect(adaSocket.messages()).toContainEqual({ type: 'media-ready', to: 'ada', from: 'bob' });

    adaSession.handleMessage(JSON.stringify({ type: 'media-ready', to: 'bob' }));
    expect(adaSocket.messages().at(-1)).toEqual(errorMessage('P2P_FORBIDDEN'));
  });

  it('forwards retry only from a viewer to the current sharer', () => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const { session: adaSession, socket: adaSocket } = createSession(harness, 'ada', 'Ada');
    const { session: bobSession } = createSession(harness, 'bob', 'Bob');

    bobSession.handleMessage(JSON.stringify({ type: 'retry', to: 'ada' }));
    expect(adaSocket.messages()).toContainEqual({ type: 'retry', to: 'ada', from: 'bob' });

    bobSession.handleMessage(JSON.stringify({ type: 'retry', to: 'ada', iceRestartGeneration: 'generation-1' }));
    bobSession.handleMessage(JSON.stringify({ type: 'retry', to: 'ada', iceRestartGeneration: 'generation-1', route: 'ipv4-direct' }));
    expect(adaSocket.messages()).toContainEqual({ type: 'retry', to: 'ada', from: 'bob', iceRestartGeneration: 'generation-1', route: 'ipv4-direct' });
    expect(adaSocket.messages()).toContainEqual({
      type: 'retry', to: 'ada', from: 'bob', iceRestartGeneration: 'generation-1'
    });

    adaSession.handleMessage(JSON.stringify({ type: 'retry', to: 'bob' }));
    expect(adaSocket.messages().at(-1)).toEqual(errorMessage('P2P_FORBIDDEN'));
  });

  it('forwards ice and bye from the sharer to any online peer', () => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const { session: adaSession } = createSession(harness, 'ada', 'Ada');
    const { socket: bobSocket } = createSession(harness, 'bob', 'Bob');

    adaSession.handleMessage(JSON.stringify({ type: 'ice', to: 'bob', candidate: null }));
    adaSession.handleMessage(JSON.stringify({ type: 'bye', to: 'bob' }));

    expect(bobSocket.messages()).toContainEqual({ type: 'ice', to: 'bob', candidate: null, from: 'ada' });
    expect(bobSocket.messages()).toContainEqual({ type: 'bye', to: 'bob', from: 'ada' });
  });

  it('rejects answer/ice/bye between two non-sharers with P2P_FORBIDDEN', () => {
    const harness = createHarness();
    harness.shareIdentity = 'carol';
    const { session: adaSession, socket: adaSocket } = createSession(harness, 'ada', 'Ada');
    const { socket: bobSocket } = createSession(harness, 'bob', 'Bob');

    adaSession.handleMessage(JSON.stringify({ type: 'answer', to: 'bob', sdp: 'sdp-answer' }));

    expect(adaSocket.messages().at(-1)).toEqual(errorMessage('P2P_FORBIDDEN'));
    expect(bobSocket.messages().filter((message) => message.type === 'answer')).toEqual([]);
  });

  it('reports P2P_PEER_NOT_FOUND when the target is not online', () => {
    const harness = createHarness();
    harness.shareIdentity = 'ada';
    const { session: adaSession, socket: adaSocket } = createSession(harness, 'ada', 'Ada');

    adaSession.handleMessage(JSON.stringify({ type: 'offer', to: 'ghost', sdp: 'sdp-offer' }));

    expect(adaSocket.messages().at(-1)).toEqual(errorMessage('P2P_PEER_NOT_FOUND'));
  });

  it('rejects malformed JSON with an error and closes the connection', () => {
    const harness = createHarness();
    const { session, socket } = createSession(harness, 'ada', 'Ada');

    session.handleMessage('not json');

    expect(socket.closed).toBe(true);
    expect(socket.closeCode).toBe(P2P_CLOSE_POLICY_VIOLATION);
    expect(socket.messages().at(-1)).toEqual(errorMessage('INVALID_MESSAGE'));
  });

  it('rejects a message larger than the 64 KiB contract limit', () => {
    const harness = createHarness();
    const { session, socket } = createSession(harness, 'ada', 'Ada');

    session.handleMessage(JSON.stringify({
      type: 'offer', to: 'bob', sdp: 'x'.repeat(P2P_MESSAGE_MAX_BYTES)
    }));

    expect(socket.closed).toBe(true);
    expect(socket.closeCode).toBe(P2P_CLOSE_POLICY_VIOLATION);
    expect(socket.messages().at(-1)).toEqual(errorMessage('INVALID_MESSAGE'));
  });

  it('closes a connection that stays silent for 120 seconds', () => {
    const harness = createHarness();
    const { socket } = createSession(harness, 'ada', 'Ada');

    vi.advanceTimersByTime(119_999);
    expect(socket.closed).toBe(false);

    vi.advanceTimersByTime(1);
    expect(socket.closed).toBe(true);
    expect(socket.closeCode).toBe(P2P_CLOSE_HEARTBEAT_TIMEOUT);
    expect(harness.registry.listPeers('meeting-a')).toEqual([]);
  });

  it('keeps the connection alive through a 60-second background-tab gap', () => {
    // Chrome throttles background-tab timers to roughly one firing per minute,
    // so a client can legitimately go silent for a full minute without being
    // dead. The 120 s timeout must tolerate that gap (regression test for the
    // 30 s timeout that dropped backgrounded meetings every half minute).
    const harness = createHarness();
    const { socket } = createSession(harness, 'ada', 'Ada');

    vi.advanceTimersByTime(60_000);
    expect(socket.closed).toBe(false);
  });

  it('treats any message as activity and resets the heartbeat timeout', () => {
    const harness = createHarness();
    const { session, socket } = createSession(harness, 'ada', 'Ada');

    // A backgrounded client would only get to ping after ~60 s; a message then
    // must reset the timer and keep the connection alive past the old 30 s cap.
    vi.advanceTimersByTime(60_000);
    session.handleMessage(ping);
    expect(socket.closed).toBe(false);

    vi.advanceTimersByTime(119_999);
    expect(socket.closed).toBe(false);

    vi.advanceTimersByTime(1);
    expect(socket.closed).toBe(true);
  });

  it('broadcasts peer-left when the heartbeat times out', () => {
    const harness = createHarness();
    createSession(harness, 'ada', 'Ada');
    const { socket: bobSocket } = createSession(harness, 'bob', 'Bob');

    vi.advanceTimersByTime(120_000);

    expect(bobSocket.messages()).toContainEqual({ type: 'peer-left', peer: { identity: 'ada' } });
  });

  it('rate limits messages per connection with a fixed window', () => {
    const harness = createHarness();
    const { session, socket } = createSession(harness, 'ada', 'Ada', {
      messageRateLimit: { max: 2, windowMs: 60_000 }
    });

    session.handleMessage(ping);
    session.handleMessage(ping);
    expect(socket.closed).toBe(false);

    session.handleMessage(ping);
    expect(socket.closed).toBe(true);
    expect(socket.closeCode).toBe(P2P_CLOSE_POLICY_VIOLATION);
    expect(socket.messages().at(-1)).toEqual(errorMessage('RATE_LIMITED'));
  });

  it('resets the rate limit window after it elapses', () => {
    const harness = createHarness();
    const { session, socket } = createSession(harness, 'ada', 'Ada', {
      messageRateLimit: { max: 2, windowMs: 60_000 }
    });

    session.handleMessage(ping);
    session.handleMessage(ping);
    harness.now += 60_000;
    session.handleMessage(ping);
    session.handleMessage(ping);

    expect(socket.closed).toBe(false);
    expect(socket.messages().filter((message) => message.type === 'pong')).toHaveLength(4);
  });

  it('bounds ICE per peer across generations without consuming the control allowance', () => {
    const h = createHarness(); h.shareIdentity = 'sharer';
    const { session, socket } = createSession(h, 'sharer', 'Sharer', { messageRateLimit: { max: 2, windowMs: 60_000 } });
    createSession(h, 'one', 'One'); createSession(h, 'two', 'Two');
    for (const to of ['one', 'two']) for (const generation of ['first', 'retry']) {
      session.handleMessage(JSON.stringify({ type: 'ice', to, generation, candidate: null }));
    }
    session.handleMessage(ping); session.handleMessage(ping);
    expect(socket.closed).toBe(false);
    session.handleMessage(JSON.stringify({ type: 'ice', to: 'one', generation: 'another-retry', candidate: null }));
    expect(socket.closeCode).toBe(P2P_CLOSE_POLICY_VIOLATION);
    expect(socket.messages().at(-1)).toEqual(errorMessage('RATE_LIMITED'));
  });

  it('resets ICE allowances when the fixed window elapses', () => {
    const h = createHarness(); h.shareIdentity = 'sharer';
    const { session, socket } = createSession(h, 'sharer', 'Sharer', { messageRateLimit: { max: 1, windowMs: 60_000 } });
    createSession(h, 'viewer', 'Viewer');
    const ice = JSON.stringify({ type: 'ice', to: 'viewer', candidate: null });
    session.handleMessage(ice); h.now += 60_000; session.handleMessage(ice);
    expect(socket.closed).toBe(false);
    session.handleMessage(ice);
    expect(socket.closed).toBe(true);
  });

  it.each(['offline', 'unauthorized'])('does not create ICE allowances for %s targets', kind => {
    const h = createHarness(); h.shareIdentity = kind === 'offline' ? 'sender' : 'other-sharer';
    const { session, socket } = createSession(h, 'sender', 'Sender', { messageRateLimit: { max: 2, windowMs: 60_000 } });
    for (let i = 0; i < 3; i++) {
      const to = `peer-${i}`;
      if (kind === 'unauthorized') createSession(h, to, to);
      session.handleMessage(JSON.stringify({ type: 'ice', to, candidate: null }));
    }
    expect(socket.closeCode).toBe(P2P_CLOSE_POLICY_VIOLATION);
    expect(socket.messages().at(-1)).toEqual(errorMessage('RATE_LIMITED'));
  });

  it('bounds ICE allowance allocation even when online destinations churn', () => {
    const h = createHarness(); h.shareIdentity = 'sharer';
    const { session, socket } = createSession(h, 'sharer', 'Sharer', { messageRateLimit: { max: 1, windowMs: 60_000 } });
    for (let i = 0; i < 6; i++) {
      const { session: viewer } = createSession(h, `viewer-${i}`, 'Viewer');
      session.handleMessage(JSON.stringify({ type: 'ice', to: `viewer-${i}`, candidate: null }));
      viewer.close();
    }
    // Four peer buckets plus one ordinary control allowance, never six buckets.
    expect(socket.closeCode).toBe(P2P_CLOSE_POLICY_VIOLATION);
  });

  it('does nothing after the connection is closed', () => {
    const harness = createHarness();
    const { session, socket } = createSession(harness, 'ada', 'Ada');

    session.close();
    session.handleMessage(ping);

    expect(socket.messages().filter((message) => message.type === 'pong')).toEqual([]);
  });

  it('delivers broadcastShareGone to connected peers', () => {
    const harness = createHarness();
    const { socket: adaSocket } = createSession(harness, 'ada', 'Ada');
    const { socket: bobSocket } = createSession(harness, 'bob', 'Bob');

    harness.registry.broadcastShareGone('meeting-a');

    expect(adaSocket.messages()).toContainEqual({ type: 'share-gone', reason: 'share released' });
    expect(bobSocket.messages()).toContainEqual({ type: 'share-gone', reason: 'share released' });
  });
});
