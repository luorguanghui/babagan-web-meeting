import { ChartNoAxesColumnIncreasing, MessageCircle, Settings, Users } from 'lucide-react';
import { useEffect, useState, type ReactNode, type RefObject } from 'react';

export function MeetingTopBar({
  title,
  connection,
  hostNotice,
  transportLabel,
  participantCount,
  navigationLabel,
  participantLabel,
  settingsLabel,
  onParticipants,
  chat,
  onSettings,
  participantButtonRef,
  settingsButtonRef,
  statsLabel,
  statsVisibleLabel,
  onStats,
  statsButtonRef,
  activePanel,
  showTransport = false
}: {
  title: string;
  connection: ReactNode;
  hostNotice?: string;
  transportLabel: string;
  participantCount: number;
  navigationLabel: string;
  participantLabel: string;
  settingsLabel: string;
  onParticipants: () => void;
  chat?: { label: string; open: boolean; unread: number; toggle: () => void; ref: RefObject<HTMLButtonElement | null> };
  onSettings: () => void;
  participantButtonRef: RefObject<HTMLButtonElement | null>;
  settingsButtonRef: RefObject<HTMLButtonElement | null>;
  statsLabel?: string;
  statsVisibleLabel?: string;
  onStats?: () => void;
  statsButtonRef?: RefObject<HTMLButtonElement | null>;
  activePanel?: string | null;
  participants?: ReadonlyArray<{ identity: string; name: string }>;
  showTransport?: boolean;
}) {
  const [startedAt] = useState(() => Date.now());
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  const duration = [Math.floor(elapsed / 3600), Math.floor(elapsed / 60) % 60, elapsed % 60].map(value => String(value).padStart(2, '0')).join(':');
  return <header className="meeting-topbar meeting-room-header">
    <div className="meeting-brand"><span className="meeting-brand-lockup"><img className="meeting-brand-avatar" src="/theme/sigrika-avatar.png" alt="" width="32" height="32" onError={event => { event.currentTarget.hidden = true; }} /><span>Babagan</span></span></div>
    <div className="meeting-room-title">
      <h1>{title}</h1>
      <div className="meeting-room-metadata">
        <div className="meeting-connection">{connection}</div>
        <time className="meeting-duration" aria-label={duration}>{duration}</time>
        {hostNotice && <span role="status" className="host-change-notice" title={hostNotice}>{hostNotice}</span>}
      </div>
    </div>
    {showTransport && <div className="meeting-topbar-status" aria-hidden="true">
      <ChartNoAxesColumnIncreasing size={16} /><span>{transportLabel}</span>
    </div>}
    <nav className="meeting-topbar-actions" aria-label={navigationLabel}>
      {chat && <button ref={chat.ref} type="button" className="meeting-topbar-action meeting-chat-toggle"
        aria-expanded={chat.open} aria-pressed={chat.open} aria-label={chat.label} title={chat.label}
        aria-controls={chat.open ? 'meeting-chat' : undefined} onClick={chat.toggle}>
        <MessageCircle aria-hidden="true" size={19} /><span>{chat.label}</span>
        {chat.unread > 0 && <b className="chat-unread">{chat.unread > 99 ? '99+' : chat.unread}</b>}
      </button>}
      <button ref={participantButtonRef} type="button" className="meeting-topbar-action meeting-members-toggle" aria-label={participantLabel} aria-pressed={activePanel === 'participants'} onClick={onParticipants}>
        <Users aria-hidden="true" size={19} strokeWidth={2} /><span>{participantLabel}</span><span className="meeting-participant-count" aria-hidden="true">{participantCount}</span>
      </button>
      {onStats && <button ref={statsButtonRef} type="button" className="meeting-topbar-action meeting-nav-stats" aria-label={statsVisibleLabel ? `${statsVisibleLabel} · ${statsLabel}` : statsLabel} aria-pressed={activePanel === 'stats'} onClick={onStats}>
        <ChartNoAxesColumnIncreasing aria-hidden="true" size={19} strokeWidth={2} /><span>{statsVisibleLabel ?? statsLabel}</span>
      </button>}
      <button ref={settingsButtonRef} type="button" className="meeting-topbar-action" aria-label={settingsLabel} aria-pressed={activePanel === 'settings'} onClick={onSettings}>
        <Settings aria-hidden="true" size={19} strokeWidth={2} /><span>{settingsLabel}</span>
      </button>
    </nav>
  </header>;
}
