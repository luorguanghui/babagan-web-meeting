import { describe, expect, it, vi } from 'vitest';
import { bundleCredentials, browserPunchPath, PunchCoordinator, type PunchPath } from './p2p-punch.js';
import { IPv6RouteCandidates } from './p2p-ice.js';
import type { ClientHostEvent, P2pPunchServerMessage } from '@meeting/contracts';
import type { ClientHost } from '../client/host-bridge.js';

const sdp = (u: string) =>
  'v=0\r\na=group:BUNDLE v a\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:v\r\na=ice-ufrag:' +
  u +
  '\r\na=ice-pwd:abcdefghijklmnopqrstuvwxyz012345\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:a\r\n';
const binding = {
  sessionId: '23333aaa-ee44-4fd5-8092-030303030303',
  sharer: 'alice',
  viewer: 'bob',
  generation: 'g'
};
const start = {
  ...binding,
  type: 'punch-start',
  secret: 'a'.repeat(43),
  stunUrls: ['stun:stun.example:3478']
} as P2pPunchServerMessage;

describe('meeting native ICE adapter', () => {
  it('keeps the accepted BUNDLE transport when an optional m-line is rejected', () => {
    const answer = sdp('ours') + 'm=application 0 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:data\r\n';
    expect(bundleCredentials(answer)).toMatchObject({ufrag:'ours',index:0,mid:'v'});
  });
  it('binds the BUNDLE transport and refuses ambiguous media transports', () => {
    expect(bundleCredentials(sdp('ours'))).toMatchObject({ ufrag: 'ours', index: 0, mid: 'v' });
    expect(bundleCredentials(sdp('ours').replace('a=group:BUNDLE v a\r\n', ''))).toBeUndefined();
  });
  it('binds media evidence to the video transport selected pair', async () => {
    const entries = [
      { id: 't', type: 'transport', selectedCandidatePairId: 'vp' },
      { id: 'tp', type: 'transport', selectedCandidatePairId: 'other' },
      { id: 'vp', type: 'candidate-pair', state: 'succeeded', localCandidateId: 'l', remoteCandidateId: 'r' },
      { id: 'l', type: 'local-candidate', candidateType: 'host' },
      { id: 'r', type: 'remote-candidate', candidateType: 'host', address: '192.168.1.4', port: 5000 },
      { id: 'v', type: 'inbound-rtp', kind: 'video', transportId: 't', framesDecoded: 7 }
    ];
    const pc = { getStats: async () => new Map(entries.map((v) => [v.id, v])) } as unknown as RTCPeerConnection;
    expect(await browserPunchPath(pc, 'viewer').inspect()).toMatchObject({
      path: 'direct',
      ip: '192.168.1.4',
      port: 5000,
      video: 7
    });
  });
  it.each([false, true])('passes only eligible sharer BUNDLE host sockets to the private bridge (IPv4 only %s)', async ipv4Only => {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValue({ ok: true });
    const host = { platform: 'windows', request, subscribe: () => () => {} } as unknown as ClientHost;
    const coordinator = new PunchCoordinator('alice', () => host, vi.fn(), undefined, true);
    try {
      const offer = sdp('ours').replace('m=audio', 'a=candidate:video 1 udp 1 10.0.0.2 5000 typ host\r\nm=audio');
      coordinator.register('bob', 'g', 'sharer', offer, { inspect: async () => ({ path: 'relay' }), add: vi.fn() }, ipv4Only);
      coordinator.answer('bob', 'g', sdp('theirs'));
      coordinator.noteLocalIce('bob', 'g', JSON.stringify({ candidate: 'candidate:host 1 udp 1 10.0.0.3 5001 typ host', sdpMid: 'v' }));
      coordinator.noteLocalIce('bob', 'g', JSON.stringify({ candidate: 'candidate:audio 1 udp 1 10.0.0.4 5002 typ host', sdpMid: 'a' }));
      coordinator.noteLocalIce('bob', 'g', 'candidate:relay 1 udp 1 8.8.8.8 5003 typ relay');
      coordinator.noteLocalIce('bob', 'g', 'candidate:global 1 udp 1 2400:0::9 5004 typ host');
      coordinator.noteLocalIce('bob', 'g', 'candidate:ula 1 udp 1 fd12::8 5005 typ host');
      coordinator.noteLocalIce('bob', 'g', 'candidate:link 1 udp 1 fe80::8 5006 typ host');
      coordinator.receive(start);
      await vi.advanceTimersByTimeAsync(700);
      expect(request).toHaveBeenCalledWith('p2p.command', { command: expect.objectContaining({ op: 'start',
        localUfrag: 'ours', localPwd: 'abcdefghijklmnopqrstuvwxyz012345',
        localIce: ['10.0.0.2:5000', '10.0.0.3:5001', ...(ipv4Only ? [] : ['[2400::9]:5004', '[fd12::8]:5005'])]
      }) });
    } finally {
      coordinator.close();
      vi.useRealTimers();
    }
  });
  it('drops duplicate or stale starts, cancels a closed generation and ignores a late hit', async () => {
    vi.useFakeTimers();
    try {
      let receive: ((event: ClientHostEvent) => void) | undefined;
      const host = {
        platform: 'windows',
        request: vi.fn(async () => ({ ok: true })),
        subscribe: (fn: typeof receive) => {
          receive = fn;
          return () => {};
        }
      } as unknown as ClientHost;
      const send = vi.fn();
      const c = new PunchCoordinator('bob', () => host, send);
      const path: PunchPath = { inspect: async () => ({ path: 'unknown' }), add: vi.fn() };
      c.register('alice', 'g', 'viewer', sdp('ours'), path, false, sdp('theirs'));
      c.receive({ ...start, generation: 'old' });
      c.receive(start);
      c.receive(start);
      await vi.advanceTimersByTimeAsync(1500);
      expect(host.request).toHaveBeenCalledTimes(1);
      expect(host.request).toHaveBeenCalledWith('p2p.command', {
        command: expect.objectContaining({ op: 'start', id: binding.sessionId, remoteUfrag: 'theirs' })
      });
      c.release('alice', 'old');
      expect(send).not.toHaveBeenCalled();
      c.release('alice', 'g');
      expect(send).toHaveBeenCalledWith({
        type: 'punch-cancel',
        to: 'alice',
        generation: 'g',
        sessionId: binding.sessionId
      });
      receive?.({
        v: 1,
        event: 'p2p.event',
        data: { event: 'hit', id: binding.sessionId, ip: '127.0.0.1', port: 54321 }
      });
      expect(path.add).not.toHaveBeenCalled();
      c.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the original UDP session while starting and cancelling a second generation', async () => {
    vi.useFakeTimers();
    try {
      const request = vi.fn(async () => ({ ok: true }));
      const host = { platform: 'windows', request, subscribe: () => () => {} } as unknown as ClientHost;
      const coordinator = new PunchCoordinator('bob', () => host, vi.fn());
      const path: PunchPath = { inspect: async () => ({ path: 'unknown' }), add: vi.fn() };
      const candidateId = '23333aaa-ee44-4fd5-8092-030303030304';
      coordinator.register('alice', 'g', 'viewer', sdp('ours'), path, false, sdp('theirs'));
      coordinator.receive(start);
      await vi.advanceTimersByTimeAsync(700);
      coordinator.register('alice', 'g2', 'viewer', sdp('new'), path, true, sdp('remote'));
      coordinator.receive({ ...start, generation: 'g2', sessionId: candidateId });
      await vi.advanceTimersByTimeAsync(700);
      expect(request).toHaveBeenCalledTimes(2);
      expect(coordinator.registered('alice', 'g')).toBe(true);
      coordinator.release('alice', 'g2');
      expect(request).toHaveBeenLastCalledWith('p2p.command', { command: { op: 'stop', id: candidateId } });
      expect(coordinator.registered('alice', 'g')).toBe(true);
      coordinator.release('alice', 'g');
      expect(request).toHaveBeenLastCalledWith('p2p.command', { command: { op: 'stop', id: binding.sessionId } });
      coordinator.close();
    } finally { vi.useRealTimers(); }
  });
  it('keeps a verified media adapter during signaling reconnect and releases it on actual peer exit', async () => {
    vi.useFakeTimers();
    let receive: ((event: ClientHostEvent) => void) | undefined;
    const host = {
      platform: 'windows',
      request: vi.fn().mockResolvedValue({ ok: true }),
      subscribe: (listener: typeof receive) => { receive = listener; return () => {}; }
    } as unknown as ClientHost;
    const coordinator = new PunchCoordinator('bob', () => host, vi.fn());
    let snapshot: Awaited<ReturnType<PunchPath['inspect']>> = { path: 'unknown' };
    const event = (data: Record<string, unknown>) => receive?.({
      v: 1, event: 'p2p.event', data: { id: binding.sessionId, ...data }
    });
    const stops = () => vi.mocked(host.request).mock.calls.filter(([, params]) =>
      (params?.command as { op?: string } | undefined)?.op === 'stop');
    try {
      coordinator.register('alice', 'g', 'viewer', sdp('ours'), {
        inspect: async () => snapshot,
        add: vi.fn()
      }, false, sdp('theirs'));
      coordinator.receive(start);
      await vi.advanceTimersByTimeAsync(700);
      event({ event: 'hit', ip: '127.0.0.1', port: 54321 });
      snapshot = { path: 'direct', ip: '127.0.0.1', port: 54321, video: 1 };
      await vi.advanceTimersByTimeAsync(500);
      snapshot.video = 2;
      event({ event: 'media', kind: 'rtp', direction: 'in', packets: 4 });
      await vi.advanceTimersByTimeAsync(500);
      expect(coordinator.history().some(row => row.stage === 'media')).toBe(true);

      coordinator.register('alice', 'pending', 'viewer', sdp('other'), {
        inspect: async () => ({ path: 'unknown' }), add: vi.fn()
      }, true, sdp('remote'));
      snapshot = { path: 'unknown' };
      await vi.advanceTimersByTimeAsync(500);
      coordinator.pauseSignaling('alice');
      coordinator.receive({ ...binding, type: 'punch-stop', reason: 'signaling-disconnected' });
      expect(coordinator.registered('alice', 'pending')).toBe(false);
      expect(coordinator.registered('alice', 'g')).toBe(true);
      expect(stops()).toHaveLength(0);

      coordinator.receive({ ...binding, type: 'punch-stop', reason: 'peer-left' });
      expect(coordinator.registered('alice', 'g')).toBe(false);
      expect(stops()).toHaveLength(1);
    } finally {
      coordinator.close();
      vi.useRealTimers();
    }
  });

  it('prefers an existing direct pair before starting native sampling', async () => {
    vi.useFakeTimers();
    try {
      const request = vi.fn();
      const host = { platform: 'windows', request, subscribe: () => () => {} } as unknown as ClientHost;
      const coordinator = new PunchCoordinator('bob', () => host, vi.fn());
      coordinator.register(
        'alice',
        'g',
        'viewer',
        sdp('ours'),
        {
          inspect: async () => ({ path: 'direct', ip: '2001:db8::2', port: 60000 }),
          add: vi.fn()
        },
        false,
        sdp('theirs')
      );
      coordinator.receive(start);
      await vi.advanceTimersByTimeAsync(1000);
      expect(request).not.toHaveBeenCalled();
      expect(coordinator.history().at(-1)).toMatchObject({ stage: 'direct', detail: 'IPv6' });
      coordinator.close();
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(['local', 'remote'] as const)('uses only approved alternate %s IPv6 addresses in a native quality probe', async side => {
    vi.useFakeTimers();
    let receive!: (event: ClientHostEvent) => void;
    const request = vi.fn().mockResolvedValue({ ok: true });
    const host = { platform: 'windows', request, subscribe: (listener: typeof receive) => {
      receive = listener;
      return () => {};
    } } as unknown as ClientHost;
    const coordinator = new PunchCoordinator('bob', () => host, vi.fn());
    const group = (id: string, ip: string) => ({ id, family: 6 as const, host: true as const,
      samples: [{ ip, port: 5000, server: -1 as const }] });
    const old = group('old', '2400:0::3'), fresh = group('new', '2400::9');
    const local = group('here', '2400::6'), remote = group('there', '2400::7');
    const groups = side === 'remote' ? [old, fresh] : [remote];
    const ourGroups = side === 'local' ? [old, fresh] : [local];
    try {
      const ipv6Candidates = new IPv6RouteCandidates({ side, address: '2400::3' });
      coordinator.register('alice', 'g', 'viewer', sdp('ours'), {
        inspect: async () => ({ path: 'unknown' }), add: vi.fn(), ipv6Candidates
      }, false, sdp('theirs'));
      coordinator.receive(start);
      await vi.advanceTimersByTimeAsync(700);
      receive({ v: 1, event: 'p2p.event', data: { id: binding.sessionId, event: 'samples',
        groups: [...ourGroups, group('not-approved', '2400::8')] } });
      coordinator.receive({ ...binding, type: 'punch-peer', groups, localIds: ourGroups.map(g => g.id) });
      expect(request).toHaveBeenLastCalledWith('p2p.command', { command: {
        op: 'peer', id: binding.sessionId, groups: side === 'remote' ? [fresh] : [remote],
        localIds: side === 'local' ? ['new'] : ['here']
      } });
      expect(ipv6Candidates.alternative({ addressFamily: 'IPv6', protocol: 'udp', localAddress: '2400::6',
        remoteAddress: '2400::7' })?.side).toBe(side);
    } finally {
      coordinator.close();
      vi.useRealTimers();
    }
  });
  it.each([true, false])('agrees on the native retry ordinal only when both workers support it (%s)', async (viewerSupports) => {
    vi.useFakeTimers();
    try {
      const request = () => vi.fn<(method: string, params: Record<string, unknown>) => Promise<{ ok: boolean }>>()
        .mockResolvedValue({ ok: true });
      const sendCommand = [request(), request()];
      const hosts = sendCommand.map(request => ({ platform: 'windows', request, subscribe: () => () => {} }) as unknown as ClientHost);
      const publisher = new PunchCoordinator('alice', () => hosts[0], vi.fn(), () => true);
      const viewer = new PunchCoordinator('bob', () => hosts[1], vi.fn(), () => viewerSupports);
      const path: PunchPath = { inspect: async () => ({ path: 'unknown' }), add: vi.fn() };
      publisher.register('bob', 'g', 'sharer', sdp('publisher'), path, true);
      const offer = publisher.describe('bob', 'g', 'offer', sdp('publisher'));
      viewer.register('alice', 'g', 'viewer', sdp('viewer'), path, true, offer, 3);
      const answer = viewer.describe('alice', 'g', 'answer', sdp('viewer'));
      publisher.answer('bob', 'g', answer);
      viewer.receive(start);
      publisher.receive(start);
      await vi.advanceTimersByTimeAsync(1_000);
      for (const send of sendCommand) {
        expect(send).toHaveBeenCalledOnce();
        const command = send.mock.calls[0]?.[1];
        if (viewerSupports) expect(command).toMatchObject({ command: { retryRound: 3 } });
        else expect(command).not.toHaveProperty('command.retryRound');
      }
      publisher.close();
      viewer.close();
    } finally { vi.useRealTimers(); }
  });
  it('budgets the first IPv4 recovery round and media check without extending on later rounds', async () => {
    vi.useFakeTimers();
    try {
      let receive!: (event: ClientHostEvent) => void;
      const host = {
        platform: 'android', request: vi.fn(async () => ({ ok: true })),
        subscribe: (listener: typeof receive) => { receive = listener; return () => {}; }
      } as unknown as ClientHost;
      const coordinator = new PunchCoordinator('bob', () => host, vi.fn());
      coordinator.register('alice', 'g', 'viewer', sdp('ours'), {
        inspect: async () => ({ path: 'unknown' }), add: vi.fn()
      }, true, sdp('theirs'), 2);
      expect(coordinator.ipv4RecoveryUntil('alice', 'g')).toBe(Date.now() + 8_000);
      expect(coordinator.ipv4RecoveryUntil('alice', 'old')).toBeUndefined();
      coordinator.receive(start);
      await vi.advanceTimersByTimeAsync(3_000);
      const native = (data: Record<string, unknown>) =>
        receive({ v: 1, event: 'p2p.event', data: { ...data, id: binding.sessionId } });

      native({ event: 'probe-start', round: 1, family: 4, mode: 'cone-cross-send' });
      const roundEnds = Date.now() + 20_000;
      expect(coordinator.ipv4RecoveryUntil('alice', 'g')).toBe(roundEnds);
      expect(coordinator.roundWindow('alice', 'g')).toEqual({ until: roundEnds, retryAt: roundEnds + 5_000 });
      expect(coordinator.history().at(-1)?.detail).toBe('cone-cross-send IPv4 #2');
      native({ event: 'probe-start', round: 1, family: 4, mode: 'observed-source-retry', cooldownMs: 5_000,
        localSamples: 2, localPorts: 1, peerSamples: 1, peerPorts: 1 });
      expect(coordinator.history().at(-1)?.detail).toBe('observed-source-retry IPv4 #2 · STUN local 2/1, peer 1/1');
      expect(coordinator.roundWindow('alice', 'g')).toEqual({ until: roundEnds, retryAt: roundEnds + 5_000 });
      await vi.advanceTimersByTimeAsync(5_000);
      native({ event: 'probe-start', round: 1, family: 4, mode: 'symmetric-birthday-bind' });
      expect(coordinator.ipv4RecoveryUntil('alice', 'g')).toBe(roundEnds);
      expect(coordinator.roundWindow('alice', 'g')).toEqual({ until: roundEnds, retryAt: roundEnds + 120_000 });
      await vi.advanceTimersByTimeAsync(14_999);
      native({ event: 'probe-hit' });
      expect(coordinator.ipv4RecoveryUntil('alice', 'g')).toBe(Date.now() + 4_000);
      await vi.advanceTimersByTimeAsync(2_000);
      native({ event: 'hit', ip: '192.0.2.2', port: 4444 });
      const iceEnds = Date.now() + 15_000;
      expect(coordinator.ipv4RecoveryUntil('alice', 'g')).toBe(iceEnds);
      expect(coordinator.roundWindow('alice', 'g')).toEqual({ until: iceEnds, retryAt: iceEnds + 120_000 });
      native({ event: 'probe-start', round: 2 });
      expect(coordinator.ipv4RecoveryUntil('alice', 'g')).toBe(iceEnds);
      native({ event: 'closed', reason: 'test-stop' });
      expect(coordinator.ipv4RecoveryUntil('alice', 'g')).toBeUndefined();
      expect(coordinator.roundWindow('alice', 'g')).toBeUndefined();
      coordinator.close();
    } finally { vi.useRealTimers(); }
  });
  it.each(['media-preflight-timeout', 'probe-timeout', 'probe-packet-budget-exhausted'])(
    'preserves the original native reason %s in local history', async reason => {
      vi.useFakeTimers();
      let receive!: (event: ClientHostEvent) => void;
      const host = {
        platform: 'windows', request: vi.fn().mockResolvedValue({ ok: true }),
        subscribe: (listener: typeof receive) => { receive = listener; return () => {}; }
      } as unknown as ClientHost;
      const coordinator = new PunchCoordinator('bob', () => host, vi.fn());
      try {
        coordinator.register('alice', 'g', 'viewer', sdp('ours'), {
          inspect: async () => ({ path: 'relay' }), add: vi.fn()
        }, false, sdp('theirs'));
        coordinator.receive(start);
        await vi.advanceTimersByTimeAsync(700);
        receive({ v: 1, event: 'p2p.event', data: { id: binding.sessionId, event: 'closed', reason } });
        expect(coordinator.history().at(-1)).toMatchObject({ stage: 'fallback', detail: reason });
      } finally {
        coordinator.close();
        vi.useRealTimers();
      }
    });
  it('does not claim video or control until the selected route and both media counters advance', async () => {
    vi.useFakeTimers();
    try {
      let receive!: (event: ClientHostEvent) => void;
      const host = {
        platform: 'windows',
        request: vi.fn(async () => ({ ok: true })),
        subscribe: (fn: typeof receive) => {
          receive = fn;
          return () => {};
        }
      } as unknown as ClientHost;
      const coordinator = new PunchCoordinator('bob', () => host, vi.fn());
      let video = 10;
      let selected = false;
      coordinator.register(
        'alice',
        'g',
        'viewer',
        sdp('ours'),
        {
          inspect: async () => ({
            path: selected ? 'direct' : 'relay',
            ip: '2001:db8:0:0:0:0:0:1',
            port: 49000,
            control: true,
            video
          }),
          add: vi.fn()
        },
        false,
        sdp('theirs')
      );
      const native = (data: Record<string, unknown>) =>
        receive({ v: 1, event: 'p2p.event', data: { ...data, id: binding.sessionId } });
      coordinator.receive(start);
      await vi.advanceTimersByTimeAsync(1000);
      native({ event: 'hit', ip: '2001:db8::1', port: 49000, peerIp: '2001:db8::2', peerPort: 45000 });
      expect(coordinator.nativeDirectPath('alice', 'g', '2001:db8:0:0:0:0:0:1', 49000))
        .toEqual({ localAddress: '2001:db8::1', remoteAddress: '2001:db8::2', remotePort: 45000 });
      expect(coordinator.nativeDirectPath('alice', 'g', '2001:db8::1', 49001)).toBeUndefined();
      expect(coordinator.nativeDirectPath('alice', 'stale', '2001:db8::1', 49000)).toBeUndefined();
      native({ event: 'media', kind: 'rtp', direction: 'in', packets: 30 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(coordinator.history().map((r) => r.stage)).toEqual(['sampling', 'hit']);
      selected = true;
      await vi.advanceTimersByTimeAsync(1000);
      video++;
      await vi.advanceTimersByTimeAsync(1000);
      expect(coordinator.history().at(-1)?.stage).toBe('selected');
      native({ event: 'media', kind: 'rtp', direction: 'in', packets: 38 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(
        coordinator
          .history()
          .slice(-2)
          .map((r) => r.stage)
      ).toEqual(['media', 'control']);
      const log = JSON.stringify(coordinator.history());
      expect(log).not.toContain('abcdefghijklmnopqrstuvwxyz');
      expect(log).not.toContain('a'.repeat(43));
      coordinator.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
