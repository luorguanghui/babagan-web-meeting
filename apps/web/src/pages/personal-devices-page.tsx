import { Monitor, Smartphone, Globe2, Settings2, ShieldCheck, ArrowUpRight, Trash2, Clock, Wifi } from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import type { PersonalDevice } from '@meeting/contracts';

import { useAccount } from '../account/account-context.js';
import { useClientHost } from '../client/client-host.js';
import { MeetingDrawer } from '../components/meeting-drawer.js';
import { useRemoteCursorResetAck } from '../components/remote-control.js';
import { ScreenStage } from '../components/screen-stage.js';
import { WebRtcStatsPanel } from '../components/webrtc-stats-panel.js';
import { useI18n } from '../i18n/i18n.js';
import { usePersonalDevices } from '../personal/personal-devices-context.js';
import type { PersonalViewerSnapshot } from '../personal/personal-remote-session.js';
import { usePersonalRtcStats } from '../personal/use-personal-rtc-stats.js';
import './personal-devices-page.css';

function formatLastSeen(lastSeenAt: number, online: boolean, locale: 'en' | 'zh-CN'): string {
  if (online) return locale === 'zh-CN' ? '实时在线' : 'Active now';
  const diffMin = Math.max(1, Math.round((Date.now() - lastSeenAt) / 60_000));
  if (diffMin < 60) return locale === 'zh-CN' ? `${diffMin} 分钟前在线` : `${diffMin}m ago`;
  const diffHours = Math.round(diffMin / 60);
  if (diffHours < 24) return locale === 'zh-CN' ? `${diffHours} 小时前在线` : `${diffHours}h ago`;
  const diffDays = Math.round(diffHours / 24);
  return locale === 'zh-CN' ? `${diffDays} 天前在线` : `${diffDays}d ago`;
}

export function PersonalDevicesPage() {
  const { t, locale } = useI18n();
  const { state } = useAccount();
  const { host } = useClientHost();
  const { directory, snapshot } = usePersonalDevices();
  const [relayOnly, setRelayOnly] = useState(false);
  const [removing, setRemoving] = useState<string>();
  const [removeError, setRemoveError] = useState(false);
  const [settingsFor, setSettingsFor] = useState<PersonalViewerSnapshot['controller']>();
  const settingsButton = useRef<HTMLButtonElement>(null);

  async function remove(device: PersonalDevice) {
    setRemoving(device.id);
    setRemoveError(false);
    try { await directory?.remove(device.id); }
    catch { setRemoveError(true); }
    finally { setRemoving(undefined); }
  }

  const current = snapshot.current;
  const readiness = snapshot.nativeStatus;
  const active = snapshot.active;
  const viewer = active?.viewer;
  useRemoteCursorResetAck(viewer?.controller);
  const settingsOpen = viewer !== undefined && settingsFor === viewer.controller && viewer.stream !== undefined;
  const { snapshot: rtcStats, actualVideo, mode, turnProvider } = usePersonalRtcStats(settingsOpen, viewer?.getVideoStatsSource);
  const rtcMode = mode ?? (viewer?.transport === 'p2p' || viewer?.transport === 'turn' ? viewer.transport : 'negotiating');
  const control = viewer?.control;
  const hasControlBar = viewer?.stream && control?.phase === 'active';
  const playbackRef = useRef<HTMLVideoElement>(null);
  const stream = viewer?.stream;
  const confirmPlayback = viewer?.confirmPlayback;
  const settingsAction = viewer?.stream && <button ref={settingsButton} type="button" className="secondary remote-control-toolbar-button"
    aria-label={t('personal.videoSettings')} aria-haspopup="dialog" title={t('personal.videoSettings')}
    onClick={() => setSettingsFor(viewer.controller)}>
    <Settings2 size={17} aria-hidden="true" /><span>{t('personal.videoSettings')}</span>
  </button>;

  useEffect(() => {
    const video = playbackRef.current;
    if (!video || !stream || !confirmPlayback) return;
    const ready = () => {
      if (video.srcObject === stream && !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) confirmPlayback(stream);
    };
    video.addEventListener('loadeddata', ready);
    video.addEventListener('playing', ready);
    ready();
    return () => {
      video.removeEventListener('loadeddata', ready);
      video.removeEventListener('playing', ready);
    };
  }, [confirmPlayback, stream]);

  const onlineCount = snapshot.devices.filter(device => device.online).length;
  const totalCount = snapshot.devices.length;
  const hasWindowsRail = Boolean(current && host?.platform === 'windows' && !active);
  const platformName = (platform: PersonalDevice['platform']) => platform === 'windows' ? 'Windows' : platform === 'android' ? 'Android' : 'Web';

  return <main className={`personal-devices-page${active ? ' personal-devices-in-session' : ''}`} aria-labelledby="device-library-heading">
    {!active && <header className="personal-heading">
      <div className="personal-heading-copy">
        <div className="personal-heading-title-row">
          <h1 id="device-library-heading">{t('personal.heading')}</h1>
          {state.account && totalCount > 0 && <span className="personal-count-pill">
            {locale === 'zh-CN' ? `${onlineCount} 在线 / ${totalCount} 台` : `${onlineCount} online · ${totalCount}`}
          </span>}
        </div>
        <p>{state.account ? t('personal.intro') : t('personal.signInHint')}</p>
      </div>
      {state.account && <div className="personal-heading-tools">
        <label className="personal-relay-toggle" data-checked={relayOnly || undefined}>
          <input type="checkbox" checked={relayOnly} onChange={event => setRelayOnly(event.target.checked)} />
          <span className="personal-relay-switch" aria-hidden="true" />
          <span className="personal-relay-label">{t('personal.forceRelay')}</span>
        </label>
        <Link to="/account" className="personal-account-chip">{state.account.username}</Link>
      </div>}
    </header>}

    {state.kind === 'loading' ? <div className="personal-state-card"><p role="status">{t('account.loading')}</p></div>
      : !state.account ? <div className="personal-state-card">
        <p>{t('personal.signInHint')}</p>
        <Link className="host-link" to="/account">{t('account.signIn')}</Link>
      </div>
      : <>
        {active && <section className="personal-session" aria-label={t('personal.session')}>
          <div className="personal-session-bar">
            <div className="personal-session-identity">
              <span className="personal-session-dot" data-transport={viewer?.transport ?? 'pending'} aria-hidden="true" />
              <h1 id="device-library-heading">{active.peer.label}</h1>
              <p className="personal-session-status" data-transport={viewer?.transport ?? 'pending'} role="status">
                <Wifi size={13} aria-hidden="true" />
                {active.role === 'host' ? t('personal.isControlled')
                  : control?.phase === 'active'
                    ? t(viewer?.transport === 'turn' ? 'personal.connectedRelay' : viewer?.transport === 'p2p' ? 'personal.connectedDirect' : 'personal.connected')
                    : t(viewer?.controlBlocked ? 'personal.controlNotGranted' : 'personal.connecting')}
              </p>
              {viewer && <span className="personal-session-res-chip">{viewer.videoHeight}p</span>}
            </div>
            {!hasControlBar && <div className="personal-actions">
              {settingsAction}
              {viewer?.controlBlocked && <button className="secondary" type="button" onClick={viewer.retryControl}>
                {t('personal.retryControl')}
              </button>}
              <button className="danger" type="button" onClick={() => directory?.stop()}>{t('personal.stop')}</button>
            </div>}
          </div>
          {active.role === 'viewer' && <ScreenStage stream={viewer?.stream} shareIdentity={active.peer.id}
            sharerName={active.peer.label} muted={true} sourcePending={!viewer?.stream} playbackRef={playbackRef} waitForVideoFrame
            remoteControl={hasControlBar ? { viewer: viewer.controller, status: control, extraActions: settingsAction } : undefined}>
            {settingsOpen && <div className="personal-session-settings">
              <MeetingDrawer title={t('personal.videoSettings')} closeLabel={t('controls.closePanel')}
                onClose={() => setSettingsFor(undefined)} returnFocusRef={settingsButton}>
                <div className="personal-resolution-settings">
                  <label htmlFor="personal-video-height">{t('personal.videoHeight')}</label>
                  <select id="personal-video-height" value={viewer.pendingVideoHeight ?? viewer.videoHeight}
                    disabled={control?.phase !== 'active' || viewer.maxVideoHeight === 1080 || viewer.pendingVideoHeight !== undefined}
                    onChange={event => viewer.setVideoHeight(event.target.value === '2160' ? 2160 : 1080)}>
                    <option value={1080}>1080p</option>
                    <option value={2160} disabled={viewer.maxVideoHeight === 1080}>2160p</option>
                  </select>
                  {viewer.pendingVideoHeight !== undefined ? <p role="status">{t('personal.videoHeightChanging')}</p>
                    : viewer.videoHeightFailed ? <p role="status">{t('personal.videoHeightFailed')}</p>
                    : viewer.maxVideoHeight === 1080 ? <p>{t('personal.videoHeightLimited')}</p>
                    : <p>{t('personal.videoHeightHint')}</p>}
                </div>
                <WebRtcStatsPanel embedded requestedCodec="auto" snapshot={rtcStats} actualVideo={actualVideo}
                  mode={rtcMode} turnProvider={turnProvider} />
              </MeetingDrawer>
            </div>}
          </ScreenStage>}
        </section>}

        {!active && <div className="personal-workspace-layout" data-has-rail={hasWindowsRail || undefined}>
          {hasWindowsRail && <aside className="personal-enrollment" data-ready={Boolean(readiness?.ready) || undefined} aria-labelledby="personal-this-device-heading">
            <div className="personal-enrollment-head">
              <span className="personal-enrollment-icon" data-ready={Boolean(readiness?.ready) || undefined}>
                <ShieldCheck size={18} aria-hidden="true" />
              </span>
              <div>
                <h2 id="personal-this-device-heading">{t('personal.thisDevice')}</h2>
                <span className="personal-enrollment-badge" data-ready={Boolean(readiness?.ready) || undefined}>
                  {readiness?.ready && readiness.privileged
                    ? (locale === 'zh-CN' ? '高权限远控就绪' : 'Elevated ready')
                    : readiness?.ready
                      ? (locale === 'zh-CN' ? '远控已就绪' : 'Ready')
                      : (locale === 'zh-CN' ? '等待配置' : 'Setup pending')}
                </span>
              </div>
            </div>
            <p className="personal-enrollment-copy">{t(!snapshot.nativeSupported ? 'personal.upgradeHost'
              : readiness?.ready && readiness.privileged ? 'personal.elevatedReady'
              : readiness?.ready ? 'personal.ready'
              : readiness?.enrolled ? 'personal.enrolledWaiting' : 'personal.enrollHint')}</p>
            {current && <div className="personal-enrollment-meta">
              <span>{current.label}</span>
              <code>ID · {current.id.slice(-6)}</code>
            </div>}
            {snapshot.nativeSupported && (!readiness?.enrolled || !readiness.privileged) && <button className="secondary personal-enroll-button" type="button"
              disabled={snapshot.enrolling} onClick={() => void directory?.enroll()}>
              {t(snapshot.enrolling ? 'personal.enrolling' : readiness?.enrolled ? 'personal.finishSetup' : 'personal.enroll')}
            </button>}
          </aside>}

          <section className="personal-list" aria-label={t('personal.heading')}>
            <div className="personal-section-header">
              <h2>{t('personal.devices')}</h2>
            </div>

            {!snapshot.devices.length && !snapshot.error && <div className="personal-empty-state">
              <Monitor size={24} aria-hidden="true" />
              <p role="status">{t(current ? 'personal.empty' : 'personal.registering')}</p>
            </div>}

            {snapshot.devices.length > 0 && <div className="personal-device-grid">
              {snapshot.devices.map((device, index) => {
                const isCurrent = device.id === current?.id;
                const Icon = device.platform === 'windows' ? Monitor : device.platform === 'android' ? Smartphone : Globe2;
                const canConnect = !isCurrent && device.platform === 'windows';
                const cardKind = isCurrent ? 'local' : device.online && device.acceptsControl ? 'remote' : 'offline';
                return <article key={device.id} className="personal-device" data-online={device.online} data-kind={cardKind}
                  data-current={isCurrent || undefined} style={{ '--card-index': index } as CSSProperties} aria-label={device.label}>
                  <div className="personal-device-preview" aria-hidden="true">
                    <div className="personal-preview-stage">
                      {cardKind === 'remote' && <div className="personal-preview-backplate" />}
                      <div className="personal-preview-window">
                        <span className="personal-preview-bar"><i /><i /><i /></span>
                        <span className="personal-preview-body">
                          <span className="personal-preview-rail"><i /><i /><i /></span>
                          <span className="personal-preview-pane">
                            <span className="personal-preview-emblem">
                              {isCurrent ? <ShieldCheck size={17} strokeWidth={1.8} /> : <Icon size={17} strokeWidth={1.8} />}
                            </span>
                            <span className="personal-preview-lines"><i /><i /></span>
                          </span>
                        </span>
                      </div>
                    </div>
                    <span className="personal-presence" data-online={device.online}>
                      <span className="personal-presence-dot" />
                      {t(device.online ? 'personal.online' : 'personal.offline')}
                    </span>
                    <span className="personal-platform-pill">{platformName(device.platform)}</span>
                  </div>

                  <div className="personal-device-body">
                    <div className="personal-device-info">
                      <div className="personal-device-title-row">
                        <h3>{device.label}</h3>
                        {isCurrent
                          ? <span className="personal-this-tag">{t('personal.thisDevice')}</span>
                          : device.online && device.acceptsControl && <span className="personal-ready-tag">{locale === 'zh-CN' ? '可远控' : 'Ready'}</span>}
                      </div>
                      <p className="personal-device-meta">
                        <span className="personal-device-id">ID · {device.id.slice(-6)}</span>
                        <span className="personal-device-seen"><Clock size={12} aria-hidden="true" />{formatLastSeen(device.lastSeenAt, device.online, locale)}</span>
                        <span className="personal-device-sr-presence">{t(device.online ? 'personal.online' : 'personal.offline')}</span>
                      </p>
                    </div>
                    <div className="personal-actions">
                      {canConnect && <button type="button" className="personal-connect-btn" disabled={!snapshot.online || !device.online || !device.acceptsControl || snapshot.connecting}
                        onClick={() => directory?.connect(device.id, relayOnly)}>
                        <span>{t('personal.connect')}</span><ArrowUpRight className="personal-connect-arrow" size={15} aria-hidden="true" />
                      </button>}
                      <button className="secondary personal-remove-btn" type="button" disabled={removing !== undefined}
                        aria-label={t('personal.removeLabel', { name: device.label })}
                        onClick={() => void remove(device)}>
                        <Trash2 size={14} aria-hidden="true" /><span>{t('personal.remove')}</span>
                      </button>
                    </div>
                  </div>
                </article>;
              })}
            </div>}
          </section>
        </div>}

        {snapshot.connecting && <p role="status" className="message notice">{t('personal.connecting')}</p>}

        {snapshot.error && <div className="personal-error-banner" role="alert">
          <p>{t(`personal.error.${snapshot.error}`)}</p>
          {snapshot.error === 'revoked' ? <button className="secondary" type="button"
            onClick={() => directory?.registerAgain()}>{t('personal.registerAgain')}</button>
            : !snapshot.online && snapshot.error !== 'auth' ? <button className="secondary" type="button"
              onClick={() => directory?.retry()}>{t('current.retry')}</button>
            : snapshot.error === 'auth' && <Link to="/account" className="host-link">{t('account.signIn')}</Link>}
        </div>}
        {removeError && <p className="message error" role="alert">{t('personal.removeFailed')}</p>}
      </>}
  </main>;
}
