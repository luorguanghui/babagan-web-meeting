import { NATIVE_RTP_PROTOCOL, SCREEN_SHARE_QUALITY_BODY_LIMIT, ScreenShareQualityReportSchema, type ScreenShareQualityReport } from '@meeting/contracts';
import { Value } from '@sinclair/typebox/value';
import * as nativeCapture from './native-capture.js';
import { describe, expect, it, vi } from 'vitest';
import { ScreenShareQualityRecorder, viewerLinkKey } from './screen-share-quality.js';
import { emptyStats } from './software-media/encoder.js';
import { markNativePlaybackStream } from './software-media/frame-cadence.js';
import { ApiRequestError } from '../api/client.js';
import { NativeRtpPeer } from './native-rtp-peer.js';

function report(timestamp: number, frames: number, qpSum: number): RTCStatsReport {
  return new Map([
    ['source', { id: 'source', type: 'media-source', kind: 'video', timestamp, frames }],
    ['video', { id: 'video', type: 'outbound-rtp', kind: 'video', timestamp,
      mediaSourceId: 'source', framesSent: frames / 2, framesEncoded: frames / 2, qpSum }]
  ]) as unknown as RTCStatsReport;
}

function playbackVideo() {
  const element = document.createElement('video');
  let nextCallback = 0;
  const callbacks = new Map<number, VideoFrameRequestCallback>();
  Object.defineProperties(element, {
    requestVideoFrameCallback: { value: (callback: VideoFrameRequestCallback) => {
      callbacks.set(++nextCallback, callback);
      return nextCallback;
    } },
    cancelVideoFrameCallback: { value: (id: number) => callbacks.delete(id) }
  });
  return {
    element,
    get pending() { return callbacks.size; },
    present(presentationTime: number, presentedFrames: number, callbackTime = presentationTime) {
      for (const [id, callback] of [...callbacks]) {
        callbacks.delete(id);
        callback(callbackTime, { presentationTime, presentedFrames, expectedDisplayTime: presentationTime + 16,
          mediaTime: presentationTime / 1000, width: 1920, height: 1080 });
      }
    }
  };
}

function nativePlaybackStream(): MediaStream {
  const stream = {} as MediaStream;
  markNativePlaybackStream(stream);
  return stream;
}

function nativeRtpTelemetryPeer(remoteControl = false) {
  const socket = Object.assign(new EventTarget(), { readyState: 1, protocol: NATIVE_RTP_PROTOCOL, bufferedAmount: 0,
    send: vi.fn(), close: vi.fn() });
  const peer = new NativeRtpPeer({ codecs: ['h265'], signal: new AbortController().signal, open: () => socket },
    { codec: 'h265', maxBitrate: 10_000_000, audio: false, remoteControl, iceServers: [], iceTransportPolicy: 'all' },
    { offer: vi.fn(), candidate: vi.fn(), state: vi.fn(), error: vi.fn() });
  socket.dispatchEvent(new Event('open'));
  return { peer, receive(stats: object, type = 'gpu-stats') {
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type, ...stats }) }));
  } };
}

describe('screen sharing quality uploads', () => {
  it('reports the selected native renderer instead of zero frames on its HTML placeholder', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'viewer', Promise.resolve('a'.repeat(32)), upload);
    const key = {}, playback = playbackVideo().element;
    for (const [timestamp, framesRendered, framesDropped] of [[1000, 12, 1], [2000, 71, 2], [3000, 71, 2]]) {
      const report = new Map([['in', { type: 'inbound-rtp', id: 'in', kind: 'video', timestamp,
        ssrc: 7, framesRendered, framesDropped, framesDecoded: timestamp / 10, bytesReceived: timestamp * 100 }]]) as RTCStatsReport;
      recorder.sample({ at: timestamp, mode: 'p2p', playback, nativePlayback: key, links: [{ key, report, transport: 'p2p' }] });
    }
    recorder.sample({ at: 4000, mode: 'negotiating', playback, nativePlayback: key, links: [] });
    await recorder.finish();
    const body = upload.mock.calls[0][0];
    expect(Value.Check(ScreenShareQualityReportSchema, body)).toBe(true);
    expect(body.samples[1].playback).toMatchObject({ renderedFps: 59, droppedFrames: 1, paused: false });
    expect(body.samples[2].playback?.renderedFps).toBe(0);
    expect(body.samples[3].playback).toBeUndefined();
  });

  it('reports each native RTP loss window once and retries without the new field on legacy APIs', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>()
      .mockRejectedValueOnce(new ApiRequestError('unsupported loss windows', 400)).mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'sender', Promise.resolve('a'.repeat(32)), upload);
    const { peer, receive } = nativeRtpTelemetryPeer(true);
    const window = { streamId: '0123456789abcdef', startedAt: 1000, durationMs: 2000,
      video: { sent: 100, lost: 20, unknown: 1 }, fec: { sent: 20, lost: 4, unknown: 0 }, rtx: { sent: 10, lost: 2, unknown: 0 } };
    receive({ window: { ...window, video: { sent: 10, lost: 9, unknown: 2 } } }, 'rtp-loss-window');
    expect(peer.getRtpLossWindows()).toEqual([]);
    receive({ window }, 'rtp-loss-window');
    receive({ window }, 'rtp-loss-window');
    for (const at of [1000, 2000]) {
      recorder.sample({ at, mode: 'p2p', links: [{ key: peer, transport: 'p2p', rtpLossWindows: peer.getRtpLossWindows() }] });
    }
    await recorder.finish();
    expect(upload).toHaveBeenCalledTimes(2);
    const [original, retry] = upload.mock.calls.map(([body]) => JSON.parse(JSON.stringify(body)) as ScreenShareQualityReport);
    expect(Value.Check(ScreenShareQualityReportSchema, original)).toBe(true);
    expect(original.samples.map(sample => sample.links[0].rtpLossWindows)).toEqual([[window], undefined]);
    expect(retry.samples.map(sample => sample.links[0].rtpLossWindows)).toEqual([undefined, undefined]);
    peer.close();
  });

  it('uploads native recovery evidence and computed encoder output without raw addresses or a fabricated RTP rate', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'sender', Promise.resolve('a'.repeat(32)), upload);
    const { peer, receive } = nativeRtpTelemetryPeer();
    const clock = vi.spyOn(performance, 'now');
    const evidence = { phase: 'holding', reason: 'floor-raised', floorBps: 920_000, pathChanges: 1,
      feedbackBatches: 51, validWindows: 12, trialsStarted: 2, rateIncreases: 1, vbvResets: 1,
      window: { sentBps: 1_050_000, ackedBps: 880_000, packets: 180, lostPackets: 30, queueGrowthMs: -2 },
      lastTrial: { outcome: 'confirmed', requestedBps: 240_000, requests: 42, chargedBytes: 46_000,
        rtxPackets: 39, baselineSentBps: 750_000, baselineAckedBps: 630_000, sentBps: 1_050_000,
        ackedBps: 880_000, delayRiseMs: -1 } };
    try {
      const samples = [
        { encodedBytes: 100_000 },
        { encodedBytes: 190_000, rtpRateRecovery: { ...evidence, window: { ...evidence.window, address: '2001:db8::20' } } },
        { encodedBytes: 10, rtpRateRecovery: { ...evidence, lastTrial: { ...evidence.lastTrial, chargedBytes: 65_537 } } }
      ];
      for (const [index, stats] of samples.entries()) {
        const at = (index + 1) * 1000;
        clock.mockReturnValue(at);
        receive({ encoderBitrateBps: 750_000, ...stats });
        const link = { key: peer, transport: 'p2p' as const, nativeRtpStats: peer.getVideoStats() };
        recorder.sample({ at, mode: 'p2p', links: [link] });
      }
      await recorder.finish();
      const body = JSON.parse(JSON.stringify(upload.mock.calls[0][0]));
      expect(Value.Check(ScreenShareQualityReportSchema, body)).toBe(true);
      expect(body.samples.map((sample: ScreenShareQualityReport['samples'][number]) => sample.links[0].rtc)).toEqual([
        { encoderTargetMbps: 0.75 },
        { encoderTargetMbps: 0.75, encoderOutputMbps: 0.72, rtpRateRecovery: evidence },
        { encoderTargetMbps: 0.75 }
      ]);
      expect(JSON.stringify(body)).not.toContain('2001:db8');
    } finally { clock.mockRestore(); peer.close(); }
  });

  it('preserves packetization and bitrate telemetry when a legacy API rejects native recovery supplements', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>()
      .mockRejectedValueOnce(new ApiRequestError('unsupported rate recovery fields', 400)).mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'sender', Promise.resolve('a'.repeat(32)), upload);
    const key = {};
    const rtpRateRecovery = { phase: 'collecting' as const, floorBps: 100_000, pathChanges: 1, feedbackBatches: 10,
      validWindows: 1, trialsStarted: 0, rateIncreases: 0, vbvResets: 0 };
    for (const at of [1000, 2000]) {
      const link = { key, transport: 'p2p' as const, nativeRtpStats: { at, encoderBitrateBps: 750_000,
        encodedBytes: at * 100, rtpRateRecovery, rtpPacketization: { mtuBytes: 1200 } } };
      recorder.sample({ at, mode: 'p2p', links: [link] });
    }
    await recorder.finish();
    expect(upload).toHaveBeenCalledTimes(2);
    const [original, retry] = upload.mock.calls.map(([body]) => JSON.parse(JSON.stringify(body)).samples[1].links[0].rtc);
    expect(original).toEqual({ encoderTargetMbps: 0.75, encoderOutputMbps: 0.8,
      rtpRateRecovery, rtpPacketization: { mtuBytes: 1200 } });
    expect(retry).toEqual({ encoderTargetMbps: 0.75, rtpPacketization: { mtuBytes: 1200 } });
  });

  it('uploads only valid native RTP packetization aggregates and accepts older sender samples', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'sender', Promise.resolve('a'.repeat(32)), upload);
    const { peer, receive } = nativeRtpTelemetryPeer();
    const valid = { mtuBytes: 1160, windowMtuBytes: 1200, smallSent: 210, smallLost: 2, largeSent: 628, largeLost: 23 };
    const payloads = [{ ...valid, remoteAddress: '2001:db8::20' }, { ...valid, mtuBytes: 0 }, { ...valid, windowMtuBytes: 11 },
      { ...valid, smallLost: -1 }, { ...valid, smallSent: 65_536 }, { ...valid, largeLost: 0.5 },
      { mtuBytes: 1200 }, undefined];
    for (const [index, rtpPacketization] of payloads.entries()) {
      receive({ encoderBitrateBps: 750_000, rtpPacketization });
      const link = { key: peer, transport: 'p2p' as const, nativeRtpStats: peer.getVideoStats() };
      recorder.sample({ at: (index + 1) * 1000, mode: 'p2p', links: [link] });
    }
    peer.close();
    await recorder.finish();
    const body = JSON.parse(JSON.stringify(upload.mock.calls[0][0]));
    expect(Value.Check(ScreenShareQualityReportSchema, body)).toBe(true);
    expect(body.samples.map((sample: { links: Array<{ rtc?: { rtpPacketization?: unknown } }> }) =>
      sample.links[0].rtc?.rtpPacketization)).toEqual([
        valid, undefined, undefined, undefined, undefined, undefined, { mtuBytes: 1200 }, undefined
      ]);
    expect(body.samples.at(-1).links[0].rtc).toEqual({ encoderTargetMbps: 0.75 });
    expect(JSON.stringify(body)).not.toContain('2001:db8');
    body.samples[0].links[0].rtc.rtpPacketization.smallSent = 65_536;
    expect(Value.Check(ScreenShareQualityReportSchema, body)).toBe(false);
  });

  it('keeps supported bitrate and frame telemetry when the API lacks RTP packetization support', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>()
      .mockRejectedValueOnce(new ApiRequestError('unsupported packetization field', 400)).mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'sender', Promise.resolve('a'.repeat(32)), upload);
    const key = {};
    const sample = (at: number, encodedFrames: number) => recorder.sample({ at, mode: 'p2p', links: [{
      key, transport: 'p2p', nativeRtpStats: { at, encoderBitrateBps: 750_000, encodedFrames,
        rtpPacketization: { mtuBytes: 1200, smallSent: 200, smallLost: 25, largeSent: 400, largeLost: 50 } }
    }] });
    sample(1000, 60);
    sample(2000, 120);
    await recorder.finish();
    expect(upload).toHaveBeenCalledTimes(2);
    const [original, retry] = upload.mock.calls.map(([body]) => body.samples[1].links[0].rtc);
    expect(original).toMatchObject({ encoderTargetMbps: 0.75, encodedFps: 60, rtpPacketization: { mtuBytes: 1200 } });
    expect(retry).toEqual({ ...original, rtpPacketization: undefined });
  });

  it('reports native RTP encoder targets and valid frame deltas without inventing transmitted bitrate', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'sender', Promise.resolve('a'.repeat(32)), upload);
    const key = {};
    const first = { at: 1000, capturedFrames: 120, encodedFrames: 115, encoderBitrateBps: 625_000,
      congestionEstimateBps: 900_000, encodedBytes: 100_000 };
    const second = { ...first, at: 2000, capturedFrames: 180, encodedFrames: 171, encodedBytes: 175_000 };
    const reset = { ...second, at: 3100, capturedFrames: 1, encodedFrames: 0, encodedBytes: 0 };
    for (const [index, stats] of [first, second, second, reset].entries()) {
      const link = { key, transport: 'p2p' as const, nativeRtpStats: stats };
      recorder.sample({ at: (index + 1) * 1000, mode: 'p2p', links: [link] });
    }
    await recorder.finish();
    const payload = JSON.parse(JSON.stringify(upload.mock.calls[0][0]));
    expect(Value.Check(ScreenShareQualityReportSchema, payload)).toBe(true);
    expect(payload.samples.map((sample: ScreenShareQualityReport['samples'][number]) => sample.links[0].rtc)).toEqual([
      { encoderTargetMbps: 0.63, availableOutgoingMbps: 0.9 },
      { encoderTargetMbps: 0.63, encoderOutputMbps: 0.6, availableOutgoingMbps: 0.9, sourceFps: 60, encodedFps: 56 },
      { encoderTargetMbps: 0.63, availableOutgoingMbps: 0.9 },
      { encoderTargetMbps: 0.63, availableOutgoingMbps: 0.9 }
    ]);
  });

  it('logs actual NVENC RTP and browser RTP fallback separately from the requested engine and ICE route', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'sender', Promise.resolve('a'.repeat(32)), upload);
    const browserReport = new Map([
      ['video', { type: 'outbound-rtp', kind: 'video', codecId: 'av1', framesEncoded: 50, framesSent: 50 }],
      ['av1', { id: 'av1', type: 'codec', mimeType: 'video/AV1' }]
    ]) as unknown as RTCStatsReport;
    recorder.sample({ at: 1000, mode: 'mixed', links: [
      { key: {}, transport: 'turn', requestedEngine: 'native-hevc-first',
        actualVideo: { codec: 'H265', encoder: 'nvenc', mediaTransport: 'webrtc-rtp' } },
      { key: {}, transport: 'p2p', requestedEngine: 'native-hevc-first', report: browserReport }
    ] });
    await recorder.finish();
    const payload = upload.mock.calls[0][0];
    expect(Value.Check(ScreenShareQualityReportSchema, payload)).toBe(true);
    expect(payload.samples[0].links.map(link => ({ transport: link.transport, actualVideo: link.actualVideo }))).toEqual([
      { transport: 'turn', actualVideo: { codec: 'H265', encoder: 'nvenc', mediaTransport: 'webrtc-rtp' } },
      { transport: 'p2p', actualVideo: { codec: 'AV1', encoder: 'browser', mediaTransport: 'webrtc-rtp' } }
    ]);
    expect(payload.samples[0].links.every(link => link.requestedEngine === 'native-hevc-first')).toBe(true);
  });
  it('keeps supported observations when a legacy API rejects actual video attribution', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>()
      .mockRejectedValueOnce(new ApiRequestError('unexpected actualVideo', 400)).mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'sender', Promise.resolve('a'.repeat(32)), upload);
    const viewerLinkKey = 'b'.repeat(32);
    recorder.sample({ at: 1000, mode: 'turn', links: [{
      key: {}, viewerLinkKey, transport: 'turn', requestedEngine: 'native-hevc-first', turnProvider: 'coturn',
      actualVideo: { codec: 'H265', encoder: 'nvenc', mediaTransport: 'webrtc-rtp' }
    }] });
    await recorder.finish();
    expect(upload).toHaveBeenCalledTimes(2);
    const [original, retry] = upload.mock.calls.map(([payload]) => payload.samples[0].links[0]);
    expect(original.actualVideo?.encoder).toBe('nvenc');
    expect(retry).toEqual({ ...original, actualVideo: undefined });
  });
  it('retains compatible telemetry when an older API rejects a new native codec', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>()
      .mockRejectedValueOnce(new ApiRequestError('unsupported project codec', 400)).mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'sender', Promise.resolve('a'.repeat(32)), upload);
    recorder.sample({ at: 1000, mode: 'p2p', links: [
      { key: {}, transport: 'p2p', project: { ...emptyStats('h265'), implementation: 'hevc_nvenc' } },
      { key: {}, transport: 'p2p', project: emptyStats('h264') }
    ] });
    await recorder.finish();
    const [first, retry] = upload.mock.calls;
    expect(first[0].samples[0].links[0].project?.codec).toBe('h265');
    expect(retry[0].samples[0].links[0].project).toBeUndefined();
    expect(retry[0].samples[0].links[1].project?.codec).toBe('h264');
  });
  it('correlates both peers across RTP fallback and reports measured NVENC stages by role', async () => {
    const peerKey = 'c'.repeat(32);
    expect(viewerLinkKey('share-' + peerKey + '-2')).toBe(peerKey);
    expect(viewerLinkKey('share-' + peerKey + '-3')).toBe(peerKey);
    expect(viewerLinkKey('share-' + peerKey + '-3-restart')).toBe(peerKey);
    expect(viewerLinkKey('private peer name')).toBeUndefined();
    for (const role of ['viewer', 'sender'] as const) {
      const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
      const recorder = new ScreenShareQualityRecorder('room', role, Promise.resolve('a'.repeat(32)), upload);
      const nativeCadence = role === 'sender' ? {
        capture: { maxGapMs: 16, gapsOver50Ms: 0 },
        encoded: { maxGapMs: 31.5, gapsOver50Ms: 0 },
        submitted: { maxGapMs: 73.5, gapsOver50Ms: 1 }
      } : {
        receiveStart: { maxGapMs: 69, gapsOver50Ms: 1 },
        received: { maxGapMs: 80, gapsOver50Ms: 2 },
        decoded: { maxGapMs: 82, gapsOver50Ms: 2 },
        drawn: { maxGapMs: 82, gapsOver50Ms: 2 }
      };
      const keyframeRepair = { requested: 2, resentFragments: 5, completedAfterRequest: 1, suppressed: 0,
        pressure: 'random-loss' as const, correlation: -0.2 };
      const project = { ...emptyStats('av1'), nativeCadence, keyframeRepair,
        implementation: 'av1_nvenc' as const, encodedFrames: 59, encodedBytes: 123456,
        sentFrames: 55, sentFps: 55, sentBytes: 116000, receivedBytes: 72000, decodedFrames: 18, renderedFrames: 15,
        viewerDecodedFps: 18, viewerReceivedBps: 576000, mediaBufferedBytes: 24000, keyframeRequests: 2,
        videoBps: 1800000, wireBps: 2200000, firstDecodeAfterChannelMs: 910 };
      recorder.sample({ at: 1000, mode: 'turn', links: [{ key: {}, viewerLinkKey: peerKey, transport: 'turn', userCapBps: 10000000, project }] });
      await recorder.finish();
      const body = JSON.parse(JSON.stringify(upload.mock.calls[0][0])) as ScreenShareQualityReport;
      expect(Value.Check(ScreenShareQualityReportSchema, body)).toBe(true);
      const link = body.samples[0].links[0];
      expect(link.viewerLinkKey).toBe(peerKey);
      expect(link.project).toMatchObject({ implementation: 'av1_nvenc', encodedFrames: 59, keyframeRequests: 2 });
      expect(link.project?.nativeCadence).toEqual(nativeCadence);
      expect(link.project?.keyframeRepair).toEqual(keyframeRepair);
      expect(link.project?.encodeMs).toBeUndefined();
      if (role === 'sender') {
        expect(link.project).toMatchObject({ channelFrames: 55, channelBytes: 116000, viewerReceivedBps: 576000,
          viewerDecodedFps: 18, videoTargetBps: 1800000, wireBudgetBps: 2200000, mediaBufferedBytes: 24000 });
        expect(link.project?.decodedFrames).toBeUndefined();
      } else {
        expect(link.project).toMatchObject({ receivedBytes: 72000, decodedFrames: 18, renderedFrames: 15, firstDecodeAfterChannelMs: 910 });
        expect(link.project?.channelFrames).toBeUndefined();
      }
    }
  });
  it('uses each connection’s own baseline and omits raw WebRTC identifiers', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'sender',
      Promise.resolve('a'.repeat(32)), upload);
    const key = {};
    recorder.sample({ at: 1000, mode: 'p2p', links: [{ key, transport: 'p2p', report: report(1000, 100, 1000) }] });
    recorder.sample({ at: 2000, mode: 'p2p', links: [
      { key, transport: 'p2p', report: report(2000, 160, 2500) },
      { key: {}, transport: 'p2p', report: report(2000, 400, 6000) }
    ] });
    recorder.finish();
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    const body = upload.mock.calls[0]?.[0];
    expect(body).toMatchObject({ final: true, role: 'sender', samples: [
      { links: [{ link: 1 }] },
      { links: [{ link: 1, rtc: { sourceFps: 60, encodedFps: 30, sentFps: 30, averageQp: 50 } }, { link: 2 }] }
    ] });
    expect(JSON.stringify(body)).not.toMatch(/ssrc|mediaSourceId|candidateUrl|"video"/);
    recorder.sample({ at: 3000, mode: 'p2p', links: [] });
    recorder.finish();
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('uploads the native stages using the helper counter interval and omits unchanged snapshots', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'sender', Promise.resolve('a'.repeat(32)), upload);
    const track = { muted: false, getSettings: () => ({ frameRate: 60 }) } as unknown as MediaStreamTrack;
    const pacing = { receivedFrames: 60, submittedFrames: 60, refreshFrames: 0, droppedFrames: 0,
      queuedFrames: 0, inFlightFrames: 0, mode: 'worker', scheduler: 'atomics' } as const;
    const first = { at: 500, counters: { type: 'stats', dxgiFrames: 80, filteredFrames: 64, capturedFrames: 63,
      sentFrames: 60, droppedFrames: 3, contentChangedFrames: 59 } } as const;
    const second = { at: 1500, counters: { type: 'stats', dxgiFrames: 180, filteredFrames: 114, capturedFrames: 111,
      sentFrames: 103, droppedFrames: 8, contentChangedFrames: 99 } } as const;
    const stats = vi.spyOn(nativeCapture, 'getNativePacingStats')
      .mockReturnValueOnce({ ...pacing, pipeline: first })
      .mockReturnValue({ ...pacing, receivedFrames: 103, pipeline: second });
    try {
      for (const at of [1000, 2100, 3100]) recorder.sample({ at, mode: 'p2p', links: [], capture: { track, android: false } });
      await recorder.finish();
      const body = upload.mock.calls[0]?.[0];
      expect(Value.Check(ScreenShareQualityReportSchema, JSON.parse(JSON.stringify(body)))).toBe(true);
      expect(body?.samples[0].capture?.native?.pipeline).toBeUndefined();
      expect(body?.samples[1].capture?.native?.pipeline).toEqual({
        intervalMs: 1000, dxgiFps: 100, filteredFps: 50, helperFps: 48, contentChangedFps: 40,
        loopbackSentFps: 43, loopbackDroppedFrames: 5
      });
      expect(body?.samples[2].capture?.native?.pipeline).toBeUndefined();
    } finally { stats.mockRestore(); }
  });

  it('reports only interval playout times and preserves existing stats on an older API', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>()
      .mockRejectedValueOnce(new ApiRequestError('unsupported playout', 400)).mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'viewer', Promise.resolve('a'.repeat(32)), upload);
    const key = {};
    for (const n of [1, 2]) {
      const report = new Map(['video', 'audio'].map(kind => [kind, {
        id: kind, kind, type: 'inbound-rtp', timestamp: n * 1000, jitterBufferEmittedCount: n * 100,
        jitterBufferDelay: n * (kind === 'audio' ? 6 : 8), jitterBufferMinimumDelay: n, jitterBufferTargetDelay: n * 4
      }])) as unknown as RTCStatsReport;
      recorder.sample({ at: 1000 * n, mode: 'p2p', links: [{ key, transport: 'p2p', report, matchedVideoTargetMs: 65 }] });
    }
    await recorder.finish();
    const original = upload.mock.calls[0][0];
    expect(original.samples[1].links[0].rtc?.playout).toEqual({
      videoMinimumMs: 10, videoTargetMs: 40, audioMs: 60, audioMinimumMs: 10, audioTargetMs: 40, matchedVideoTargetMs: 65
    });
    expect(Value.Check(ScreenShareQualityReportSchema, JSON.parse(JSON.stringify(original)))).toBe(true);
    const retry = upload.mock.calls[1][0].samples[1].links[0].rtc;
    expect(retry?.playout).toBeUndefined();
    expect(retry?.jitterBufferMs).toBe(80);
  });

  it('measures viewer buffering, decoding and playback over the sample interval', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'viewer', Promise.resolve('a'.repeat(32)), upload);
    const video = document.createElement('video');
    Object.defineProperty(video, 'getVideoPlaybackQuality', {
      value: vi.fn()
        .mockReturnValueOnce({ totalVideoFrames: 90, droppedVideoFrames: 2 })
        .mockReturnValueOnce({ totalVideoFrames: 110, droppedVideoFrames: 5 })
    });
    const key = {};
    for (const [at, framesDecoded, jitterBufferDelay, freezeCount] of [[1000, 100, 1, 0], [2000, 120, 2, 1]]) {
      const report = new Map([
        ['video', { id: 'video', kind: 'video', type: 'inbound-rtp', timestamp: at,
          framesDecoded, jitterBufferDelay, jitterBufferEmittedCount: framesDecoded, freezeCount }],
        ['pair', { id: 'pair', type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'local' }],
        ['local', { id: 'local', type: 'local-candidate', candidateType: 'relay', relayProtocol: 'udp', url: 'turn:private' }]
      ]) as unknown as RTCStatsReport;
      recorder.sample({ at, mode: 'turn', playback: video, links: [{ key, transport: 'turn', report }] });
    }
    await recorder.finish();
    const body = upload.mock.calls[0]?.[0];
    expect(body?.samples[1]).toMatchObject({
      links: [{ rtc: { decodedFps: 20, jitterBufferMs: 50, freezes: 1, candidateType: 'relay', relayProtocol: 'udp' } }],
      playback: { renderedFps: 17, droppedFrames: 3 }
    });
    expect(JSON.stringify(body)).not.toContain('turn:private');
  });

  it('uses compositor times for native playback gaps and skips intervals with unobserved callbacks', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'viewer', Promise.resolve('a'.repeat(32)), upload);
    const video = playbackVideo();
    video.element.srcObject = nativePlaybackStream();
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    try {
      recorder.sample({ at: 1000, mode: 'turn', links: [], playback: video.element });
      video.present(800, 1, 920);
      video.present(866, 2, 935);
      video.present(956, 8, 956);
      video.present(972, 9, 975);
      recorder.sample({ at: 2000, mode: 'turn', links: [], playback: video.element });
      await recorder.finish();
      const samples = upload.mock.calls[0][0].samples;
      expect(samples[0].playback?.cadence).toBeUndefined();
      expect(samples[1].playback?.cadence).toEqual({ maxGapMs: 66, gapsOver50Ms: 1 });
    } finally { now.mockRestore(); }
  });

  it('releases native playback callbacks on source switches and recorder finish', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'viewer', Promise.resolve('a'.repeat(32)), upload);
    const video = playbackVideo();
    const sample = (at: number) => recorder.sample({ at, mode: 'turn', links: [], playback: video.element });
    video.element.srcObject = nativePlaybackStream();
    sample(1000);
    expect(video.pending).toBe(1);
    video.present(100, 1);
    video.present(170, 2);

    video.element.srcObject = {} as MediaStream;
    video.present(200, 3);
    expect(video.pending).toBe(0);
    sample(2000);
    expect(video.pending).toBe(0);

    video.element.srcObject = nativePlaybackStream();
    sample(3000);
    expect(video.pending).toBe(1);
    video.present(260, 4);
    sample(4000);
    await recorder.finish();
    expect(video.pending).toBe(0);
    expect(upload.mock.calls[0][0].samples.every(sample => sample.playback?.cadence === undefined)).toBe(true);
  });

  it('drops playback cadence on a legacy API retry while retaining playback counters', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>()
      .mockRejectedValueOnce(new ApiRequestError('unsupported playback fields', 400)).mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'viewer', Promise.resolve('a'.repeat(32)), upload);
    const video = playbackVideo();
    video.element.srcObject = nativePlaybackStream();
    Object.defineProperty(video.element, 'getVideoPlaybackQuality', { value: vi.fn()
      .mockReturnValueOnce({ totalVideoFrames: 100, droppedVideoFrames: 1 })
      .mockReturnValueOnce({ totalVideoFrames: 160, droppedVideoFrames: 3 })
    });
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    try {
      recorder.sample({ at: 1000, mode: 'turn', links: [], playback: video.element });
      video.present(900, 100);
      video.present(968, 101);
      recorder.sample({ at: 2000, mode: 'turn', links: [], playback: video.element });
      await recorder.finish();
      expect(upload).toHaveBeenCalledTimes(2);
      const [first, retry] = upload.mock.calls.map(([body]) => body.samples[1].playback);
      expect(first?.cadence).toEqual({ maxGapMs: 68, gapsOver50Ms: 1 });
      expect(retry?.cadence).toBeUndefined();
      expect(retry).toMatchObject({ renderedFps: 58, droppedFrames: 2 });
    } finally { now.mockRestore(); }
  });

  it('uploads both selected ICE types and only aggregate direct-check evidence', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'viewer', Promise.resolve('a'.repeat(32)), upload);
    const report = new Map([
      ['transport', { id: 'transport', type: 'transport', selectedCandidatePairId: 'relay-pair' }],
      ['relay-pair', { id: 'relay-pair', type: 'candidate-pair', state: 'succeeded',
        localCandidateId: 'local-relay', remoteCandidateId: 'remote-direct', requestsSent: 40, responsesReceived: 39, requestsReceived: 20 }],
      ['direct-pair', { id: 'direct-pair', type: 'candidate-pair', state: 'in-progress',
        localCandidateId: 'local-direct', remoteCandidateId: 'remote-direct', requestsSent: 7, responsesReceived: 0, requestsReceived: 3 }],
      ['local-direct', { id: 'local-direct', type: 'local-candidate', candidateType: 'srflx', protocol: 'udp',
        networkType: 'wifi', address: '192.0.2.1', port: 12345 }],
      ['local-relay', { id: 'local-relay', type: 'local-candidate', candidateType: 'relay', protocol: 'udp',
        relayProtocol: 'tls', networkType: 'ethernet', url: 'turn:private' }],
      ['local-unknown', { id: 'local-unknown', type: 'local-candidate', candidateType: 'host', networkType: 'private-adapter-name' }],
      ['remote-direct', { id: 'remote-direct', type: 'remote-candidate', candidateType: 'host', protocol: 'udp', usernameFragment: 'private-ufrag' }]
    ]) as unknown as RTCStatsReport;
    const ice = { requestedPolicy: 'all', appliedPolicy: 'all', policyReason: 'default', state: 'connected',
      gatheringState: 'complete', ageMs: 750, attemptReason: 'initial',
      localCandidateErrors: 2, remoteCandidateErrors: 1, iceServerUnreachableErrors: 1 } as const;
    recorder.sample({ at: 1000, mode: 'turn', links: [{ key: {}, transport: 'turn', report, ice }] });

    await recorder.finish();
    const body = upload.mock.calls[0]?.[0];
    expect(body?.samples[0].links[0].ice).toEqual({
      requestedPolicy: 'all', appliedPolicy: 'all', policyReason: 'default', state: 'connected',
      gatheringState: 'complete', ageMs: 750, attemptReason: 'initial',
      localCandidateErrors: 2, remoteCandidateErrors: 1,
      selectedReason: 'relay-pair', localCandidateType: 'relay', remoteCandidateType: 'host',
      localDirectCandidates: 2, remoteDirectCandidates: 1, directChecksSent: 7, directResponsesReceived: 0,
      evidence: { directChecksReceived: 3, directUdpPairs: 1, directTcpPairs: 0, directSucceededPairs: 0,
        selectedRelayProtocol: 'tls', selectedLocalAdapter: 'ethernet', directLocalAdapters: ['wifi'], iceServerUnreachableErrors: 1 }
    });
    expect(Value.Check(ScreenShareQualityReportSchema, JSON.parse(JSON.stringify(body)))).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/192\.0\.2\.1|12345|turn:private|private-ufrag|private-adapter-name|candidateId/i);
  });

  it('retries without extended ICE evidence when an older API rejects the new fields', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>()
      .mockRejectedValueOnce(new ApiRequestError('unsupported ICE fields', 400)).mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'viewer', Promise.resolve('a'.repeat(32)), upload);
    const ice = { requestedPolicy: 'all', appliedPolicy: 'all', policyReason: 'default', state: 'connected',
      ageMs: 100, attemptReason: 'initial', localCandidateErrors: 1, iceServerUnreachableErrors: 1 } as const;
    recorder.sample({ at: 1000, mode: 'turn', links: [
      { key: {}, viewerLinkKey: 'a'.repeat(32), transport: 'turn', ice }
    ] });

    await recorder.finish();
    const [first, retry] = upload.mock.calls.map(([body]) => body.samples[0].links[0]);
    expect(first.ice?.evidence).toEqual({ iceServerUnreachableErrors: 1 });
    expect(retry.ice?.evidence).toBeUndefined();
    expect(retry.ice?.localCandidateErrors).toBe(1);
    expect(retry.viewerLinkKey).toBe(first.viewerLinkKey);
  });

  it('keeps a very large diagnostic batch within the upload limit and retains the latest ICE sample', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'viewer', Promise.resolve('a'.repeat(32)), upload);
    const keys = Array.from({ length: 5 }, () => ({}));
    const wide = 0.0000012345678901234567;
    const big = 123_456_789_012_345;
    const ice = { requestedPolicy: 'all', appliedPolicy: 'all', policyReason: 'default', state: 'connected',
      gatheringState: 'complete', ageMs: 86_400_000, attemptReason: 'negotiation-timeout',
      lastRetryReason: 'media-stalled', lastRetryAgoMs: 86_400_000,
      localCandidateErrors: 65_535, remoteCandidateErrors: 65_535 } as const;
    const project = { ...emptyStats(), width: big, height: big, rawFps: wide, encodedFps: wide,
      decodedFps: wide, renderedFps: wide, encodeMs: wide, sentBps: big,
      queueDrops: big, expiredDrops: big, droppedFrames: big };
    const encoding = { maxBitrate: big, maxFramerate: wide, scaleResolutionDownBy: wide,
      degradationPreference: 'maintain-resolution' } as const;
    for (let index = 1; index <= 8; index++) {
      const cumulative = big * index;
      const report = new Map([
        ['video', { id: 'video', type: 'inbound-rtp', timestamp: index * 70, kind: 'video', codecId: 'codec',
          frameWidth: big, frameHeight: big, framesPerSecond: wide, framesReceived: cumulative,
          framesDecoded: cumulative, framesDropped: cumulative, framesAssembledFromMultiplePackets: cumulative,
          bytesReceived: cumulative, totalDecodeTime: cumulative, totalAssemblyTime: cumulative,
          freezeCount: cumulative, totalFreezesDuration: 1000 * index, packetsLost: cumulative, packetsReceived: cumulative, jitter: wide,
          jitterBufferDelay: cumulative, jitterBufferEmittedCount: cumulative, powerEfficientDecoder: true,
          nackCount: cumulative, pliCount: cumulative, firCount: cumulative, retransmittedBytesReceived: cumulative }],
        ['codec', { id: 'codec', type: 'codec', mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=640028' }],
        ['pair', { id: 'pair', type: 'candidate-pair', selected: true, state: 'succeeded', currentRoundTripTime: wide,
          localCandidateId: 'local', remoteCandidateId: 'remote', availableOutgoingBitrate: big }],
        ['local', { id: 'local', type: 'local-candidate', candidateType: 'relay', relayProtocol: 'udp' }],
        ['remote', { id: 'remote', type: 'remote-candidate', candidateType: 'srflx' }]
      ]) as unknown as RTCStatsReport;
      recorder.sample({ at: index * 1000, mode: 'turn', links: keys.map(key => ({ key, transport: 'turn',
        turnProvider: 'coturn', ice, project, encoding, report })) });
    }
    await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
    const body = upload.mock.calls[0][0];
    expect(new TextEncoder().encode(JSON.stringify(body)).byteLength).toBeLessThanOrEqual(SCREEN_SHARE_QUALITY_BODY_LIMIT);
    expect(body.samples.at(-1)).toMatchObject({ at: 8000, links: [
      { ice: { localCandidateType: 'relay' } }, { ice: { localCandidateType: 'relay' } },
      { ice: { localCandidateType: 'relay' } }, { ice: { localCandidateType: 'relay' } },
      { ice: { localCandidateType: 'relay' } }
    ] });
  });

  it('retries a transiently failed batch with the original sequence while still sampling', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>()
      .mockRejectedValueOnce(new Error('connection interrupted')).mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'viewer', Promise.resolve('a'.repeat(32)), upload);
    const start = Date.now() - 7000;
    for (let index = 0; index < 8; index++) {
      recorder.sample({ at: start + index * 1000, mode: 'turn', links: [] });
    }
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    recorder.sample({ at: Date.now() + 1000, mode: 'turn', links: [] });
    expect(upload).toHaveBeenCalledTimes(1);
    recorder.sample({ at: Date.now() + 10000, mode: 'turn', links: [] });
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    expect(upload.mock.calls[1]?.[0]).toEqual(upload.mock.calls[0]?.[0]);

    recorder.finish();
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(3));
    expect(upload.mock.calls[2]?.[0]).toMatchObject({ final: true, sequence: 1, samples: [{ mode: 'turn' }, { mode: 'turn' }] });
  });

  it('uploads during an active share and retains zero-fps intervals', async () => {
    const upload = vi.fn<(body: ScreenShareQualityReport) => Promise<void>>().mockResolvedValue(undefined);
    const recorder = new ScreenShareQualityRecorder('room', 'sender',
      Promise.resolve('a'.repeat(32)), upload);
    const key = {};
    for (let second = 1; second <= 8; second++) {
      recorder.sample({ at: second * 1000, mode: 'p2p',
        links: [{ key, transport: 'p2p', report: report(second * 1000, 100, 1000) }] });
    }
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    expect(upload.mock.calls[0]?.[0]).toMatchObject({ final: false, sequence: 0 });
    expect(upload.mock.calls[0]?.[0]?.samples.at(-1)?.links[0]?.rtc)
      .toMatchObject({ sourceFps: 0, encodedFps: 0, sentFps: 0 });
  });
});
