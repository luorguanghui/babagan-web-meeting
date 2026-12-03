import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { advertiseRtpVideoEncoder } from '../meeting/native-screen-sdp.js';
import { P2pViewerController, type P2pViewerVideoStatsSource } from '../meeting/p2p-viewer-controller.js';
import { usePersonalRtcStats } from './use-personal-rtc-stats.js';

function videoReport(timestamp = 1, bytesReceived = 100_000, remoteType: RTCIceCandidateType = 'relay'): RTCStatsReport {
  const entries = {
    video: { type: 'inbound-rtp', kind: 'video', ssrc: 17, transportId: 'transport', codecId: 'codec',
      frameWidth: 1600, frameHeight: 900, framesDecoded: 60, framesPerSecond: 45, bytesReceived, packetsLost: 4, jitter: 0.008 },
    codec: { type: 'codec', mimeType: 'video/H264' },
    transport: { type: 'transport', selectedCandidatePairId: 'pair' },
    pair: { type: 'candidate-pair', transportId: 'transport', localCandidateId: 'local', remoteCandidateId: 'remote',
      state: 'succeeded', nominated: true, currentRoundTripTime: 0.024 },
    local: { type: 'local-candidate', candidateType: 'host', address: '192.0.2.10' },
    remote: { type: 'remote-candidate', candidateType: remoteType, address: '192.0.2.20' }
  };
  return new Map(Object.entries(entries).map(([id, value]) => [id, { id, timestamp, ...value }])) as unknown as RTCStatsReport;
}

function viewerHarness() {
  const peers: Array<{
    ontrack: RTCPeerConnection['ontrack'];
    getStats: ReturnType<typeof vi.fn<() => Promise<RTCStatsReport>>>;
  }> = [];
  const viewer = new P2pViewerController({
    sendAnswer: vi.fn(), sendIce: vi.fn(), sendMediaReady: vi.fn(), sendRetry: vi.fn(), sendBye: vi.fn()
  }, [], {
    createPeerConnection() {
      const peer = {
        close() {},
        setRemoteDescription: async () => undefined,
        createAnswer: async () => ({ type: 'answer', sdp: 'answer' }),
        setLocalDescription: async () => undefined,
        ontrack: null as RTCPeerConnection['ontrack'],
        getStats: vi.fn(async () => new Map() as unknown as RTCStatsReport)
      };
      peers.push(peer);
      return peer as unknown as RTCPeerConnection;
    },
    scheduleHealthChecks: () => () => undefined
  });
  async function offer(encoder: 'nvenc' | 'browser', generation: string) {
    const sdp = advertiseRtpVideoEncoder('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n', encoder);
    await viewer.acceptOffer('windows', sdp, generation);
    return peers.at(-1)!;
  }
  function deliver(peer: Awaited<ReturnType<typeof offer>>, read: () => Promise<RTCStatsReport>) {
    const track = { kind: 'video', muted: true, readyState: 'live' } as MediaStreamTrack;
    const stream = { getVideoTracks: () => [track] } as MediaStream;
    const receiver = { track, getStats: read };
    peer.ontrack?.call(peer as unknown as RTCPeerConnection, { track, receiver, streams: [stream] } as unknown as RTCTrackEvent);
    return stream;
  }
  return { viewer, offer, deliver };
}

let closeViewer: (() => void) | undefined;
afterEach(() => {
  cleanup();
  closeViewer?.();
  closeViewer = undefined;
  vi.useRealTimers();
});

function elapse(milliseconds = 0): Promise<void> {
  return act(async () => { await vi.advanceTimersByTimeAsync(milliseconds); });
}

it('reads the displayed screen video receiver and invalidates its identity when the peer is replaced', async () => {
  const { viewer, offer, deliver } = viewerHarness();
  closeViewer = () => viewer.close();
  const peer = await offer('nvenc', 'first');
  const stats = videoReport();
  const read = vi.fn(async () => stats);
  const stream = deliver(peer, read);
  const source = viewer.getVideoStatsSource();
  expect(source?.rtpVideoEncoder).toBe('nvenc');
  expect(read).not.toHaveBeenCalled();
  expect(await source?.getReport()).toBe(stats);
  expect(peer.getStats).not.toHaveBeenCalled();

  let completePending!: (report: RTCStatsReport) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { completePending = resolve; }));
  const pending = source?.getReport();
  await offer('browser', 'second');
  completePending(stats);
  expect(await pending).toBeUndefined();
  expect(await source?.getReport()).toBeUndefined();
  expect(viewer.getStream()).toBe(stream);
  expect(viewer.getVideoStatsSource()).toBeUndefined();
});

it('samples only while open and reports live receiver quality with a remote relay candidate', async () => {
  vi.useFakeTimers();
  const { viewer, offer, deliver } = viewerHarness();
  closeViewer = () => viewer.close();
  const peer = await offer('browser', 'first');
  const read = vi.fn<() => Promise<RTCStatsReport>>()
    .mockResolvedValueOnce(videoReport())
    .mockResolvedValue(videoReport(1_001, 350_000));
  deliver(peer, read);
  const readSource = () => viewer.getVideoStatsSource();
  const { result, rerender } = renderHook(({ open }) => usePersonalRtcStats(open, readSource), { initialProps: { open: false } });

  await elapse(2_000);
  expect(read).not.toHaveBeenCalled();
  rerender({ open: true });
  await elapse();
  expect(result.current).toMatchObject({
    mode: 'turn',
    turnProvider: 'coturn',
    actualVideo: { codec: 'H264', encoder: 'browser', mediaTransport: 'webrtc-rtp' },
    snapshot: { receiver: {
      framesPerSecond: 45, width: 1600, height: 900, roundTripTimeMs: 24, packetsLost: 4,
      jitterMs: 8, selectedCandidateAddressFamily: 'IPv4'
    } }
  });
  expect(JSON.stringify(result.current)).not.toContain('192.0.2.');
  await elapse(1_000);
  expect(result.current.snapshot?.receiver?.bitrateMbps).toBe(2);

  rerender({ open: false });
  await elapse(2_000);
  expect(result.current.snapshot).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(2);
  expect(peer.getStats).not.toHaveBeenCalled();

  rerender({ open: true });
  await elapse();
  expect(result.current.snapshot?.receiver).toBeDefined();
  expect(result.current.snapshot?.receiver?.bitrateMbps).toBeUndefined();
});

it.each(['generation', 'connection'] as const)('resets rates and ignores delayed reports after replacing the %s', async change => {
  vi.useFakeTimers();
  let resolveOld!: (report: RTCStatsReport) => void;
  const oldReport = new Promise<RTCStatsReport>(resolve => { resolveOld = resolve; });
  const getFirstReport = vi.fn<() => Promise<RTCStatsReport>>()
    .mockResolvedValueOnce(videoReport())
    .mockReturnValue(oldReport);
  const first: P2pViewerVideoStatsSource = {
    key: {}, track: { kind: 'video' } as MediaStreamTrack, generation: 'first',
    getReport: getFirstReport, transport: 'turn', rtpVideoEncoder: 'nvenc'
  };
  let source = first;
  const readSource = () => source;
  const { result, rerender } = renderHook(() => usePersonalRtcStats(true, readSource));
  await elapse();
  expect(result.current.actualVideo?.encoder).toBe('nvenc');
  await elapse(1_000);

  source = {
    ...first,
    ...(change === 'generation' ? { generation: 'next' } : { key: {}, rtpVideoEncoder: 'browser' }),
    getReport: async () => videoReport(1_001, 600_000, 'srflx')
  };
  rerender();
  expect(result.current.snapshot).toBeUndefined();
  await elapse(1_000);
  expect(result.current.mode).toBe('p2p');
  expect(result.current.actualVideo?.encoder).toBe(change === 'generation' ? 'nvenc' : 'browser');
  expect(result.current.snapshot?.receiver?.bitrateMbps).toBeUndefined();

  resolveOld(videoReport(2_001, 200_000));
  await elapse();
  expect(result.current.mode).toBe('p2p');
});

it('retries after a rejected stats read and leaves an unadvertised encoder unset', async () => {
  vi.useFakeTimers();
  const getReport = vi.fn<() => Promise<RTCStatsReport>>()
    .mockRejectedValueOnce(new Error('Stats unavailable'))
    .mockResolvedValue(videoReport());
  const source: P2pViewerVideoStatsSource = {
    key: {}, track: { kind: 'video' } as MediaStreamTrack, transport: 'negotiating', getReport
  };
  const readSource = () => source;
  const { result } = renderHook(() => usePersonalRtcStats(true, readSource));
  await elapse();
  expect(result.current.snapshot).toBeUndefined();
  await elapse(1_000);
  expect(result.current.actualVideo).toMatchObject({ codec: 'H264', mediaTransport: 'webrtc-rtp' });
  expect(result.current.actualVideo?.encoder).toBeUndefined();
});
