import { LayoutGrid, Monitor, Square, User } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, NavLink, useInRouterContext, useLocation, useMatch, useNavigate } from 'react-router-dom';

import { useAccount } from '../account/account-context.js';
import { usePersonalDevices } from '../personal/personal-devices-context.js';
import { LanguageSelector } from './language-selector.js';
import { useAppBack } from './use-app-back.js';
import { useI18n } from '../i18n/i18n.js';
import { homeCopy } from '../pages/home-copy.js';
import { ClientUpdateStatus } from '../client/client-update-status.js';
import { useClientHost } from '../client/client-host.js';
import './app-shell.css';

export function AppShell({ children }: { children: ReactNode }) {
  const inRouter = useInRouterContext();
  if (!inRouter) return <div className="app-root app-shell app-shell-studio">{children}</div>;
  return <RoutedAppShell>{children}</RoutedAppShell>;
}

function RoutedAppShell({ children }: { children: ReactNode }) {
  const { locale, t } = useI18n();
  const copy = homeCopy[locale];
  const { host, joined } = useClientHost();
  const { state } = useAccount();
  const { directory, snapshot } = usePersonalDevices();
  const { pathname } = useLocation();
  const onDevicesPage = useMatch('/devices') !== null;
  const workspaceLabel = t('nav.workspace');
  const clientLabel = host?.platform === 'android' ? (locale === 'zh-CN' ? 'Android 客户端' : 'Android app')
    : (locale === 'zh-CN' ? 'Windows 客户端' : 'Windows app');
  const [avatarFailed, setAvatarFailed] = useState(false);

  const isPublicMarketing = !host && (pathname === '/' || pathname === '/download' || pathname === '/native');
  const onlineDevices = snapshot.devices.filter(device => device.online).length;
  const stageKey = pathname.startsWith('/m/') || pathname.startsWith('/meetings/') ? '/m' : pathname;
  const navigate = useNavigate();
  useAppBack('navigation', host?.platform === 'android', () => {
    if (joined || document.fullscreenElement || document.querySelector('.meeting-room')) return false;
    const disclosure = document.querySelector<HTMLDetailsElement>('.app-stage-view details[open]');
    if (disclosure) {
      disclosure.open = false;
      disclosure.querySelector('summary')?.focus({ preventScroll: true });
      return;
    }
    // Top-level tabs are peers. Only secondary screens return to the workspace.
    if (snapshot.active || ['/client', '/account', '/devices'].includes(pathname)) return false;
    void navigate('/client', { replace: true });
  });

  if (isPublicMarketing) {
    return <div className="app-root app-shell">
      <header className="app-bar">
        <Link className="app-brand" to="/" aria-label={copy.home}>
          {!avatarFailed && <img className="app-brand-avatar" src="/theme/sigrika-avatar.png" alt="" width="42" height="42" onError={() => setAvatarFailed(true)} />}
          <span className="app-brand-wordmark">Babagan</span>
        </Link>
        <div className="app-bar-actions">
          <a className="app-component-link" href="/native">{copy.componentNav}</a>
          <a href="/#downloads">{copy.downloads}</a>
          {state.account && <Link className="app-account-link" to="/devices">{t('personal.heading')}</Link>}
          {(state.kind === 'ready' || state.kind === 'sign-out-pending')
            && <Link className="app-account-link" to="/account">{t(state.account || state.kind === 'sign-out-pending' ? 'account.heading' : 'account.signIn')}</Link>}
          {snapshot.active && !onDevicesPage && <button type="button" className="danger app-personal-active" onClick={() => directory?.stop()}>{t('personal.stop')}</button>}
          <LanguageSelector />
        </div>
      </header>
      {children}
    </div>;
  }

  return <div className={`app-root app-shell app-shell-studio${host ? ' app-shell-client' : ''}`}>
    <header className="app-bar">
      <Link className="app-brand" to={host ? '/client' : '/'} aria-label={host ? `Babagan ${workspaceLabel}` : copy.home}>
        {!avatarFailed && <img className="app-brand-avatar" src="/theme/sigrika-avatar.png" alt="" width="38" height="38" onError={() => setAvatarFailed(true)} />}
        <span className="app-brand-meta">
          <span className="app-brand-wordmark">Babagan</span>
          {host ? <span className="client-host-label">{clientLabel}</span>
            : <span className="app-brand-subtitle">{t('nav.subtitle')}</span>}
        </span>
      </Link>

      <nav className="app-nav" aria-label={t('nav.navigation')}>
        <NavLink className="app-nav-item app-workspace-link" to="/client" end>
          <LayoutGrid size={19} strokeWidth={2} aria-hidden="true" />
          <span className="app-nav-label">{workspaceLabel}</span>
        </NavLink>
        {state.account && <NavLink className="app-nav-item app-account-link" to="/devices" aria-label={t('personal.heading')}>
          <Monitor size={19} strokeWidth={2} aria-hidden="true" />
          <span className="app-nav-label">{t('personal.heading')}</span>
          {onlineDevices > 0 && <span className="app-nav-badge" aria-hidden="true">{t('nav.onlineBadge', { count: onlineDevices })}</span>}
        </NavLink>}
        {(state.kind === 'ready' || state.kind === 'sign-out-pending' || pathname === '/account') && <NavLink className="app-nav-item app-account-link" to="/account">
          <User size={19} strokeWidth={2} aria-hidden="true" />
          <span className="app-nav-label">{t(state.account || state.kind === 'sign-out-pending' ? 'account.heading' : 'account.signIn')}</span>
        </NavLink>}
      </nav>

      <div className="app-sidebar-footer">
        {host && <div className="app-sidebar-update-card">
          <ClientUpdateStatus />
        </div>}
        {snapshot.active && !onDevicesPage && <button type="button" className="danger app-personal-active" onClick={() => directory?.stop()}>
          <Square size={13} strokeWidth={2.2} aria-hidden="true" />
          <span>{t('personal.stop')}</span>
        </button>}
        <div className="app-sidebar-user-row">
          {state.account && <Link to="/account" className="app-sidebar-user" aria-label={state.account.username}>
            <span className="app-sidebar-user-avatar" aria-hidden="true">{[...state.account.username][0]?.toUpperCase() ?? 'B'}</span>
            <span className="app-sidebar-user-name">{state.account.username}</span>
          </Link>}
          <LanguageSelector />
        </div>
      </div>
    </header>
    <div className="app-shell-content">
      <div className="app-stage-view" key={stageKey}>
        {children}
      </div>
    </div>
  </div>;
}
