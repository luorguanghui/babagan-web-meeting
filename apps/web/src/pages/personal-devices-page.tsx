import { Monitor, Smartphone, Globe2, Settings2 } from 'lucide-react';
import { useRef, useState, useSyncExternalStore } from 'react';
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
  const settingsAction = viewer?.stream && <button ref={settingsButton} type="button" className="secondary remote-control-toolbar-button"
    aria-label={t('personal.videoSettings')} aria-haspopup="dialog" title={t('personal.videoSettings')}
    onClick={() => setSettingsFor(viewer.controller)}>
    <Settings2 size={18} aria-hidden="true" /><span>{t('personal.videoSettings')}</span>
  </button>;

  return <main className="personal-devices-page" aria-labelledby="device-library-heading">
    {!active && <header className="personal-heading">
      <div><h1 id="device-library-heading">{t('personal.heading')}</h1>
        <p>{state.account ? t('personal.intro') : t('personal.signInHint')}</p></div>
      {state.account && <Link to="/account" className="host-link">{state.account.username}</Link>}
    </header>}
    {state.kind === 'loading' ? <p role="status">{t('account.loading')}</p>
      : !state.account ? <Link className="host-link" to="/account">{t('account.signIn')}</Link>
      : <>
        {active && <section className="personal-session" aria-label={t('personal.session')}>
          <div className="personal-section-header">
            <div><h1 id="device-library-heading">{active.peer.label}</h1><p role="status">{active.reconnecting ? t('personal.reconnecting')
              : active.locked ? t('personal.desktopLocked') : viewer?.recovering ? t('personal.recoveringControl')
              : active.role === 'host' ? t('personal.isControlled')
              : control?.phase === 'active'
                ? t(viewer?.transport === 'turn' ? 'personal.connectedRelay' : viewer?.transport === 'p2p' ? 'personal.connectedDirect' : 'personal.connected')
                : t(viewer?.controlBlocked ? 'personal.controlNotGranted' : 'personal.connecting')}</p></div>
            {!hasControlBar && <div className="personal-actions">
              {settingsAction}
              {viewer?.controlBlocked && <button className="secondary" type="button" onClick={viewer.retryControl}>
                {t('personal.retryControl')}
              </button>}
              <button className="secondary" type="button" onClick={() => directory?.stop()}>{t('personal.stop')}</button>
            </div>}
          </div>
          {active.role === 'viewer' && <ScreenStage stream={viewer?.stream} shareIdentity={active.peer.id}
            sharerName={active.peer.label} muted={true} sourcePending={!viewer?.stream} waitForVideoFrame
            onPlaybackConfirmed={viewer?.confirmPlayback}
            improvingRoute={viewer?.improvingRoute}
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
                <WebRtcStatsPanel embedded requestedCodec="auto" snapshot={rtcStats} actualVideo={actualVideo} punch={viewer.punch}
                  mode={rtcMode} turnProvider={turnProvider} inputTiming={control?.inputTiming} />
                <RemoteLogPanel log={active.log} />
              </MeetingDrawer>
            </div>}
          </ScreenStage>}
          {(active.role === 'host' || !viewer?.stream) && <RemoteLogPanel log={active.log} />}
        </section>}
        {!active && <section className="personal-list" aria-label={t('personal.heading')}>
          <div className="personal-section-header">
            <h2>{t('personal.devices')}</h2>
            <label className="personal-relay-toggle">
              <input type="checkbox" checked={relayOnly} onChange={event => setRelayOnly(event.target.checked)} />
              {t('personal.forceRelay')}
            </label>
          </div>
          {!snapshot.devices.length && !snapshot.error && <p role="status">{t(current ? 'personal.empty' : 'personal.registering')}</p>}
          {snapshot.devices.map(device => {
            const isCurrent = device.id === current?.id;
            const Icon = device.platform === 'windows' ? Monitor : device.platform === 'android' ? Smartphone : Globe2;
            const canConnect = !isCurrent && device.platform === 'windows';
            return <article key={device.id} className="personal-device" aria-label={device.label}>
              <Icon size={22} aria-hidden="true" />
              <div className="personal-device-info"><h3>{device.label}</h3>
                <p><span className="personal-presence" data-online={device.online}>{t(device.online ? 'personal.online' : 'personal.offline')}</span>
                  <span>{device.id.slice(-6)}</span>{isCurrent && <span>{t('personal.thisDevice')}</span>}</p></div>
              <div className="personal-actions">
                {canConnect && <button type="button" disabled={!snapshot.online || !device.online || !device.acceptsControl || snapshot.connecting}
                  onClick={() => directory?.connect(device.id, relayOnly)}>{t('personal.connect')}</button>}
                <button className="secondary" type="button" disabled={removing !== undefined}
                  aria-label={t('personal.removeLabel', { name: device.label })}
                  onClick={() => void remove(device)}>{t('personal.remove')}</button>
              </div>
            </article>;
          })}
        </section>}
        {snapshot.connecting && <p role="status" className="message notice">{t('personal.connecting')}</p>}
        {current && host?.platform === 'windows' && !active && <section className="personal-enrollment">
          <div><h2>{t('personal.thisDevice')}</h2>
            <p>{t(!snapshot.nativeSupported ? 'personal.upgradeHost'
              : readiness?.ready && readiness.privileged ? 'personal.elevatedReady'
              : readiness?.ready ? 'personal.ready'
              : readiness?.enrolled ? 'personal.enrolledWaiting' : 'personal.enrollHint')}</p></div>
          {snapshot.nativeSupported && (!readiness?.enrolled || !readiness.privileged) && <button className="secondary" type="button"
            disabled={snapshot.enrolling} onClick={() => void directory?.enroll()}>
            {t(snapshot.enrolling ? 'personal.enrolling' : readiness?.enrolled ? 'personal.finishSetup' : 'personal.enroll')}
          </button>}
        </section>}
        {snapshot.sessionEnded && <p className="message notice" role="alert">{t(`personal.ended.${snapshot.sessionEnded}`)}</p>}
        {!active && snapshot.lastRemoteLog && <RemoteLogPanel archived={snapshot.lastRemoteLog} />}
        {snapshot.error && <div className="message error" role="alert">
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
    <summary>{t('personal.remoteLog')}</summary>
    <div className="personal-remote-log-content">
      <textarea ref={text} readOnly wrap="off" spellCheck={false} rows={8}
        aria-label={t('personal.remoteLog')} value={json} />
      <div className="personal-actions">
        <button type="button" className="secondary" onClick={() => void copy(json)}>{t('personal.copyLog')}</button>
        {copyStatus && <span role="status">{t(copyStatus === 'copied' ? 'personal.logCopied' : 'personal.logSelected')}</span>}
      </div>
    </div>
  </details>;
}
