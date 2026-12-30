import type { P2pTurnProvider, ScreenShareActualVideo, ScreenShareCodec } from '@meeting/contracts';
import { useSyncExternalStore } from 'react';
import { useClientHost } from '../client/client-host.js';
import type { PunchCoordinator, PunchRecord } from '../meeting/p2p-punch.js';
import type { RemoteInputTimingSnapshot } from '../meeting/remote-input-timing.js';
type ConnectionHistory = Pick<PunchCoordinator, 'history' | 'subscribe'>;

import { type MessageKey, useI18n } from '../i18n/i18n.js';
import type { P2pEncodingDiagnostics } from '../meeting/p2p-share-controller.js';
import type { ScreenTransportMode, ScreenTurnProvider } from '../meeting/screen-transport-mode.js';
import type { MoqStatsSnapshot } from '../meeting/screen-moq-stats.js';
import type { WebRtcMediaStats, WebRtcStatsSnapshot } from '../meeting/webrtc-stats.js';
import { ProjectMediaSection } from '../meeting/software-media/project-stats.js';
import type { ProjectStats } from '../meeting/software-media/encoder.js';
import { describeH264Profile } from '../meeting/h264-profile.js';

const modeKeys: Record<ScreenTransportMode, MessageKey> = {
  'cloudflare-sfu': 'screenTransport.cloudflareSfu',
  'cloudflare-moq': 'screenTransport.cloudflareMoq',
  p2p: 'screenTransport.p2p',
  turn: 'screenTransport.turn',
  sfu: 'screenTransport.sfu',
  mixed: 'screenTransport.mixed',
  negotiating: 'screenTransport.negotiating',
  waiting: 'screenTransport.waiting'
};
const turnProviderKeys: Record<ScreenTurnProvider, MessageKey> = {
  coturn: 'screenTransport.turnCoturn',
  mixed: 'screenTransport.turnMixed'
};

export function WebRtcStatsPanel({
  snapshot,
  actualVideo,
  moqStats,
  requestedCodec,
  mode = 'sfu',
  turnProvider,
  encodingDiagnostics,
  projectReceiver,
  punch,
  inputTiming,
  onProjectAudioResume,
  embedded = false,
  active = true
}: {
  snapshot?: WebRtcStatsSnapshot;
  actualVideo?: ScreenShareActualVideo;
  moqStats?: MoqStatsSnapshot;
  requestedCodec: ScreenShareCodec;
  mode?: ScreenTransportMode;
  turnProvider?: P2pTurnProvider | 'mixed';
  encodingDiagnostics?: ReadonlyMap<string, P2pEncodingDiagnostics>;
  projectReceiver?: ProjectStats;
  punch?: ConnectionHistory;
  inputTiming?: RemoteInputTimingSnapshot;
  onProjectAudioResume?: () => void;
  embedded?: boolean;
  active?: boolean;
}) {
  const { t } = useI18n();
  const transportKey = mode === 'turn' && turnProvider !== undefined
    ? turnProviderKeys[turnProvider]
    : modeKeys[mode];
  const hasMediaStats = Boolean(snapshot?.sender || snapshot?.receiver || projectReceiver);
  const hasEncodingDiagnostics = (encodingDiagnostics?.size ?? 0) > 0;
  const isMoq = mode === 'cloudflare-moq';
  const heading = <>
      <span>{t(isMoq ? 'stats.moq.heading' : 'stats.heading')}</span>
      <span className="webrtc-transport-badge" data-mode={mode} aria-live="polite">{t(transportKey)}</span>
    </>;
  const content = isMoq ? <MoqStatsContent stats={moqStats} active={active} /> : <>
    <p className="webrtc-stats-note">{t('stats.requestedCodec')}: {requestedCodec === 'auto' ? t('controls.codecAuto') : requestedCodec.toUpperCase()}</p>
    {!hasMediaStats && !hasEncodingDiagnostics && !actualVideo
      ? <p>{t(active ? 'stats.collecting' : 'stats.noData')}</p>
      : <div className="webrtc-stats-grid">
        {snapshot?.sender && <StatsSection title={t('stats.sender')} stats={snapshot.sender} actualVideo={actualVideo} sender />}
        {snapshot?.receiver && <StatsSection title={t('stats.receiver')} stats={snapshot.receiver} actualVideo={actualVideo} />}
        {!snapshot?.sender && !snapshot?.receiver && actualVideo && (!hasEncodingDiagnostics || !actualVideo.encoder)
          && <section><dl><ActualVideoRows video={actualVideo} /></dl></section>}
        {projectReceiver && <ProjectMediaSection viewer stats={projectReceiver} onResumeAudio={onProjectAudioResume} />}
        {encodingDiagnostics && encodingDiagnostics.size > 0 && <EncodingDiagnosticsSection diagnostics={encodingDiagnostics} />}
      </div>}
    {punch && <PunchHistory coordinator={punch} />}
    {inputTiming && <p>{t('stats.inputConfirmation', {
      p90: inputTiming.p90Ms, p99: inputTiming.p99Ms, count: inputTiming.samples
    })}</p>}
  </>;
  if (embedded) return <section className="webrtc-stats-panel webrtc-stats-panel-embedded">
    <h3 className="webrtc-stats-heading">{heading}</h3>
    {content}
  </section>;
  return <details className="webrtc-stats-panel">
    <summary>{heading}</summary>
    {content}
  </details>;
}

const ipv6Labels: Record<NonNullable<PunchRecord['ipv6Status']>, [string, string]> = {
  'no-source': ['没有可用的 IPv6 源地址', 'No usable IPv6 source'],
  'bind-failed': ['IPv6 套接字绑定失败', 'IPv6 socket bind failed'],
  'no-server': ['未解析到 IPv6 采样节点', 'No IPv6 sampling endpoint resolved'],
  'no-sample': ['没有可用的 IPv6 采样结果', 'No usable IPv6 sample'],
  'no-witness': ['未解析到 IPv6 见证节点', 'No IPv6 witness resolved'],
  'no-receipt': ['未取得匹配的 IPv6 回执', 'No matching IPv6 receipt'],
  receipt: ['本机已收到 IPv6 回执，直连还需对端有可用的 IPv6 地址', 'IPv6 receipt received locally. Direct IPv6 also requires a usable peer address.']
};
const punchLabels: Record<PunchRecord['stage'],[string,string]> = {
  sampling: ['采集 NAT 映射','Sampling NAT mappings'], probing: ['开始探测','Probing peer'], round: ['探测轮次','Probe round'],
  hit: ['探测命中','Peer responded'], qualified: ['媒体数据报预检通过','Media datagram check passed'],
  selected: ['ICE 选中打洞候选对','ICE selected punched pair'],
  media: ['打洞线路承载视频','Video flowing on punched pair'], control: ['远控通道就绪','Control channel ready'],
  fallback: ['探测或线路结束','Probe or route ended'], direct: ['已选用常规直连','Standard direct pair selected'],
  'quality-probe': ['开始比较直连','Comparing direct paths'], 'quality-keep': ['保留当前线路','Kept current route'],
  'quality-switch': ['画面切到更优直连','Playback switched to a better direct path']
};
const punchModeLabels = new Map<string, [string, string]>([
  ['both-linear', ['双方端口等步长变化，先预测下一批端口', 'Both port sequences have a steady stride. Trying predicted ports.']],
  ['mixed-birthday', ['至少一方端口等步长变化，加入随机探测', 'At least one sequence has a steady stride. Adding randomized probes.']],
  ['both-random-birthday', ['双方端口均不规则，尝试随机碰撞', 'Both port sequences are irregular. Trying randomized ports.']]
]);
const punchEndLabels = new Map<string, [string, string]>([
  ['round-finished', ['本轮结束，继续使用中继', 'Relay retained after this round']],
  ['probe-timeout', ['探测超时，未完成握手', 'Probe timed out before the handshake completed']],
  ['probe-packet-budget-exhausted', ['探测发包额度已用尽', 'Packet budget exhausted']],
  ['probe-budget-or-timeout', ['超时或发包额度用尽，旧版未区分', 'Timeout or packet budget exhausted (legacy report)']],
  ['media-preflight-timeout', ['媒体预检超时', 'Media preflight timed out']]
]);
function PunchHistory({coordinator}: {coordinator: ConnectionHistory}) {
  const rows = useSyncExternalStore(coordinator.subscribe,coordinator.history);
  const {locale} = useI18n();
  if (!rows.length) return null;
  const language = locale === 'en' ? 1 : 0;
  return <details><summary>{locale === 'en' ? 'P2P connection history' : 'P2P 连接记录'}</summary>
    {rows.some(row => row.stage === 'round' && row.detail?.includes('STUN local')) &&
      <p className="webrtc-stats-note">{locale === 'en'
        ? 'STUN counts show samples/distinct public ports for each side. Probes can change mode as port mappings vary or a phase ends without a match.'
        : 'STUN 的 local（本机）和 peer（对端）均显示样本数/不同公网端口数。双方端口映射变化或当前阶段未命中时，探测模式可能切换。'}</p>}
    <ol>{rows.map((row,i) => {
      const explanation = row.detail && (row.stage === 'fallback' ? punchEndLabels.get(row.detail)
        : row.stage === 'round' ? punchModeLabels.get(row.detail.split(' ', 1)[0]) : undefined);
      return <li key={i}>
        <time dateTime={new Date(row.at).toISOString()}>{new Date(row.at).toLocaleTimeString(locale)}</time>{' '}
        {punchLabels[row.stage][language]} {row.detail}
        {explanation && <> · {explanation[language]}</>}
        {row.ipv6Status && <> · {ipv6Labels[row.ipv6Status][language]}</>}
        {' · '}{row.peer} · <code>{row.id}</code> · <code>{row.generation}</code>
      </li>;
    })}</ol>
    <details><summary>JSON</summary><textarea readOnly aria-label="P2P JSON" rows={8}
      value={JSON.stringify(rows,null,2)} onFocus={event => event.currentTarget.select()} /></details>
  </details>;
}

function MoqStatsContent({ stats, active }: {
  stats?: MoqStatsSnapshot;
  active: boolean;
}) {
  const { t } = useI18n();
  if (!stats) return <p>{t(active ? 'stats.collecting' : 'stats.noData')}</p>;

  const sender = stats.role === 'sender';
  const rows: Array<[string, string | undefined]> = [
    [t('stats.moq.protocol'), stats.protocol],
    [t('stats.moq.route'), stats.route === 'physical' ? t('stats.moq.physical')
      : stats.route === 'direct' ? t('stats.moq.direct') : undefined],
    [t('stats.encoderImplementation'), sender && stats.encoder ? stats.encoder === 'nvenc' ? 'NVENC' : t('controls.browserEncoding') : undefined],
    [t('stats.moq.rendition'), stats.rendition === 'main' ? t('stats.moq.primary') : stats.rendition === 'compatible'
      ? t('stats.moq.compatible') : stats.rendition === 'both' ? t('stats.moq.both') : undefined],
    [t('stats.moq.targetFps'), sender ? moqValue(stats.targetFps, 'fps') : undefined],
    [t('stats.moq.codec'), stats.codec],
    [t('stats.resolution'), stats.width && stats.height ? `${stats.width}×${stats.height}` : undefined],
    [t(sender ? 'stats.encodedFps' : 'stats.moq.receivedFps'), moqValue(stats.frameRate, 'fps')],
    [t('stats.moq.renderedFps'), sender ? undefined : moqValue(stats.renderedFps, 'fps')],
    [t('stats.droppedFrames'), sender ? undefined : moqValue(stats.droppedFrames)],
    [t(sender ? 'stats.moq.encodedVideo' : 'stats.moq.receivedVideo'), moqValue(stats.videoMbps, 'Mbps')],
    [t(sender ? 'stats.moq.encodedAudio' : 'stats.moq.receivedAudio'), moqValue(stats.audioMbps, 'Mbps')],
    [t('stats.moq.sharedAudio'), stats.hasAudio === undefined ? undefined : t(stats.hasAudio ? 'stats.yes' : 'stats.no')],
    [t(sender ? 'stats.moq.relayUpload' : 'stats.moq.relayDownload'), moqValue(stats.relayMbps, 'Mbps')],
    [t('stats.moq.relayRtt'), moqValue(stats.relayRttMs, 'ms')],
    [t('stats.moq.playoutTarget'), moqValue(stats.playoutTargetMs, 'ms')],
    [t('stats.moq.videoBacklog'), moqValue(stats.videoBacklogMs, 'ms')],
    [t('stats.moq.delayLimited'), stats.delayLimited === undefined ? undefined : t(stats.delayLimited ? 'stats.yes' : 'stats.no')]
  ];
  return <div className="webrtc-stats-grid">
    <section>
      <h3>{t(sender ? 'stats.sender' : 'stats.receiver')}</h3>
      <dl>{rows.filter(([, value]) => value !== undefined).map(([label, value]) => <div key={label}>
        <dt>{label}</dt><dd>{value}</dd>
      </div>)}</dl>
    </section>
  </div>;
}

function moqValue(value?: number, suffix?: string): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const formatted = String(Number(value.toFixed(2)));
  return suffix ? `${formatted} ${suffix}` : formatted;
}

function StatsSection({ title, stats, actualVideo, sender = false }: {
  title: string; stats: WebRtcMediaStats; actualVideo?: ScreenShareActualVideo; sender?: boolean;
}) {
  const { t } = useI18n();
  const android = useClientHost().host?.platform === 'android';
  const missing = android ? '–' : 0;
  const profile = stats.codecProfile ? describeH264Profile(stats.codecProfile) : undefined;
  const profileText = profile ? `${t(`stats.h264.${profile.profile}`)} · ${t('stats.h264.level', { level: profile.level })}`
    : stats.codecProfile ? t('stats.h264.other') : undefined;
  const rows: Array<[string, string | undefined]> = [
    [t('stats.codec'), actualVideo ? undefined : stats.codec],
    [t('stats.codecProfile'), profileText],
    [t('stats.resolution'), stats.width && stats.height ? `${stats.width}×${stats.height}` : undefined],
    [t('stats.captureFps'), sender ? format(stats.sourceFramesPerSecond) : undefined],
    [t(sender ? 'stats.encodedFps' : 'stats.decodedFps'),
      format(stats.framesPerSecond ?? (sender ? stats.encodedFramesPerSecond : stats.decodedFramesPerSecond))],
    [t('stats.sentFps'), sender ? format(stats.sentFramesPerSecond) : undefined],
    [t('stats.receivedFps'), sender ? undefined : format(stats.receivedFramesPerSecond)],
    [t('stats.renderedFps'), sender ? undefined : format(stats.renderedFramesPerSecond)],
    [t(sender ? 'stats.actualOutgoing' : 'stats.actualIncoming'), unit(stats.bitrateMbps, 'Mbps')],
    [t('stats.encoderTarget'), sender ? unit(stats.encoderTargetBitrateMbps, 'Mbps') : undefined],
    [t('stats.moq.encodedVideo'), sender ? unit(stats.encoderOutputMbps, 'Mbps') : undefined],
    [t('stats.packetLoss'), format(stats.packetsLost)],
    [t('stats.audioPacketLoss'), format(stats.audioPacketsLost)],
    [t('stats.rtt'), unit(stats.roundTripTimeMs, 'ms')],
    [t('stats.droppedFrames'), format(stats.framesDropped)],
    [t('stats.freezes'), format(stats.freezeCount)],
    [t('stats.encodeTime'), unit(stats.averageEncodeTimeMs, 'ms')],
    [t('stats.intervalEncodeTime'), unit(stats.averageIntervalEncodeTimeMs, 'ms')],
    [t('stats.encoderImplementation'), stats.encoderImplementation],
    [t('stats.powerEfficientEncoder'), stats.powerEfficientEncoder === undefined ? undefined
      : t(stats.powerEfficientEncoder ? 'stats.yes' : 'stats.no')],
    [t('stats.decodeTime'), unit(stats.averageDecodeTimeMs, 'ms')],
    [t('stats.assemblyTime'), unit(stats.averageAssemblyTimeMs, 'ms')],
    [t('stats.decoderImplementation'), stats.decoderImplementation],
    [t('stats.powerEfficientDecoder'), stats.powerEfficientDecoder === undefined ? undefined
      : t(stats.powerEfficientDecoder ? 'stats.yes' : 'stats.no')],
    [t('stats.jitter'), unit(stats.jitterMs, 'ms')],
    [t('stats.jitterBuffer'), unit(stats.averageIntervalJitterBufferDelayMs, 'ms')],
    [t('stats.presentationWait'), unit(stats.presentationWaitMs, 'ms')],
    [t('stats.playoutTarget'), unit(stats.playoutTargetMs, 'ms')],
    [t('stats.playoutStrategy'), stats.playoutStrategy && t(`stats.strategy.${stats.playoutStrategy}`)],
    [t('stats.sfuBufferTarget'), stats.playoutTargetMs === undefined ? unit(stats.sfuBufferTargetMs, 'ms') : undefined],
    [t('stats.sfuRenderDelay'), unit(stats.sfuRenderDelayMs, 'ms')],
    [t('stats.sfuRetransmissionRtt'), unit(stats.sfuRetransmissionRttMs, 'ms')],
    [t('stats.videoBufferMinimum'), unit(stats.playout?.videoMinimumMs, 'ms')],
    [t('stats.videoBufferTarget'), unit(stats.playout?.videoTargetMs, 'ms')],
    [t('stats.audioBuffer'), unit(stats.playout?.audioMs, 'ms')],
    [t('stats.rtcEstimate'), sender ? unit(stats.availableOutgoingBitrateMbps, 'Mbps') : undefined],
    [t('stats.selectedCandidate'), stats.selectedCandidateType],
    [t('stats.selectedCandidateAddressFamily'), stats.selectedCandidateAddressFamily],
    [t('stats.selectedCandidateUrl'), stats.selectedCandidateUrl],
    [t('stats.relayProtocol'), stats.relayProtocol],
    [t('stats.limitation'), stats.qualityLimitationReason],
    [t('stats.retransmitted'), android ? unit(stats.retransmittedBytes, 'B') : undefined],
    ['NACK / PLI / FIR', `${stats.nackCount ?? missing} / ${stats.pliCount ?? missing} / ${stats.firCount ?? missing}`]
  ];
  const playbackDetails = [
    [t('stats.nativeAudioVideoOffset'), unit(stats.nativeAudioVideoOffsetMs, 'ms')],
    [t('stats.audioLatePackets'), format(stats.nativeAudioLatePackets)],
    [t('stats.audioRecoveredPackets'), format(stats.nativeAudioRecoveredPackets)],
    [t('stats.audioUnrecoveredPackets'), format(stats.nativeAudioUnrecoveredPackets)],
    [t('stats.audioConcealedSamples'), format(stats.audioConcealedSamples)],
    [t('stats.audioConcealmentEvents'), format(stats.audioConcealmentEvents)],
    [t('stats.audioConcealed'), unit(stats.nativeAudioConcealedMs, 'ms')],
    [t('stats.audioQueueOverruns'), format(stats.nativeAudioQueueOverruns)]
  ].filter(([, value]) => value !== undefined);
  return <section>
    <h3>{title}</h3>
    <dl>{actualVideo && <ActualVideoRows video={actualVideo} />}{rows.filter(([, value]) => value !== undefined).map(([label, value]) => <div key={label}>
      <dt>{label}</dt><dd>{value}</dd>
    </div>)}</dl>
    {playbackDetails.length > 0 && <details>
      <summary>{t('stats.playbackDetails')}</summary>
      <dl>{playbackDetails.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    </details>}
  </section>;
}

function ActualVideoRows({ video }: { video: ScreenShareActualVideo }) {
  const { t } = useI18n();
  const codec = video.codec === 'H264' ? 'H.264' : video.codec === 'H265' ? 'H.265' : video.codec;
  const encoder = video.encoder === 'nvenc' ? 'NVENC'
    : video.encoder === 'android' ? 'Android WebRTC'
    : video.encoder === 'browser' ? t('controls.browserEncoding')
    : video.encoder === 'legacy-project' ? t('stats.legacySoftwareEncoder') : undefined;
  return <>
    <div><dt>{t('stats.actualVideoCodec')}</dt><dd>{codec}</dd></div>
    {encoder && <div><dt>{t('stats.videoEncoder')}</dt><dd>{encoder}</dd></div>}
    <div><dt>{t('stats.videoMediaTransport')}</dt>
      <dd>{t(video.mediaTransport === 'webrtc-rtp' ? 'stats.webrtcRtp' : 'stats.webrtcDataChannel')}</dd></div>
  </>;
}

function EncodingDiagnosticsSection({ diagnostics }: { diagnostics: ReadonlyMap<string, P2pEncodingDiagnostics> }) {
  const { t } = useI18n();
  return <section className="webrtc-stats-detail">
    <h3>{t('stats.encodingDiagnostics')}</h3>
    {[...diagnostics.entries()].map(([identity, state]) => <section key={identity}>
      <h4>{identity}</h4>
      <dl>
        {state.actualVideo && <ActualVideoRows video={state.actualVideo} />}
        {state.audioRedActive !== undefined && <div><dt>{t('stats.audioProtection')}</dt>
          <dd>{state.audioRedActive ? 'Opus + RED' : 'Opus'}</dd></div>}
        {state.audioSocketDrops !== undefined && <div><dt>{t('stats.audioSocketDrops')}</dt><dd>{state.audioSocketDrops}</dd></div>}
        {state.audioInboxDrops !== undefined && <div><dt>{t('stats.audioInboxDrops')}</dt><dd>{state.audioInboxDrops}</dd></div>}
        <div><dt>{t('stats.selectedProvider')}</dt><dd>{state.provider ?? '—'}</dd></div>
        {state.selectedAddressFamily
          && <div><dt>{t('stats.selectedCandidateAddressFamily')}</dt><dd>{state.selectedAddressFamily}</dd></div>}
        <div><dt>{t('stats.profileTarget')}</dt><dd>{bitrate(state.profileTargetBitrateBps)}</dd></div>
        <div><dt>{t('stats.transportCap')}</dt><dd>{bitrate(state.transportBitrateCapBps)}</dd></div>
        {state.encoderTargetBitrateBps !== undefined
          && <div><dt>{t('stats.encoderTarget')}</dt><dd>{bitrate(state.encoderTargetBitrateBps)}</dd></div>}
        {state.rtcEstimateBps !== undefined
          && <div><dt>{t('stats.rtcEstimate')}</dt><dd>{bitrate(state.rtcEstimateBps)}</dd></div>}
        <div><dt>{t('stats.scale')}</dt><dd>{state.scaleResolutionDownBy.toFixed(2)}×</dd></div>
      </dl>
    </section>)}
  </section>;
}

function format(value?: number): string | undefined {
  return value === undefined ? undefined : String(value);
}

function unit(value: number | undefined, suffix: string): string | undefined {
  return value === undefined ? undefined : `${value} ${suffix}`;
}

function bitrate(value: number | undefined): string | undefined {
  return value === undefined ? undefined : `${Number((value / 1_000_000).toFixed(2))} Mbps`;
}
