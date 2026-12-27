import { randomBytes, randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import type { AddressInfo } from 'node:net';

import type { PersonalAccount, PersonalDevice, PersonalServerMessage } from '@meeting/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { buildApp } from '../src/app.js';
import { PunchWitness } from '../src/p2p/punch-witness.js';
import { loadConfig } from '../src/config.js';
import { createDatabase } from '../src/db/database.js';
import { migrate } from '../src/db/migrate.js';
import { SqliteAccountRepository } from '../src/repositories/sqlite-account-repository.js';
import { SqliteMeetingRepository } from '../src/repositories/sqlite-meeting-repository.js';
import type { PasswordHasher } from '../src/security/password-hasher.js';
import { legacyMeetingMediaBridge } from '../src/server.js';
import { AccountService } from '../src/services/account-service.js';
import { HostApplicationService } from '../src/services/host-application-service.js';
import { KeyedMutex } from '../src/services/keyed-mutex.js';
import { MeetingService } from '../src/services/meeting-service.js';
import { ParticipantApplicationService } from '../src/services/participant-application-service.js';
import { FakeClock } from './fakes/fake-clock.js';
import { FakeMediaService } from './fakes/fake-media-service.js';

const origin = 'https://meet.example.test';
const adminId = '00000000-0000-4000-8000-000000000001';
const config = loadConfig({
  NODE_ENV: 'test', PUBLIC_BASE_URL: origin, LIVEKIT_URL: 'wss://rtc.example.test',
  LIVEKIT_INTERNAL_URL: 'ws://livekit:7880', LIVEKIT_API_KEY: 'test-key', LIVEKIT_API_SECRET: 'test-secret',
  ADMIN_PASSWORD_HASH: 'hash:legacy-test-password', COOKIE_SECRET: 'c'.repeat(32), DATABASE_PATH: ':memory:',
  P2P_STUN_URLS: 'stun:example.test:3478', P2P_TURN_URLS: 'turn:example.test:3478?transport=udp',
  P2P_TURN_SECRET: 't'.repeat(32), P2P_TURN_TTL_SECONDS: '600'
});
const adminCredentials = { username: 'yzt', password: 'fixture-admin-password' };
const memberPassword = 'fixture-member-password';
const devicePath = '/api/v1/personal/devices';
const verifyPath = '/api/v1/personal/verify-host';
const renewPath = '/api/v1/personal/renew-host';
const initialTime = Date.parse('2026-06-01T12:00:00Z');
const day = 86_400_000;

describe('account HTTP API', () => {
  it('allows a registered member to create a meeting and a guest to join it', async () => {
    expect((await fixture.request('GET', '/api/v1/account/session')).json()).toEqual({ account: null });
    const anonymous = await fixture.request('POST', '/api/v1/meetings', {
      name: 'Guest meeting', adminPassword: 'legacy-test-password'
    });
    expect(anonymous.statusCode).toBe(401);

    const admin = await fixture.login();
    expect(admin.account).toEqual({ id: adminId, username: 'yzt', role: 'admin' });
    const member = await fixture.register(admin, 'member-one');
    expect(member.account).toMatchObject({ username: 'member-one', role: 'member' });
    const session = await fixture.request('GET', '/api/v1/account/session', undefined, member.cookie);
    expect(session.json()).toEqual({ account: member.account });
    expect(session.headers['cache-control']).toBe('no-store');
    expect((await fixture.request('POST', '/api/v1/account/invitations', undefined, member.cookie)).statusCode).toBe(403);

    const meeting = await fixture.request('POST', '/api/v1/meetings', { name: 'Guest meeting' }, member.cookie);
    expect(meeting.statusCode, meeting.body).toBe(201);
    expect(cookiePair(meeting.headers['set-cookie'])).toMatch(/^__Host-wm_host_/);
    const guest = await fixture.request('POST', '/api/v1/meetings/' + meeting.json().slug + '/join', { nickname: 'Guest' });
    expect(guest.statusCode, guest.body).toBe(200);
  });

  it('consumes a code only once across concurrent registrations', async () => {
    const admin = await fixture.login();
    const inviteCode = (await fixture.invite(admin)).code;
    const candidates = ['race-first', 'race-second'];
    const attempts = await Promise.all(candidates.map(username => fixture.request('POST', '/api/v1/account/register', {
      username, password: memberPassword, inviteCode
    })));
    expect(attempts.map(result => result.statusCode).sort()).toEqual([200, 400]);
    const rejected = attempts.findIndex(result => result.statusCode === 400);
    expect(attempts[rejected].json().error.code).toBe('INVALID_INVITE_CODE');
    expect((await fixture.request('POST', '/api/v1/account/login', {
      username: candidates[rejected], password: memberPassword
    })).statusCode).toBe(401);
  });

  it('preserves a valid invitation after a case-insensitive username conflict and rejects expired invitations', async () => {
    const admin = await fixture.login();
    await fixture.register(admin, 'member-one');
    const firstInvite = await fixture.invite(admin);
    const nameConflict = await fixture.request('POST', '/api/v1/account/register', {
      username: 'MEMBER-ONE', password: memberPassword, inviteCode: firstInvite.code
    });
    expect(nameConflict.statusCode).toBe(409);
    expect(nameConflict.json().error.code).toBe('ACCOUNT_USERNAME_TAKEN');
    const retry = await fixture.request('POST', '/api/v1/account/register', {
      username: 'member-two', password: memberPassword, inviteCode: firstInvite.code
    });
    expect(retry.statusCode, retry.body).toBe(200);

    const secondInvite = await fixture.invite(admin);
    fixture.clock.set(secondInvite.expiresAt);
    expect((await fixture.request('POST', '/api/v1/account/register', {
      username: 'member-three', password: memberPassword, inviteCode: secondInvite.code
    })).statusCode).toBe(400);
  });

  it('sets a signed, expiring host-only session cookie and invalidates it on logout', async () => {
    const login = await fixture.request('POST', '/api/v1/account/login', adminCredentials);
    expect(login.statusCode, login.body).toBe(200);
    const setCookie = login.headers['set-cookie'];
    expect(setCookie).toEqual(expect.stringMatching(/^__Host-wm_account=/));
    for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Expires=']) {
      expect(setCookie).toContain(attribute);
    }
    expect(login.body).not.toContain(adminCredentials.password);

    const cookie = cookiePair(setCookie);
    const logout = await fixture.request('POST', '/api/v1/account/logout', undefined, cookie);
    expect(logout.statusCode).toBe(204);
    expect((await fixture.request('GET', '/api/v1/account/session', undefined, cookie)).json()).toEqual({ account: null });

    const signedIn = await fixture.login();
    fixture.clock.set(initialTime + 15 * day);
    expect((await fixture.request('GET', '/api/v1/account/session', undefined, signedIn.cookie)).json()).toEqual({ account: null });
  });

  it('enforces the Origin and shares a per-IP limit across both authentication routes', async () => {
    const crossSite = await fixture.app.inject({
      method: 'POST', url: '/api/v1/account/login', headers: { origin: 'https://other.example.test' },
      payload: adminCredentials
    });
    expect(crossSite.statusCode).toBe(403);
    for (let attempt = 0; attempt < 10; attempt++) {
      const failure = await fixture.request('POST', '/api/v1/account/login', { username: 'wrong-user', password: 'bad' });
      expect(failure.statusCode).toBe(401);
    }
    expect((await fixture.request('POST', '/api/v1/account/register', {
      username: 'new-user', password: memberPassword, inviteCode: deviceKey()
    })).statusCode).toBe(429);
    expect((await fixture.app.inject({
      method: 'POST', url: '/api/v1/account/login', headers: { origin },
      payload: adminCredentials, remoteAddress: '192.0.2.10'
    })).statusCode).toBe(200);
  });
});

describe('personal device API and signaling', () => {
  it('opens a regular Windows session when a legacy client advertises H.265 DataChannel', async () => {
    const owner = await fixture.login();
    const host = await fixture.connect(owner, 'windows', true, deviceKey(), false, false, false, false, false, { send: true });
    const viewer = await fixture.connect(owner, 'windows', false, deviceKey(), false, false, false, false, false, { receive: true });
    const session = await startPersonalSession(host, viewer);
    for (const attachment of [session.host, session.viewer]) {
      expect(attachment).not.toHaveProperty('hevcDataChannel');
    }
  });

  it.each([true, false])('negotiates bounded native startup error reports (host requested: %s)', async requested => {
    const owner = await fixture.login();
    const host = await fixture.connect(owner, 'windows', true, deviceKey(), false, false, false, false, true,
      undefined, false, false, requested);
    const viewer = await fixture.connect(owner, 'android', false, deviceKey(), false, false, false, false, true);
    expect(host.ready).toEqual({ type: 'ready', diagnostics: true, ...(requested && { nativeStartupErrors: true }) });
    expect(viewer.ready).toEqual({ type: 'ready', diagnostics: true });
    const { host: { sessionId } } = await startPersonalSession(host, viewer);
    const logged = vi.spyOn(fixture.app.log, 'info');
    const events = ['offer-timeout', 'ice-setup-error', 'pipeline-error'].map(reason =>
      ({ at: initialTime, event: 'native-encoder-error', codec: 'av1', reason }));
    const batch = { type: 'diagnostics', sessionId, final: false, events, punch: [] };
    host.send(batch);
    const legacy = events.map(entry => entry.reason === 'pipeline-error' ? entry : { ...entry, reason: 'sender-error' });
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(expect.objectContaining({
      event: 'personal_remote_diagnostics', role: 'host', sessionId, events: requested ? events : legacy
    }), expect.any(String)));

    // No arbitrary helper messages, even if the capability has been negotiated.
    host.send({ ...batch, final: true, events: [{ ...events[0], reason: 'raw helper details' }] });
    expect(await host.closed).toBe(1008);
    expect(JSON.stringify(logged.mock.calls)).not.toContain('raw helper details');
  });

  it('accepts opt-in diagnostics from both devices, including the final report after the session closes', async () => {
    const owner = await fixture.login();
    const host = await fixture.connect(owner, 'windows', true, deviceKey(), false, false, false, false, true, undefined, true, true);
    const viewer = await fixture.connect(owner, 'android', false, deviceKey(), false, false, false, false, true);
    expect(host.ready).toHaveProperty('diagnostics', true);
    expect(host.ready).toHaveProperty('rtpLoss', true);
    expect(host.ready).toHaveProperty('ipv6Status', true);
    expect(viewer.ready).not.toHaveProperty('ipv6Status');
    expect(viewer.ready).toHaveProperty('diagnostics', true);
    expect(viewer.ready).not.toHaveProperty('rtpLoss');
    const { host: session } = await startPersonalSession(host, viewer);
    const logged = vi.spyOn(fixture.app.log, 'info');
    const batch = { type: 'diagnostics', sessionId: session.sessionId, final: false,
      events: [{ at: initialTime, event: 'session-start' }],
      punch: [{ at: initialTime, punchId: randomUUID(), stage: 'sampling', ipv6Status: 'no-source' }] };
    const window = { streamId: '0123456789abcdef', startedAt: initialTime, durationMs: 2000,
      video: { sent: 100, lost: 20, unknown: 1 }, fec: { sent: 20, lost: 4, unknown: 0 }, rtx: { sent: 10, lost: 2, unknown: 0 } };
    const secureCapture = { at: initialTime, event: 'secure-capture',
      secureCapture: { backend: 'dxgi-cached', grabMs: 1, uploadFps: 59.9, encodedFps: 58 } };
    host.send({ ...batch, events: [...batch.events, secureCapture],
      rtpLossWindows: [window, { ...window, video: { sent: 5, lost: 4, unknown: 2 } }] });
    viewer.send({ ...batch, sessionId: randomUUID() });
    viewer.send({ ...batch, rtpLossWindows: [window] });
    const diagnosticCalls = () => logged.mock.calls.filter(([row]) =>
      typeof row === 'object' && row !== null && 'event' in row && row.event === 'personal_remote_diagnostics');
    await vi.waitFor(() => expect(diagnosticCalls()).toHaveLength(2));
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({
      role: 'host', sessionId: session.sessionId, events: [...batch.events, secureCapture], punch: batch.punch, rtpLossWindows: [window]
    }), expect.any(String));
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ role: 'viewer', sessionId: session.sessionId }), expect.any(String));
    expect(diagnosticCalls().find(([row]) => (row as { role: string }).role === 'viewer')?.[0]).not.toHaveProperty('rtpLossWindows');
    expect(diagnosticCalls().find(([row]) => (row as { role: string }).role === 'viewer')?.[0]).not.toHaveProperty('punch.0.ipv6Status');
    host.send({ type: 'end', sessionId: session.sessionId, reason: 'stopped' });
    await viewer.next('ended');
    viewer.send({ ...batch, final: true });
    viewer.send({ ...batch, final: true });
    await vi.waitFor(() => expect(diagnosticCalls()).toHaveLength(3));
  });
  it('issues different one-use native tickets for paired devices and requires the host lease', async () => {
    const owner = await fixture.login(), member = await fixture.register(owner, 'other-user');
    const host = await fixture.connect(owner, 'windows', true, deviceKey(), true);
    const viewer = await fixture.connect(owner, 'android', false, deviceKey(), true);
    const session = await startPersonalSession(host, viewer, false);
    expect(session.host.punch).toBe(true); expect(session.viewer.punch).toBe(true);
    const sessionId = session.host.sessionId;
    const negotiate = async (generation: string) => {
      host.send({ type: 'offer', generation, sessionId, sdp: 'offer', punch: true });
      expect(await viewer.next('offer')).toMatchObject({ generation, punch: true });
      viewer.send({ type: 'answer', generation, sessionId, sdp: 'answer', punch: true });
      expect(await host.next('answer')).toMatchObject({ generation, punch: true });
      return Promise.all([host.next('punch'), viewer.next('punch')]);
    };
    const [first, second] = await negotiate('g1');
    expect(first.message).toMatchObject({ type: 'punch-start', sharer: host.device.id, viewer: viewer.device.id });
    expect(second.message.sessionId).toBe(first.message.sessionId);
    expect(first.transportTicket).toMatch(/^[a-zA-Z0-9_-]{43}$/);
    expect(second.transportTicket).not.toBe(first.transportTicket);
    const verify = async (body: object, cookie?: string) =>
      (await fixture.request('POST', '/api/v1/personal/verify-transport', body, cookie)).statusCode;
    const sharer = { sessionId, punchId: first.message.sessionId, deviceId: host.device.id, ticket: first.transportTicket, role: 'sharer' };
    const watch = { ...sharer, deviceId: viewer.device.id, ticket: second.transportTicket, role: 'viewer' };
    expect(await verify(sharer)).toBe(403);
    expect((await fixture.request('POST', verifyPath, { accountId: owner.account.id, sessionId, deviceId: host.device.id, ticket: session.host.ticket })).statusCode).toBe(204);
    for (const invalid of [{ ...sharer, role: 'viewer' }, { ...sharer, deviceId: viewer.device.id }, { ...sharer, sessionId: randomUUID() },
      { ...sharer, ticket: deviceKey() }, { ...sharer, punchId: randomUUID() }]) expect(await verify(invalid)).toBe(403);
    expect(await verify(sharer, member.cookie)).toBe(403);
    expect(await verify(sharer)).toBe(204);
    expect(await verify(sharer)).toBe(403);
    host.send({ type: 'punch', sessionId, message: {type:'punch-cancel',to:viewer.device.id,generation:'g1',sessionId:sharer.punchId} });
    expect((await viewer.next('punch')).message).toMatchObject({type:'punch-stop',sessionId:sharer.punchId});
    await host.next('punch');
    expect(await verify(watch)).toBe(403);
    const [, replacement] = await negotiate('g2');
    expect(await verify({...watch,punchId:replacement.message.sessionId,ticket:replacement.transportTicket})).toBe(204);
  });

  it.each(['old-viewer', 'browser', 'relay-only'] as const)('retains standard ICE and strips enhanced SDP for %s', async kind => {
    const owner = await fixture.login();
    const host = await fixture.connect(owner,'windows',true,deviceKey(),true);
    const viewer = await fixture.connect(owner,kind === 'browser' ? 'browser' : 'android',false,deviceKey(),kind !== 'old-viewer');
    const session = await startPersonalSession(host,viewer,kind === 'relay-only');
    expect(session.host).not.toHaveProperty('punch');
    expect(session.viewer).not.toHaveProperty('punch');
    host.send({type:'offer',sessionId:session.host.sessionId,generation:'g',sdp:'sdp',punch:true});
    expect(await viewer.next('offer')).not.toHaveProperty('punch');
    viewer.send({type:'answer',sessionId:session.host.sessionId,generation:'g',sdp:'sdp',punch:true});
    expect(await host.next('answer')).not.toHaveProperty('punch');
  });

  it('relays only verified native samples, cancels the generation on a TURN retry, and preserves the relay SDP', async () => {
    const issues = vi.spyOn(PunchWitness.prototype, 'issue');
    try {
      const owner = await fixture.login();
      const host = await fixture.connect(owner, 'windows', true, deviceKey(), true);
      const viewer = await fixture.connect(owner, 'windows', false, deviceKey(), true);
      const foreign = await fixture.connect(await fixture.register(owner, 'foreign-user'), 'android', false, deviceKey(), true);
      const pair = await startPersonalSession(host, viewer, false);
      const sessionId = pair.host.sessionId, generation = 'first';
      expect((await fixture.request('POST', verifyPath, {accountId:owner.account.id,sessionId,deviceId:host.device.id,ticket:pair.host.ticket})).statusCode).toBe(204);
      const sdp = 'v=0\r\na=x-babagan-punch-sync:1\r\nm=video';
      host.send({type:'offer',sessionId,generation,sdp,punch:true}); await viewer.next('offer');
      viewer.send({type:'answer',sessionId,generation,sdp,punch:true}); await host.next('answer');
      const [a,b] = await Promise.all([host.next('punch'),viewer.next('punch')]);
      for (const [device,other,attachment,ip] of [[host,viewer,a,'11.22.33.44'],[viewer,host,b,'44.33.22.11']] as const) {
        if (attachment.message.type !== 'punch-start' || !attachment.message.witness) throw new Error('Missing peer witness');
        // Supply the same observed-source metadata as a controlled external UDP datagram without sending to the internet.
        const packet = Buffer.alloc(88);
        packet.writeUInt16BE(1); packet.writeUInt16BE(68,2); packet.writeUInt32BE(0x2112a442,4);
        packet.writeUInt16BE(6,20); packet.writeUInt16BE(64,22); packet.write(attachment.message.witness.token,24);
        const proof = issues.mock.contexts[0].response(packet,{address:ip,port:49001})!.toString('ascii',36,79);
        const sample = {type:'punch',sessionId,message:{type:'punch-samples',sessionId:attachment.message.sessionId,
          generation,to:other.device.id,groups:[{id:'nic',family:4,proof,samples:[{server:0,ip,port:49001}]}]}};
        device.send(sample);
        expect(await device.next('error')).toMatchObject({code:'forbidden'});
        foreign.send(sample);
        expect(await foreign.next('error')).toMatchObject({code:'forbidden'});
        expect((await fixture.request('POST','/api/v1/personal/verify-transport',{sessionId,deviceId:device.device.id,
          role:device === host ? 'sharer' : 'viewer',ticket:attachment.transportTicket,punchId:attachment.message.sessionId})).statusCode).toBe(204);
        device.send(sample);
      }
      for (const device of [host,viewer]) {
        const update = await device.next('punch');
        expect(update.message).toMatchObject({type:'punch-peer',sessionId:a.message.sessionId,localIds:['nic'],sync:1});
        expect(update).not.toHaveProperty('transportTicket');
      }
      for (const [from, to, step] of [[host, viewer, 'connect'], [viewer, host, 'accept'], [host, viewer, 'sync']] as const) {
        from.send({type:'punch',sessionId,message:{type:'punch-sync',step,generation,sessionId:a.message.sessionId,to:to.device.id}});
        const sync = await to.next('punch');
        expect(sync.message).toEqual({type:'punch-sync',step,generation,sessionId:a.message.sessionId,
          sharer:host.device.id,viewer:viewer.device.id});
        expect(sync).not.toHaveProperty('transportTicket');
      }
      viewer.send({type:'retry',sessionId,iceRestartGeneration:generation,route:'turn'});
      expect((await viewer.next('punch')).message).toMatchObject({type:'punch-stop',reason:'turn-route-requested'});
      expect((await host.next('punch')).message.type).toBe('punch-stop');
      await host.next('retry');
      viewer.send({ type: 'punch', sessionId,
        message: { type: 'punch-cancel', sessionId: a.message.sessionId, generation, to: host.device.id } });
      viewer.send({ type: 'ice-servers', sessionId });
      await viewer.next('ice-servers');
      expect(viewer.hasMessage('error')).toBe(false);
      host.send({type:'offer',sessionId,generation:'relay',sdp:'a=x-babagan-ice-route:turn\r\n',punch:true});
      expect(await viewer.next('offer')).not.toHaveProperty('punch');
      viewer.send({type:'answer',sessionId,generation:'relay',sdp:'relay answer',punch:true});
      expect(await host.next('answer')).not.toHaveProperty('punch');
    } finally { issues.mockRestore(); }
  });

  it('prioritizes different observed host addresses over another port on the same IPv4 exit for STUN retries', async () => {
    const issues = vi.spyOn(PunchWitness.prototype, 'issue');
    try {
      const owner = await fixture.login();
      const host = await fixture.connect(owner, 'windows', true, deviceKey(), true, true);
      const viewer = await fixture.connect(owner, 'windows', false, deviceKey(), true, true);
      const pair = await startPersonalSession(host, viewer, false);
      const { sessionId } = pair.host, generation = 'first';
      expect((await fixture.request('POST', verifyPath, {
        accountId: owner.account.id, sessionId, deviceId: host.device.id, ticket: pair.host.ticket
      })).statusCode).toBe(204);
      host.send({ type: 'offer', sessionId, generation, punch: true, sdp: 'v=0\r\na=x-babagan-handover:1\r\nm=video' });
      await viewer.next('offer');
      viewer.send({ type: 'answer', sessionId, generation, punch: true, sdp: 'answer' });
      await host.next('answer');
      for (const [device, other, role, ip] of [
        [host, viewer, 'sharer', '11.22.33.44'], [viewer, host, 'viewer', '44.33.22.11']
      ] as const) {
        const { message, transportTicket } = await device.next('punch');
        if (message.type !== 'punch-start' || !message.witness) throw new Error('Missing peer witness');
        expect((await fixture.request('POST', '/api/v1/personal/verify-transport', {
          sessionId, deviceId: device.device.id, role, ticket: transportTicket, punchId: message.sessionId
        })).statusCode).toBe(204);
        const packet = Buffer.alloc(88);
        packet.writeUInt16BE(1); packet.writeUInt16BE(68, 2); packet.writeUInt32BE(0x2112a442, 4);
        packet.writeUInt16BE(6, 20); packet.writeUInt16BE(64, 22); packet.write(message.witness.token, 24);
        const proof = issues.mock.contexts[0].response(packet, { address: ip, port: 49001 })!.toString('ascii', 36, 79);
        device.send({ type: 'punch', sessionId, message: { type: 'punch-samples', sessionId: message.sessionId,
          generation, to: other.device.id, groups: [
            { id: 'verified', family: 4, proof, samples: [{ server: 0, ip, port: 49001 }] },
            ...(device === host ? [
              { id: 'alternate-one', family: 4, samples: [
                { server: 1, ip: '22.33.44.55', port: 49001 }, { server: 2, ip: '22.33.44.55', port: 49002 }
              ] },
              { id: 'alternate-two', family: 4, samples: [{ server: 3, ip: '33.44.55.66', port: 49001 }] }
            ] : [])
          ] } });
      }
      await host.next('punch');
      expect((await viewer.next('punch')).message).toMatchObject({ type: 'punch-peer', groups: [{ id: 'verified' }] });
      const prepare = { type: 'route-handover', action: 'prepare', route: 'ipv4-direct', sessionId, generation };
      for (const stun of ['stun:alternate-one.test:3478', 'stun:alternate-two.test:3478']) {
        viewer.send(prepare);
        expect(await host.next('route-handover')).toEqual(prepare);
        expect(host.messages).toContainEqual(expect.objectContaining({ type: 'ice-servers', sessionId,
          iceServers: [{ urls: [stun, 'stun:example.test:3478'] }, expect.objectContaining({ urls: config.p2pTurnUrls })] }));
        await host.next('ice-servers');
        viewer.send({ type: 'route-handover', action: 'select', sessionId, generation });
        await host.next('route-handover');
      }
      viewer.send({ type: 'ice-servers', sessionId });
      expect((await viewer.next('ice-servers')).iceServers[0]).toEqual(pair.viewer.iceServers[0]);
    } finally { issues.mockRestore(); }
  });

  it.each(['generation','logout','revocation','replacement','expiry'] as const)(
    'invalidates unspent personal transport tickets on %s', async action => {
      const account = await fixture.login();
      const host = await fixture.connect(account, 'windows', true, deviceKey(), true);
      const viewer = await fixture.connect(account, 'android', false, deviceKey(), true);
      const { host: attachment } = await startPersonalSession(host, viewer, false), sessionId = attachment.sessionId;
      expect((await fixture.request('POST',verifyPath,{sessionId,accountId:account.account.id,deviceId:host.device.id,ticket:attachment.ticket})).statusCode).toBe(204);
      host.send({type:'offer',sessionId,generation:'g1',sdp:'sdp',punch:true}); await viewer.next('offer');
      viewer.send({type:'answer',sessionId,generation:'g1',sdp:'sdp',punch:true}); await host.next('answer');
      const ticket = await viewer.next('punch');
      if (action === 'generation') {
        host.send({type:'offer',sessionId,generation:'g2',sdp:'sdp',punch:true}); await viewer.next('offer');
        expect((await viewer.next('punch')).message.type).toBe('punch-stop');
      } else if (action === 'logout') {
        expect((await fixture.request('POST','/api/v1/account/logout',undefined,account.cookie)).statusCode).toBe(204);
      } else if (action === 'revocation') {
        expect((await fixture.request('DELETE',devicePath+'/'+host.device.id,undefined,account.cookie)).statusCode).toBe(204);
      } else if (action === 'replacement') {
        await fixture.connect(account, 'windows', true, host.key, true);
      } else fixture.clock.set(initialTime+30_001);
      expect((await fixture.request('POST','/api/v1/personal/verify-transport',{sessionId,deviceId:viewer.device.id,role:'viewer',
        punchId:ticket.message.sessionId,ticket:ticket.transportTicket})).statusCode).toBe(403);
    });
  it('scopes device keys and records to the owner and retains revoked keys', async () => {
    const admin = await fixture.login();
    const member = await fixture.register(admin, 'member-one');
    const key = deviceKey();
    const own = await fixture.device(admin, 'windows', key);
    const foreign = await fixture.device(member, 'windows', key);
    expect(own.id).not.toBe(foreign.id);
    expect((await fixture.device(admin, 'windows', key)).id).toBe(own.id);
    const devices = await fixture.request('GET', devicePath, undefined, admin.cookie);
    expect(devices.json().devices).toEqual([own]);
    expect(devices.body).not.toContain(key);
    const staleTab = { 'x-babagan-account': member.account.id };
    expect((await fixture.request('GET', devicePath, undefined, admin.cookie, staleTab)).statusCode).toBe(401);
    expect((await fixture.request('DELETE', devicePath + '/' + own.id, undefined, admin.cookie, staleTab)).statusCode).toBe(401);
    expect((await fixture.request('DELETE', devicePath + '/' + foreign.id, undefined, admin.cookie)).statusCode).toBe(404);
    expect((await fixture.request('DELETE', devicePath + '/' + own.id, undefined, admin.cookie)).statusCode).toBe(204);
    const retry = await fixture.request('PUT', devicePath + '/current', {
      key, platform: 'windows', label: 'Retried device'
    }, admin.cookie);
    expect(retry.statusCode).toBe(410);
    expect((await fixture.request('GET', devicePath, undefined, admin.cookie)).json()).toEqual({ devices: [] });
    expect((await fixture.request('GET', devicePath, undefined, member.cookie)).json()).toEqual({ devices: [foreign] });
  });

  it('requires a signed-in, same-origin socket and denies a cross-account device connection', async () => {
    const admin = await fixture.login();
    const member = await fixture.register(admin, 'member-one');
    const viewer = await fixture.connect(admin, 'browser');
    const host = await fixture.connect(member, 'windows');
    await expect(fixture.open()).rejects.toThrow('Unexpected server response: 401');
    await expect(fixture.open(admin.cookie, null)).rejects.toThrow('Unexpected server response: 403');

    viewer.send({ type: 'connect', targetId: host.device.id, relayOnly: false });
    expect(await viewer.next('error')).toEqual({ type: 'error', code: 'forbidden' });
    expect(host.messages.some(message => message.type === 'session')).toBe(false);
    const wrongOwner = await fixture.open(admin.cookie);
    wrongOwner.send({ type: 'hello', deviceId: host.device.id, key: host.key, acceptsControl: true });
    expect(await wrongOwner.next('error')).toEqual({ type: 'error', code: 'forbidden' });
    expect(await wrongOwner.closed).toBe(4003);
  });

  it('pairs only with ready Windows devices and relays only authorized messages to the peer', async () => {
    const admin = await fixture.login();
    const host = await fixture.connect(admin, 'windows', false);
    const viewer = await fixture.connect(admin, 'android');
    viewer.send({ type: 'connect', targetId: host.device.id, relayOnly: true });
    expect(await viewer.next('error')).toEqual({ type: 'error', code: 'unavailable' });

    const third = await fixture.connect(admin, 'browser');
    host.messages.length = 0;
    viewer.messages.length = 0;
    host.send({ type: 'availability', acceptsControl: true });
    await vi.waitFor(async () => {
      const response = await fixture.request('GET', devicePath, undefined, admin.cookie);
      const target = (response.json().devices as PersonalDevice[]).find(device => device.id === host.device.id);
      expect(target?.acceptsControl).toBe(true);
    });
    const session = await startPersonalSession(host, viewer);
    expect(session.host.peer).toMatchObject({ id: viewer.device.id, platform: 'android', online: true });
    expect(session.viewer.peer).toMatchObject({ id: host.device.id, platform: 'windows', online: true, acceptsControl: true });
    expect(session.viewer).not.toHaveProperty('ticket');
    expect(session.host.relayOnly).toBe(true);
    expect(session.host.iceServers[1].username).not.toBe(session.viewer.iceServers[1].username);

    third.send({ type: 'connect', targetId: host.device.id, relayOnly: false });
    expect(await third.next('error')).toEqual({ type: 'error', code: 'busy' });
    expect(third.messages.some(message => message.type === 'session')).toBe(false);
    third.send({ type: 'retry', sessionId: session.host.sessionId });
    expect(await third.next('error')).toEqual({ type: 'error', code: 'forbidden' });

    const offer = { type: 'offer', sessionId: session.host.sessionId, sdp: 'offer-sdp', generation: 'test-1' };
    viewer.send(offer);
    expect(await viewer.next('error')).toEqual({ type: 'error', code: 'forbidden' });
    host.send(offer);
    expect(await viewer.next('offer')).toEqual(offer);
    const answer = { type: 'answer', sessionId: session.host.sessionId, sdp: 'answer-sdp', generation: 'test-1' };
    viewer.send(answer);
    expect(await host.next('answer')).toEqual(answer);

    viewer.send({ type: 'end', sessionId: session.host.sessionId, reason: 'stopped' });
    expect(await host.next('ended')).toEqual({ type: 'ended', sessionId: session.host.sessionId, reason: 'stopped' });
  });

  it('consumes a host ticket once for the active host and controller session', async () => {
    const admin = await fixture.login();
    const member = await fixture.register(admin, 'member-one');
    const host = await fixture.connect(admin, 'windows');
    const viewer = await fixture.connect(admin, 'browser');
    const session = await startPersonalSession(host, viewer);
    const payload = {
      accountId: admin.account.id, deviceId: host.device.id,
      sessionId: session.host.sessionId, ticket: session.host.ticket
    };
    expect((await fixture.request('POST', verifyPath, { ...payload, accountId: member.account.id })).statusCode).toBe(403);
    expect((await fixture.request('POST', verifyPath, { ...payload, deviceId: viewer.device.id })).statusCode).toBe(403);
    const crossSite = await fixture.app.inject({
      method: 'POST', url: verifyPath, headers: { origin: 'https://other.example.test' }, payload
    });
    expect(crossSite.statusCode).toBe(403);
    const attempts = await Promise.all([fixture.request('POST', verifyPath, payload), fixture.request('POST', verifyPath, payload)]);
    expect(attempts.map(result => result.statusCode).sort()).toEqual([204, 403]);
    expect(attempts.every(result => result.headers['cache-control'] === 'no-store')).toBe(true);
  });

  it('negotiates a direct quality route for two upgraded personal devices', async () => {
    const owner = await fixture.login();
    const host = await fixture.connect(owner, 'windows', true, deviceKey(), false, true, true);
    const viewer = await fixture.connect(owner, 'android', false, deviceKey(), false, true, true);
    const session = await startPersonalSession(host, viewer, false);
    expect(session.host.qualityHandover).toBe(true);
    expect(session.viewer.qualityHandover).toBe(true);
    const sessionId = session.host.sessionId;
    const baseSdp = 'v=0\r\na=x-babagan-handover:1\r\na=x-babagan-handover-quality:1\r\nm=video';
    host.send({ type: 'offer', sessionId, generation: 'base', sdp: baseSdp });
    await viewer.next('offer');
    viewer.send({ type: 'answer', sessionId, generation: 'base', sdp: 'answer' });
    await host.next('answer');
    const attemptId = randomUUID();
    const prepare = { type: 'route-handover', sessionId, action: 'prepare', generation: 'base', route: 'ipv6-direct',
      qualityProbe: true, attemptId };
    viewer.send(prepare);
    expect(await host.next('route-handover')).toEqual(prepare);
    const sdp = `v=0\r\na=x-babagan-handover-from:base\r\na=x-babagan-handover-attempt:${attemptId}\r\na=x-babagan-ice-route:ipv6-direct\r\nm=video`;
    host.send({ type: 'offer', sessionId, generation: 'ipv6', sdp });
    expect(await viewer.next('offer')).toMatchObject({ generation: 'ipv6' });
    const candidate = 'candidate:1 1 udp 2130706431 2400::1 51000 typ host';
    viewer.send({ type: 'ice', sessionId, generation: 'ipv6', candidate: candidate.replace('typ host', 'typ relay') });
    viewer.send({ type: 'ice', sessionId, generation: 'ipv6', candidate });
    expect(await host.next('ice')).toMatchObject({ generation: 'ipv6', candidate });
  });

  it('authorizes handover only for the attached viewer and retains Auto punch through a supplemental TURN answer', async () => {
    const owner = await fixture.login();
    const host = await fixture.connect(owner, 'windows', true, deviceKey(), true, true);
    const viewer = await fixture.connect(owner, 'android', false, deviceKey(), true, true);
    const third = await fixture.connect(owner, 'browser');
    const session = await startPersonalSession(host, viewer, false);
    expect(session.host.routeHandover).toBe(true);
    expect(session.viewer.routeHandover).toBe(true);
    expect(session.host.qualityHandover).toBeUndefined();
    const sessionId = session.host.sessionId;
    host.send({ type: 'offer', sessionId, generation: 'auto', punch: true, sdp: 'v=0\r\na=x-babagan-handover:1\r\nm=video' });
    expect(await viewer.next('offer')).toMatchObject({ generation: 'auto', punch: true });
    viewer.send({ type: 'answer', sessionId, generation: 'auto', punch: true, sdp: 'answer' });
    await host.next('answer');
    const initial = await viewer.next('punch');
    await host.next('punch');
    expect((await fixture.request('POST', verifyPath, { accountId: owner.account.id, sessionId, deviceId: host.device.id,
      ticket: session.host.ticket })).statusCode).toBe(204);

    const prepare = { type: 'route-handover', sessionId, action: 'prepare', generation: 'auto', route: 'turn' };
    third.send(prepare);
    expect(await third.next('error')).toEqual({ type: 'error', code: 'forbidden' });
    host.send(prepare);
    expect(await host.next('error')).toEqual({ type: 'error', code: 'forbidden' });
    const direct = { ...prepare, route: 'ipv4-direct' };
    viewer.send(direct);
    expect(await host.next('route-handover')).toEqual(direct);
    host.send({ type: 'offer', sessionId, generation: 'ipv4', punch: true, sdp: 'v=0\r\na=x-babagan-handover-from:auto\r\na=x-babagan-ice-route:ipv4-direct\r\nm=video' });
    expect(await viewer.next('offer')).toMatchObject({ generation: 'ipv4', punch: true });
    viewer.send({ type: 'answer', sessionId, generation: 'ipv4', sdp: 'answer', punch: true });
    expect(await host.next('answer')).toMatchObject({ generation: 'ipv4', punch: true });
    const directViewer = await viewer.next('punch'), directHost = await host.next('punch');
    expect(directViewer.message.sessionId).not.toBe(initial.message.sessionId);
    const verify = async (deviceId: string, role: string, punch: typeof initial) =>
      (await fixture.request('POST', '/api/v1/personal/verify-transport', {
        sessionId, deviceId, role, punchId: punch.message.sessionId, ticket: punch.transportTicket
      })).statusCode;
    expect(await verify(viewer.device.id, 'viewer', initial)).toBe(204);
    expect(await verify(viewer.device.id, 'viewer', directViewer)).toBe(204);
    viewer.send({ type: 'route-handover', sessionId, action: 'select', generation: 'auto' });
    expect(await host.next('route-handover')).toMatchObject({ generation: 'auto' });
    expect((await viewer.next('punch')).message).toMatchObject({ type: 'punch-stop', sessionId: directViewer.message.sessionId });
    await host.next('punch');
    expect(await verify(host.device.id, 'sharer', directHost)).toBe(403);
    viewer.send(prepare);
    expect(await host.next('route-handover')).toEqual(prepare);
    host.send({ type: 'offer', sessionId, generation: 'relay', sdp: 'v=0\r\na=x-babagan-handover-from:auto\r\na=x-babagan-ice-route:turn\r\nm=video' });
    expect(await viewer.next('offer')).toMatchObject({ generation: 'relay' });
    viewer.send({ type: 'answer', sessionId, generation: 'relay', sdp: 'answer' });
    expect(await host.next('answer')).toMatchObject({ generation: 'relay' });

    const select = { type: 'route-handover', sessionId, action: 'select', generation: 'relay' };
    viewer.send({ ...select, keepProbing: true });
    expect(await host.next('route-handover')).toEqual({ ...select, keepProbing: true });
    expect(viewer.hasMessage('punch')).toBe(false);
    viewer.send(select);
    expect(await host.next('route-handover')).toEqual(select);
    expect((await viewer.next('punch')).message).toMatchObject({ type: 'punch-stop', sessionId: initial.message.sessionId, reason: 'route-selected' });
    await host.next('punch');

    viewer.send({ type: 'ice', sessionId, generation: 'auto', candidate: 'stale' });
    viewer.send({ type: 'ice', sessionId, generation: 'relay', candidate: 'active' });
    expect(await host.next('ice')).toMatchObject({ generation: 'relay', candidate: 'active' });

    viewer.send({ type: 'end', sessionId, reason: 'stopped' });
    await host.next('ended');
    const incompatible = await startPersonalSession(host, third, false);
    expect(incompatible.host).not.toHaveProperty('routeHandover');
    expect(incompatible.viewer).not.toHaveProperty('routeHandover');
  });

  it('forwards generation-bound route retries only from the attached viewer', async () => {
    const admin = await fixture.login();
    const host = await fixture.connect(admin, 'windows');
    const viewer = await fixture.connect(admin, 'browser');
    const third = await fixture.connect(admin, 'browser');
    viewer.send({ type: 'connect', targetId: host.device.id, relayOnly: false });
    const attachment = await host.next('session');
    const request = { type: 'retry', sessionId: attachment.sessionId, iceRestartGeneration: 'share-2', route: 'turn' };
    third.send(request);
    expect(await third.next('error')).toEqual({ type: 'error', code: 'forbidden' });
    host.send(request);
    expect(await host.next('error')).toEqual({ type: 'error', code: 'forbidden' });
    viewer.send(request);
    expect(await host.next('retry')).toEqual(request);
    expect(viewer.messages.some(message => message.type === 'retry')).toBe(false);
  });

  it('relays resolution changes and applied settings only between the authorized viewer and host', async () => {
    const account = await fixture.login();
    const host = await fixture.connect(account, 'windows');
    const viewer = await fixture.connect(account, 'android');
    const { host: attachment } = await startPersonalSession(host, viewer);
    const request = { type: 'video-resolution', sessionId: attachment.sessionId, videoHeight: 2160 };
    const applied = { type: 'video-resolution-state', sessionId: attachment.sessionId, videoHeight: 2160, maxVideoHeight: 2160 };

    host.send(request);
    expect(await host.next('error')).toEqual({ type: 'error', code: 'forbidden' });
    viewer.send(applied);
    expect(await viewer.next('error')).toEqual({ type: 'error', code: 'forbidden' });
    viewer.send(request);
    expect(await host.next('video-resolution')).toEqual(request);
    host.send(applied);
    expect(await viewer.next('video-resolution-state')).toEqual(applied);
  });

  it('renews TURN credentials only for the requesting device in its active attachment', async () => {
    const admin = await fixture.login();
    const host = await fixture.connect(admin, 'windows');
    const viewer = await fixture.connect(admin, 'browser');
    const third = await fixture.connect(admin, 'browser');
    const { viewer: attachment } = await startPersonalSession(host, viewer);
    const request = { type: 'ice-servers', sessionId: attachment.sessionId };
    fixture.clock.set(initialTime + 300_000);
    third.send(request);
    expect(await third.next('error')).toEqual({ type: 'error', code: 'forbidden' });
    viewer.send(request);
    const response = await viewer.next('ice-servers');
    expect(response).toMatchObject({ sessionId: attachment.sessionId, iceServers: [
      attachment.iceServers[0],
      { username: `${(initialTime + 900_000) / 1000}:personal-${attachment.sessionId}-${viewer.device.id}` }
    ] });
    expect(host.messages.some(message => message.type === 'ice-servers')).toBe(false);
  });

  it('renews only a verified live host lease and denies renewal after revocation', async () => {
    const admin = await fixture.login();
    const host = await fixture.connect(admin, 'windows');
    const viewer = await fixture.connect(admin, 'browser');
    const session = await startPersonalSession(host, viewer);
    const proof = {
      accountId: admin.account.id, deviceId: host.device.id,
      sessionId: session.host.sessionId, ticket: session.host.ticket
    };

    expect((await fixture.request('POST', renewPath, proof)).statusCode).toBe(403);
    expect((await fixture.request('POST', verifyPath, proof)).statusCode).toBe(204);
    expect((await fixture.request('POST', verifyPath, proof)).statusCode).toBe(403);
    const renewed = await fixture.request('POST', renewPath, proof);
    expect(renewed.statusCode, renewed.body).toBe(204);
    expect(renewed.headers['cache-control']).toBe('no-store');

    const crossSite = await fixture.app.inject({
      method: 'POST', url: renewPath, headers: { origin: 'https://other.example.test' }, payload: proof
    });
    expect(crossSite.statusCode).toBe(403);
    expect((await fixture.request('POST', renewPath, { ...proof, deviceId: viewer.device.id })).statusCode).toBe(403);
    fixture.clock.set(initialTime + 60_001);
    expect((await fixture.request('POST', renewPath, proof)).statusCode).toBe(204);

    expect((await fixture.request('DELETE', devicePath + '/' + viewer.device.id, undefined, admin.cookie)).statusCode).toBe(204);
    const denied = await fixture.request('POST', renewPath, proof);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('PERSONAL_HOST_TICKET_INVALID');
    const devices = await fixture.request('GET', devicePath, undefined, admin.cookie);
    expect(devices.json().devices).toMatchObject([{ id: host.device.id, online: true }]);
  });

  it.each(['logout', 'revocation', 'replacement', 'expiry'] as const)(
    'ends a paired session on %s and rejects its unused host ticket', async (action) => {
      const admin = await fixture.login();
      const host = await fixture.connect(admin, 'windows');
      fixture.clock.set(initialTime + day);
      const secondLogin = await fixture.login();
      const viewer = await fixture.connect(secondLogin, 'browser');
      const session = await startPersonalSession(host, viewer);
      if (action === 'logout') {
        expect((await fixture.request('POST', '/api/v1/account/logout', undefined, secondLogin.cookie)).statusCode).toBe(204);
      } else if (action === 'revocation') {
        expect((await fixture.request('DELETE', devicePath + '/' + viewer.device.id, undefined, admin.cookie)).statusCode).toBe(204);
      } else if (action === 'replacement') {
        await fixture.connect(secondLogin, 'browser', false, viewer.key);
      } else {
        // The earlier sign-in (host) expires first and its live session closes.
        fixture.clock.set(initialTime + 14 * day);
        await fixture.request('GET', devicePath, undefined, secondLogin.cookie);
      }
      const expired = action === 'expiry';
      const peer = expired ? viewer : host;
      const disconnected = expired ? host : viewer;
      const code = { logout: 4003, revocation: 4004, replacement: 4009, expiry: 4003 }[action];
      expect(await peer.next('ended')).toEqual({ type: 'ended', sessionId: session.host.sessionId, reason: 'offline' });
      expect(await disconnected.closed).toBe(code);
      expect((await fixture.request('POST', verifyPath, {
        accountId: admin.account.id, deviceId: host.device.id, sessionId: session.host.sessionId, ticket: session.host.ticket
      })).statusCode).toBe(403);
    }
  );

  it('resumes a paired device after socket loss without replaying offers or requiring a new capture ticket', async () => {
    const admin = await fixture.login();
    const host = await fixture.connect(admin, 'windows', true, deviceKey(), false, false, false, true);
    const viewer = await fixture.connect(admin, 'android', false, deviceKey(), false, false, false, true);
    const { host: session } = await startPersonalSession(host, viewer);
    const proof = { accountId: admin.account.id, deviceId: host.device.id, sessionId: session.sessionId, ticket: session.ticket };
    expect((await fixture.request('POST', verifyPath, proof)).statusCode).toBe(204);
    viewer.send({ type: 'desktop-lock', sessionId: session.sessionId, locked: true });
    expect(await viewer.next('error')).toMatchObject({ code: 'forbidden' });
    host.send({ type: 'desktop-lock', sessionId: session.sessionId, locked: true });
    expect(await viewer.next('desktop-lock')).toMatchObject({ locked: true });
    viewer.drop();
    expect(await host.next('session-network')).toMatchObject({ sessionId: session.sessionId, state: 'reconnecting' });
    expect((await fixture.request('POST', renewPath, proof)).statusCode).toBe(204);
    const resumed = await fixture.open(admin.cookie, origin, false, false, false, true);
    resumed.send({ type: 'hello', deviceId: viewer.device.id, key: viewer.key, acceptsControl: false, resumeSessionId: session.sessionId });
    expect(await resumed.next('ready')).toMatchObject({ resumedSessionId: session.sessionId });
    expect(await host.next('session-network')).toMatchObject({ state: 'resumed' });
    expect(await resumed.next('session-network')).toMatchObject({ state: 'resumed' });
    expect(await resumed.next('desktop-lock')).toMatchObject({ locked: true });
    resumed.send({ type: 'retry', sessionId: session.sessionId });
    expect(await host.next('retry')).toMatchObject({ sessionId: session.sessionId });
    expect(host.hasMessage('ended')).toBe(false);
    resumed.drop();
    expect(await host.next('session-network')).toMatchObject({ state: 'reconnecting' });
    host.send({ type: 'end', sessionId: session.sessionId, reason: 'stopped' });
    expect(await host.next('ended')).toMatchObject({ reason: 'stopped' });
    expect((await fixture.request('POST', renewPath, proof)).statusCode).toBe(403);
  });

  it('expires an unused ticket while both account sockets remain connected', async () => {
    const admin = await fixture.login();
    const host = await fixture.connect(admin, 'windows');
    const viewer = await fixture.connect(admin, 'browser');
    const session = await startPersonalSession(host, viewer);
    fixture.clock.set(initialTime + 60_001);
    expect((await fixture.request('POST', verifyPath, {
      accountId: admin.account.id, deviceId: host.device.id, sessionId: session.host.sessionId, ticket: session.host.ticket
    })).statusCode).toBe(403);
    expect(host.messages.some(message => message.type === 'ended')).toBe(false);
  });
});

let fixture: Awaited<ReturnType<typeof createFixture>>;
beforeEach(async () => { fixture = await createFixture(); });
afterEach(async () => { await fixture.close(); });

async function createFixture() {
  const reserve = createSocket('udp4');
  await new Promise<void>(resolve => reserve.bind(0, '127.0.0.1', resolve));
  const witnessPort = reserve.address().port;
  await new Promise<void>(resolve => reserve.close(resolve));
  const db = createDatabase(':memory:');
  migrate(db);
  const repository = new SqliteMeetingRepository(db);
  const clock = new FakeClock(initialTime);
  const ids = { uuid: randomUUID, slug: deviceKey, token: deviceKey, participantIdentity: randomUUID };
  const media = new FakeMediaService();
  const passwords: PasswordHasher = {
    async hash(password) { return 'hash:' + password; },
    async verify(hash, password) { return hash === 'hash:' + password; }
  };
  const mutex = new KeyedMutex();
  const meetings = new MeetingService({ repository, media: legacyMeetingMediaBridge(media), passwords, clock, ids, config, mutex });
  const hosts = new HostApplicationService({ repository, meetings, media, passwords, clock, ids, config, mutex });
  const participants = new ParticipantApplicationService({ repository, media, clock, ids, config });
  const accounts = new AccountService(new SqliteAccountRepository(db), passwords, clock);
  accounts.bootstrapAdmin('hash:' + adminCredentials.password);
  const p2pPunch = { directSocket: false, witnessUrl: 'stun:localhost:' + witnessPort,
    stunUrls: ['stun:example.test:3478', 'stun:alternate-one.test:3478', 'stun:alternate-one.test:3480',
      'stun:alternate-two.test:3478'] };
  const app = await buildApp({ config: { ...config, p2pPunch }, meetings, hosts, accounts, participants, media, webhooks: { async handle() {} } });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const sockets: WebSocket[] = [];

  function request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, cookie?: string, headers?: Record<string, string>) {
    return app.inject({ method, url, payload, headers: { origin, ...(cookie && { cookie }), ...headers } });
  }

  async function invite(admin: SignedIn): Promise<{ code: string; expiresAt: number }> {
    const response = await request('POST', '/api/v1/account/invitations', undefined, admin.cookie);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  }

  async function device(owner: SignedIn, platform: PersonalDevice['platform'], key: string): Promise<PersonalDevice> {
    const response = await request('PUT', devicePath + '/current', { key, platform, label: platform + ' device' }, owner.cookie);
    expect(response.statusCode, response.body).toBe(200);
    return response.json().device;
  }

  async function open(cookie?: string, requestOrigin: string | null = origin, punch = false, handover = false, qualityHandover = false,
    resume = false, diagnostics = false, hevc?: { send?: boolean; receive?: boolean }, rtpLoss = false, ipv6Status = false,
    nativeStartupErrors = false) {
    const messages: PersonalServerMessage[] = [];
    const url = new URL('/api/v1/personal/signal', 'ws://127.0.0.1:' + port);
    if (punch) url.searchParams.set('punch', '1');
    if (handover) url.searchParams.set('handover', '1');
    if (qualityHandover) url.searchParams.set('quality-handover', '1');
    if (resume) url.searchParams.set('resume', '1');
    if (diagnostics) url.searchParams.set('diagnostics', '1');
    if (rtpLoss) url.searchParams.set('rtp-loss', '1');
    if (ipv6Status) url.searchParams.set('ipv6-status', '1');
    if (nativeStartupErrors) url.searchParams.set('native-startup-errors', '1');
    if (hevc?.send) url.searchParams.set('hevc-dc-send', '1');
    if (hevc?.receive) url.searchParams.set('hevc-dc-receive', '1');
    const socket = new WebSocket(url, {
      headers: { ...(requestOrigin && { origin: requestOrigin }), ...(cookie && { cookie }) }
    });
    sockets.push(socket);
    socket.on('message', raw => messages.push(JSON.parse(String(raw))));
    const closed = new Promise<number>(resolve => socket.once('close', resolve));
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    return {
      closed,
      drop() { socket.terminate(); },
      messages,
      send(message: object) { socket.send(JSON.stringify(message)); },
      hasMessage: (type: PersonalServerMessage['type']) => messages.some(message => message.type === type),
      next: <T extends PersonalServerMessage['type']>(type: T) => vi.waitFor(() => {
        const index = messages.findIndex(message => message.type === type);
        expect(index, 'websocket frame ' + type).toBeGreaterThanOrEqual(0);
        return messages.splice(index, 1)[0] as Extract<PersonalServerMessage, { type: T }>;
      })
    };
  }

  return {
    app, clock, request, invite, device, open,
    async login(): Promise<SignedIn> {
      const response = await request('POST', '/api/v1/account/login', adminCredentials);
      expect(response.statusCode, response.body).toBe(200);
      return { account: response.json().account, cookie: cookiePair(response.headers['set-cookie']) };
    },
    async register(admin: SignedIn, username: string): Promise<SignedIn> {
      const inviteCode = (await invite(admin)).code;
      const response = await request('POST', '/api/v1/account/register', { inviteCode, username, password: memberPassword });
      expect(response.statusCode, response.body).toBe(200);
      return { account: response.json().account, cookie: cookiePair(response.headers['set-cookie']) };
    },
    async connect(owner: SignedIn, platform: PersonalDevice['platform'], acceptsControl = platform === 'windows', key = deviceKey(),
      punch = false, handover = false, qualityHandover = false, resume = false, diagnostics = false,
      hevc?: { send?: boolean; receive?: boolean }, rtpLoss = false, ipv6Status = false, nativeStartupErrors = false) {
      const enrolled = await device(owner, platform, key);
      const connection = await open(owner.cookie, origin, punch, handover, qualityHandover, resume, diagnostics,
        hevc, rtpLoss, ipv6Status, nativeStartupErrors);
      connection.send({ type: 'hello', deviceId: enrolled.id, key, acceptsControl });
      const ready = await connection.next('ready');
      return { ...connection, device: enrolled, key, ready };
    },
    async close() {
      for (const socket of sockets) socket.terminate();
      await app.close();
      db.close();
    }
  };
}

interface SignedIn { account: PersonalAccount; cookie: string }
type TestDevice = Awaited<ReturnType<Awaited<ReturnType<typeof createFixture>>['connect']>>;

function deviceKey(): string { return randomBytes(32).toString('base64url'); }

function cookiePair(setCookie: string | string[] | undefined): string {
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (!header) throw new Error('Expected Set-Cookie header');
  return header.split(';', 1)[0];
}

async function startPersonalSession(host: TestDevice, viewer: TestDevice, relayOnly = true) {
  viewer.send({ type: 'connect', targetId: host.device.id, relayOnly });
  const [hostMessage, viewerMessage] = await Promise.all([host.next('session'), viewer.next('session')]);
  if (hostMessage.role !== 'host' || viewerMessage.role !== 'viewer') throw new Error('Wrong signaling roles');
  expect(hostMessage.sessionId).toBe(viewerMessage.sessionId);
  return { host: hostMessage, viewer: viewerMessage };
}
