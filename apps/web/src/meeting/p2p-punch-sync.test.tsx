import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { P2P_PUNCH_SYNC_TIMEOUT_MS, supportsPunchSync, type ClientHostEvent,
  type P2pPunchClientMessage, type P2pPunchServerMessage, type PunchSyncStep } from '@meeting/contracts';
import type { ClientHost } from '../client/host-bridge.js';
import { PunchCoordinator, type PunchPath } from './p2p-punch.js';

const binding = { sessionId: '23333aaa-ee44-4fd5-8092-030303030303', sharer: 'host', viewer: 'guest', generation: 'g' };
const start: P2pPunchServerMessage = { ...binding, type: 'punch-start', secret: 'a'.repeat(43), stunUrls: ['stun:stun.example:3478'] };
const targets = { localIds: ['nic'], groups: [{ id: 'nic', family: 4 as const,
  samples: [{ server: 0, ip: '192.0.2.1', port: 43001 }] }] };
const peer = { ...binding, type: 'punch-peer' as const, ...targets, sync: 1 as const };
const frame = (step: PunchSyncStep) => ({ ...binding, type: 'punch-sync' as const, step });
const sdp = (id: string) => 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:v\r\na=ice-ufrag:' + id
  + '\r\na=ice-pwd:abcdefghijklmnopqrstuvwxyz012345\r\n';

function endpoint(id: string) {
  const signals: P2pPunchClientMessage[] = [];
  let receive!: (event: ClientHostEvent) => void;
  const request = vi.fn().mockResolvedValue({ ok: true });
  const host = { platform: 'windows', request, subscribe: (cb: typeof receive) => {
    receive = cb;
    return () => {};
  } } as unknown as ClientHost;
  const coordinator = new PunchCoordinator(id, () => host, message => signals.push(message), () => true);
  return {
    coordinator,
    results: () => signals.filter(m => m.type === 'punch-sync-result'),
    probeStarted: (cooldownMs: number) => receive({ v:1, event:'p2p.event',
      data:{ id:binding.sessionId, event:'probe-start', mode:'observed', family:4, round:2, cooldownMs } }),
    sample: (nativeDelay: boolean) => receive({v: 1, event: 'p2p.event',
      data: { id: binding.sessionId, event: 'samples', groups: targets.groups, ...(nativeDelay && {probeDelay: 1}) }}),
    steps: () => signals.filter(m => m.type === 'punch-sync').map(m => m.step),
    probes: () => request.mock.calls.map(([, params]) => params.command).filter(cmd => cmd.op === 'peer')
  };
}

async function ready(nativeDelay = false) {
  const a = endpoint('host'), b = endpoint('guest');
  const path: PunchPath = { inspect: async () => ({ path: 'unknown' }), add: vi.fn() };
  a.coordinator.register('guest', 'g', 'sharer', sdp('pub'), path, true);
  const offer = a.coordinator.describe('guest', 'g', 'offer', sdp('pub'));
  b.coordinator.register('host', 'g', 'viewer', sdp('sub'), path, true, offer, 2);
  const answer = b.coordinator.describe('host', 'g', 'answer', sdp('sub'));
  expect(supportsPunchSync(offer) && supportsPunchSync(answer)).toBe(true);
  expect(answer).toContain('a=x-babagan-punch-round:2');
  a.coordinator.answer('guest', 'g', answer);
  for (const side of [a, b]) side.coordinator.receive(start);
  await vi.advanceTimersByTimeAsync(650);
  for (const side of [a, b]) side.sample(nativeDelay);
  return {a, b};
}

describe('DCUtR probe timing', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reports the actual locally scheduled start once on a negotiated generation', async () => {
    const {a,b} = await ready(true);
    for (const side of [a,b]) side.coordinator.receive({...peer, syncReport:1});
    await vi.advanceTimersByTimeAsync(60);
    b.coordinator.receive(frame('connect'));
    await vi.advanceTimersByTimeAsync(60);
    a.coordinator.receive(frame('accept'));
    await vi.advanceTimersByTimeAsync(60);
    b.coordinator.receive(frame('sync'));
    await vi.advanceTimersByTimeAsync(14);
    for (const side of [a,b]) {
      side.probeStarted(15_000);
      side.probeStarted(15_000);
      expect(side.results()).toHaveLength(1);
    }
    expect(a.results()[0]).toMatchObject({outcome:'initiator',rttMs:120,delayMs:60,startMs:194,round:2,cooldownMs:15_000});
    expect(b.results()[0]).toMatchObject({outcome:'responder',delayMs:0,startMs:194});
    expect(b.coordinator.roundWindow('host','g')?.retryAt).toBe(Date.now()+35_000);
    a.coordinator.close();
    b.coordinator.close();
  });

  it('reports timeout fallback and the shortened cooldown even without a sync reply', async () => {
    const {a,b} = await ready(true);
    a.coordinator.receive({...peer,syncReport:1});
    await vi.advanceTimersByTimeAsync(1200);
    a.probeStarted(8000);
    expect(a.results()[0]).toMatchObject({outcome:'timeout',startMs:1200,delayMs:0});
    expect(a.coordinator.roundWindow('guest','g')?.retryAt).toBe(Date.now()+28_000);
    a.coordinator.close();
    b.coordinator.close();
  });

  it('aligns starts across a 70 ms path even when the verified peer lists arrive 40 ms apart', async () => {
    const {a, b} = await ready();
    a.coordinator.receive(peer);
    expect(a.steps()).toEqual(['connect']);
    await vi.advanceTimersByTimeAsync(40);
    b.coordinator.receive(peer);
    b.coordinator.receive(frame('sync'));
    expect(b.probes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(30);
    b.coordinator.receive(frame('connect'));
    b.coordinator.receive(frame('connect'));
    expect(b.steps()).toEqual(['accept']);
    await vi.advanceTimersByTimeAsync(70);
    a.coordinator.receive({...frame('accept'), generation: 'old'});
    a.coordinator.receive({...frame('accept'), sessionId: 'stale'});
    expect(a.steps()).toEqual(['connect']);
    a.coordinator.receive(frame('accept'));
    a.coordinator.receive(frame('accept'));
    expect(a.steps()).toEqual(['connect', 'sync']);
    await vi.advanceTimersByTimeAsync(69);
    expect(a.probes()).toEqual([]);
    expect(b.probes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    b.coordinator.receive(frame('sync'));
    b.coordinator.receive(frame('sync'));
    expect(a.coordinator.history().at(-1)?.detail).toContain('RTT 140 ms · +70 ms');
    await vi.advanceTimersByTimeAsync(2000);
    for (const side of [a,b]) {
      expect(side.probes()).toEqual([{op:'peer', id: binding.sessionId, ...targets}]);
      side.coordinator.close();
    }
  });

  it.each([[180,90], [800,400], [820,380], [1100,100]])('delegates a bounded delay to the native worker for %i ms RTT', async (rtt, delay) => {
    const {a, b} = await ready(true);
    a.coordinator.receive(peer);
    await vi.advanceTimersByTimeAsync(rtt);
    a.coordinator.receive(frame('accept'));
    expect(a.probes()).toEqual([{op:'peer', id: binding.sessionId, ...targets, delayMs:delay}]);
    a.coordinator.close();
    b.coordinator.close();
  });

  it('starts once on missing sync, even if delayed frames arrive later', async () => {
    const {a,b} = await ready();
    for (const side of [a,b]) side.coordinator.receive(peer);
    b.coordinator.receive(frame('connect'));
    await vi.advanceTimersByTimeAsync(P2P_PUNCH_SYNC_TIMEOUT_MS);
    a.coordinator.receive(frame('accept'));
    b.coordinator.receive(frame('sync'));
    for (const side of [a,b]) {
      expect(side.probes()).toHaveLength(1);
      expect(side.coordinator.history().at(-1)?.detail).toContain('DCUtR timeout');
      side.coordinator.close();
    }
  });

  it('cancels pending timers on stop and signaling loss', async () => {
    const {a,b} = await ready();
    for (const side of [a,b]) side.coordinator.receive(peer);
    await vi.advanceTimersByTimeAsync(100);
    a.coordinator.receive(frame('accept'));
    a.coordinator.receive({...binding, type:'punch-stop', reason:'generation-changed'});
    b.coordinator.pauseSignaling();
    await vi.advanceTimersByTimeAsync(2000);
    expect(a.probes()).toEqual([]);
    expect(b.probes()).toEqual([]);
    a.coordinator.close();
    b.coordinator.close();
  });

  it('honors an old server and never stalls a dedicated IPv6 comparison', async () => {
    const {a,b} = await ready();
    a.coordinator.receive({ ...peer, sync: undefined });
    b.coordinator.receive({ ...peer, groups: [{ id:'nic', family:6, host:true, samples:[{server:-1, ip:'2400::2', port:44000}] }] });
    for (const side of [a,b]) {
      expect(side.steps()).toEqual([]);
      expect(side.probes()).toHaveLength(1);
      side.coordinator.close();
    }
  });
});
