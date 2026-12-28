import { mkdtempSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';

import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppConfig } from '../src/config.js';
import { createDatabase } from '../src/db/database.js';
import { migrate } from '../src/db/migrate.js';
import { DomainError } from '../src/domain/errors.js';
import { buildApp } from '../src/app.js';
import { apiErrorDetails } from '../src/http/error-handler.js';
import type { MediaService, PublishSource } from '../src/livekit/media-service.js';
import type { WebhookHandleResult, WebhookHandler } from '../src/livekit/webhook-handler.js';
import { P2pRoomRegistry } from '../src/p2p/room-registry.js';
import { SqliteMeetingRepository } from '../src/repositories/sqlite-meeting-repository.js';
import type { IdGenerator, PasswordHasher } from '../src/services/meeting-service.js';
import { MeetingService } from '../src/services/meeting-service.js';
import { HostApplicationService } from '../src/services/host-application-service.js';
import { KeyedMutex } from '../src/services/keyed-mutex.js';
import { ParticipantApplicationService } from '../src/services/participant-application-service.js';
import { startManagedServer } from '../src/server.js';
import { FakeClock } from './fakes/fake-clock.js';
import { jpeg } from './fakes/chat-jpeg.js';
import { CloudflareSfuService } from '../src/services/cloudflare-sfu.js';
import type { CloudflareSfuApi, SfuTrack } from '../src/services/cloudflare-sfu-client.js';
import { meetingSessionCookieName, hostCookie, participantCookie } from '../src/security/session-token.js';

describe('meeting HTTP API', () => {
  let fixture: ApiFixture;

  beforeEach(async () => { fixture = await createFixture(); });
  afterEach(async () => { await fixture.close(); });

  it('creates a meeting with an unpredictable link and a cookie-only host token', async () => {
    const response = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/meetings',
      headers: { origin: config.publicBaseUrl.origin },
      payload: { adminPassword: 'admin-secret', name: 'Daily', meetingPassword: 'join-secret' }
    });

    expect(response.statusCode, response.body).toBe(201);
    expect(response.json()).toEqual({
      slug: 'bqG-uP7Yz5mR9vK2xN4dQw',
      joinUrl: 'https://meet.example.test/meetings/bqG-uP7Yz5mR9vK2xN4dQw'
    });
    expect(response.headers['set-cookie']).toMatch(/^__Host-wm_host_[a-f0-9]{32}=/);
    expect(response.headers['set-cookie']).toContain('HttpOnly');
    expect(response.body).not.toContain('admin-secret');
    expect(response.body).not.toContain('join-secret');
    expect(response.body).not.toContain('raw-host-session');
  });

  it('exposes summary then joins with the exact response fields and cookie-only participant session', async () => {
    const created = await fixture.createMeeting();
    const summary = await fixture.app.inject(`/api/v1/meetings/${created.slug}`);
    const joined = await fixture.app.inject({
      method: 'POST', url: `/api/v1/meetings/${created.slug}/join`,
      headers: { origin: config.publicBaseUrl.origin },
      payload: { nickname: 'Ada', meetingPassword: 'join-secret' }
    });

    expect(summary.statusCode, summary.body).toBe(200);
    expect(summary.json()).toEqual({
      name: 'Daily', status: 'created', requiresPassword: true, isFull: false
    });
    expect(joined.statusCode).toBe(200);
    expect(Object.keys(joined.json()).sort()).toEqual([
      'livekitUrl', 'meetingExpiresAt', 'participantIdentity',
      'participantName', 'permissions', 'token'
    ]);
    expect(joined.json()).toMatchObject({
      participantName: 'Ada',
      livekitUrl: 'wss://rtc.example.test/',
      permissions: { publishSources: ['microphone'] }
    });
    expect(joined.headers['set-cookie']).toMatch(/^__Host-wm_participant_[a-f0-9]{32}=/);
    expect(joined.body).not.toContain('raw-participant-session');
    expect(joined.body).not.toContain('join-secret');
  });

  it('publishes only the current meeting join information', async () => {
    expect((await fixture.app.inject('/api/v1/meetings/current')).json()).toEqual({ meeting: null });
    const created = await fixture.createMeeting();
    const response = await fixture.app.inject('/api/v1/meetings/current');

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      meeting: {
        slug: created.slug,
        name: 'Daily',
        status: 'created',
        joinUrl: `https://meet.example.test/meetings/${created.slug}`,
        requiresPassword: true,
        isFull: false
      }
    });
    expect(response.body).not.toContain('join-secret');
    expect(response.body).not.toContain('meeting-id');
  });

  it('lists all three open rooms while preserving the singular legacy endpoint and rejecting the fourth', async () => {
    const rooms = await Promise.all(Array.from({ length: 3 }, () => fixture.createMeeting()));
    const response = await fixture.app.inject('/api/v1/meetings/open');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json().maxOpenMeetings).toBe(3);
    expect(response.json().meetings.map((room: { slug: string }) => room.slug)).toEqual(rooms.map(room => room.slug));
    expect(response.body).not.toMatch(/raw-host|tokenHash|passwordHash|participant/);
    const current = (await fixture.app.inject('/api/v1/meetings/current')).json();
    expect(Object.keys(current)).toEqual(['meeting']);
    expect(current.meeting).toEqual(response.json().meetings[0]);
    const rejected = await fixture.app.inject({ method: 'POST', url: '/api/v1/meetings', headers: { origin: config.publicBaseUrl.origin },
      payload: { adminPassword: 'admin-secret', name: 'Fourth' } });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toMatchObject({ error: { code: 'MEETING_LIMIT_REACHED' } });
    expect(rejected.headers['set-cookie']).toBeUndefined();
  });

  it('keeps one unavailable room in the list without masking two healthy rooms or freeing its slot', async () => {
    const rooms = await Promise.all(Array.from({ length: 3 }, () => fixture.createMeeting()));
    const middle = fixture.db.prepare('SELECT id FROM meetings WHERE slug = ?').get(rooms[1]!.slug) as { id: string };
    fixture.media.unavailableMeetings.add(middle.id);
    const response = await fixture.app.inject('/api/v1/meetings/open');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().meetings).toHaveLength(3);
    expect(response.json().meetings.map((room: { unavailable?: boolean }) => Boolean(room.unavailable))).toEqual([false, true, false]);
    expect(response.json().meetings[1].slug).toBe(rooms[1]!.slug);
  });

  it('keeps host and participant authentication for three rooms in a single browser cookie jar', async () => {
    const rooms = await Promise.all(Array.from({ length: 3 }, () => fixture.createMeeting()));
    const members = await Promise.all(rooms.map((room, index) => fixture.join(room.slug, 'Member ' + index)));
    const allCookies = [...rooms.map(room => cookiePair(room.setCookie)), ...members.map(member => cookiePair(member.headers['set-cookie']))];
    expect(new Set(allCookies.map(pair => pair.split('=', 1)[0])).size).toBe(6);
    const jar = allCookies.join('; ');
    for (let index = 0; index < rooms.length; index++) {
      const value = rooms[index]!.slug;
      expect((await fixture.app.inject({ url: `/api/v1/meetings/${value}/host-session`, headers: { cookie: jar } })).statusCode).toBe(204);
      const result = await fixture.modify('POST', `${value}/token`, jar);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().participantIdentity).toBe(members[index]!.json().participantIdentity);
      expect((await fixture.app.inject({ url: `/api/v1/meetings/${value}/ice-servers`, headers: { cookie: jar } })).statusCode).toBe(200);
    }
    const source = cookiePair(members[0]!.headers['set-cookie']);
    const stolen = `${meetingSessionCookieName(participantCookie, rooms[1]!.slug)}=${source.slice(source.indexOf('=') + 1)}`;
    expect((await fixture.modify('POST', `${rooms[1]!.slug}/token`, stolen)).statusCode).toBe(401);
    const host = cookiePair(rooms[0]!.setCookie);
    const stolenHost = `${meetingSessionCookieName(hostCookie, rooms[1]!.slug)}=${host.slice(host.indexOf('=') + 1)}`;
    expect((await fixture.modify('POST', `${rooms[1]!.slug}/end`, stolenHost)).statusCode).toBe(401);
    const left = await fixture.modify('POST', `${rooms[0]!.slug}/leave`, jar);
    expect(left.statusCode, left.body).toBe(204);
    expect(left.headers['set-cookie']).toBeUndefined(); // a delayed leave cannot delete a fresh same-room rejoin
    expect((await fixture.modify('POST', `${rooms[0]!.slug}/token`, jar)).statusCode).toBe(401);
    for (const room of rooms.slice(1)) expect((await fixture.modify('POST', `${room.slug}/token`, jar)).statusCode).toBe(200);
  });

  it('accepts legacy cookies only for their own room and fails closed on a corrupt scoped cookie', async () => {
    const first = await fixture.createMeeting(); const second = await fixture.createMeeting();
    const joined = await fixture.join(first.slug, 'Old client');
    const participant = cookiePair(joined.headers['set-cookie']);
    const legacy = `${participantCookie}=${participant.slice(participant.indexOf('=') + 1)}`;
    expect((await fixture.modify('POST', `${first.slug}/token`, legacy)).statusCode).toBe(200);
    expect((await fixture.modify('POST', `${second.slug}/token`, legacy)).statusCode).toBe(401);
    const badNew = legacy + `; ${meetingSessionCookieName(participantCookie, first.slug)}=invalid`;
    expect((await fixture.modify('POST', `${first.slug}/token`, badNew)).statusCode).toBe(401);
    const host = cookiePair(first.setCookie);
    const legacyHost = `${hostCookie}=${host.slice(host.indexOf('=') + 1)}`;
    expect((await fixture.app.inject({ url: `/api/v1/meetings/${first.slug}/host-session`, headers: { cookie: legacyHost } })).statusCode).toBe(204);
    expect((await fixture.app.inject({ url: `/api/v1/meetings/${second.slug}/host-session`, headers: { cookie: legacyHost } })).statusCode).toBe(401);
  });

  it('ends one room without crossing cookie, LiveKit, P2P or Cloudflare publication boundaries', async () => {
    await fixture.close();
    const upstream = new IsolatedSfuFake(); fixture = await createFixture({ sfuApi: upstream });
    const rooms = await Promise.all(Array.from({ length: 3 }, () => fixture.createMeeting()));
    const members = await Promise.all(rooms.map((room, index) => fixture.join(room.slug, 'Sharer ' + index)));
    const jar = [...rooms.map(room => cookiePair(room.setCookie)), ...members.map(member => cookiePair(member.headers['set-cookie']))].join('; ');
    const roomIds = rooms.map(room => (fixture.db.prepare('SELECT id FROM meetings WHERE slug = ?').get(room.slug) as { id: string }).id);
    for (let index = 0; index < rooms.length; index++) {
      const identity = members[index]!.json().participantIdentity as string;
      fixture.media.identities.set(roomIds[index]!, new Set([identity]));
      expect((await fixture.modify('PUT', `${rooms[index]!.slug}/share-grant`, jar, { participantIdentity: identity })).statusCode).toBe(204);
    }
    const publications: Array<{ sessionId: string; shareId: string }> = [];
    for (const room of rooms) {
      const publication = await fixture.modify('POST', `${room.slug}/screen-sfu/publish`, jar, { sessionDescription: { type: 'offer', sdp: 'v=0\r\n' }, tracks: [{ kind: 'video', mid: '0' }] });
      expect(publication.statusCode, publication.body).toBe(200); publications.push(publication.json());
      expect((await fixture.modify('POST', `${room.slug}/screen-sfu/publish/ready`, jar, { sessionId: publication.json().sessionId })).statusCode).toBe(204);
    }
    expect((await fixture.modify('DELETE', `${rooms[1]!.slug}/screen-sfu/sessions/${publications[0]!.sessionId}`, jar)).statusCode).toBe(403);
    expect((await fixture.modify('POST', `${rooms[1]!.slug}/screen-sfu/subscribe`, jar, { shareId: publications[0]!.shareId })).statusCode).toBe(403);
    await fixture.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (fixture.app.server.address() as AddressInfo).port;
    const sockets: WebSocket[] = [];
    try {
      for (const room of rooms) {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/meetings/${room.slug}/p2p`, { headers: { origin: config.publicBaseUrl.origin, cookie: jar } });
        sockets.push(socket);
        const welcome = await new Promise<{ type: string; peers: unknown[] }>((resolve, reject) => { socket.once('error', reject); socket.once('message', data => resolve(JSON.parse(String(data)))); });
        expect(welcome.type).toBe('welcome'); expect(welcome.peers).toEqual([]);
      }
      const closed = new Promise<void>(resolve => sockets[0]!.once('close', () => resolve()));
      const ended = await fixture.modify('POST', `${rooms[0]!.slug}/end`, jar);
      expect(ended.statusCode, ended.body).toBe(204); await closed;
      expect((ended.headers['set-cookie'] as string[]).map(value => value.split('=', 1)[0])).toEqual([
        meetingSessionCookieName(hostCookie, rooms[0]!.slug), meetingSessionCookieName(participantCookie, rooms[0]!.slug)
      ]);
      expect(fixture.media.deletedRooms).toEqual([roomIds[0]]);
      expect(upstream.closed).toEqual([publications[0]!.sessionId]);
      expect(sockets.slice(1).every(socket => socket.readyState === WebSocket.OPEN)).toBe(true);
      expect(fixture.p2p.listPeers(rooms[0]!.slug)).toEqual([]);
      for (let index = 1; index < 3; index++) {
        expect(fixture.p2p.listPeers(rooms[index]!.slug)).toHaveLength(1);
        const status = await fixture.app.inject({ url: `/api/v1/meetings/${rooms[index]!.slug}/screen-sfu`, headers: { cookie: jar } });
        expect(status.json().publication.shareId).toBe(publications[index]!.shareId);
        expect((await fixture.modify('POST', `${rooms[index]!.slug}/token`, jar)).statusCode).toBe(200);
      }
    } finally { sockets.forEach(socket => socket.close()); }
  }, 15_000);

  it('shares chat and private images only with live members of the sending room', async () => {
    const room = await fixture.createMeeting(), other = await fixture.createMeeting();
    const join = async (slug: string, name: string) => cookiePair((await fixture.join(slug, name)).headers['set-cookie']);
    const ada = await join(room.slug, 'Ada'), ben = await join(room.slug, 'Ben'), outsider = await join(other.slug, 'Jo');
    const path = room.slug + '/chat';
    const read = (suffix: string, cookie: string) => fixture.app.inject({
      url: '/api/v1/meetings/' + suffix, headers: { cookie }
    });
    const notice = vi.spyOn(fixture.p2p, 'broadcast');
    const body = { participantIdentity: 'participant-1', text: ' See https://example.com ', jpeg };
    const sent = await fixture.modify('POST', path, ada, body);
    expect(sent.statusCode, sent.body).toBe(201);
    expect(sent.json()).toMatchObject({ sender: 'participant-1', name: 'Ada', text: body.text.trim(), image: { width: 2, height: 1 } });
    expect(notice).toHaveBeenCalledExactlyOnceWith(room.slug, { type: 'chat-changed' }, 'participant-1');
    const history = await read(path, ben);
    expect(history.json().messages).toEqual([sent.json()]);
    expect(history.body).not.toContain(jpeg);
    const image = path + '/images/' + sent.json().id;
    const photo = await read(image, ben);
    expect(photo.headers['cache-control']).toContain('no-store');
    expect(photo.rawPayload.toString('base64')).toBe(jpeg);
    expect((await read(image, outsider)).statusCode).toBe(401);
    expect((await read(other.slug + '/chat/images/' + sent.json().id, outsider)).statusCode).toBe(404);
    expect((await fixture.modify('POST', path, ben, body)).statusCode).toBe(401);
    expect((await fixture.modify('POST', path, ada, { ...body, name: 'Ben' })).statusCode).toBe(400);
    expect((await fixture.modify('POST', path, ada, { participantIdentity: 'participant-1', text: '  ' })).statusCode).toBe(400);
    expect((await fixture.modify('POST', path, ada, { ...body, text: 'a'.repeat(2001) })).statusCode).toBe(400);
    await fixture.modify('POST', room.slug + '/leave', ben);
    expect((await read(path, ben)).statusCode).toBe(401);
    expect((await read(image, ben)).statusCode).toBe(401);
    expect((await read(path, ada)).json().messages).toHaveLength(1);
  });

  it('refreshes, lists and leaves only through the scoped participant cookie', async () => {
    const created = await fixture.createMeeting();
    const joined = await fixture.join(created.slug, 'Ada');
    fixture.media.identities.set('meeting-id', new Set(['participant-1']));
    const cookie = cookiePair(joined.headers['set-cookie']);

    const refreshed = await fixture.app.inject({
      method: 'POST', url: `/api/v1/meetings/${created.slug}/token`,
      headers: { origin: config.publicBaseUrl.origin, cookie }
    });
    const listed = await fixture.app.inject({
      url: `/api/v1/meetings/${created.slug}/participants`, headers: { cookie }
    });
    const unauthorized = await fixture.app.inject({
      method: 'POST', url: `/api/v1/meetings/${created.slug}/leave`,
      headers: { origin: config.publicBaseUrl.origin }
    });
    const left = await fixture.app.inject({
      method: 'POST', url: `/api/v1/meetings/${created.slug}/leave`,
      headers: { origin: config.publicBaseUrl.origin, cookie }
    });

    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json()).toMatchObject({
      participantIdentity: 'participant-1',
      permissions: { canPublishMicrophone: true, canShareScreen: false }
    });
    expect(listed.json()).toEqual({
      participants: [{ identity: 'participant-1', name: 'Ada', isSharing: false }]
    });
    expect(unauthorized.statusCode).toBe(401);
    expect(left.statusCode).toBe(204);
  });

  it('maps a bodyless JSON POST to 400 UNSUPPORTED_CLIENT instead of a 500', async () => {
    const created = await fixture.createMeeting();
    const joined = await fixture.join(created.slug, 'Ada');
    const cookie = cookiePair(joined.headers['set-cookie']);

    // The web client historically sent `Content-Type: application/json` even
    // without a body; fastify rejects that with FST_ERR_CTP_EMPTY_JSON_BODY,
    // which must be a 400 client error, not a 500.
    const leave = await fixture.app.inject({
      method: 'POST', url: `/api/v1/meetings/${created.slug}/leave`,
      headers: { origin: config.publicBaseUrl.origin, cookie, 'content-type': 'application/json' }
    });
    expect(leave.statusCode, leave.body).toBe(400);
    expect(leave.json()).toMatchObject({ error: { code: 'UNSUPPORTED_CLIENT' } });

    // The same endpoint class still works with a well-formed JSON body.
    const token = await fixture.app.inject({
      method: 'POST', url: `/api/v1/meetings/${created.slug}/token`,
      headers: { origin: config.publicBaseUrl.origin, cookie, 'content-type': 'application/json' },
      payload: '{}'
    });
    expect(token.statusCode, token.body).toBe(200);
  });

  it('retries a failed leave over HTTP with the same revoked participant cookie before releasing the share lock', async () => {
    const created = await fixture.createMeeting();
    const joined = await fixture.join(created.slug, 'Ada');
    const participantCookie = cookiePair(joined.headers['set-cookie']);
    const participantIdentity = joined.json().participantIdentity as string;
    await fixture.modify('PUT', `${created.slug}/share-grant`, cookiePair(created.setCookie), {
      participantIdentity
    });
    fixture.media.removeFailuresRemaining = 1;

    const failed = await fixture.modify('POST', `${created.slug}/leave`, participantCookie);

    expect(failed.statusCode).toBe(500);
    expect(fixture.db.prepare('SELECT revoked_at FROM participant_sessions WHERE identity = ?')
      .get(participantIdentity)).toEqual({ revoked_at: 1_000 });
    expect(fixture.db.prepare('SELECT share_identity FROM meetings WHERE id = ?')
      .get('meeting-id')).toEqual({ share_identity: participantIdentity });

    const retried = await fixture.modify('POST', `${created.slug}/leave`, participantCookie);

    expect(retried.statusCode, retried.body).toBe(204);
    expect(fixture.media.removeAttempts).toEqual([participantIdentity, participantIdentity]);
    expect(fixture.db.prepare('SELECT share_identity FROM meetings WHERE id = ?')
      .get('meeting-id')).toEqual({ share_identity: null });
  });

  async function hostRoom() {
    const created = await fixture.createMeeting();
    const { slug } = created;
    const creatorCookie = cookiePair(created.setCookie);
    const join = async (nickname: string) => {
      const response = await fixture.join(slug, nickname);
      return { id: response.json().participantIdentity as string, cookie: cookiePair(response.headers['set-cookie']) };
    };
    const [ada, ben, cal] = await Promise.all([join('Ada'), join('Ben'), join('Cal')]);
    const owner = creatorCookie + '; ' + ada.cookie;
    fixture.media.identities.set('meeting-id', new Set([ada.id, ben.id, cal.id]));
    const state = (cookie: string) => fixture.modify('POST', slug + '/host-state', cookie);
    const transfer = (cookie: string, participantIdentity: string) =>
      fixture.modify('POST', slug + '/transfer-host', cookie, { participantIdentity });
    const isHost = async (cookie: string) => (await fixture.app.inject({
      url: '/api/v1/meetings/' + slug + '/host-session', headers: { cookie }
    })).statusCode;
    return { slug, creatorCookie, owner, ada, ben, cal, state, transfer, isHost };
  }

  it.each(['missed webhook', 'failed leave'])('grants the next online member after a %s without waiting for an exit retry', async (exit) => {
    const { slug, owner, ben, cal } = await hostRoom();
    const grant = (participantIdentity: string) => fixture.modify('PUT', slug + '/share-grant', owner, { participantIdentity });
    expect((await grant(ben.id)).statusCode).toBe(204);
    if (exit === 'failed leave') {
      fixture.media.removeFailuresRemaining = 1;
      expect((await fixture.modify('POST', slug + '/leave', ben.cookie)).statusCode).toBe(500);
      // The revoked session alone is insufficient while the publisher is still connected.
      expect((await grant(cal.id)).statusCode).toBe(409);
    }
    fixture.media.identities.get('meeting-id')!.delete(ben.id);
    const next = await grant(cal.id);
    expect(next.statusCode, next.body).toBe(204);
    expect((await fixture.modify('POST', slug + '/token', cal.cookie)).json().permissions.canShareScreen).toBe(true);
    expect(fixture.media.sourceUpdates.at(-1)).toEqual({
      identity: cal.id, sources: ['microphone', 'screen_share', 'screen_share_audio']
    });
    if (exit === 'missed webhook') {
      expect((await fixture.modify('POST', slug + '/token', ben.cookie)).json().permissions.canShareScreen).toBe(false);
    }
    expect((await fixture.modify('POST', slug + '/leave', ben.cookie)).statusCode).toBe(204);
    expect((await fixture.modify('POST', slug + '/token', cal.cookie)).json().permissions.canShareScreen).toBe(true);
  });

  it.each(['leave', 'kick', 'stop', 'revoke'])('a queued %s for the previous sharer cannot cancel a new grant', async action => {
    const { slug, owner, ben, cal } = await hostRoom();
    const grant = (participantIdentity: string) => fixture.modify('PUT', slug + '/share-grant', owner, { participantIdentity });
    expect((await grant(ben.id)).statusCode).toBe(204);
    const roster = deferred<Set<string>>(), checking = deferred<void>();
    vi.spyOn(fixture.media, 'listParticipantIdentities').mockImplementationOnce(() => {
      checking.resolve();
      return roster.promise;
    });
    const releases = vi.spyOn(fixture.p2p, 'broadcastShareGone');
    const serialized = vi.spyOn(fixture.mutex, 'runExclusive');
    const pending = Promise.resolve(grant(cal.id));
    await Promise.race([checking.promise, pending.then(() => { throw new Error('Expected roster check'); })]);
    const cleanup = Promise.resolve(
      action === 'leave' ? fixture.modify('POST', slug + '/leave', ben.cookie)
      : action === 'kick' ? fixture.modify('POST', slug + '/kick', owner, { participantIdentity: ben.id })
      : action === 'stop' ? fixture.modify('DELETE', slug + '/share', ben.cookie)
      : fixture.modify('DELETE', slug + '/share-grant', owner)
    );
    try { await vi.waitFor(() => expect(serialized).toHaveBeenCalledTimes(2)); }
    finally { roster.resolve(new Set([cal.id])); }
    expect((await pending).statusCode).toBe(204);
    expect((await cleanup).statusCode).toBe(204);
    expect((await fixture.modify('POST', slug + '/token', cal.cookie)).json().permissions.canShareScreen).toBe(true);
    expect(releases).toHaveBeenCalledOnce();
  });

  it('protects the current grant when the media roster is unavailable or the holder is still online', async () => {
    const { slug, owner, ben, cal } = await hostRoom();
    const grant = (participantIdentity: string) => fixture.modify('PUT', slug + '/share-grant', owner, { participantIdentity });
    expect((await grant(ben.id)).statusCode).toBe(204);
    fixture.media.unavailableMeetings.add('meeting-id');
    expect((await grant(cal.id)).statusCode).toBe(503);
    fixture.media.unavailableMeetings.clear();
    expect((await grant(cal.id)).json().error.code).toBe('SHARE_ALREADY_ACTIVE');
    expect((await fixture.modify('POST', slug + '/token', ben.cookie)).json().permissions.canShareScreen).toBe(true);
    expect((await fixture.modify('POST', slug + '/token', cal.cookie)).json().permissions.canShareScreen).toBe(false);
  });

  it('does not acknowledge a grant released by a departure during the media update', async () => {
    const { slug, owner, ben, cal } = await hostRoom();
    vi.spyOn(fixture.media, 'updateParticipantSources').mockImplementationOnce(async () => {
      fixture.db.prepare('UPDATE meetings SET share_identity = NULL, version = version + 1 WHERE share_identity = ?').run(ben.id);
    });
    const grant = (participantIdentity: string) => fixture.modify('PUT', slug + '/share-grant', owner, { participantIdentity });
    const departed = await grant(ben.id);
    expect(departed.statusCode).toBe(403);
    expect(departed.json().error.code).toBe('SHARE_NOT_AUTHORIZED');
    expect((await grant(cal.id)).statusCode).toBe(204);
  });

  it('restores the same member’s media permissions without replacing their grant after reconnect', async () => {
    const { slug, owner, ben } = await hostRoom();
    const grant = () => fixture.modify('PUT', slug + '/share-grant', owner, { participantIdentity: ben.id });
    expect((await grant()).statusCode).toBe(204);
    const generation = () => fixture.db.prepare('SELECT share_grant_generation FROM meetings').get();
    const original = generation();
    fixture.media.sourceUpdates.length = 0;
    expect((await grant()).statusCode).toBe(204);
    expect(fixture.media.sourceUpdates).toEqual([{
      identity: ben.id, sources: ['microphone', 'screen_share', 'screen_share_audio']
    }]);
    expect(generation()).toEqual(original);
    vi.spyOn(fixture.media, 'updateParticipantSources').mockRejectedValueOnce(new Error('offline'));
    expect((await grant()).statusCode).toBe(503);
    expect((await fixture.modify('POST', slug + '/token', ben.cookie)).json().permissions.canShareScreen).toBe(true);
  });

  it('moves the only host grant, not the share, and the recipient can transfer it back', async () => {
    const { slug, creatorCookie, owner, ada, ben, cal, state, transfer, isHost } = await hostRoom();
    expect((await state(owner)).json()).toEqual({ participantIdentity: ada.id, hostIdentity: ada.id });
    const broadcasts = vi.spyOn(fixture.p2p, 'broadcast');
    expect((await fixture.modify('PUT', slug + '/share-grant', owner, { participantIdentity: cal.id })).statusCode).toBe(204);
    const moved = await transfer(owner, ben.id);
    expect(moved.statusCode, moved.body).toBe(204);
    expect(moved.headers['set-cookie']).toBeUndefined();
    expect(broadcasts).toHaveBeenCalledWith(slug, { type: 'host-changed' });
    expect(await isHost(creatorCookie)).toBe(401);
    expect(await isHost(owner)).toBe(401);
    expect(await isHost(ben.cookie)).toBe(204);
    expect(await isHost(cal.cookie)).toBe(401);
    expect((await state(owner)).json().hostIdentity).toBe(ben.id);
    const recipient = await state(ben.cookie);
    expect(recipient.json()).toEqual({ participantIdentity: ben.id, hostIdentity: ben.id });
    expect(recipient.headers['set-cookie']).toMatch(/^__Host-wm_host_.*HttpOnly/);
    const newHostCookie = cookiePair(recipient.headers['set-cookie']);
    expect((await state(cal.cookie)).headers['set-cookie']).toBeUndefined();
    expect((await fixture.modify('POST', slug + '/kick', owner, { participantIdentity: ben.id })).statusCode).toBe(401);
    expect((await fixture.modify('DELETE', slug + '/share-grant', owner)).statusCode).toBe(401);
    expect((await fixture.modify('POST', slug + '/end', owner)).statusCode).toBe(401);
    expect(fixture.db.prepare('SELECT share_identity FROM meetings').get()).toEqual({ share_identity: cal.id });
    expect((await fixture.modify('DELETE', slug + '/share-grant', ben.cookie)).statusCode).toBe(204);
    expect((await transfer(newHostCookie + '; ' + ben.cookie, ada.id)).statusCode).toBe(204);
    expect(await isHost(newHostCookie)).toBe(401);
    expect(await isHost(ben.cookie)).toBe(401);
    expect(await isHost(creatorCookie)).toBe(401);
    expect(await isHost(ada.cookie)).toBe(204);
    expect((await fixture.modify('POST', slug + '/end', ada.cookie)).statusCode).toBe(204);
  });

  it('notifies all three live sockets without carrying any credentials or restarting signaling', async () => {
    const { slug, owner, ben, cal, transfer, state } = await hostRoom();
    await state(owner);
    await fixture.app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = fixture.app.server.address() as AddressInfo;
    const sockets: WebSocket[] = [];
    try {
      for (const cookie of [owner, ben.cookie, cal.cookie]) {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/meetings/${slug}/p2p`,
          { headers: { origin: config.publicBaseUrl.origin, cookie } });
        sockets.push(socket);
        await new Promise<void>((resolve, reject) => {
          socket.once('error', reject);
          socket.once('message', data => {
            if (JSON.parse(String(data)).type === 'welcome') resolve();
            else reject(new Error('Missing signaling welcome'));
          });
        });
      }
      const updates = sockets.map(socket => new Promise<unknown>(resolve => {
        socket.on('message', data => {
          const message = JSON.parse(String(data));
          if (message.type === 'host-changed') resolve(message);
        });
      }));
      expect((await transfer(owner, ben.id)).statusCode).toBe(204);
      expect(await Promise.all(updates)).toEqual(Array(3).fill({ type: 'host-changed' }));
      for (const socket of sockets) expect(socket.readyState).toBe(WebSocket.OPEN);
    } finally { sockets.forEach(socket => socket.close()); }
  });

  it('retains only the chosen host on leave and rejoin, even if names match and the creator keeps the old cookie', async () => {
    const { slug, owner, ada, ben, creatorCookie, state, transfer, isHost } = await hostRoom();
    expect((await transfer(owner, ben.id)).statusCode).toBe(204);
    const hostCookie = cookiePair((await state(ben.cookie)).headers['set-cookie']);
    const rejoin = async (member: string, credential: string) => {
      expect((await fixture.modify('POST', slug + '/leave', member)).statusCode).toBe(204);
      const joined = await fixture.modify('POST', slug + '/join', credential, {
        nickname: 'Ben', meetingPassword: 'join-secret'
      });
      expect(joined.statusCode).toBe(200);
      return { id: joined.json().participantIdentity, cookie: cookiePair(joined.headers['set-cookie']) };
    };
    const former = await rejoin(ada.cookie, creatorCookie);
    const current = await rejoin(ben.cookie, hostCookie);
    expect(await isHost(creatorCookie + '; ' + former.cookie)).toBe(401);
    expect(await isHost(ben.cookie)).toBe(401);
    expect(await isHost(current.cookie)).toBe(204);
    expect((await state(former.cookie)).json().hostIdentity).toBe(current.id);
    expect((await state(current.cookie + '; ' + hostCookie)).headers['set-cookie']).toBeUndefined();
  });

  it('rolls back revocation and sends no role notification if writing the handoff fails', async () => {
    const { owner, ben, transfer, isHost } = await hostRoom();
    const broadcasts = vi.spyOn(fixture.p2p, 'broadcast');
    fixture.db.exec(`CREATE TRIGGER fail_handoff BEFORE INSERT ON audit_events
      WHEN NEW.event_type = 'host_transferred' BEGIN SELECT RAISE(ABORT, 'write failure'); END;`);
    expect((await transfer(owner, ben.id)).statusCode).toBe(500);
    expect(await isHost(owner)).toBe(204);
    expect(await isHost(ben.cookie)).toBe(401);
    expect(broadcasts).not.toHaveBeenCalled();
  });

  it('rejects self, non-host, other rooms, disconnected and revoked targets without losing the grant', async () => {
    const { slug, owner, ada, ben, cal, transfer, isHost } = await hostRoom();
    const outside = await fixture.join((await fixture.createMeeting()).slug, 'Outside');
    expect((await transfer(ben.cookie, cal.id)).statusCode).toBe(401);
    expect((await transfer(owner, ada.id)).statusCode).toBe(409);
    expect((await transfer(owner, outside.json().participantIdentity)).statusCode).toBe(409);
    fixture.media.identities.get('meeting-id')!.delete(ben.id);
    expect((await transfer(owner, ben.id)).statusCode).toBe(409);
    await fixture.modify('POST', slug + '/leave', cal.cookie);
    fixture.media.identities.get('meeting-id')!.add(cal.id);
    expect((await transfer(owner, cal.id)).statusCode).toBe(409);
    fixture.media.unavailableMeetings.add('meeting-id');
    fixture.media.identities.get('meeting-id')!.add(ben.id);
    expect((await transfer(owner, ben.id)).statusCode).toBe(503);
    expect(await isHost(owner)).toBe(204);
    expect(await isHost(ben.cookie)).toBe(401);
  });

  it('serializes competing transfers and rechecks queued former host commands including end', async () => {
    const { slug, owner, ben, cal, transfer, isHost } = await hostRoom();
    const gate = Promise.withResolvers<Set<string>>();
    const started = Promise.withResolvers<void>();
    vi.spyOn(fixture.media, 'listParticipantIdentities').mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    const pending = Promise.resolve(transfer(owner, ben.id));
    await Promise.race([started.promise, pending.then(r => { throw new Error('Transfer failed: ' + r.statusCode); })]);
    const queued = Promise.all([
      transfer(owner, cal.id),
      fixture.modify('POST', slug + '/kick', owner, { participantIdentity: ben.id }),
      fixture.modify('PUT', slug + '/share-grant', owner, { participantIdentity: cal.id }),
      fixture.modify('POST', slug + '/end', owner)
    ]);
    await new Promise<void>(resolve => setImmediate(resolve));
    gate.resolve(fixture.media.identities.get('meeting-id')!);
    expect((await pending).statusCode).toBe(204);
    expect((await queued).map(r => r.statusCode)).toEqual([401, 401, 401, 401]);
    expect(await isHost(ben.cookie)).toBe(204);
    expect(await isHost(cal.cookie)).toBe(401);
    expect(fixture.db.prepare('SELECT count(*) AS n FROM host_sessions WHERE revoked_at IS NULL').get()).toEqual({ n: 1 });
    expect(fixture.db.prepare("SELECT subject_id FROM audit_events WHERE event_type = 'host_transferred'").all()).toEqual([{ subject_id: ben.id }]);
  });

  it('authorizes host kick, share grant/revoke and end through the scoped host cookie', async () => {
    const created = await fixture.createMeeting();
    const joined = await fixture.join(created.slug, 'Ada');
    const hostCookie = cookiePair(created.setCookie);
    const participantIdentity = joined.json().participantIdentity as string;

    expect((await fixture.modify('PUT', `${created.slug}/share-grant`, hostCookie, { participantIdentity })).statusCode)
      .toBe(204);
    expect(fixture.media.sourceUpdates.at(-1)?.sources)
      .toEqual(['microphone', 'screen_share', 'screen_share_audio']);
    expect((await fixture.modify('DELETE', `${created.slug}/share-grant`, hostCookie)).statusCode).toBe(204);
    expect((await fixture.modify('POST', `${created.slug}/kick`, hostCookie, { participantIdentity })).statusCode)
      .toBe(204);
    expect((await fixture.modify('POST', `${created.slug}/end`, hostCookie)).statusCode).toBe(204);
    expect((await fixture.modify('POST', `${created.slug}/end`, undefined)).statusCode).toBe(401);
  });

  it('ends through the admin password endpoint while only clearing this room credentials', async () => {
    const created = await fixture.createMeeting();
    const response = await fixture.modify('POST', `${created.slug}/admin-end`, undefined, {
      adminPassword: 'admin-secret'
    });

    expect(response.statusCode, response.body).toBe(204);
    expect(response.headers['set-cookie']).toHaveLength(2);
    expect((response.headers['set-cookie'] as string[]).every(value => value.includes('Max-Age=0'))).toBe(true);
    expect((await fixture.app.inject('/api/v1/meetings/current')).json()).toEqual({ meeting: null });
  });

  it('shares the five-attempt administrator rate-limit bucket', async () => {
    const created = await fixture.createMeeting();
    for (let attempt = 0; attempt < 5; attempt++) {
      const failed = await fixture.modify('POST', `${created.slug}/admin-end`, undefined, {
        adminPassword: 'wrong'
      });
      expect(failed.statusCode).toBe(401);
    }
    const limited = await fixture.modify('POST', `${created.slug}/admin-end`, undefined, {
      adminPassword: 'wrong'
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
  });

  it('proves host authority with the scoped host cookie before exposing browser controls', async () => {
    const created = await fixture.createMeeting();
    const joined = await fixture.join(created.slug, 'Ada');

    const authorized = await fixture.app.inject({
      url: `/api/v1/meetings/${created.slug}/host-session`,
      headers: { cookie: cookiePair(created.setCookie) }
    });
    const participantOnly = await fixture.app.inject({
      url: `/api/v1/meetings/${created.slug}/host-session`,
      headers: { cookie: cookiePair(joined.headers['set-cookie']) }
    });

    expect(authorized.statusCode).toBe(204);
    expect(participantOnly.statusCode).toBe(401);
  });

  it('stops the publication without downgrading the persistent host grant', async () => {
    const created = await fixture.createMeeting();
    const ada = await fixture.join(created.slug, 'Ada');
    const lin = await fixture.join(created.slug, 'Lin');
    const hostCookie = cookiePair(created.setCookie);
    const adaCookie = cookiePair(ada.headers['set-cookie']);
    const linCookie = cookiePair(lin.headers['set-cookie']);
    const participantIdentity = ada.json().participantIdentity as string;
    await fixture.modify('PUT', `${created.slug}/share-grant`, hostCookie, { participantIdentity });

    expect((await fixture.modify('DELETE', `${created.slug}/share`, linCookie)).statusCode).toBe(204);
    expect((await fixture.modify('DELETE', `${created.slug}/share`, adaCookie)).statusCode).toBe(204);
    expect(fixture.media.sourceUpdates).toEqual([
      { identity: participantIdentity, sources: ['microphone', 'screen_share', 'screen_share_audio'] }
    ]);
  });

  it('validates TypeBox bodies, strict origins and category rate limits', async () => {
    const missingOrigin = await fixture.app.inject({
      method: 'POST', url: '/api/v1/meetings',
      payload: { adminPassword: 'admin-secret', name: 'Daily' }
    });
    const invalidBody = await fixture.app.inject({
      method: 'POST', url: '/api/v1/meetings', headers: { origin: config.publicBaseUrl.origin },
      payload: { adminPassword: 'admin-secret', name: '', unexpected: true }
    });
    for (let attempt = 0; attempt < 5; attempt++) {
      await fixture.app.inject({
        method: 'POST', url: '/api/v1/meetings', headers: { origin: config.publicBaseUrl.origin },
        payload: { adminPassword: 'wrong', name: 'Daily' }
      });
    }
    const limited = await fixture.app.inject({
      method: 'POST', url: '/api/v1/meetings', headers: { origin: config.publicBaseUrl.origin },
      payload: { adminPassword: 'wrong', name: 'Daily' }
    });

    expect(missingOrigin.statusCode).toBe(403);
    expect(invalidBody.statusCode).toBe(400);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
  });

  it('passes raw webhook bytes and authorization without a public API alias', async () => {
    const body = '{"event":"room_finished","bytes":"✓"}';
    const response = await fixture.app.inject({
      method: 'POST', url: '/internal/livekit/webhook',
      headers: {
        authorization: 'Bearer signed',
        'content-type': 'application/webhook+json'
      },
      payload: body
    });

    expect(response.statusCode).toBe(204);
    expect(new TextDecoder().decode(fixture.webhooks.body)).toBe(body);
    expect(fixture.webhooks.authorization).toBe('Bearer signed');
    expect((await fixture.app.inject('/api/v1/internal/livekit/webhook')).statusCode).toBe(404);
  });

  it('broadcasts a post-commit share release outcome to the P2P room', async () => {
    fixture.webhooks.result = { shareGone: { slug: 'meeting-1', reason: 'share released' } };
    const broadcast = vi.spyOn(fixture.p2p, 'broadcastShareGone');
    const body = '{"event":"track_unpublished"}';

    const response = await fixture.app.inject({
      method: 'POST', url: '/internal/livekit/webhook',
      headers: {
        authorization: 'Bearer signed',
        'content-type': 'application/webhook+json'
      },
      payload: body
    });

    expect(response.statusCode).toBe(204);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith('meeting-1', 'share released');

    fixture.webhooks.result = {};
    await fixture.app.inject({
      method: 'POST', url: '/internal/livekit/webhook',
      headers: {
        authorization: 'Bearer signed',
        'content-type': 'application/webhook+json'
      },
      payload: body
    });
    expect(broadcast).toHaveBeenCalledOnce();
  });

  it('keeps liveness dependency-free and makes readiness depend on SQLite and LiveKit', async () => {
    const live = await fixture.app.inject('/health/live');
    const ready = await fixture.app.inject('/health/ready');
    fixture.media.pingError = new Error('unavailable');
    const unavailable = await fixture.app.inject('/health/ready');

    expect(live).toMatchObject({ statusCode: 200 });
    expect(live.json()).toEqual({ status: 'ok' });
    expect(ready).toMatchObject({ statusCode: 200 });
    expect(ready.json()).toEqual({ status: 'ready' });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toMatchObject({ error: { code: 'MEDIA_SERVICE_UNAVAILABLE' } });
  });
});

describe('API error mapping', () => {
  it.each([
    ['MEETING_NOT_FOUND', 404], ['MEETING_EXPIRED', 410], ['MEETING_FULL', 409],
    ['INVALID_MEETING_PASSWORD', 401], ['ADMIN_AUTH_FAILED', 401],
    ['SHARE_ALREADY_ACTIVE', 409], ['SHARE_NOT_AUTHORIZED', 403],
    ['UNSUPPORTED_CLIENT', 400], ['RATE_LIMITED', 429], ['MEDIA_SERVICE_UNAVAILABLE', 503]
  ] as const)('maps %s to %i with the common envelope', (code, statusCode) => {
    expect(apiErrorDetails(new DomainError(code), 'correlation-1')).toEqual({
      statusCode,
      body: { error: { code, message: expect.any(String), correlationId: 'correlation-1' } }
    });
  });

  it('logs unknown failures by correlation ID without exposing internals', async () => {
    const fixture = await createFixture({ meetingSummaryError: new Error(
      'SELECT secret FROM host_sessions at ws://livekit.internal stack trace'
    ) });
    const log = vi.spyOn(fixture.app.log, 'error');

    const response = await fixture.app.inject('/api/v1/meetings/abcdefghijklmnopqrstuv');

    expect(response.statusCode, response.body).toBe(500);
    expect(response.json()).toEqual({
      error: {
        code: 'MEDIA_SERVICE_UNAVAILABLE',
        message: expect.any(String),
        correlationId: expect.any(String)
      }
    });
    expect(response.body).not.toMatch(/SELECT|secret|livekit\.internal|stack/i);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ correlationId: response.json().error.correlationId }),
      'Unhandled API error'
    );
    await fixture.close();
  });
});

describe('server lifecycle', () => {
  it('runs immediate cleanup, prevents interval overlap and closes on SIGTERM', async () => {
    vi.useFakeTimers();
    const signals = new EventEmitter();
    const secondCleanup = deferred<void>();
    let cleanups = 0;
    const meetings = {
      runCleanup: vi.fn(async () => {
        cleanups++;
        if (cleanups === 2) await secondCleanup.promise;
        return [];
      })
    };
    const app = {
      listen: vi.fn(async () => 'http://127.0.0.1:3000'),
      close: vi.fn(async () => undefined),
      log: { error: vi.fn() }
    };
    const database = { close: vi.fn() };

    const managed = await startManagedServer({ app, database, meetings, signals, intervalMs: 30_000 });
    expect(meetings.runCleanup).toHaveBeenCalledTimes(1);
    expect(app.listen).toHaveBeenCalledWith({ host: '0.0.0.0', port: 3000 });

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(meetings.runCleanup).toHaveBeenCalledTimes(2);
    signals.emit('SIGTERM');
    await Promise.resolve();
    expect(app.close).not.toHaveBeenCalled();
    expect(database.close).not.toHaveBeenCalled();
    secondCleanup.resolve();
    await vi.waitFor(() => expect(app.close).toHaveBeenCalledOnce());
    expect(database.close).toHaveBeenCalledOnce();
    await managed.shutdown();
    vi.useRealTimers();
  });

  it('waits for asynchronous SFU cleanup before starting and completing cleanup work', async () => {
    const cleanup = deferred<void>();
    const began = deferred<void>();
    const app = { listen: vi.fn(async () => undefined), close: vi.fn(async () => undefined), log: { error: vi.fn() } };
    const start = startManagedServer({ app, database: { close() {} }, meetings: { runCleanup: async () => ['ended-meeting'] }, onMeetingsCleaned: async () => { began.resolve(); await cleanup.promise; } });
    await began.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(app.listen).not.toHaveBeenCalled();
    cleanup.resolve();
    const managed = await start;
    expect(app.listen).toHaveBeenCalledOnce();
    await managed.shutdown();
  });
  it('reports every slug returned by scheduled cleanup', async () => {
    vi.useFakeTimers();
    const onMeetingsCleaned = vi.fn();
    const meetings = {
      runCleanup: vi.fn()
        .mockResolvedValueOnce(['expired-at-startup'])
        .mockResolvedValueOnce(['expired-on-interval'])
    };
    const app = {
      listen: vi.fn(async () => 'http://127.0.0.1:3000'),
      close: vi.fn(async () => undefined),
      log: { error: vi.fn() }
    };
    const database = { close: vi.fn() };

    const managed = await startManagedServer({
      app, database, meetings, onMeetingsCleaned, intervalMs: 30_000
    });
    expect(onMeetingsCleaned).toHaveBeenCalledWith(['expired-at-startup']);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(onMeetingsCleaned).toHaveBeenLastCalledWith(['expired-on-interval']);

    await managed.shutdown();
    vi.useRealTimers();
  });
});

interface ApiFixture {
  mutex: KeyedMutex;
  app: Awaited<ReturnType<typeof buildApp>>;
  db: Database.Database;
  directory: string;
  media: ApiMediaFake;
  p2p: P2pRoomRegistry;
  webhooks: CapturingWebhookHandler;
  createMeeting(): Promise<{ slug: string; setCookie: string | string[] | undefined }>;
  join(slug: string, nickname: string): ReturnType<ApiFixture['app']['inject']>;
  modify(method: 'POST' | 'PUT' | 'DELETE', suffix: string, cookie?: string, payload?: object): ReturnType<ApiFixture['app']['inject']>;
  close(): Promise<void>;
}

async function createFixture(options: { meetingSummaryError?: Error; sfuApi?: CloudflareSfuApi } = {}): Promise<ApiFixture> {
  const directory = mkdtempSync(join(tmpdir(), 'meeting-api-'));
  const db = createDatabase(join(directory, 'meetings.sqlite'));
  migrate(db);
  const repository = new SqliteMeetingRepository(db);
  const clock = new FakeClock(1_000);
  const ids = new ApiIds();
  const media = new ApiMediaFake();
  const mutex = new KeyedMutex();
  const passwords = new LiteralPasswordHasher();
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
  if (options.meetingSummaryError) {
    meetings.getMeetingSummary = async () => { throw options.meetingSummaryError; };
  }
  const hosts = new HostApplicationService({
    repository, meetings, media, passwords, clock, ids, config, mutex
  });
  const participants = new ParticipantApplicationService({ repository, media, clock, ids, config });
  const webhooks = new CapturingWebhookHandler();
  const p2p = new P2pRoomRegistry();
  const screenSfu = new CloudflareSfuService({ participants, registry: p2p, api: options.sfuApi });
  const app = await buildApp({ config, meetings, hosts, participants, media, webhooks, p2p, screenSfu });

  const fixture: ApiFixture = {
    app, db, directory, media, p2p, webhooks, mutex,
    async createMeeting() {
      const response = await app.inject({
        method: 'POST', url: '/api/v1/meetings', headers: { origin: config.publicBaseUrl.origin },
        payload: { adminPassword: 'admin-secret', name: 'Daily', meetingPassword: 'join-secret' }
      });
      return { slug: response.json().slug as string, setCookie: response.headers['set-cookie'] };
    },
    join(slug, nickname) {
      return app.inject({
        method: 'POST', url: `/api/v1/meetings/${slug}/join`,
        headers: { origin: config.publicBaseUrl.origin },
        payload: { nickname, meetingPassword: 'join-secret' }
      });
    },
    modify(method, suffix, cookie, payload) {
      return app.inject({
        method, url: `/api/v1/meetings/${suffix}`,
        headers: { origin: config.publicBaseUrl.origin, ...(cookie ? { cookie } : {}) }, payload
      });
    },
    async close() {
      await app.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  };
  return fixture;
}

const config: AppConfig = {
  nodeEnv: 'test', publicBaseUrl: new URL('https://meet.example.test'),
  livekitUrl: new URL('wss://rtc.example.test'), livekitInternalUrl: new URL('ws://livekit.internal'),
  livekitApiKey: 'key', livekitApiSecret: 'secret', adminPasswordHash: 'hash:admin-secret',
  cookieSecret: 'a'.repeat(32), databasePath: ':memory:', meetingTtlMs: 86_400_000,
  emptyGraceMs: 600_000, reconnectGraceMs: 30_000, reservationTtlMs: 60_000, maxParticipants: 5,
  p2pStunUrls: ['stun:stun.example.test:3478'], p2pTurnUrls: ['turn:turn.example.test:3478?transport=udp'],
  p2pTurnSecret: 'b'.repeat(32), p2pTurnTtlSeconds: 600
};

class LiteralPasswordHasher implements PasswordHasher {
  async hash(value: string): Promise<string> { return `hash:${value}`; }
  async verify(hash: string, value: string): Promise<boolean> { return hash === `hash:${value}`; }
}

class ApiIds implements IdGenerator {
  private participant = 0;
  private slugCount = 0;
  private tokenCount = 0;
  private uuidCount = 0;
  uuid(): string { return this.uuidCount++ === 0 ? 'meeting-id' : `host-${this.uuidCount}`; }
  slug(): string { return 'bqG-uP7Yz5mR9vK2xN4dQw' + (this.slugCount++ === 0 ? '' : `-${this.slugCount}`); }
  token(): string { return this.tokenCount++ === 0 ? 'raw-host-session' : `raw-participant-session-${this.tokenCount}`; }
  participantIdentity(): string { return `participant-${++this.participant}`; }
}

class ApiMediaFake implements MediaService {
  readonly identities = new Map<string, Set<string>>();
  readonly unavailableMeetings = new Set<string>();
  readonly deletedRooms: string[] = [];
  readonly sourceUpdates: Array<{ identity: string; sources: PublishSource[] }> = [];
  readonly removeAttempts: string[] = [];
  removeFailuresRemaining = 0;
  pingError?: Error;
  async listParticipantIdentities(roomName: string): Promise<Set<string>> { if (this.unavailableMeetings.has(roomName)) throw new Error('media unavailable'); return new Set(this.identities.get(roomName) ?? []); }
  async issueToken(input: { identity: string }): Promise<string> { return `livekit-token:${input.identity}`; }
  async updateParticipantSources(_roomName: string, identity: string, sources: PublishSource[]): Promise<void> {
    this.sourceUpdates.push({ identity, sources: [...sources] });
  }
  async removeParticipant(roomName: string, identity: string): Promise<void> {
    this.removeAttempts.push(identity);
    if (this.removeFailuresRemaining > 0) {
      this.removeFailuresRemaining--;
      throw new Error('media unavailable');
    }
    this.identities.get(roomName)?.delete(identity);
  }
  async deleteRoom(roomName: string): Promise<void> { this.deletedRooms.push(roomName); this.identities.delete(roomName); }
  async ping(): Promise<void> { if (this.pingError) throw this.pingError; }
}

class IsolatedSfuFake implements CloudflareSfuApi {
  private next = 0;
  readonly closed: string[] = [];
  async createSession() { return `sfu-${++this.next}`; }
  async newTracks(_id: string, body: { tracks: SfuTrack[]; sessionDescription?: { type: 'offer'; sdp: string } }) {
    return { sessionDescription: { type: body.sessionDescription ? 'answer' as const : 'offer' as const, sdp: 'v=0\r\n' }, tracks: body.tracks.map((track, index) => ({ ...track, mid: track.mid ?? String(index) })) };
  }
  async answer() {}
  async closeTracks(id: string) { this.closed.push(id); return []; }
  async getSessionMids() { return ['0']; }
}

class CapturingWebhookHandler implements WebhookHandler {
  body = new Uint8Array();
  authorization?: string;
  result: WebhookHandleResult = {};
  async handle(rawBody: Uint8Array, authorization?: string): Promise<WebhookHandleResult> {
    this.body = rawBody;
    this.authorization = authorization;
    return this.result;
  }
}

function cookiePair(setCookie: string | string[] | undefined): string {
  const value = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (!value) throw new Error('Expected Set-Cookie header');
  return value.split(';', 1)[0];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolver) => { resolve = resolver; });
  return { promise, resolve };
}
