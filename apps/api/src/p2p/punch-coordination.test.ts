import type { P2pClientMessage, P2pPunchGroup, P2pPunchServerMessage } from '@meeting/contracts';
import { P2P_PUNCH_SYNC_ATTRIBUTE, P2P_PUNCH_SYNC_TIMEOUT_MS, type PunchSyncStep } from '@meeting/contracts';
import { createHmac } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { P2pRoomRegistry, type P2pSocket } from './room-registry.js';
import { P2pSignalingSession } from './signaling-session.js';
import { publicIp, PunchWitness } from './punch-witness.js';

const stunUrls = ['stun:a.test:3478', 'stun:b.test:3478', 'stun:c.test:3478'];
const firstIp = '11.22.33.44';
const secondIp = '44.33.22.11';
const ipv6 = '2400::1';
type Start = Extract<P2pPunchServerMessage, { type: 'punch-start' }>;
const group = (ip: string, proof?: string): P2pPunchGroup => ({
  id: 'interface.1', family: ip.includes(':') ? 6 : 4,
  samples: [0, 1, 2].map(server => ({ server, ip, port: 47000 + server * 4 })), proof
});
function bindingRequest(token: string) {
  const packet = Buffer.alloc(88);
  packet.writeUInt16BE(1); packet.writeUInt16BE(68, 2); packet.writeUInt32BE(0x2112a442, 4);
  Buffer.from('010203040506070809101112', 'hex').copy(packet, 8);
  packet.writeUInt16BE(6, 20); packet.writeUInt16BE(64, 22); packet.write(token, 24);
  return packet;
}
function fixture(witness?: PunchWitness, audit?: (entry: unknown) => void, syncAudit?: Parameters<P2pRoomRegistry['configurePunch']>[3]) {
  const registry = new P2pRoomRegistry();
  registry.configurePunch(stunUrls, witness, audit, syncAudit);
  const share = 'publisher';
  function join(id: string, observedIp?: string, slug = 'meeting', routeHandover = false, qualityHandover = false) {
    let valid = true;
    const messages: P2pPunchServerMessage[] = [];
    const socket: P2pSocket = { send(raw) { messages.push(JSON.parse(raw)); }, close() {}, on() {} };
    const session = new P2pSignalingSession({ registry, slug, identity: id, observedIp, socket, nickname: id, routeHandover, qualityHandover,
      getShareIdentity: () => share, isSessionActive: () => valid });
    session.start();
    return { session, id, messages, revoke() { valid = false; },
      send: (message: P2pClientMessage) => session.handleMessage(JSON.stringify(message)),
      starts: () => messages.filter(m => m.type === 'punch-start'),
      peers: () => messages.filter(m => m.type === 'punch-peer'),
      stops: () => messages.filter(m => m.type === 'punch-stop') };
  }
  const pub = join(share, firstIp), viewer = join('viewer', secondIp);
  function negotiate(to = viewer, generation = 'g1', enhanced = true) {
    pub.send({ type: 'offer', to: to.id, generation, punch: true, sdp: 'offer' });
    to.send({ type: 'answer', to: pub.id, generation, ...(enhanced && { punch: true }), sdp: 'answer' });
    return to.starts().at(-1)!;
  }
  function samples(from: typeof pub, to: typeof pub, start: Start, groups: P2pPunchGroup[]) {
    from.send({ type: 'punch-samples', to: to.id, sessionId: start.sessionId, generation: start.generation, groups });
  }
  return { registry, pub, viewer, join, negotiate, samples };
}

describe('authenticated punch signaling', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('accepts independently verified exits and records both DCUtR outcomes without forwarding measurements', () => {
    const key = Buffer.from(Array.from({length:32}, (_, i) => i));
    const witness = new PunchWitness('stun:local.test:3479', {host:'dual.test', key, ipv4Address:'11.12.13.14'});
    const audit = vi.fn();
    const {pub, viewer, samples} = fixture(witness, undefined, audit);
    const sdp = 'v=0\r\na=x-babagan-punch-sync:1\r\na=x-babagan-punch-paths:1\r\nm=video';
    const generation = 'multi';
    pub.send({type:'offer',to:viewer.id,generation,sdp,punch:true});
    viewer.send({type:'answer',to:pub.id,generation,sdp,punch:true});
    const start = pub.starts()[0], sessionId = start.sessionId;
    expect(start.witness?.ipv4Url).toBe('stun:11.12.13.14:3479');
    const ticket = start.witness!.token;
    const proof = createHmac('sha256',key).update('babagan/v4-receipt/1\0').update(Buffer.from(ticket,'hex'))
      .update(Buffer.from([51,52,53,54,175,200])).digest('base64url');
    const local = witness.response(bindingRequest(ticket), {address:'66.55.44.33',port:41000})!;
    const remote = {id:'polo',family:4 as const,proof,proofPort:45000,samples:[{server:2,ip:'51.52.53.54',port:45000}]};
    expect(witness.verifies(ticket,'51.52.53.54',proof,45000)).toBe(true);
    expect(witness.verifies(ticket,'51.52.53.54',proof,45001)).toBe(false);
    expect(witness.verifies(ticket,'51.52.53.55',proof,45000)).toBe(false);
    expect(witness.verifies(viewer.starts()[0].witness!.token,'51.52.53.54',proof,45000)).toBe(false);
    samples(pub,viewer,start,[group('66.55.44.33',local.toString('ascii',36,79)),remote,{...remote,id:'bad',proofPort:45001}]);
    samples(viewer,pub,start,[group(secondIp)]);
    expect(viewer.peers()[0].groups.map(g=>g.id)).toEqual(['interface.1','polo']);
    expect(pub.peers()[0].localIds).toEqual(['interface.1','polo']);
    expect(viewer.peers()[0].syncReport).toBe(1);
    expect(viewer.peers()[0].groups[1]).not.toHaveProperty('proof');
    expect(witness.verifies(ticket,'51.52.53.54',proof,45000)).toBe(false);
    for(const step of ['connect','accept','sync'] as const) {
      (step === 'accept' ? viewer : pub).send({type:'punch-sync',to:step === 'accept' ? pub.id : viewer.id,sessionId,generation,step});
    }
    const event = {type:'punch-sync-result' as const,sessionId,generation,round:1, cooldownMs:8000,startMs:150};
    for (let n=0;n<2;n++) {
      pub.send({...event,to:viewer.id,outcome:'initiator',rttMs:100,delayMs:50});
      viewer.send({...event,to:pub.id,outcome:'responder',delayMs:0});
    }
    const data = audit.mock.calls.map(call => call[2]);
    expect(data.map(item => item.step)).toEqual(['ready','connect','accept','sync','started','started']);
    expect(data[0]).toMatchObject({ipv4Pairs:2, hostExits:2, viewerExits:1});
    expect(data[4]).toMatchObject({role:'host',outcome:'initiator',rttMs:100,delayMs:50,round:1,cooldownMs:8000});
    expect(JSON.stringify(data)).not.toContain('51.52.53.54');
    expect(JSON.stringify(data)).not.toContain(ticket);
  });

  function syncFixture(offer = true, answer = true) {
    const { pub, viewer, samples } = fixture();
    const sdp = (enabled: boolean) => 'v=0\r\n' + (enabled ? P2P_PUNCH_SYNC_ATTRIBUTE + '\r\n' : '') + 'm=video';
    const generation = 'sync-1';
    pub.send({ type: 'offer', generation, to: viewer.id, sdp: sdp(offer), punch: true });
    viewer.send({ type: 'answer', generation, to: pub.id, sdp: sdp(answer), punch: true });
    const start = viewer.starts()[0];
    const verified = () => {
      samples(pub, viewer, start, [group(firstIp)]);
      samples(viewer, pub, start, [group(secondIp)]);
    };
    const step = (sender: typeof pub, step: PunchSyncStep, sessionId = start.sessionId) =>
      sender.send({ type: 'punch-sync', generation, sessionId, step, to: sender === pub ? viewer.id : pub.id });
    const received = (peer: typeof pub) => peer.messages.filter(m => m.type === 'punch-sync');
    return { pub, viewer, verified, step, received, start };
  }

  it('relays each DCUtR step once, only for the authorized roles after address verification', () => {
    const { pub, viewer, verified, step, received, start } = syncFixture();
    step(pub, 'connect');
    expect(received(viewer)).toEqual([]);
    verified();
    for (const peer of [pub, viewer]) expect(peer.peers()[0].sync).toBe(1);
    step(viewer, 'connect');
    step(pub, 'sync');
    step(pub, 'connect', '00000000-0000-0000-0000-000000000000');
    expect(received(viewer)).toEqual([]);
    step(pub, 'connect');
    step(pub, 'connect');
    step(pub, 'accept');
    step(viewer, 'accept');
    step(viewer, 'sync');
    step(pub, 'sync');
    step(pub, 'sync');
    const envelope = { type: 'punch-sync', sharer: pub.id, viewer: viewer.id,
      sessionId: start.sessionId, generation: start.generation };
    expect(received(viewer)).toEqual([{...envelope, step: 'connect'}, {...envelope, step: 'sync'}]);
    expect(received(pub)).toEqual([{...envelope, step: 'accept'}]);
  });

  it.each([[true, false], [false, true], [false, false]])('leaves old wire format intact for %s / %s', (offer, answer) => {
    const { pub, viewer, verified, step, received } = syncFixture(offer, answer);
    verified();
    for (const peer of [pub, viewer]) expect(peer.peers()[0]).not.toHaveProperty('sync');
    step(pub, 'connect');
    expect(received(viewer)).toEqual([]);
  });

  it.each(['timeout', 'cancel', 'replace', 'revoke'])('drops late DCUtR frames after %s', reason => {
    const { pub, viewer, verified, step, received, start } = syncFixture();
    verified();
    step(pub, 'connect');
    if (reason === 'timeout') vi.advanceTimersByTime(P2P_PUNCH_SYNC_TIMEOUT_MS + 1);
    if (reason === 'cancel') pub.send({ type: 'punch-cancel', sessionId: start.sessionId, generation: start.generation, to: viewer.id });
    if (reason === 'replace') pub.send({ type: 'offer', generation: 'new', to: viewer.id, punch: true, sdp: 'v=0' });
    if (reason === 'revoke') pub.revoke();
    step(viewer, 'accept');
    expect(received(pub)).toEqual([]);
    if (reason === 'timeout') expect(pub.stops()).toEqual([]);
  });

  it('exposes only per-family counts to meeting diagnostics, even when IPv6 is rejected', () => {
    const audit = vi.fn();
    const {pub,viewer,negotiate,samples} = fixture(undefined,audit);
    const start = negotiate(viewer, 'share-abcdefabcdefabcdefabcdefabcdefab-42');
    samples(pub,viewer,start,[group(firstIp),{id:'v6',family:6,host:true,samples:[{server:-1,ip:ipv6,port:45000}]}]);
    expect(audit.mock.calls).toEqual([[{
      viewerLinkKey:'abcdefabcdefabcdefabcdefabcdefab',role:'host',
      submitted:{ipv4:1,ipv6:1},verified:{ipv4:1,ipv6:0}
    }]]);
  });

  it('accepts a VPS receipt only for the exact active IPv6 host and retains IPv4 local validation', () => {
    const key = Buffer.from(Array.from({length: 32}, (_, i) => i));
    const witness = new PunchWitness('stun:local.test:3479', { host: 'dual.test', key });
    expect(witness.url).toBe('stun:dual.test:3479');
    const ticket = witness.issue();
    const raw = Buffer.from(ticket, 'hex');
    expect(raw.readUInt32BE()).toBe(Math.floor(Date.now() / 1000) + 30);
    expect(raw.subarray(16)).toEqual(createHmac('sha256', key).update('babagan/v6-ticket/1\0')
      .update(raw.subarray(0, 16)).digest().subarray(0, 16));
    const proof = createHmac('sha256', key).update('babagan/v6-receipt/1\0').update(raw)
      .update(Buffer.from('24000000000000000000000000000005afc8', 'hex')).digest('base64url');
    expect(witness.verifies(ticket, '2400::5', proof, 45000)).toBe(true);
    expect(witness.verifies(ticket, '2400::5', proof, 45001)).toBe(false);
    expect(witness.verifies(ticket, '2400::6', proof, 45000)).toBe(false);
    expect(witness.verifies(ticket, '2400::5', proof)).toBe(false);
    expect(witness.verifies(witness.issue(), '2400::5', proof, 45000)).toBe(false);
    const v4 = witness.response(bindingRequest(ticket), {address:firstIp,port:42000})!;
    expect(witness.verifies(ticket, firstIp, v4.toString('ascii',36,79))).toBe(true);
    witness.revoke(ticket);
    expect(witness.verifies(ticket, '2400::5', proof, 45000)).toBe(false);
  });

  it('restricts an explicitly marked IPv6 comparison to verified IPv6 host ports on both peers', () => {
    const witness = new PunchWitness('stun:local.test:3479');
    const {pub: host,viewer: guest,join,samples} = fixture(witness);
    const pub = join(host.id, firstIp, 'meeting', true, true);
    const viewer = join(guest.id, secondIp, 'meeting', true, true);
    const attempt = '99101010-a101-4101-8101-010101010102';
    pub.send({type:'offer',to:viewer.id,generation:'base',sdp:'v=0\na=x-babagan-handover:1\na=x-babagan-handover-quality:1\nm=video'});
    viewer.send({type:'answer',to:pub.id,generation:'base',sdp:'answer'});
    viewer.send({type:'route-handover',to:pub.id,action:'prepare',generation:'base',route:'ipv6-direct',qualityProbe:true,attemptId:attempt});
    const sdp='v=0\na=x-babagan-punch-sync:1\na=x-babagan-handover-from:base\na=x-babagan-handover-attempt:'+attempt+
      '\na=x-babagan-ice-route:ipv6-direct\na=x-babagan-ipv6-punch:1\nm=video';
    pub.send({type:'offer',to:viewer.id,generation:'alt',sdp,punch:true});
    viewer.send({type:'answer',to:pub.id,generation:'alt',sdp:'v=0\na=x-babagan-punch-sync:1\nm=video',punch:true});
    expect(viewer.starts()).toHaveLength(1);
    for(const [who,to,v4,v6] of [[pub,viewer,firstIp,'2400::1'],[viewer,pub,secondIp,'2400::2']] as const) {
      const start=who.starts()[0];
      const reply=witness.response(bindingRequest(start.witness!.token),{address:v6,port:46000})!;
      samples(who,to,start,[group(v4),{id:'v6',family:6,host:true,proof:reply.toString('ascii',48,91),
        samples:[{server:-1,ip:v6,port:46000}]}]);
    }
    for(const who of [pub,viewer]){
      expect(who.peers()[0].localIds).toEqual(['v6']);
      expect(who.peers()[0].sync).toBeUndefined();
      expect(who.peers()[0].groups.map(g=>g.family)).toEqual([6]);
    }
  });

  it('keeps both families in Auto but restricts a parallel IPv4 retry to IPv4 on both peers', () => {
    const witness = new PunchWitness('stun:dual.test:3479');
    const { pub: host, viewer: guest, join, samples } = fixture(witness);
    const pub = join(host.id, firstIp, 'meeting', true);
    const viewer = join(guest.id, secondIp, 'meeting', true);
    pub.send({ type: 'offer', to: viewer.id, generation: 'auto', punch: true, sdp: 'v=0\na=x-babagan-handover:1\nm=video' });
    viewer.send({ type: 'answer', to: pub.id, generation: 'auto', punch: true, sdp: 'answer' });
    viewer.send({ type: 'route-handover', to: pub.id, action: 'prepare', generation: 'auto', route: 'ipv4-direct' });
    pub.send({ type: 'offer', to: viewer.id, generation: 'v4', punch: true,
      sdp: 'v=0\na=x-babagan-handover-from:auto\na=x-babagan-ice-route:ipv4-direct\nm=video' });
    viewer.send({ type: 'answer', to: pub.id, generation: 'v4', punch: true, sdp: 'answer' });

    for (const [who, to, v4, v6] of [[pub, viewer, firstIp, '2400::1'], [viewer, pub, secondIp, '2400::2']] as const) {
      for (const start of who.starts()) {
        const reply = witness.response(bindingRequest(start.witness!.token), { address: v6, port: 46000 })!;
        samples(who, to, start, [{ id: 'v6', family: 6, host: true, proof: reply.toString('ascii', 48, 91),
          samples: [{ server: -1, ip: v6, port: 46000 }] }, group(v4)]);
      }
    }
    for (const who of [pub, viewer]) {
      expect(who.peers().map(m => [m.generation, m.localIds, m.groups.map(g => g.family)])).toEqual([
        ['auto', ['v6', 'interface.1'], [6, 4]], ['v4', ['interface.1'], [4]]
      ]);
    }
  });

  it('keeps Auto punch alive during TURN negotiation and fences discarded generations after selection', () => {
    const { pub: legacyPub, viewer: legacyViewer, join, samples } = fixture();
    const pub = join(legacyPub.id, firstIp, 'meeting', true);
    const viewer = join(legacyViewer.id, secondIp, 'meeting', true);
    const outsider = join('outsider', firstIp, 'meeting', true);
    expect(pub.messages[0]).toMatchObject({ type: 'welcome', routeHandover: true });
    pub.send({ type: 'offer', to: viewer.id, generation: 'auto', punch: true, sdp: 'v=0\r\na=x-babagan-handover:1\r\nm=video' });
    viewer.send({ type: 'answer', to: pub.id, generation: 'auto', punch: true, sdp: 'answer' });
    const start = viewer.starts()[0];
    outsider.send({ type: 'route-handover', to: pub.id, action: 'prepare', generation: 'auto', route: 'turn' });
    expect(pub.messages).not.toContainEqual(expect.objectContaining({ type: 'route-handover' }));
    viewer.send({ type: 'route-handover', to: pub.id, action: 'prepare', generation: 'auto', route: 'turn' });
    expect(pub.messages.at(-1)).toEqual({ type: 'route-handover', from: viewer.id, action: 'prepare', generation: 'auto', route: 'turn' });
    pub.send({ type: 'offer', to: viewer.id, generation: 'relay', sdp: 'v=0\r\na=x-babagan-handover-from:auto\r\na=x-babagan-ice-route:turn\r\nm=video' });
    viewer.send({ type: 'answer', to: pub.id, generation: 'relay', sdp: 'answer' });
    viewer.send({ type: 'route-handover', to: pub.id, action: 'select', generation: 'relay', keepProbing: true });
    expect(viewer.stops()).toHaveLength(0);
    samples(viewer, pub, start, [group(secondIp)]);
    samples(pub, viewer, start, [group(firstIp)]);
    expect(viewer.peers()).toHaveLength(1);
    viewer.send({ type: 'route-handover', to: pub.id, action: 'select', generation: 'auto' });
    expect(pub.messages.at(-1)).toMatchObject({ type: 'route-handover', generation: 'auto' });
    const forwarded = pub.messages.length;
    viewer.send({ type: 'ice', to: pub.id, generation: 'relay', candidate: 'stale' });
    viewer.send({ type: 'route-handover', to: pub.id, action: 'select', generation: 'relay' });
    expect(pub.messages).toHaveLength(forwarded);
    const rejoined = join(viewer.id, secondIp, 'meeting', true);
    rejoined.send({ type: 'route-handover', to: pub.id, action: 'select', generation: 'auto' });
    expect(pub.messages.at(-1)).toMatchObject({ type: 'peer-joined' });
  });

  it('starts an independent supplemental punch and stops the old generation only after selection', () => {
    const { pub: legacyPub, viewer: legacyViewer, join, samples } = fixture();
    const pub = join(legacyPub.id, firstIp, 'meeting', true);
    const viewer = join(legacyViewer.id, secondIp, 'meeting', true);
    pub.send({ type: 'offer', to: viewer.id, generation: 'auto', punch: true, sdp: 'v=0\na=x-babagan-handover:1\nm=video' });
    viewer.send({ type: 'answer', to: pub.id, generation: 'auto', punch: true, sdp: 'answer' });
    viewer.send({ type: 'route-handover', to: pub.id, action: 'prepare', generation: 'auto', route: 'ipv4-direct' });
    pub.send({ type: 'offer', to: viewer.id, generation: 'ipv4', punch: true, sdp: 'v=0\na=x-babagan-handover-from:auto\nm=video' });
    viewer.send({ type: 'answer', to: pub.id, generation: 'ipv4', punch: true, sdp: 'answer' });
    const [initial, alternative] = viewer.starts();
    expect(initial.sessionId).not.toBe(alternative.sessionId);
    expect(viewer.stops()).toHaveLength(0);
    viewer.send({ type: 'route-handover', to: pub.id, action: 'select', generation: 'ipv4' });
    expect(viewer.stops()).toEqual([expect.objectContaining({ sessionId: initial.sessionId, reason: 'route-selected' })]);
    samples(viewer, pub, initial, [group(secondIp)]);
    samples(pub, viewer, initial, [group(firstIp)]);
    expect(viewer.peers()).toHaveLength(0);
    samples(viewer, pub, alternative, [group(secondIp)]);
    samples(pub, viewer, alternative, [group(firstIp)]);
    expect(viewer.peers()).toHaveLength(1);
  });

  it('rejects an unseen late offer from the previous retry on the same TURN anchor', () => {
    const { pub: legacyPub, viewer: legacyViewer, join } = fixture();
    const pub = join(legacyPub.id, firstIp, 'meeting', true);
    const viewer = join(legacyViewer.id, secondIp, 'meeting', true);
    const roundTwo = '99101010-a101-4101-8101-010101010102';
    const roundThree = '99101010-a101-4101-8101-010101010103';
    pub.send({ type: 'offer', to: viewer.id, generation: 'turn', sdp: 'v=0\na=x-babagan-handover:1\na=x-babagan-ice-route:turn\nm=video' });
    viewer.send({ type: 'answer', to: pub.id, generation: 'turn', sdp: 'answer' });

    viewer.send({ type: 'route-handover', to: pub.id, action: 'prepare', generation: 'turn', route: 'ipv4-direct', attemptId: roundTwo });
    viewer.send({ type: 'route-handover', to: pub.id, action: 'select', generation: 'turn' });
    viewer.send({ type: 'route-handover', to: pub.id, action: 'prepare', generation: 'turn', route: 'ipv4-direct', attemptId: roundThree });
    const before = viewer.messages.length;
    const sendOffer = (generation: string, attemptId: string) => pub.send({
      type: 'offer', to: viewer.id, generation, punch: true,
      sdp: `v=0\na=x-babagan-handover-from:turn\na=x-babagan-handover-attempt:${attemptId}\nm=video`
    });
    sendOffer('late-round-two', roundTwo);
    expect(viewer.messages).toHaveLength(before);
    sendOffer('current-round-three', roundThree);
    expect(viewer.messages.at(-1)).toMatchObject({ type: 'offer', generation: 'current-round-three' });
    viewer.send({ type: 'answer', to: pub.id, generation: 'current-round-three', punch: true, sdp: 'answer' });
    expect(viewer.starts()).toEqual([expect.objectContaining({ generation: 'current-round-three' })]);
  });

  it('binds a direct quality handover to the capable pair, requested family and current attempt', () => {
    const { pub: legacyPub, viewer: legacyViewer, join } = fixture();
    const pub = join(legacyPub.id, firstIp, 'meeting', true, true);
    const viewer = join(legacyViewer.id, secondIp, 'meeting', true, true);
    const outsider = join('outsider', secondIp, 'meeting', true);
    const base = 'v=0\na=x-babagan-handover:1\na=x-babagan-handover-quality:1\nm=video';
    const direct = 'candidate:1 1 udp 2130706431 2400::1 51000 typ host';
    const relay = 'candidate:2 1 udp 2130706431 2400::2 51000 typ relay';
    const attempt = '99101010-a101-4101-8101-010101010102';
    const prepare = { type: 'route-handover', to: pub.id, action: 'prepare', generation: 'base',
      route: 'ipv6-direct', qualityProbe: true, attemptId: attempt } as const;
    const directFrame = { type: 'ice', generation: 'ipv6', candidate: JSON.stringify({ candidate: direct }) } as const;
    expect(pub.messages[0]).toMatchObject({ type: 'welcome', qualityHandover: true });
    expect(outsider.messages[0]).not.toHaveProperty('qualityHandover');
    pub.send({ type: 'offer', to: viewer.id, generation: 'base', sdp: base });
    pub.send({ type: 'offer', to: outsider.id, generation: 'base', sdp: base });
    outsider.send({ type: 'answer', to: pub.id, generation: 'base', sdp: 'answer' });
    viewer.send({ type: 'answer', to: pub.id, generation: 'base', sdp: 'answer' });
    outsider.send(prepare);
    viewer.send({ ...prepare, attemptId: undefined });
    viewer.send({ ...prepare, route: 'turn' });
    expect(pub.messages).not.toContainEqual(expect.objectContaining({ type: 'route-handover' }));
    viewer.send(prepare);
    expect(pub.messages.at(-1)).toMatchObject({ from: viewer.id, route: 'ipv6-direct', qualityProbe: true, attemptId: attempt });

    const offer = (generation: string, route: string, attemptId = attempt, candidate = direct, punch?: true) =>
      pub.send({ type: 'offer', to: viewer.id, generation, punch,
        sdp: `v=0\na=x-babagan-handover-from:base\na=x-babagan-handover-attempt:${attemptId}\na=x-babagan-ice-route:${route}\nm=video\na=${candidate}\n` });
    const beforeOffers = viewer.messages.length;
    offer('wrong-family', 'ipv4-direct');
    offer('wrong-attempt', 'ipv6-direct', attempt.replace(/2$/, '3'));
    offer('relayed', 'ipv6-direct', attempt, relay);
    offer('punched', 'ipv6-direct', attempt, direct, true);
    pub.send({ ...directFrame, to: viewer.id, generation: 'wrong-attempt' });
    expect(viewer.messages).toHaveLength(beforeOffers);
    offer('ipv6', 'ipv6-direct');
    expect(viewer.messages.at(-1)).toMatchObject({ type: 'offer', generation: 'ipv6' });
    pub.send({ type: 'answer', to: viewer.id, generation: 'ipv6', sdp: `v=0\nm=video\na=${direct}\n` });
    expect(viewer.messages.at(-1)).toMatchObject({ type: 'offer', generation: 'ipv6' });

    const beforeAnswer = pub.messages.length;
    viewer.send({ type: 'answer', to: pub.id, generation: 'ipv6', sdp: `v=0\nm=video\na=${relay}\n` });
    viewer.send({ ...directFrame, to: pub.id, candidate: relay });
    expect(pub.messages).toHaveLength(beforeAnswer);
    viewer.send({ type: 'answer', to: pub.id, generation: 'ipv6', sdp: `v=0\nm=video\na=${direct}\n` });
    viewer.send({ ...directFrame, to: pub.id });
    expect(pub.messages.at(-1)).toMatchObject({ type: 'ice', generation: 'ipv6', candidate: directFrame.candidate });
    pub.send({ ...directFrame, to: viewer.id, candidate: relay });
    expect(viewer.messages.at(-1)).toMatchObject({ type: 'offer', generation: 'ipv6' });
    pub.send({ ...directFrame, to: viewer.id });
    expect(viewer.messages.at(-1)).toMatchObject({ type: 'ice', generation: 'ipv6', candidate: directFrame.candidate });
    expect(viewer.starts()).toHaveLength(0);
  });

  it('permits only authenticated punch candidates in a native-only quality negotiation', () => {
    const { pub: legacyPub, viewer: legacyViewer, join } = fixture();
    const pub = join(legacyPub.id, firstIp, 'meeting', true, true);
    const viewer = join(legacyViewer.id, secondIp, 'meeting', true, true);
    const attemptId = '99101010-a101-4101-8101-010101010102';
    const prepare = { type: 'route-handover', to: pub.id, action: 'prepare', generation: 'base', route: 'ipv4-direct',
      qualityProbe: true, nativeOnly: true, attemptId } as const;
    pub.send({ type: 'offer', to: viewer.id, generation: 'base',
      sdp: 'v=0\na=x-babagan-handover:1\na=x-babagan-handover-quality:1\nm=video' });
    viewer.send({ type: 'answer', to: pub.id, generation: 'base', sdp: 'answer' });
    const beforePrepare = pub.messages.length;
    viewer.send({ ...prepare, route: 'ipv6-direct' });
    viewer.send({ ...prepare, qualityProbe: undefined });
    expect(pub.messages).toHaveLength(beforePrepare);
    viewer.send(prepare);
    expect(pub.messages.at(-1)).toMatchObject({ type: 'route-handover', qualityProbe: true, nativeOnly: true });
    const sdp = `v=0\na=x-babagan-handover-from:base\na=x-babagan-handover-attempt:${attemptId}\n`
      + 'a=x-babagan-ice-route:ipv4-direct\na=x-babagan-handover-native-only:1\nm=video\n';
    const candidate = 'candidate:1 1 udp 2130706431 192.0.2.1 51000 typ host';
    const offer = { type: 'offer', to: viewer.id, generation: 'probe', sdp, punch: true } as const;
    const beforeOffer = viewer.messages.length;
    pub.send({ ...offer, generation: 'regular', sdp: sdp + 'a=' + candidate + '\n' });
    pub.send({ ...offer, generation: 'unenhanced', punch: undefined });
    expect(viewer.messages).toHaveLength(beforeOffer);
    pub.send(offer);
    expect(viewer.messages.at(-1)).toMatchObject({ type: 'offer', generation: 'probe', punch: true });
    const answer = { type: 'answer', to: pub.id, generation: 'probe', punch: true, sdp: 'answer' } as const;
    const beforeAnswer = pub.messages.length;
    viewer.send({ ...answer, sdp: 'v=0\nm=video\na=end-of-candidates\n' });
    viewer.send({ type: 'ice', to: pub.id, generation: 'probe', candidate });
    pub.send({ type: 'ice', to: viewer.id, generation: 'probe', candidate });
    expect(viewer.messages).toHaveLength(beforeOffer + 1);
    expect(pub.messages).toHaveLength(beforeAnswer);
    viewer.send(answer);
    expect(viewer.starts()).toEqual([expect.objectContaining({ generation: 'probe' })]);
    viewer.send({ type: 'route-handover', to: pub.id, action: 'select', generation: 'base' });
    const beforeReplay = pub.messages.length;
    viewer.send(prepare);
    expect(pub.messages).toHaveLength(beforeReplay);
  });

  it('waits for matching offer/answer capabilities and a direct-capable route', () => {
    const { pub, viewer, negotiate } = fixture();
    negotiate(viewer, 'old', false);
    pub.send({ type: 'offer', to: viewer.id, generation: 'relay', punch: true, sdp: 'v=0\r\na=x-babagan-ice-route:turn\r\nm=video' });
    viewer.send({ type: 'answer', to: pub.id, generation: 'relay', punch: true, sdp: 'answer' });
    expect(pub.starts()).toHaveLength(0);
    negotiate(viewer, 'enhanced');
    expect(pub.starts()).toHaveLength(1);
    expect(pub.starts()[0]).toEqual(viewer.starts()[0]);
    viewer.send({ type: 'answer', to: pub.id, generation: 'enhanced', punch: true, sdp: 'again' });
    expect(pub.starts()).toHaveLength(1);
  });

  it('drops an unsolicited enhanced answer and an enhanced offer missing its generation', () => {
    const { pub, viewer } = fixture();
    viewer.send({ type: 'answer', to: pub.id, generation: 'never-offered', punch: true, sdp: 'answer' });
    pub.send({ type: 'offer', to: viewer.id, punch: true, sdp: 'offer' });
    expect(pub.messages.filter(m => String(m.type) === 'answer')).toHaveLength(0);
    expect(viewer.messages.filter(m => String(m.type) === 'offer')).toHaveLength(0);
  });

  it('forwards one verified batch per participant only after both submit, and isolates viewers and meetings', () => {
    const { pub, viewer, join, negotiate, samples } = fixture();
    const third = join('third', '66.55.44.33'), otherRoom = join(viewer.id, secondIp, 'other-room');
    const start = negotiate(), independent = negotiate(third);
    expect(start.sessionId).not.toBe(independent.sessionId);
    expect(start.secret).not.toBe(independent.secret);
    samples(third, pub, start, [group('66.55.44.33')]);
    samples(otherRoom, pub, start, [group(secondIp)]);
    samples(pub, viewer, start, [group(firstIp), { ...group('66.55.44.33'), id: 'unproven' }]);
    expect(viewer.peers()).toHaveLength(0);
    samples(viewer, pub, start, [{ ...group(secondIp), samples: [
      ...group(secondIp).samples, { ip: firstIp, server: 4, port: 1234 }, { ip: secondIp, server: 2, port: 1234 }
    ] }]);
    expect(pub.peers()).toHaveLength(1);
    expect(pub.peers()[0].groups).toEqual([group(secondIp)]);
    expect(pub.peers()[0].localIds).toEqual(['interface.1']);
    expect(viewer.peers()[0].groups).toEqual([group(firstIp)]);
    samples(pub, viewer, start, [group(firstIp)]);
    expect(pub.peers()).toHaveLength(1);
    expect(third.peers()).toHaveLength(0);
  });

  it('stops an unproven IP and leaves the other viewer intact', () => {
    const { pub, viewer, join, negotiate, samples } = fixture();
    const third = join('third', '66.55.44.33');
    const start = negotiate(), independent = negotiate(third);
    samples(pub, viewer, start, [group('88.88.88.88')]);
    expect(viewer.stops()).toContainEqual(expect.objectContaining({ sessionId: start.sessionId, reason: 'no-verified-public-address' }));
    samples(third, pub, independent, [group('66.55.44.33')]);
    samples(pub, third, independent, [group(firstIp)]);
    expect(third.peers()).toHaveLength(1);
  });

  it('requires an address-family match', () => {
    const { pub, join, negotiate, samples } = fixture();
    const viewer = join('ipv6-viewer', ipv6);
    const start = negotiate(viewer);
    samples(pub, viewer, start, [group(firstIp)]);
    samples(viewer, pub, start, [group(ipv6)]);
    expect(pub.peers()).toHaveLength(0);
    expect(pub.stops().at(-1)?.reason).toBe('no-common-address-family');
  });

  it('ignores stale sessions and releases each new generation and expired sampling ticket', () => {
    const { pub, viewer, negotiate, samples } = fixture();
    const old = negotiate(), fresh = negotiate(viewer, 'g2');
    negotiate(viewer, fresh.generation);
    samples(viewer, pub, old, [group(secondIp)]);
    viewer.send({ type: 'punch-cancel', to: pub.id, generation: old.generation, sessionId: old.sessionId });
    viewer.send({ type: 'retry', to: pub.id, iceRestartGeneration: old.generation, route: 'turn' });
    negotiate(viewer, 'g1'); // delayed old offer plus answer must not create another probe
    expect(pub.starts()).toHaveLength(2);
    expect(pub.messages.filter(m => String(m.type) === 'answer')).toHaveLength(2);
    expect(viewer.messages.filter(m => String(m.type) === 'offer')).toHaveLength(2);
    vi.advanceTimersByTime(30_001);
    expect(pub.stops().map(e => [e.sessionId, e.reason])).toEqual([
      [old.sessionId, 'generation-changed'], [fresh.sessionId, 'samples-timeout']
    ]);
    samples(viewer, pub, fresh, [group(secondIp)]);
    expect(pub.peers()).toHaveLength(0);
  });

  it.each(['cancel', 'bye', 'disconnect', 'reconnect', 'share-ended', 'meeting-ended', 'sfu', 'revoked'] as const)(
    'tears down an active exchange on %s', event => {
      const { registry, pub, viewer, join, negotiate, samples } = fixture();
      const start = negotiate();
      switch (event) {
        case 'cancel': viewer.send({ type: 'punch-cancel', to: pub.id, generation: start.generation, sessionId: start.sessionId }); break;
        case 'bye': viewer.send({ type: 'bye', to: pub.id }); break;
        case 'disconnect': viewer.session.close(); break;
        case 'reconnect': join(viewer.id, secondIp); break;
        case 'share-ended': registry.broadcastShareGone('meeting'); break;
        case 'meeting-ended': registry.closeRoom('meeting', 'closed'); break;
        case 'sfu': viewer.send({ type: 'screen-transport', transport: 'sfu' }); break;
        case 'revoked': pub.revoke(); break;
      }
      samples(viewer, pub, start, [group(secondIp)]);
      samples(pub, viewer, start, [group(firstIp)]);
      expect(pub.stops().map(x => x.sessionId)).toEqual([start.sessionId]);
      expect(pub.peers()).toHaveLength(0);
    });

  it('accepts dual-stack UDP proof only for the measured IP and issuing participant, removing it before forwarding', () => {
    const witness = new PunchWitness('stun:turn.test:3479');
    const { pub, viewer, negotiate, samples } = fixture(witness);
    const first = negotiate();
    const pToken = pub.starts()[0].witness!.token, vToken = viewer.starts()[0].witness!.token;
    expect(pToken).not.toBe(vToken);
    const proof = (token: string) => witness.response(bindingRequest(token), { address: ipv6, port: 49000 })!.subarray(48, 91).toString();
    const pProof = proof(pToken), vProof = proof(vToken);
    expect(witness.verifies(pToken, '2400::2', pProof)).toBe(false);
    expect(witness.verifies(vToken, ipv6, pProof)).toBe(false);
    samples(pub, viewer, first, [group(ipv6, pProof)]);
    samples(viewer, pub, first, [group(ipv6, vProof)]);
    expect(pub.peers()[0].groups[0].samples).toEqual(group(ipv6).samples);
    expect(pub.peers()[0].groups[0]).not.toHaveProperty('proof');
    expect(witness.verifies(pToken, ipv6, pProof)).toBe(false);
  });

  it('permits a verified IPv6 host pair even with no reflexive samples, and checks the witness port for host groups', () => {
    const witness = new PunchWitness('stun:turn.test:3479');
    const { pub, viewer, negotiate, samples } = fixture(witness);
    const submit = (who: typeof pub, to: typeof pub, start: Start, ip: string, observedPort: number, advertisedPort: number) => {
      const token = who.starts().at(-1)!.witness!.token;
      const reply = witness.response(bindingRequest(token), { address: ip, port: observedPort })!;
      samples(who, to, start, [{ id: 'v6', family: 6, host: true, proof: reply.toString('ascii', 48, 91),
        samples: [{ server: -1, ip, port: advertisedPort }] }]);
    };
    const start = negotiate();
    submit(pub, viewer, start, ipv6, 45700, 45700);
    submit(viewer, pub, start, '2400::2', 46700, 46700);
    expect(pub.peers()[0].groups).toEqual([{ id: 'v6', family: 6, host: true, samples: [{ server: -1, ip: '2400::2', port: 46700 }] }]);
    const next = negotiate(viewer, 'next');
    submit(pub, viewer, next, ipv6, 49000, 47001);
    expect(pub.stops().at(-1)).toMatchObject({ sessionId: next.sessionId, reason: 'no-verified-public-address' });
  });
});

describe('UDP address witness', () => {
  it('reports a failed IPv6 bind without disabling IPv4', async ({ skip }) => {
    const occupied = createSocket({ type: 'udp6', ipv6Only: true });
    const bound = await new Promise<boolean>(resolve => {
      occupied.once('error', () => resolve(false));
      occupied.bind(0, '::', () => resolve(true));
    });
    if (!bound) return skip('Host does not support UDP6');
    const witness = new PunchWitness(`stun:dual.test:${occupied.address().port}`);
    try {
      expect(await witness.listen()).toEqual({ ipv4: true, ipv6: false });
    } finally {
      await witness.close();
      occupied.close();
    }
  });

  it('releases the listening UDP port and outstanding receipts on service shutdown', async () => {
    const probe = createSocket('udp4');
    await new Promise<void>(resolve => probe.bind(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise<void>(resolve => probe.close(resolve));
    const witness = new PunchWitness(`stun:turn.test:${port}`);
    await witness.listen();
    const token = witness.issue(), request = bindingRequest(token);
    const remote = { address: firstIp, port: 37531 };
    expect(witness.response(request, remote)).toBeDefined();
    try {
      const occupied = createSocket('udp4');
      expect(await new Promise<string>(resolve => {
        occupied.once('error', e => resolve((e as NodeJS.ErrnoException).code!));
        occupied.bind(port, '0.0.0.0', () => occupied.close(() => resolve('available')));
      })).toBe('EADDRINUSE');
    } finally { await witness.close(); }
    expect(witness.response(request, remote)).toBeUndefined();
    const next = createSocket('udp4');
    await new Promise<void>((resolve, reject) => {
      next.once('error', reject);
      next.bind(port, '127.0.0.1', () => next.close(resolve));
    });
  });
  it('echoes the binding transaction, mapped port and v4 address, and drops invalid and revoked tickets', () => {
    const witness = new PunchWitness('stun:turn.test:3479'), token = witness.issue();
    const request = bindingRequest(token), remote = { address: firstIp, port: 54123 };
    const reply = witness.response(request, remote)!;
    expect(reply.readUInt16BE()).toBe(0x101);
    expect(reply.readUInt16BE(2)).toBe(reply.length - 20);
    expect(reply.subarray(4, 20)).toEqual(request.subarray(4, 20));
    expect(reply.readUInt16BE(26) ^ 0x2112).toBe(remote.port);
    expect((reply.readUInt32BE(28) ^ 0x2112a442) >>> 0).toBe(0x0b16212c);
    expect(witness.verifies(token, firstIp, reply.toString('ascii', 36, 79))).toBe(true);
    expect(witness.response(request, { ...remote, address: '127.0.0.1' })).toBeUndefined();
    expect(witness.response(request.subarray(0, 83), remote)).toBeUndefined();
    expect(witness.response(bindingRequest('0'.repeat(64)), remote)).toBeUndefined();
    witness.revoke(token);
    expect(witness.response(request, remote)).toBeUndefined();
  });
  it('normalizes equivalent public IPs and rejects non-public and tunneled addresses', () => {
    expect(publicIp('::ffff:11.22.33.44')).toBe(firstIp);
    expect(publicIp('2400:0:0:0:0:0:0:1')).toBe(ipv6);
    for (const ip of ['::1', 'fd00::1', 'fe80::1%wlan0', '2001:db8::1', '2002:0102:0304::1',
      '::ffff:127.0.0.1', '100.64.0.1', '224.0.0.1', '169.254.1.1', '10.0.0.1', '192.0.2.2', 'example.com']) {
      expect(publicIp(ip)).toBeUndefined();
    }
  });
});
