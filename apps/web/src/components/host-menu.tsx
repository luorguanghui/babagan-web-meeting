import type { ParticipantSummary } from '@meeting/contracts';
import { Check, Crown, Mic, MicOff, Power, UserRoundMinus } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiRequestError } from '../api/client.js';
import { apiErrorText, useI18n } from '../i18n/i18n.js';
import { useAppBack } from './use-app-back.js';
import { useExitPresence } from './use-exit-presence.js';
import './host-transfer.css';

interface HostMenuProps {
  participants: Array<ParticipantSummary & { isLocal?: boolean; microphoneEnabled?: boolean; canShareScreen?: boolean }>;
  unified?: boolean;
  authorizeHost: () => Promise<void>;
  authorized?: boolean;
  onGrantShare: (identity: string) => Promise<void>;
  onRevokeShare: () => Promise<void>;
  onKick: (identity: string) => Promise<void>;
  onTransferHost?: (identity: string) => Promise<void>;
  onEndMeeting: () => Promise<void>;
  onEnded?: () => void;
  confirmEnd?: () => boolean;
  onAuthorizationChange?: (authorized: boolean) => void;
}

export function HostMenu({
  participants,
  unified = false,
  authorizeHost,
  authorized: controlledAuthorized,
  onGrantShare,
  onRevokeShare,
  onKick,
  onTransferHost,
  onEndMeeting,
  onEnded,
  confirmEnd,
  onAuthorizationChange
}: HostMenuProps) {
  const { t } = useI18n();
  const [locallyAuthorized, setLocallyAuthorized] = useState(false);
  const [error, setError] = useState<string>();
  const [ending, setEnding] = useState(false);
  const [transferTarget, setTransferTarget] = useState<string>();
  const [transferring, setTransferring] = useState(false);
  const [transferError, setTransferError] = useState<string>();
  const transferId = useId();
  const transferTrigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLElement>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [sharingIdentity, setSharingIdentity] = useState<string | undefined>(
    () => participants.find((participant) => participant.canShareScreen ?? participant.isSharing)?.identity
  );

  useEffect(() => {
    if (controlledAuthorized !== undefined) return;
    let active = true;
    setLocallyAuthorized(false);
    void authorizeHost().then(
      () => { if (active) { setLocallyAuthorized(true); onAuthorizationChange?.(true); } },
      () => { if (active) { setLocallyAuthorized(false); onAuthorizationChange?.(false); } }
    );
    return () => { active = false; };
  }, [authorizeHost, controlledAuthorized, onAuthorizationChange]);

  const externalSharingIdentity = participants.find((participant) => participant.canShareScreen ?? participant.isSharing)?.identity;
  useEffect(() => { setSharingIdentity(externalSharingIdentity); }, [externalSharingIdentity]);
  const authorized = controlledAuthorized ?? locallyAuthorized;
  const target = authorized && onTransferHost ? participants.find(
    participant => participant.isLocal === false && participant.identity === transferTarget
  ) : undefined;
  const targetIdentity = target?.identity;
  const handoff = useExitPresence(targetIdentity ?? null, 160);
  useEffect(() => {
    const disclosure = menu.current?.closest('details');
    if (!disclosure) return;
    const reset = () => {
      if (!disclosure.open) setTransferTarget(undefined);
    };
    disclosure.addEventListener('toggle', reset);
    return () => disclosure.removeEventListener('toggle', reset);
  }, [authorized]);
  useEffect(() => {
    if (!targetIdentity) {
      setTransferTarget(undefined);
      return;
    }
    // Keep both choices in view as the inline prompt expands.
    confirmation.current?.scrollIntoView?.({ block: 'nearest' });
    cancelButton.current?.focus({ preventScroll: true });
  }, [targetIdentity, transferError]);

  function cancelTransfer() {
    if (transferring) return;
    setTransferTarget(undefined);
    transferTrigger.current?.focus();
  }
  useAppBack('panel', !!target, () => {
    if (confirmation.current?.closest('[hidden], details:not([open])')) return false;
    cancelTransfer();
  });

  async function transfer() {
    if (!target || !onTransferHost || transferring) return;
    setTransferError(undefined);
    setTransferring(true);
    try {
      await onTransferHost(target.identity);
      setTransferTarget(undefined);
      if (controlledAuthorized === undefined) {
        setLocallyAuthorized(false);
        onAuthorizationChange?.(false);
      }
    } catch (reason) {
      setTransferError(reason instanceof ApiRequestError && reason.status === 401
        ? t('host.transferUnauthorized') : apiErrorText(reason, t, 'host.transferFailed'));
    } finally {
      setTransferring(false);
    }
  }

  if (!authorized) return null;

  async function act(action: () => Promise<void>): Promise<boolean> {
    setError(undefined);
    try { await action(); return true; }
    catch { setError(t('host.failed')); return false; }
  }
  async function grant(identity: string) { if (await act(() => onGrantShare(identity))) setSharingIdentity(identity); }
  async function revoke() { if (await act(onRevokeShare)) setSharingIdentity(undefined); }
  async function endMeeting(): Promise<void> {
    setError(undefined);
    setEnding(true);
    let ended = false;
    try {
      await onEndMeeting();
      ended = true;
    } catch (reason) {
      // The meeting already ended (an earlier click or another host finished
      // it): that is success for this button, not an error.
      ended = reason instanceof ApiRequestError
        && reason.details?.error.code === 'MEETING_EXPIRED';
      if (!ended) setError(t('host.failed'));
    } finally {
      setEnding(false);
    }
    if (ended) onEnded?.();
  }

  return <section ref={menu} className={`host-menu${unified ? ' host-menu-unified meeting-management' : ' host-roster'}`}
    data-transfer={!!onTransferHost} aria-labelledby="host-controls-heading">
    <h2 className={unified ? undefined : 'sr-only'} id="host-controls-heading">{t('host.heading')}</h2>
    {unified && <p className="meeting-member-hint">{t('host.singleShare')}</p>}
    {error && <p role="alert">{error}</p>}
    {!unified && <div className="host-columns" aria-hidden="true">
      <span>{t('host.memberColumn')}</span>
      <span>{t('host.shareColumn')}</span>
      {onTransferHost && <span>{t('host.transferColumn')}</span>}
      <span>{t('host.removeColumn')}</span>
    </div>}
    <ul aria-label={t(unified ? 'participants.label' : 'host.listLabel')}>
      {participants.map((participant, index) => {
        const granted = sharingIdentity === participant.identity;
        const shareLabel = t(granted ? 'host.revoke' : 'host.grant', { name: participant.name });
        const transferLabel = t('host.transfer', { name: participant.name });
        const kickLabel = t('host.kick', { name: participant.name });
        const expanded = targetIdentity === participant.identity;
        const micLabel = t('controls.microphoneStatus', { state: participant.microphoneEnabled ? t('common.on') : t('common.muted') });
        const mic = <span className="participant-microphone" role="img" title={micLabel}
          data-muted={!participant.microphoneEnabled} aria-label={micLabel}>
          {participant.microphoneEnabled ? <Mic aria-hidden="true" size={unified ? 19 : 14} /> : <MicOff aria-hidden="true" size={unified ? 19 : 14} />}
        </span>;
        return <li key={participant.identity}>
          <div className="host-member">
            <span className="participant-avatar" data-tone={index % 4} aria-hidden="true">{Array.from(participant.name.trim())[0]?.toUpperCase()}</span>
            <div className="participant-identity">
              <span className="participant-name" title={participant.name}>
                <bdi>{participant.name}</bdi>{participant.isLocal && <small> ({t('participants.you')})</small>}
              </span>
              <span className="host-member-state">
                {!unified && mic}
                {participant.isLocal && <span className="participant-host-badge"><Crown size={12} aria-hidden="true"/>{t('participants.host')}</span>}
                {participant.isSharing && <span className="host-live" title={t('participants.sharing')}>{t(unified ? 'participants.sharing' : 'host.live')}</span>}
                {!participant.isLocal && !participant.isSharing && <span>{participant.microphoneEnabled ? t('host.micOn') : t('participants.muted')}</span>}
              </span>
            </div>
          </div>
          {unified && mic}
          <div className="participant-host-actions">
            <button type="button" className="host-share-switch" title={shareLabel} aria-label={shareLabel}
              aria-pressed={granted} disabled={transferring || ending || (!granted && sharingIdentity !== undefined)}
              onClick={() => { if (granted) void revoke(); else void grant(participant.identity); }}>
              <span className="host-share-track" aria-hidden="true"><span><Check size={11} strokeWidth={3}/></span></span>
            </button>
            {onTransferHost && participant.isLocal === false && <button type="button" className="host-transfer-trigger"
              title={transferLabel} aria-label={transferLabel}
              disabled={transferring || ending}
              aria-expanded={expanded}
              aria-controls={expanded ? transferId : undefined}
              onClick={event => {
                if (transferTarget === participant.identity) { cancelTransfer(); return; }
                transferTrigger.current = event.currentTarget;
                setError(undefined);
                setTransferError(undefined);
                setTransferTarget(participant.identity);
              }}>
              <Crown size={18} aria-hidden="true" />
            </button>}
            {!participant.isLocal && <button type="button" className="host-remove" title={kickLabel} aria-label={kickLabel}
              disabled={transferring || ending} onClick={() => void act(() => onKick(participant.identity))}>
              <UserRoundMinus size={18} aria-hidden="true" />
            </button>}
          </div>
          {handoff.value === participant.identity && <div id={transferId} role="group" ref={confirmation} className="host-transfer-confirm"
            data-state={handoff.exiting ? 'exiting' : 'open'} aria-hidden={handoff.exiting || undefined} inert={handoff.exiting || undefined}
            aria-labelledby={`${transferId}-title`} aria-describedby={`${transferId}-effect`}
            onTransitionEnd={event => {
              if (event.propertyName === 'grid-template-rows' && expanded && event.currentTarget.contains(document.activeElement)) {
                event.currentTarget.scrollIntoView({ block: 'nearest' });
              }
            }}
            onKeyDown={event => {
              if (event.key !== 'Escape') return;
              event.stopPropagation();
              event.preventDefault();
              cancelTransfer();
            }}>
            <div className="host-transfer-inner">
              <p id={`${transferId}-title`}>{t('host.transferQuestion', { name: participant.name })}</p>
              <p id={`${transferId}-effect`}>{t('host.transferEffect')}</p>
              {transferError && <p role="alert">{transferError}</p>}
              <div className="host-transfer-buttons">
                <button type="button" className="secondary" disabled={transferring} ref={cancelButton} onClick={cancelTransfer}>{t('host.transferCancel')}</button>
                <button type="button" disabled={transferring || ending} onClick={() => void transfer()}>
                  {t(transferring ? 'host.transferring' : 'host.transferConfirm')}
                </button>
              </div>
            </div>
          </div>}
        </li>;
      })}
    </ul>
    <div className="meeting-end-section">
      <button type="button" className="danger" disabled={ending || transferring} onClick={() => {
        const confirmed = confirmEnd ? confirmEnd() : window.confirm(t('host.confirmEnd'));
        if (confirmed) void endMeeting();
      }}><Power size={16} aria-hidden="true" />{ending ? t('host.ending') : t('host.end')}</button>
      {unified && <p>{t('host.endHint')}</p>}
    </div>
  </section>;
}
