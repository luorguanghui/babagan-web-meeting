import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as client from '../client/client-host.js';
import { LanguageProvider } from '../i18n/i18n.js';
import { WebRtcStatsPanel } from './webrtc-stats-panel.js';
import type { PunchRecord } from '../meeting/p2p-punch.js';

afterEach(cleanup);

it.each([
  ['en', 'Input confirmation RTT (P90 0 ms · P99 17 ms · 14 samples)'],
  ['zh-CN', '输入确认往返（P90 0 毫秒 · P99 17 毫秒 · 14 次采样）']
] as const)('shows input confirmation timing in %s, including a zero reading', (locale, message) => {
  render(<LanguageProvider initialLocale={locale}><WebRtcStatsPanel
    embedded mode="p2p" requestedCodec="auto" inputTiming={{ p90Ms: 0, p99Ms: 17, samples: 14 }}
  /></LanguageProvider>);

  expect(screen.getByText(message)).toBeVisible();
});

it('shows a failed probe with its generation and no media-switch label', () => {
  const base = { at: 1000, id: 'viewer-session', peer: 'Bob', generation: 'share-2' };
  const rows: PunchRecord[] = [
    { ...base, stage: 'sampling', ipv6Status: 'no-source' },
    { ...base, stage: 'hit' },
    { ...base, stage: 'fallback', detail: 'media-preflight-timeout' }
  ];
  render(<LanguageProvider initialLocale="zh-CN"><WebRtcStatsPanel embedded mode="turn" requestedCodec="auto"
    punch={{ history: () => rows, subscribe: () => () => {} }} /></LanguageProvider>);
  expect(screen.getByText('P2P 连接记录')).toBeInTheDocument();
  expect(screen.getByText(/没有可用的 IPv6 源地址/)).toBeInTheDocument();
  expect(screen.getByText(/媒体预检超时/)).toBeInTheDocument();
  expect(screen.getByLabelText('P2P JSON')).toHaveValue(JSON.stringify(rows, null, 2));
  expect(screen.queryByText('打洞线路承载视频')).not.toBeInTheDocument();
});

it.each([
  ['zh-CN', '样本数/不同公网端口数', '探测超时', '发包额度已用尽', '继续使用中继', '超时或发包额度用尽'],
  ['en', 'samples/distinct public ports', 'Probe timed out', 'Packet budget exhausted', 'Relay retained', 'Timeout or packet budget exhausted']
] as const)('explains STUN counts and probe outcomes in %s without changing the raw history', (locale, counts, ...outcomes) => {
  const base = { at: 1000, id: 'viewer-session', peer: 'Bob', generation: 'share-3' };
  const detail = 'both-linear IPv4 #1 · STUN local 5/5, peer 3/3';
  const reasons = ['probe-timeout', 'probe-packet-budget-exhausted', 'round-finished', 'probe-budget-or-timeout'];
  const rows: PunchRecord[] = [
    { ...base, stage: 'round', detail },
    ...reasons.map(reason => ({ ...base, stage: 'fallback' as const, detail: reason }))
  ];
  const { container } = render(<LanguageProvider initialLocale={locale}><WebRtcStatsPanel embedded mode="turn" requestedCodec="auto"
    punch={{ history: () => rows, subscribe: () => () => {} }} /></LanguageProvider>);
  expect(screen.getByText(counts, { exact: false })).toBeInTheDocument();
  const items = container.querySelectorAll('li');
  expect(items[0]).toHaveTextContent(detail);
  expect(items[0]).toHaveTextContent(locale === 'en' ? 'Trying predicted ports' : '先预测下一批端口');
  reasons.forEach((reason, i) => {
    expect(items[i + 1]).toHaveTextContent(reason);
    expect(items[i + 1]).toHaveTextContent(outcomes[i]);
  });
  expect(screen.getByLabelText('P2P JSON')).toHaveValue(JSON.stringify(rows, null, 2));
});

it.each(['windows', undefined, 'android'] as const)('keeps mobile retransmission rows off the desktop (%s)', platform => {
  const hook = vi.spyOn(client, 'useClientHost').mockReturnValue({
    joined: true, update: 'idle', host: platform && { platform, request: vi.fn(), subscribe: vi.fn() }
  });
  try {
    render(<LanguageProvider initialLocale="en"><WebRtcStatsPanel embedded requestedCodec="auto"
      snapshot={{ sampledAt: 10, counters: {}, receiver: { retransmittedBytes: 512, nackCount: 2 } }}
    /></LanguageProvider>);
    expect(rowValue('NACK / PLI / FIR')).toHaveTextContent(platform === 'android' ? '2 / – / –' : '2 / 0 / 0');
    expect(Boolean(screen.queryByText('Retransmitted data'))).toBe(platform === 'android');
  } finally { hook.mockRestore(); }
});

it('separates video loss, shared audio loss and local Opus playback problems', () => {
  render(<LanguageProvider initialLocale="zh-CN"><WebRtcStatsPanel embedded mode="p2p" requestedCodec="auto"
    snapshot={{ sampledAt: 1, counters: {}, receiver: { packetsLost: 0, audioPacketsLost: 2,
      nativeAudioConcealedMs: 40, nativeAudioLatePackets: 1, nativeAudioQueueOverruns: 0, nativeAudioRecoveredPackets: 3 } }}
  /></LanguageProvider>);
  expect(rowValue('视频丢包数')).toHaveTextContent(/^0$/);
  expect(rowValue('共享音频丢包数')).toHaveTextContent(/^2$/);
  expect(rowValue('共享音频 RED 恢复包数')).toHaveTextContent(/^3$/);
  expect(rowValue('音频迟到包数')).toHaveTextContent(/^1$/);
  expect(rowValue('音频丢包补偿时长')).toHaveTextContent(/^40 ms$/);
  expect(rowValue('音频队列溢出次数')).toHaveTextContent(/^0$/);
  expect(screen.queryByText('原生音视频输出队列时间戳差')).not.toBeInTheDocument();
});

it('shows the recent jitter buffer delay alongside the receive bitrate', () => {
  render(<LanguageProvider initialLocale="zh-CN"><WebRtcStatsPanel embedded mode="p2p" requestedCodec="auto"
    snapshot={{ sampledAt: 1, counters: {},
      sender: { bitrateMbps: 8.2, encoderTargetBitrateMbps: 8.4, availableOutgoingBitrateMbps: 9.3 },
      receiver: { bitrateMbps: 8.9, availableOutgoingBitrateMbps: 0.3,
        averageJitterBufferDelayMs: 10.75, averageIntervalJitterBufferDelayMs: 4.1,
        playout: { videoMinimumMs: 3, videoTargetMs: 8, audioMs: 32.5 } }
    }}
  /></LanguageProvider>);

  expect(rowValue('实际接收视频码率')).toHaveTextContent(/^8\.9 Mbps$/);
  expect(rowValue('抖动缓冲时长（最近采样）')).toHaveTextContent(/^4\.1 ms$/);
  expect(rowValue('视频最低缓冲')).toHaveTextContent(/^3 ms$/);
  expect(rowValue('视频目标缓冲')).toHaveTextContent(/^8 ms$/);
  expect(rowValue('共享音频缓冲')).toHaveTextContent(/^32\.5 ms$/);
  expect(screen.queryByText('10.75 ms')).not.toBeInTheDocument();
  expect(screen.queryByText('可用上行带宽')).not.toBeInTheDocument();
  expect(screen.queryByText('0.3 Mbps')).not.toBeInTheDocument();
  expect(rowValue('实际发送码率')).toHaveTextContent(/^8\.2 Mbps$/);
  expect(rowValue('编码器目标码率')).toHaveTextContent(/^8\.4 Mbps$/);
  expect(rowValue('RTC 可用估值')).toHaveTextContent(/^9\.3 Mbps$/);
});

it('shows the native rendered rate alongside receive and decode rates', () => {
  render(<LanguageProvider initialLocale="zh-CN"><WebRtcStatsPanel embedded mode="p2p" requestedCodec="auto"
    actualVideo={{ codec: 'H265', encoder: 'nvenc', mediaTransport: 'webrtc-rtp' }}
    snapshot={{ sampledAt: 1, counters: {}, receiver: { decodedFramesPerSecond: 59.8, receivedFramesPerSecond: 60,
      renderedFramesPerSecond: 3.5,
      presentationWaitMs: 94.2, playoutTargetMs: 100, playoutStrategy: 'view',
      bitrateMbps: 4.62, averageAssemblyTimeMs: 0.72, averageIntervalJitterBufferDelayMs: 2.6, freezeCount: 0 } }}
  /></LanguageProvider>);

  expect(rowValue('解码帧率')).toHaveTextContent(/^59\.8$/);
  expect(rowValue('完整帧接收速率（最近采样）')).toHaveTextContent(/^60$/);
  expect(rowValue('原生渲染帧率')).toBeVisible();
  expect(rowValue('原生渲染帧率')).toHaveTextContent(/^3\.5$/);
  expect(rowValue('实际播放等待时间（解码后，最近平均）')).toHaveTextContent(/^94\.2 ms$/);
  expect(rowValue('视频缓冲目标')).toHaveTextContent(/^100 ms$/);
  expect(rowValue('当前播放策略')).toHaveTextContent('会议 · 流畅优先');
  expect(rowValue('实际接收视频码率')).toHaveTextContent(/^4\.62 Mbps$/);
  expect(rowValue('卡顿次数')).toHaveTextContent(/^0$/);
  expect(rowValue('平均帧组装耗时（最近采样）')).toHaveTextContent(/^0\.72 ms$/);
});

it.each([
  ['NVENC', 'nvenc', 'H265'],
  ['Browser encoding', 'browser', 'AV1']
] as const)('separates the actual %s encoder from RTP and the selected route', (label, encoder, codec) => {
  render(<LanguageProvider initialLocale="en"><WebRtcStatsPanel
    embedded mode="turn" turnProvider="coturn" requestedCodec="auto"
    actualVideo={{ codec, encoder, mediaTransport: 'webrtc-rtp' }}
  /></LanguageProvider>);
  expect(screen.getByRole('heading', { name: 'WebRTC statistics TURN relay · coturn' })).toBeInTheDocument();
  expect(rowValue('Actual video codec')).toHaveTextContent(codec === 'H265' ? 'H.265' : codec);
  expect(rowValue('Video encoder')).toHaveTextContent(label);
  expect(rowValue('Video media transport')).toHaveTextContent('WebRTC RTP');
});

describe('MoQ media statistics', () => {
  it('shows measured sender values, including zero, and hides stale WebRTC data', () => {
    render(<LanguageProvider initialLocale="en"><WebRtcStatsPanel
      embedded mode="cloudflare-moq" requestedCodec="auto"
      snapshot={{ sampledAt: 1, counters: {}, sender: { codec: 'stale-codec', selectedCandidateType: 'relay' } }}
      moqStats={{
        role: 'sender', protocol: 'moqt-18', codec: 'avc1.640028', width: 1920, height: 1080,
        encoder: 'nvenc', rendition: 'main', targetFps: 60,
        frameRate: 0, videoMbps: 0, audioMbps: 0.128, relayMbps: 1.25, hasAudio: true
      }}
    /></LanguageProvider>);

    expect(screen.getByRole('heading', { name: 'MoQ statistics Cloudflare MoQ' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Sender' })).toBeInTheDocument();
    expect(rowValue('Video codec')).toHaveTextContent('avc1.640028');
    expect(rowValue('Resolution')).toHaveTextContent('1920×1080');
    expect(rowValue('Encoder implementation')).toHaveTextContent('NVENC');
    expect(rowValue('Active video track')).toHaveTextContent('Main');
    expect(rowValue('Selected frame rate')).toHaveTextContent(/^60 fps$/);
    expect(rowValue('Encoded frame rate')).toHaveTextContent(/^0 fps$/);
    expect(rowValue('Encoded video bitrate')).toHaveTextContent(/^0 Mbps$/);
    expect(rowValue('Encoded audio bitrate')).toHaveTextContent(/^0.13 Mbps$/);
    expect(rowValue('Upload to relay')).toHaveTextContent(/^1.25 Mbps$/);
    expect(rowValue('Shared audio')).toHaveTextContent('Yes');
    expect(screen.queryByText('Round-trip time to relay')).not.toBeInTheDocument();
    expect(screen.queryByText(/stale-codec|Selected candidate|Requested codec|NACK/)).not.toBeInTheDocument();
  });

  it('renders viewer readings in Chinese', () => {
    render(<LanguageProvider initialLocale="zh-CN"><WebRtcStatsPanel
      embedded mode="cloudflare-moq" requestedCodec="h264"
      moqStats={{
        role: 'viewer', protocol: 'moqt-18', frameRate: 58.7, renderedFps: 55,
        droppedFrames: 0, videoMbps: 3.45, relayRttMs: 18, hasAudio: false
      }}
    /></LanguageProvider>);

    expect(screen.getByRole('heading', { name: '接收端' })).toBeInTheDocument();
    expect(rowValue('接收视频帧率')).toHaveTextContent('58.7 fps');
    expect(rowValue('播放帧率')).toHaveTextContent('55 fps');
    expect(rowValue('丢帧数')).toHaveTextContent(/^0$/);
    expect(rowValue('接收视频码率')).toHaveTextContent('3.45 Mbps');
    expect(rowValue('到中继的往返时延')).toHaveTextContent('18 ms');
    expect(rowValue('共享音频')).toHaveTextContent('否');
    expect(screen.queryByText(/接收音频码率|端到端/)).not.toBeInTheDocument();
  });

  it.each([
    [true, 'Collecting statistics…'],
    [false, 'No active screen-share data.']
  ] as const)('shows the correct empty state when MoQ active is %s', (active, message) => {
    render(<LanguageProvider initialLocale="en"><WebRtcStatsPanel
      embedded mode="cloudflare-moq" active={active} requestedCodec="auto"
    /></LanguageProvider>);
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByText('Protocol')).not.toBeInTheDocument();
  });
});

function rowValue(label: string): Element {
  const value = screen.getByText(label, { selector: 'dt', exact: true }).nextElementSibling;
  if (!value) throw new Error('Missing statistics row value');
  return value;
}
