import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { P2P_CLOSE_PARTICIPANT_SESSION, P2P_MESSAGE_MAX_BYTES } from '@meeting/contracts';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { buildApp } from '../../app.js';
import type { AppConfig } from '../../config.js';
import { createDatabase } from '../../db/database.js';
import { migrate } from '../../db/migrate.js';
import type {
  IssueTokenInput,
  MediaService
} from '../../livekit/media-service.js';
import type { WebhookHandler } from '../../livekit/webhook-handler.js';
import { P2P_CLOSE_POLICY_VIOLATION } from '../../p2p/signaling-session.js';
import { P2pRoomRegistry } from '../../p2p/room-registry.js';
import { PunchWitness } from '../../p2p/punch-witness.js';
import { SqliteMeetingRepository } from '../../repositories/sqlite-meeting-repository.js';
import { KeyedMutex } from '../../services/keyed-mutex.js';
import { HostApplicationService } from '../../services/host-application-service.js';
import type { IdGenerator, PasswordHasher } from '../../services/meeting-service.js';
import { MeetingService } from '../../services/meeting-service.js';
import { ParticipantApplicationService } from '../../services/participant-application-service.js';
import { FakeClock } from '../../../test/fakes/fake-clock.js';

describe('P2P signaling websocket endpoint', () => {
  let fixture: P2pFixture;

  beforeEach(async () => { fixture = await createFixture(); });
  afterEach(async () => { await fixture.close(); });

  it('logs the video SDP of relayed offers and answers alongside screen quality without connection details', async () => {
    const { slug, hostCookie } = await fixture.createMeeting();
    const sharer = await fixture.join(slug, 'Sharer'), viewer = await fixture.join(slug, 'Viewer');
    await fixture.grantShare(slug, hostCookie, sharer.identity);
    const pub = await fixture.connect(slug, sharer.cookie), sub = await fixture.connect(slug, viewer.cookie);
    const pubInbox = collect(pub), subInbox = collect(sub);
    const log = vi.spyOn(fixture.app.log, 'info');
    const viewerLinkKey = 'd'.repeat(32);
    const generation = `share-${viewerLinkKey}-3`;
    const offer = [
      'v=0', 'o=- 12 1 IN IP4 198.51.100.1', 'a=ice-ufrag:offer-ufrag', 'a=ice-pwd:offer-password',
      'm=video 9 UDP/TLS/RTP/SAVPF 96 97', 'a=sendonly', 'c=IN IP4 198.51.100.2',
      'a=fingerprint:sha-256 12:AB', 'a=rtpmap:96 H265/90000',
      'a=fmtp:96 profile-id=1;tier-flag=0;level-id=123;sprop-vps=omitted;unknown=omitted',
      'a=rtpmap:97 rtx/90000', 'a=fmtp:97 apt=96',
      'a=candidate:1 1 UDP 2130706431 198.51.100.2 50100 typ host',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=rtpmap:111 opus/48000/2'
    ].join('\r\n');
    const answer = [
      'v=0', 'a=ice-pwd:answer-password', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=recvonly',
      'a=rtpmap:96 H265/90000', 'a=fmtp:96 profile-id=1;level-id=93;max-recv-level-id=93'
    ].join('\n');

    try {
      sub.send(JSON.stringify({ type: 'offer', to: sharer.identity, generation, sdp: offer }));
      expect(await subInbox.waitFor(m => m.type === 'error')).toMatchObject({ code: 'P2P_FORBIDDEN' });
      pub.send(JSON.stringify({ type: 'offer', to: viewer.identity, generation, sdp: offer }));
      expect(await subInbox.waitFor(m => m.type === 'offer')).toHaveProperty('sdp', offer);
      sub.send(JSON.stringify({ type: 'answer', to: sharer.identity, generation, sdp: answer }));
      expect(await pubInbox.waitFor(m => m.type === 'answer')).toHaveProperty('sdp', answer);
      const rejectedGeneration = `share-${viewerLinkKey}-4`;
      pub.send(JSON.stringify({ type: 'offer', to: viewer.identity, generation: rejectedGeneration, sdp: offer }));
      await subInbox.waitFor(m => m.type === 'offer' && m.generation === rejectedGeneration);
      sub.send(JSON.stringify({ type: 'answer', to: sharer.identity, generation: rejectedGeneration,
        sdp: 'v=0\nm=video 0 UDP/TLS/RTP/SAVPF 96\na=inactive\n' }));
      await pubInbox.waitFor(m => m.type === 'answer' && m.generation === rejectedGeneration);
      const quality = await fixture.app.inject({
        method: 'POST', url: `/api/v1/meetings/${slug}/screen-share-quality`,
        headers: { origin: config.publicBaseUrl.origin, cookie: viewer.cookie },
        payload: { version: 1, traceId: 'a'.repeat(32), sourceKey: 'b'.repeat(32), role: 'viewer', sequence: 0,
          final: false, samples: [{ at: 1, mode: 'p2p', links: [{ link: 1, transport: 'p2p', viewerLinkKey }] }] }
      });
      expect(quality.statusCode, quality.body).toBe(204);
      const rows = log.mock.calls.map(([row]) => row).filter(row => typeof row === 'object' && row !== null && 'event' in row);
      const [qualityRow] = rows.filter(row => row.event === 'screen_share_quality');
      const field = 'm=video 9 UDP/TLS/RTP/SAVPF 96 97\na=sendonly\na=rtpmap:96 H265/90000\n'
        + 'a=fmtp:96 profile-id=1;tier-flag=0;level-id=123\na=rtpmap:97 rtx/90000\na=fmtp:97 apt=96';
      const common = { event: 'screen_share_sdp', meetingKey: expect.stringMatching(/^[a-f0-9]{32}$/), viewerLinkKey };
      const sdpRows = rows.filter(row => row.event === 'screen_share_sdp');
      expect(sdpRows).toEqual([
        { ...common, generation, description: 'offer', sdp: field },
        { ...common, generation, description: 'answer', sdp: 'm=video 9 UDP/TLS/RTP/SAVPF 96\na=recvonly\n'
          + 'a=rtpmap:96 H265/90000\na=fmtp:96 profile-id=1;level-id=93;max-recv-level-id=93' },
        { ...common, generation: rejectedGeneration, description: 'offer', sdp: field },
        { ...common, generation: rejectedGeneration, description: 'answer', sdp: 'm=video 0 UDP/TLS/RTP/SAVPF 96\na=inactive' }
      ]);
      expect(sdpRows.every(row => 'meetingKey' in row && 'meetingKey' in qualityRow
        && row.meetingKey === qualityRow.meetingKey)).toBe(true);
    } finally {
      log.mockRestore();
      pub.close(); sub.close();
    }
  });

  it('binds punch credentials to an authenticated offer/answer and ignores claimed forwarding headers as UDP evidence', async () => {
    fixture.registry.configurePunch(config.p2pStunUrls, new PunchWitness('stun:turn.test:3479'));
    const { slug, hostCookie } = await fixture.createMeeting();
    const sharer = await fixture.join(slug, 'Sharer'), viewer = await fixture.join(slug, 'Viewer');
    await fixture.grantShare(slug, hostCookie, sharer.identity);
    const pub = await fixture.connect(slug, sharer.cookie), sub = await fixture.connect(slug, viewer.cookie,
      { 'x-forwarded-for': '11.22.33.44', 'cf-connecting-ip': '11.22.33.44' });
    const pubInbox = collect(pub), subInbox = collect(sub);
    try {
      expect(await subInbox.waitFor(m => m.type === 'welcome')).toMatchObject({ punch: true });
      const generation = 'ice-generation';
      pub.send(JSON.stringify({ type: 'offer', to: viewer.identity, generation, punch: true, sdp: 'offer' }));
      expect(await subInbox.waitFor(m => m.type === 'offer')).toMatchObject({ from: sharer.identity, punch: true });
      sub.send(JSON.stringify({ type: 'answer', to: sharer.identity, generation, punch: true, sdp: 'answer' }));
      const start = await pubInbox.waitFor(m => m.type === 'punch-start');
      expect(await subInbox.waitFor(m => m.type === 'punch-start')).toMatchObject({
        generation, sharer: sharer.identity, viewer: viewer.identity, sessionId: start.sessionId, secret: start.secret
      });
      sub.send(JSON.stringify({ type: 'punch-samples', generation, sessionId: start.sessionId, to: sharer.identity,
        groups: [{ id: 'n0', family: 4, samples: [{ server: 0, ip: '11.22.33.44', port: 44000 }] }] }));
      expect(await pubInbox.waitFor(m => m.type === 'punch-stop')).toMatchObject({ reason: 'no-verified-public-address' });
      expect(pubInbox.messages).not.toContainEqual(expect.objectContaining({ type: 'punch-peer' }));
    } finally {
      pub.close(); sub.close();
    }
  });

  it('resumes an abruptly disconnected page until its authenticated session is revoked', async () => {
    const { slug } = await fixture.createMeeting();
    const sharer = await fixture.join(slug, 'Sharer');
    const viewer = await fixture.join(slug, 'Viewer');
    const page = randomUUID();
    const pub = await fixture.connect(slug, sharer.cookie, undefined, randomUUID());
    const pubInbox = collect(pub);
    const sockets: WebSocket[] = [pub];
    try {
      const before = await fixture.connect(slug, viewer.cookie, undefined, page);
      sockets.push(before);
      await collect(before).waitFor(m => m.type === 'welcome');
      before.terminate();
      expect(await pubInbox.waitFor(m => m.type === 'peer-network')).toEqual({
        type: 'peer-network', peer: { identity: viewer.identity }, state: 'reconnecting'
      });

      const after = await fixture.connect(slug, viewer.cookie, undefined, page);
      sockets.push(after);
      const afterInbox = collect(after);
      expect(await afterInbox.waitFor(m => m.type === 'welcome')).toHaveProperty('peerResumed', true);
      expect(await pubInbox.waitFor(m => m.type === 'peer-network' && m.state === 'resumed'))
        .toHaveProperty('peer.identity', viewer.identity);
      expect(pubInbox.messages).not.toContainEqual({ type: 'peer-left', peer: { identity: viewer.identity } });

      fixture.db.prepare('UPDATE participant_sessions SET revoked_at = ? WHERE identity = ?').run(1_001, viewer.identity);
      const closed = afterInbox.closed();
      after.send(JSON.stringify({ type: 'ping' }));
      expect((await closed).code).toBe(P2P_CLOSE_PARTICIPANT_SESSION);
      expect(await pubInbox.waitFor(m => m.type === 'peer-left')).toHaveProperty('peer.identity', viewer.identity);
      await expect(fixture.connect(slug, viewer.cookie, undefined, page)).rejects.toThrow('Unexpected server response: 401');
    } finally {
      sockets.forEach(socket => socket.close(1000));
    }
  });

  it('keeps a mixed three-viewer share online through late trickle ICE after media-ready', async () => {
    const created = await fixture.createMeeting();
    const sharer = await fixture.join(created.slug, 'Sharer');
    await fixture.grantShare(created.slug, created.hostCookie, sharer.identity);
    const ws = await fixture.connect(created.slug, sharer.cookie);
    const inbox = collect(ws);
    const viewers: Array<{ identity: string; ws: WebSocket; inbox: Inbox }> = [];
    try {
      for (let i = 0; i < 3; i++) {
        const viewer = await fixture.join(created.slug, `Viewer ${i}`);
        const peer = await fixture.connect(created.slug, viewer.cookie);
        viewers.push({ identity: viewer.identity, ws: peer, inbox: collect(peer) });
      }
      for (const viewer of viewers) {
        ws.send(JSON.stringify({ type: 'offer', to: viewer.identity, sdp: 'offer', generation: 'first' }));
        await viewer.inbox.waitFor(m => m.type === 'offer');
        viewer.ws.send(JSON.stringify({ type: 'media-ready', to: sharer.identity, generation: 'first' }));
      }
      await inbox.waitFor(m => m.type === 'media-ready' && m.from === viewers[2].identity);
      // Each independent PC continues trickling after its first decoded frame.
      // Direct and TURN paths share one sender WebSocket, not one ICE gatherer.
      for (let candidate = 0; candidate < 42; candidate++) {
        for (const [i, viewer] of viewers.entries()) {
          ws.send(JSON.stringify({ type: 'ice', to: viewer.identity, generation: 'first',
            candidate: `candidate:${candidate} 1 udp 123 192.0.2.${i + 1} 5000 typ ${i % 2 ? 'relay' : 'host'}` }));
        }
      }
      ws.send(JSON.stringify({ type: 'ping' }));
      expect(await inbox.waitFor(m => m.type === 'pong' || m.type === 'error')).toEqual({ type: 'pong' });
      for (const viewer of viewers) {
        await viewer.inbox.waitFor(m => m.type === 'ice' && String(m.candidate).startsWith('candidate:41 '));
        expect(viewer.inbox.messages).not.toContainEqual({ type: 'peer-left', peer: { identity: sharer.identity } });
      }
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      ws.close();
      for (const viewer of viewers) viewer.ws.close();
    }
  });

  it('rejects the handshake with 401 without a participant cookie', async () => {
    const created = await fixture.createMeeting();
    await expect(
      fixture.app.injectWS(`/api/v1/meetings/${created.slug}/p2p`, {
        headers: { origin: config.publicBaseUrl.origin }
      })
    ).rejects.toThrow('Unexpected server response: 401');
  });

  it.each([
    ['missing Origin', undefined],
    ['cross-site Origin', 'https://evil.example']
  ])('rejects a handshake with %s', async (_label, origin) => {
    const created = await fixture.createMeeting();
    const joined = await fixture.join(created.slug, 'Ada');
    await expect(
      fixture.app.injectWS(`/api/v1/meetings/${created.slug}/p2p`, {
        headers: {
          cookie: joined.cookie,
          ...(origin === undefined ? {} : { origin })
        }
      })
    ).rejects.toThrow('Unexpected server response: 403');
  });

  it('rejects a room-scoped cookie on a different meeting handshake', async () => {
    const created = await fixture.createMeeting();
    const joined = await fixture.join(created.slug, 'Ada');
    await expect(
      fixture.app.injectWS('/api/v1/meetings/abcdefghijklmnopqrstuv/p2p', {
        headers: { cookie: joined.cookie, origin: config.publicBaseUrl.origin }
      })
    ).rejects.toThrow('Unexpected server response: 401');
  });

  it('rejects the handshake with 401 after the meeting ended', async () => {
    const created = await fixture.createMeeting();
    const joined = await fixture.join(created.slug, 'Ada');
    await fixture.endMeeting(created.slug, created.hostCookie);

    // Ending the meeting revokes participant sessions, so the stale cookie
    // fails session authentication with the same 401 as the other endpoints.
    await expect(
      fixture.app.injectWS(`/api/v1/meetings/${created.slug}/p2p`, {
        headers: { cookie: joined.cookie, origin: config.publicBaseUrl.origin }
      })
    ).rejects.toThrow('Unexpected server response: 401');
  });

  it('welcomes a connected participant and answers pings', async () => {
    const created = await fixture.createMeeting();
    const joined = await fixture.join(created.slug, 'Ada');
    const ws = await fixture.connect(created.slug, joined.cookie);
    const inbox = collect(ws);

    expect(await inbox.waitFor((message) => message.type === 'welcome'))
      .toEqual({ type: 'welcome', iceRestart: true, routeRetry: true, screenSfu: null, peers: [] });

    ws.send(JSON.stringify({ type: 'hello', participantIdentity: joined.identity }));
    ws.send(JSON.stringify({ type: 'ping' }));
    expect(await inbox.waitFor((message) => message.type === 'pong')).toEqual({ type: 'pong' });
    ws.close();
  });

  it.each(['kick', 'leave'] as const)('evicts a revoked viewer before media cleanup during %s', async action => {
    const created = await fixture.createMeeting();
    const sharer = await fixture.join(created.slug, 'Sharer');
    const viewer = await fixture.join(created.slug, 'Viewer');
    await fixture.grantShare(created.slug, created.hostCookie, sharer.identity);
    const sending = await fixture.connect(created.slug, sharer.cookie);
    const receiving = await fixture.connect(created.slug, viewer.cookie);
    const inbox = collect(sending);
    const closed = new Promise<void>(resolve => receiving.once('close', () => resolve()));
    const remove = fixture.media.removeParticipant;
    fixture.media.removeParticipant = async () => { throw new Error('Media cleanup failed'); };
    try {
      const result = await fixture.app.inject({
        method: 'POST', url: `/api/v1/meetings/${created.slug}/${action}`,
        headers: { origin: config.publicBaseUrl.origin, cookie: action === 'kick' ? created.hostCookie : viewer.cookie },
        ...(action === 'kick' ? { payload: { participantIdentity: viewer.identity } } : {})
      });
      expect(result.statusCode).toBeGreaterThanOrEqual(500);
      await inbox.waitFor(message => message.type === 'peer-left' && (message.peer as { identity: string }).identity === viewer.identity);
      await closed;
    } finally {
      fixture.media.removeParticipant = remove;
      sending.close(); receiving.close();
    }
  });

  it('closes screen signaling as soon as the meeting ends even if media cleanup is pending', async () => {
    const { slug, hostCookie } = await fixture.createMeeting();
    const joined = await fixture.join(slug, 'Sharer');
    const ws = await fixture.connect(slug, joined.cookie);
    const inbox = collect(ws);
    await inbox.waitFor(message => message.type === 'welcome');
    const cleanup = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    fixture.media.deleteRoom = () => { started.resolve(); return cleanup.promise; };
    const ending = fixture.endMeeting(slug, hostCookie);
    try {
      await started.promise;
      expect(fixture.registry.listPeers(slug)).toEqual([]);
      expect(await inbox.waitFor(message => message.type === 'share-gone')).toMatchObject({ reason: 'meeting ended' });
    } finally {
      cleanup.resolve();
      await ending;
      ws.close();
    }
  });

  it('rechecks the participant session before acknowledging a heartbeat', async () => {
    const created = await fixture.createMeeting();
    const joined = await fixture.join(created.slug, 'Viewer');
    const ws = await fixture.connect(created.slug, joined.cookie);
    try {
      const inbox = collect(ws);
      await inbox.waitFor(message => message.type === 'welcome');
      fixture.db.prepare('UPDATE participant_sessions SET revoked_at = ? WHERE identity = ?').run(1_001, joined.identity);
      const closed = new Promise<number>(resolve => ws.once('close', resolve));
      ws.send(JSON.stringify({ type: 'ping' }));
      expect(await closed).toBe(P2P_CLOSE_PARTICIPANT_SESSION);
      expect(inbox.messages).not.toContainEqual({ type: 'pong' });
    } finally { ws.close(); }
  });

  it('disconnects when hello identity does not match the session', async () => {
    const created = await fixture.createMeeting();
    const joined = await fixture.join(created.slug, 'Ada');
    const ws = await fixture.connect(created.slug, joined.cookie);
    const inbox = collect(ws);
    await inbox.waitFor((message) => message.type === 'welcome');

    ws.send(JSON.stringify({ type: 'hello', participantIdentity: 'someone-else' }));

    expect((await inbox.closed()).code).toBe(P2P_CLOSE_POLICY_VIOLATION);
    expect(inbox.messages.at(-1)).toMatchObject({ type: 'error', code: 'P2P_FORBIDDEN' });
  });

  it('broadcasts peer-joined and peer-left between members', async () => {
    const created = await fixture.createMeeting();
    const ada = await fixture.join(created.slug, 'Ada');
    const bob = await fixture.join(created.slug, 'Bob');
    const wsA = await fixture.connect(created.slug, ada.cookie);
    const inboxA = collect(wsA);
    await inboxA.waitFor((message) => message.type === 'welcome');

    const wsB = await fixture.connect(created.slug, bob.cookie);
    const inboxB = collect(wsB);

    expect(await inboxA.waitFor((message) => message.type === 'peer-joined'))
      .toEqual({ type: 'peer-joined', peer: { identity: bob.identity, nickname: 'Bob' } });
    expect(await inboxB.waitFor((message) => message.type === 'welcome'))
      .toEqual({ type: 'welcome', iceRestart: true, routeRetry: true, screenSfu: null, peers: [{ identity: ada.identity, nickname: 'Ada' }] });

    wsB.close();
    expect(await inboxA.waitFor((message) => message.type === 'peer-left'))
      .toEqual({ type: 'peer-left', peer: { identity: bob.identity } });
    wsA.close();
  });

  it('forwards signaling between the sharer and a viewer, and blocks non-sharers', async () => {
    const created = await fixture.createMeeting();
    const ada = await fixture.join(created.slug, 'Ada');
    const bob = await fixture.join(created.slug, 'Bob');
    await fixture.grantShare(created.slug, created.hostCookie, ada.identity);
    const wsA = await fixture.connect(created.slug, ada.cookie);
    const inboxA = collect(wsA);
    const wsB = await fixture.connect(created.slug, bob.cookie);
    const inboxB = collect(wsB);
    await inboxB.waitFor((message) => message.type === 'welcome');

    wsA.send(JSON.stringify({ type: 'offer', to: bob.identity, sdp: 'sdp-a' }));
    expect(await inboxB.waitFor((message) => message.type === 'offer'))
      .toEqual({ type: 'offer', to: bob.identity, sdp: 'sdp-a', from: ada.identity });

    wsA.send(JSON.stringify({
      type: 'offer',
      to: bob.identity,
      sdp: 'sdp-with-turn',
      turnProvider: 'coturn'
    }));
    expect(await inboxB.waitFor((message) => message.type === 'offer' && message.sdp === 'sdp-with-turn'))
      .toEqual({
        type: 'offer',
        to: bob.identity,
        sdp: 'sdp-with-turn',
        turnProvider: 'coturn',
        from: ada.identity
      });

    wsB.send(JSON.stringify({ type: 'answer', to: ada.identity, sdp: 'sdp-b' }));
    expect(await inboxA.waitFor((message) => message.type === 'answer'))
      .toEqual({ type: 'answer', to: ada.identity, sdp: 'sdp-b', from: bob.identity });

    wsB.send(JSON.stringify({ type: 'ice', to: ada.identity, candidate: 'candidate:1' }));
    expect(await inboxA.waitFor((message) => message.type === 'ice'))
      .toEqual({ type: 'ice', to: ada.identity, candidate: 'candidate:1', from: bob.identity });
    wsA.close();
    wsB.close();
  });

  it('rejects an offer from a non-sharer with P2P_FORBIDDEN and does not forward it', async () => {
    const created = await fixture.createMeeting();
    const ada = await fixture.join(created.slug, 'Ada');
    const bob = await fixture.join(created.slug, 'Bob');
    const wsA = await fixture.connect(created.slug, ada.cookie);
    const inboxA = collect(wsA);
    const wsB = await fixture.connect(created.slug, bob.cookie);
    const inboxB = collect(wsB);
    await inboxA.waitFor((message) => message.type === 'welcome');

    wsA.send(JSON.stringify({ type: 'offer', to: bob.identity, sdp: 'sdp-a' }));

    expect(await inboxA.waitFor((message) => message.type === 'error'))
      .toMatchObject({ type: 'error', code: 'P2P_FORBIDDEN' });
    expect(inboxB.messages.filter((message) => message.type === 'offer')).toEqual([]);
    wsA.close();
    wsB.close();
  });

  it('reports P2P_PEER_NOT_FOUND when the target is not online', async () => {
    const created = await fixture.createMeeting();
    const ada = await fixture.join(created.slug, 'Ada');
    await fixture.grantShare(created.slug, created.hostCookie, ada.identity);
    const wsA = await fixture.connect(created.slug, ada.cookie);
    const inboxA = collect(wsA);
    await inboxA.waitFor((message) => message.type === 'welcome');

    wsA.send(JSON.stringify({ type: 'offer', to: 'ghost-peer', sdp: 'sdp-x' }));

    expect(await inboxA.waitFor((message) => message.type === 'error'))
      .toMatchObject({ type: 'error', code: 'P2P_PEER_NOT_FOUND' });
    wsA.close();
  });

  it('rejects a message over the 64 KiB contract limit at the socket level', async () => {
    const created = await fixture.createMeeting();
    const joined = await fixture.join(created.slug, 'Ada');
    const ws = await fixture.connect(created.slug, joined.cookie);
    const inbox = collect(ws);
    await inbox.waitFor((message) => message.type === 'welcome');

    ws.send(JSON.stringify({ type: 'offer', to: 'x', sdp: 'y'.repeat(P2P_MESSAGE_MAX_BYTES) }));

    // The ws server maxPayload kills oversized frames before app processing (1009).
    expect((await inbox.closed()).code).toBe(1009);
  });

  it('retires a missing sharer before the next offer without cancelling the new sharer’s start', async () => {
    const { slug, hostCookie } = await fixture.createMeeting();
    const old = await fixture.join(slug, 'Ada');
    const next = await fixture.join(slug, 'Ben');
    const viewer = await fixture.join(slug, 'Cal');
    await fixture.grantShare(slug, hostCookie, old.identity);
    const pub = await fixture.connect(slug, next.cookie);
    const sub = await fixture.connect(slug, viewer.cookie);
    const pubInbox = collect(pub), subInbox = collect(sub);
    try {
      vi.spyOn(fixture.media, 'listParticipantIdentities').mockResolvedValue(new Set([next.identity, viewer.identity]));
      await fixture.grantShare(slug, hostCookie, next.identity);
      pub.send(JSON.stringify({ type: 'offer', to: viewer.identity, sdp: 'new-screen' }));
      expect(await subInbox.waitFor(m => m.type === 'offer')).toMatchObject({ from: next.identity });
      const release = { type: 'share-gone', reason: 'share released', sharerIdentity: old.identity };
      expect(subInbox.messages).toContainEqual(release);
      expect(pubInbox.messages).toContainEqual(release);
    } finally { pub.close(); sub.close(); }
  });

  it('broadcasts share-gone to all peers when the host revokes the share', async () => {
    const created = await fixture.createMeeting();
    const ada = await fixture.join(created.slug, 'Ada');
    const bob = await fixture.join(created.slug, 'Bob');
    await fixture.grantShare(created.slug, created.hostCookie, ada.identity);
    const wsA = await fixture.connect(created.slug, ada.cookie);
    const inboxA = collect(wsA);
    const wsB = await fixture.connect(created.slug, bob.cookie);
    const inboxB = collect(wsB);
    await inboxA.waitFor((message) => message.type === 'welcome');

    await fixture.app.inject({
      method: 'DELETE', url: `/api/v1/meetings/${created.slug}/share-grant`,
      headers: { origin: config.publicBaseUrl.origin, cookie: created.hostCookie }
    });

    expect(await inboxA.waitFor((message) => message.type === 'share-gone'))
      .toEqual({ type: 'share-gone', reason: 'share released' });
    expect(await inboxB.waitFor((message) => message.type === 'share-gone'))
      .toEqual({ type: 'share-gone', reason: 'share released' });
    wsA.close();
    wsB.close();
  });

  it('broadcasts share-gone when the sharer releases the share itself', async () => {
    const created = await fixture.createMeeting();
    const ada = await fixture.join(created.slug, 'Ada');
    const bob = await fixture.join(created.slug, 'Bob');
    await fixture.grantShare(created.slug, created.hostCookie, ada.identity);
    const wsA = await fixture.connect(created.slug, ada.cookie);
    const inboxA = collect(wsA);
    const wsB = await fixture.connect(created.slug, bob.cookie);
    const inboxB = collect(wsB);
    await inboxA.waitFor((message) => message.type === 'welcome');

    await fixture.app.inject({
      method: 'DELETE', url: `/api/v1/meetings/${created.slug}/share`,
      headers: { origin: config.publicBaseUrl.origin, cookie: ada.cookie }
    });

    expect(await inboxA.waitFor((message) => message.type === 'share-gone'))
      .toEqual({ type: 'share-gone', reason: 'share released' });
    expect(await inboxB.waitFor((message) => message.type === 'share-gone'))
      .toEqual({ type: 'share-gone', reason: 'share released' });
    wsA.close();
    wsB.close();
  });

  it('does not broadcast share-gone when a non-sharer calls DELETE /share', async () => {
    const created = await fixture.createMeeting();
    const ada = await fixture.join(created.slug, 'Ada');
    const bob = await fixture.join(created.slug, 'Bob');
    await fixture.grantShare(created.slug, created.hostCookie, ada.identity);
    const wsA = await fixture.connect(created.slug, ada.cookie);
    const inboxA = collect(wsA);
    const wsB = await fixture.connect(created.slug, bob.cookie);
    const inboxB = collect(wsB);
    await inboxA.waitFor((message) => message.type === 'welcome');

    const response = await fixture.app.inject({
      method: 'DELETE', url: `/api/v1/meetings/${created.slug}/share`,
      headers: { origin: config.publicBaseUrl.origin, cookie: bob.cookie }
    });
    expect(response.statusCode, response.body).toBe(204);

    // releaseParticipantShare no-ops for a viewer: no share-gone is announced
    // and the sharer still holds the lock (offers keep flowing).
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(inboxA.messages.filter((message) => message.type === 'share-gone')).toEqual([]);
    expect(inboxB.messages.filter((message) => message.type === 'share-gone')).toEqual([]);

    wsA.send(JSON.stringify({ type: 'offer', to: bob.identity, sdp: 'sdp-after' }));
    expect(await inboxB.waitFor((message) => message.type === 'offer'))
      .toEqual({ type: 'offer', to: bob.identity, sdp: 'sdp-after', from: ada.identity });
    wsA.close();
    wsB.close();
  });

  it('does not broadcast share-gone when the host revokes without an active share', async () => {
    const created = await fixture.createMeeting();
    const ada = await fixture.join(created.slug, 'Ada');
    const wsA = await fixture.connect(created.slug, ada.cookie);
    const inboxA = collect(wsA);
    await inboxA.waitFor((message) => message.type === 'welcome');

    const response = await fixture.app.inject({
      method: 'DELETE', url: `/api/v1/meetings/${created.slug}/share-grant`,
      headers: { origin: config.publicBaseUrl.origin, cookie: created.hostCookie }
    });
    expect(response.statusCode, response.body).toBe(204);

    // revokeShare no-ops without a holder: no share-gone is announced.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(inboxA.messages.filter((message) => message.type === 'share-gone')).toEqual([]);
    wsA.close();
  });

  it('broadcasts share-gone when the host ends the meeting', async () => {
    const created = await fixture.createMeeting();
    const ada = await fixture.join(created.slug, 'Ada');
    await fixture.grantShare(created.slug, created.hostCookie, ada.identity);
    const wsA = await fixture.connect(created.slug, ada.cookie);
    const inboxA = collect(wsA);
    await inboxA.waitFor((message) => message.type === 'welcome');

    await fixture.endMeeting(created.slug, created.hostCookie);

    expect(await inboxA.waitFor((message) => message.type === 'share-gone'))
      .toEqual({ type: 'share-gone', reason: 'meeting ended' });
    wsA.close();
  });
});

interface P2pFixture {
  registry: P2pRoomRegistry;
  app: Awaited<ReturnType<typeof buildApp>>;
  db: Database.Database;
  directory: string;
  media: RouteMediaFake;
  createMeeting(): Promise<{ slug: string; hostCookie: string }>;
  join(slug: string, nickname: string): Promise<{ cookie: string; identity: string }>;
  grantShare(slug: string, hostCookie: string, identity: string): Promise<void>;
  endMeeting(slug: string, hostCookie: string): Promise<void>;
  connect(slug: string, cookie: string, headers?: Record<string, string>, networkResume?: string): Promise<WebSocket>;
  close(): Promise<void>;
}

async function createFixture(): Promise<P2pFixture> {
  const directory = mkdtempSync(join(tmpdir(), 'meeting-p2p-'));
  const db = createDatabase(join(directory, 'meetings.sqlite'));
  migrate(db);
  const repository = new SqliteMeetingRepository(db);
  const clock = new FakeClock(1_000);
  const ids = new RouteIds();
  const media = new RouteMediaFake();
  const passwords = new LiteralPasswordHasher();
  const mutex = new KeyedMutex();
  const meetings = new MeetingService({
    repository,
    media: {
      listParticipantIdentities: async (meetingId) => [...await media.listParticipantIdentities(meetingId)],
      issueParticipantToken: (input) => media.issueToken(input),
      removeParticipant: (meetingId, identity) => media.removeParticipant(meetingId, identity),
      closeMeeting: (meetingId) => media.deleteRoom(meetingId)
    },
    passwords, clock, ids, config, mutex
  });
  const hosts = new HostApplicationService({ repository, meetings, media, passwords, clock, ids, config, mutex });
  const participants = new ParticipantApplicationService({ repository, media, clock, ids, config });
  const registry = new P2pRoomRegistry();
  const app = await buildApp({
    config, meetings, hosts, participants, media, webhooks: new StubWebhookHandler(), p2p: registry
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = (app.server.address() as AddressInfo).port;

  return {
    app, db, directory, media, registry,
    async createMeeting() {
      const response = await app.inject({
        method: 'POST', url: '/api/v1/meetings', headers: { origin: config.publicBaseUrl.origin },
        payload: { adminPassword: 'admin-secret', name: 'Daily', meetingPassword: 'join-secret' }
      });
      return { slug: response.json().slug as string, hostCookie: cookiePair(response.headers['set-cookie']) };
    },
    async join(slug, nickname) {
      const response = await app.inject({
        method: 'POST', url: `/api/v1/meetings/${slug}/join`,
        headers: { origin: config.publicBaseUrl.origin },
        payload: { nickname, meetingPassword: 'join-secret' }
      });
      return {
        cookie: cookiePair(response.headers['set-cookie']),
        identity: response.json().participantIdentity as string
      };
    },
    async grantShare(slug, hostCookie, identity) {
      const response = await app.inject({
        method: 'PUT', url: `/api/v1/meetings/${slug}/share-grant`,
        headers: { origin: config.publicBaseUrl.origin, cookie: hostCookie },
        payload: { participantIdentity: identity }
      });
      expect(response.statusCode, response.body).toBe(204);
    },
    async endMeeting(slug, hostCookie) {
      const response = await app.inject({
        method: 'POST', url: `/api/v1/meetings/${slug}/end`,
        headers: { origin: config.publicBaseUrl.origin, cookie: hostCookie }
      });
      expect(response.statusCode, response.body).toBe(204);
    },
    connect(slug, cookie, headers, networkResume) {
      return new Promise((resolve, reject) => {
        const query = networkResume ? '?' + new URLSearchParams({ 'network-resume': networkResume }) : '';
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/meetings/${slug}/p2p${query}`, {
          headers: { ...headers, cookie, origin: config.publicBaseUrl.origin }
        });
        // Buffer frames from the very start: with ws >= 8.18 the server's
        // first frame (welcome) can be emitted synchronously before 'open',
        // so listeners attached after awaiting 'open' would miss it.
        (ws as unknown as { __p2pMessages: unknown[] }).__p2pMessages = [];
        ws.on('message', (data) => {
          try {
            (ws as unknown as { __p2pMessages: unknown[] }).__p2pMessages.push(JSON.parse(String(data)));
          } catch {
            // ignore frames that are not JSON
          }
        });
        ws.once('open', () => resolve(ws));
        ws.once('error', (error) => reject(error));
      });
    },
    async close() {
      await app.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

const config: AppConfig = {
  nodeEnv: 'test', publicBaseUrl: new URL('https://meet.example.test'),
  livekitUrl: new URL('wss://rtc.example.test'), livekitInternalUrl: new URL('ws://livekit.internal'),
  livekitApiKey: 'key', livekitApiSecret: 'secret', adminPasswordHash: 'hash:admin-secret',
  cookieSecret: 'a'.repeat(32), databasePath: ':memory:', meetingTtlMs: 86_400_000,
  emptyGraceMs: 600_000, reconnectGraceMs: 30_000, reservationTtlMs: 60_000, maxParticipants: 5,
  p2pStunUrls: ['stun:stun.example.test:3478']
};

interface Inbox {
  messages: unknown[];
  waitFor(predicate: (message: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  closed(): Promise<{ code: number }>;
}

function collect(ws: WebSocket): Inbox {
  const messages: unknown[] = (ws as unknown as { __p2pMessages: unknown[] }).__p2pMessages ?? [];
  if (messages.length === 0 && !(ws as unknown as { __p2pMessages: unknown[] }).__p2pMessages) {
    (ws as unknown as { __p2pMessages: unknown[] }).__p2pMessages = messages;
    ws.on('message', (data) => {
      try {
        messages.push(JSON.parse(String(data)));
      } catch {
        // ignore frames that are not JSON
      }
    });
  }
  return {
    messages,
    waitFor(predicate, timeoutMs = 2_000) {
      return new Promise((resolve, reject) => {
        const existing = messages.find(predicate);
        if (existing) { resolve(existing); return; }
        const timer = setTimeout(() => {
          ws.off('message', onMessage);
          reject(new Error('timed out waiting for message'));
        }, timeoutMs);
        const onMessage = () => {
          const found = messages.find(predicate);
          if (found) {
            clearTimeout(timer);
            ws.off('message', onMessage);
            resolve(found);
          }
        };
        ws.on('message', onMessage);
      });
    },
    closed(timeoutMs = 2_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for close')), timeoutMs);
        ws.once('close', (code: number) => {
          clearTimeout(timer);
          resolve({ code });
        });
      });
    }
  };
}

class RouteMediaFake implements MediaService {

  async listParticipantIdentities(): Promise<Set<string>> { return new Set(); }
  async issueToken(input: IssueTokenInput): Promise<string> { return `livekit-token:${input.identity}`; }
  async updateParticipantSources(): Promise<void> {}
  async removeParticipant(): Promise<void> {}
  async deleteRoom(): Promise<void> {}
  async ping(): Promise<void> {}
}

class StubWebhookHandler implements WebhookHandler {
  async handle(): Promise<void> {}
}

class LiteralPasswordHasher implements PasswordHasher {
  async hash(value: string): Promise<string> { return `hash:${value}`; }
  async verify(hash: string, value: string): Promise<boolean> { return hash === `hash:${value}`; }
}

class RouteIds implements IdGenerator {
  private participant = 0;
  private tokenCount = 0;
  private uuidCount = 0;
  uuid(): string { return this.uuidCount++ === 0 ? 'meeting-id' : `host-${this.uuidCount}`; }
  slug(): string { return 'bqG-uP7Yz5mR9vK2xN4dQw'; }
  token(): string { return this.tokenCount++ === 0 ? 'raw-host-session' : `raw-participant-session-${this.tokenCount}`; }
  participantIdentity(): string { return `participant-${++this.participant}`; }
}

function cookiePair(setCookie: string | string[] | undefined): string {
  const value = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (!value) throw new Error('Expected Set-Cookie header');
  return value.split(';', 1)[0];
}
