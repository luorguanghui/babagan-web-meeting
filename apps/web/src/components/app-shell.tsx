import { useState, type ReactNode } from 'react';
import { Link, useMatch } from 'react-router-dom';

import { useAccount } from '../account/account-context.js';
import { usePersonalDevices } from '../personal/personal-devices-context.js';
import { LanguageSelector } from './language-selector.js';
import { useI18n } from '../i18n/i18n.js';
import { homeCopy } from '../pages/home-copy.js';
import { ClientUpdateStatus } from '../client/client-update-status.js';
import { useClientHost } from '../client/client-host.js';

export function AppShell({ children, showClientUpdate = true }: { children: ReactNode; showClientUpdate?: boolean }) {
  const { locale, t } = useI18n();
  const copy = homeCopy[locale];
  const { host } = useClientHost();
  const { state } = useAccount();
  const { directory, snapshot } = usePersonalDevices();
  const onDevicesPage = useMatch('/devices') !== null;
  const workspaceLabel = locale === 'zh-CN' ? '工作台' : 'Workspace';
  const clientLabel = host?.platform === 'android' ? (locale === 'zh-CN' ? 'Android 客户端' : 'Android app')
    : (locale === 'zh-CN' ? 'Windows 客户端' : 'Windows app');
  const [avatarFailed, setAvatarFailed] = useState(false);
  return <div className={`app-root app-shell${host ? ' app-shell-client' : ''}`}>
    <header className="app-bar">
      <Link className="app-brand" to={host ? '/client' : '/'} aria-label={host ? `Babagan ${workspaceLabel}` : copy.home}>
        {!avatarFailed && <img className="app-brand-avatar" src="/theme/sigrika-avatar.png" alt="" width="42" height="42" onError={() => setAvatarFailed(true)} />}
        <span className="app-brand-wordmark">Babagan</span>
        {host && <span className="client-host-label">{clientLabel}</span>}
      </Link>
      <div className="app-bar-actions">
        {host ? <><Link className="app-workspace-link" to="/client">{workspaceLabel}</Link>{showClientUpdate && <ClientUpdateStatus />}</>
          : <><a className="app-component-link" href="/native">{copy.componentNav}</a><a href="/#downloads">{copy.downloads}</a></>}
        {state.account && <Link className="app-account-link" to="/devices">{t('personal.heading')}</Link>}
        {(state.kind === 'ready' || state.kind === 'sign-out-pending')
          && <Link className="app-account-link" to="/account">{t(state.account || state.kind === 'sign-out-pending' ? 'account.heading' : 'account.signIn')}</Link>}
        {snapshot.active && !onDevicesPage && <button type="button" className="secondary app-personal-active" onClick={() => directory?.stop()}>{t('personal.stop')}</button>}
        <LanguageSelector />
      </div>
    </header>
    {children}
  </div>;
}
