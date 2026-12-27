import {
  ChevronDown,
  Copy,
  Globe2,
  LogIn,
  Monitor,
  Play,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Square,
  Trash2
} from 'lucide-react';
import { useRef, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';
import type { PersonalDevice } from '@meeting/contracts';

import { useAccount } from '../account/account-context.js';
import { useClientHost } from '../client/client-host.js';
import { useClientWebUpdates } from '../client/client-web-updates.js';
import { MeetingDrawer } from '../components/meeting-drawer.js';
import { useRemoteCursorResetAck } from '../components/remote-control.js';
import { ScreenStage } from '../components/screen-stage.js';
import { WebRtcStatsPanel } from '../components/webrtc-stats-panel.js';
import { useI18n } from '../i18n/i18n.js';
import { usePersonalDevices } from '../personal/personal-devices-context.js';
import type { PersonalViewerSnapshot } from '../personal/personal-remote-session.js';
import type { PersonalRemoteLog } from '../personal/personal-remote-log.js';
import { usePersonalRtcStats } from '../personal/use-personal-rtc-stats.js';
import './personal-devices-page.css';

export function PersonalDevicesPage() {
  const { t } = useI18n();
  const { state } = useAccount();
  const { host } = useClientHost();
  const { directory, snapshot } = usePersonalDevices();
  const [relayOnly, setRelayOnly] = useState(false);
  const [removing, setRemoving] = useState<string>();
  const [removeError, setRemoveError] = useState(false);
  useClientWebUpdates(!removing && !relayOnly);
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
  const onlineCount = snapshot.devices.filter(device => device.online).length;
  const enrollmentState = !snapshot.nativeSupported ? 'pending'
    : readiness?.ready && readiness.privileged ? 'elevated'
    : readiness?.ready ? 'ready' : 'pending';
  const settingsAction = viewer?.stream && <button ref={settingsButton} type="button" className="secondary remote-control-toolbar-button personal-settings-button"
    aria-label={t('personal.videoSettings')} aria-haspopup="dialog" title={t('personal.videoSettings')}
    onClick={() => setSettingsFor(viewer.controller)}>
    <span className="t-ico" aria-hidden="true"><Settings2 size={17} strokeWidth={2} /></span><span>{t('personal.videoSettings')}</span>
  </button>;
  const sessionTitle = active && <div className="personal-session-title">
    <h1 id="device-library-heading">{active.peer.label}</h1>
    <p role="status" data-connected={hasControlBar && !active.reconnecting && !active.locked && !viewer.recovering || undefined}>
      {active.reconnecting ? t('personal.reconnecting')
        : active.locked ? t('personal.desktopLocked') : viewer?.recovering ? t('personal.recoveringControl')
        : active.role === 'host' ? t('personal.isControlled')
        : control?.phase === 'active'
          ? t(viewer?.transport === 'turn' ? 'personal.connectedRelay' : viewer?.transport === 'p2p' ? 'personal.connectedDirect' : 'personal.connected')
          : t(viewer?.controlBlocked ? 'personal.controlNotGranted' : 'personal.connecting')}
    </p>
  </div>;

  return <main className="personal-devices-page" aria-labelledby="device-library-heading">
    {!active && <header className="personal-heading">
      <div>
        <h1 id="device-library-heading">{t('personal.heading')}</h1>
        <p>{state.account ? t('personal.intro') : t('personal.signInHint')}</p>
      </div>
      {state.account && <label className="personal-relay-toggle">
        <span className="personal-relay-label">{t('personal.forceRelay')}</span>
        <span className="personal-switch">
          <input type="checkbox" checked={relayOnly} onChange={event => setRelayOnly(event.target.checked)} />
          <span className="personal-switch-track" aria-hidden="true"><span className="personal-switch-thumb" /></span>
        </span>
      </label>}
    </header>}
    {state.kind === 'loading' ? <div className="personal-state-card"><p role="status">{t('account.loading')}</p></div>
      : !state.account ? <div className="personal-state-card">
        <span className="personal-state-icon" aria-hidden="true"><Monitor size={22} strokeWidth={1.9} /></span>
        <p>{t('personal.signInHint')}</p>
        <Link className="host-link personal-signin-link" to="/account"><LogIn size={16} strokeWidth={2} aria-hidden="true" /><span>{t('account.signIn')}</span></Link>
      </div>
      : <>
        {active && <section className="personal-session" aria-label={t('personal.session')}>
          {!hasControlBar && <div className="personal-section-header">
            {sessionTitle}
            <div className="personal-actions">
              {settingsAction}
              {viewer?.controlBlocked && <button className="secondary" type="button" onClick={viewer.retryControl}>
                {t('personal.retryControl')}
              </button>}
              <button className="danger personal-stop-button" type="button" onClick={() => directory?.stop()}>
                <Square size={14} strokeWidth={2.2} aria-hidden="true" /><span>{t('personal.stop')}</span>
              </button>
            </div>
          </div>}
          {active.role === 'viewer' && <ScreenStage stream={viewer?.stream} shareIdentity={active.peer.id}
            sharerName={active.peer.label} muted={true} sourcePending={!viewer?.stream} waitForVideoFrame
            onPlaybackConfirmed={viewer?.confirmPlayback}
            improvingRoute={viewer?.improvingRoute}
            remoteControl={hasControlBar ? {
              viewer: viewer.controller, status: control, defaultTouchMode: 'pointer', extraActions: settingsAction,
              sessionHeader: sessionTitle
            } : undefined}>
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
                {viewer.turnSwitchState && <div className="personal-resolution-settings">
                  {viewer.turnSwitchState === 'pinned' ? <p role="status">{t('personal.turnPinned')}</p> : <>
                    <button className="secondary" type="button" onClick={viewer.switchToTurn}
                      disabled={active.reconnecting || active.locked || viewer.turnSwitchState === 'switching'}>
                      {t(viewer.turnSwitchState === 'switching' ? 'personal.switchingToTurn' : 'personal.switchToTurn')}
                    </button>
                    {viewer.turnSwitchState === 'failed' && <p role="status">{t('personal.turnSwitchFailed')}</p>}
                  </>}
                </div>}
                <WebRtcStatsPanel embedded requestedCodec="auto" snapshot={rtcStats} actualVideo={actualVideo} punch={viewer.punch}
                  mode={rtcMode} turnProvider={turnProvider} inputTiming={control?.inputTiming} />
                <RemoteLogPanel log={active.log} />
              </MeetingDrawer>
            </div>}
          </ScreenStage>}
          {(active.role === 'host' || !viewer?.stream) && <RemoteLogPanel log={active.log} />}
        </section>}

        {current && host?.platform === 'windows' && !active && <section className="personal-enrollment" data-status={enrollmentState}>
          <div className="personal-enrollment-info">
            <span className="personal-enrollment-icon" aria-hidden="true">
              {enrollmentState === 'elevated' || enrollmentState === 'ready'
                ? <ShieldCheck size={19} strokeWidth={2} />
                : <ShieldAlert size={19} strokeWidth={2} />}
            </span>
            <div>
              <h2>{t('personal.thisDevice')}</h2>
              <p>{t(!snapshot.nativeSupported ? 'personal.upgradeHost'
                : readiness?.ready && readiness.privileged ? 'personal.elevatedReady'
                : readiness?.ready ? 'personal.ready'
                : readiness?.enrolled ? 'personal.enrolledWaiting' : 'personal.enrollHint')}</p>
            </div>
          </div>
          {snapshot.nativeSupported && (!readiness?.enrolled || !readiness.privileged) && <button
            className={enrollmentState === 'pending' ? 'personal-enroll-cta' : 'secondary personal-enroll-button'}
            type="button" disabled={snapshot.enrolling} onClick={() => void directory?.enroll()}>
            {t(snapshot.enrolling ? 'personal.enrolling' : readiness?.enrolled ? 'personal.finishSetup' : 'personal.enroll')}
          </button>}
        </section>}

        {!active && <section className="personal-list" aria-label={t('personal.heading')}>
          <div className="personal-section-header">
            <div className="personal-list-title">
              <h2>{t('personal.devices')}</h2>
              {snapshot.devices.length > 0 && <span className="personal-online-pill">{t('account.onlineDevices', { count: onlineCount })}</span>}
            </div>
          </div>
          {!snapshot.devices.length && !snapshot.error && <div className="personal-empty">
            <p role="status">{t(current ? 'personal.empty' : 'personal.registering')}</p>
          </div>}
          {snapshot.devices.length > 0 && <div className="personal-device-rows">
            {snapshot.devices.map(device => {
              const isCurrent = device.id === current?.id;
              const Icon = device.platform === 'windows' ? Monitor : device.platform === 'android' ? Smartphone : Globe2;
              const canConnect = !isCurrent && device.platform === 'windows';
              return <article key={device.id} className="personal-device" aria-label={device.label}>
                <span className="personal-device-icon" data-online={device.online} aria-hidden="true">
                  <Icon size={19} strokeWidth={2} />
                </span>
                <div className="personal-device-info">
                  <div className="personal-device-title-row">
                    <h3>{device.label}</h3>
                    {isCurrent && <span className="personal-current-badge">{t('personal.thisDevice')}</span>}
                  </div>
                  <p className="personal-device-meta">
                    <span className="personal-presence" data-online={device.online}>{t(device.online ? 'personal.online' : 'personal.offline')}</span>
                    <span className="personal-device-id">{device.id.slice(-6)}</span>
                  </p>
                </div>
                <div className="personal-actions">
                  {canConnect && <button type="button" className="personal-connect-button"
                    disabled={!snapshot.online || !device.online || !device.acceptsControl || snapshot.connecting}
                    onClick={() => directory?.connect(device.id, relayOnly)}>
                    <Play size={13} strokeWidth={2.2} aria-hidden="true" />
                    <span>{t('personal.connect')}</span>
                  </button>}
                  <button className="secondary personal-remove-button" type="button" disabled={removing !== undefined}
                    aria-label={t('personal.removeLabel', { name: device.label })}
                    onClick={() => void remove(device)}>
                    <Trash2 size={14} strokeWidth={2} aria-hidden="true" />
                    <span>{t('personal.remove')}</span>
                  </button>
                </div>
              </article>;
            })}
          </div>}
        </section>}

        {snapshot.connecting && <p role="status" className="message notice">{t('personal.connecting')}</p>}
        {snapshot.sessionEnded && <p className="message notice" role="alert">{t(`personal.ended.${snapshot.sessionEnded}`)}</p>}
        {!active && snapshot.lastRemoteLog && <RemoteLogPanel archived={snapshot.lastRemoteLog} />}
        {snapshot.error && <div className="personal-error-card" role="alert">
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

const subscribeWithoutLog = () => () => {};
const emptyLogSnapshot = () => undefined;

function RemoteLogPanel({ log, archived }: { log?: PersonalRemoteLog; archived?: string }) {
  const { t } = useI18n();
  const text = useRef<HTMLTextAreaElement>(null);
  const [copyStatus, setCopyStatus] = useState<'copied' | 'selected'>();
  useSyncExternalStore(log?.subscribe ?? subscribeWithoutLog, log?.getSnapshot ?? emptyLogSnapshot, emptyLogSnapshot);
  const json = log?.toJson() ?? archived;
  if (!json) return null;

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopyStatus('copied');
    } catch {
      text.current?.focus();
      text.current?.select();
      setCopyStatus('selected');
    }
  }

  return <details className="personal-remote-log">
    <summary>
      <span>{t('personal.remoteLog')}</span>
      <ChevronDown size={15} strokeWidth={2} aria-hidden="true" />
    </summary>
    <div className="personal-remote-log-content">
      <textarea ref={text} readOnly wrap="off" spellCheck={false} rows={8}
        aria-label={t('personal.remoteLog')} value={json} />
      <div className="personal-actions">
        <button type="button" className="secondary" onClick={() => void copy(json)}>
          <Copy size={14} strokeWidth={2} aria-hidden="true" /><span>{t('personal.copyLog')}</span>
        </button>
        {copyStatus && <span role="status">{t(copyStatus === 'copied' ? 'personal.logCopied' : 'personal.logSelected')}</span>}
      </div>
    </div>
  </details>;
}
