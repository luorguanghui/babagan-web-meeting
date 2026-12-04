import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useMatch } from 'react-router-dom';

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
  const { pathname } = useLocation();
  const onWorkspacePage = useMatch('/client') !== null;
  const onDevicesPage = useMatch('/devices') !== null;
  const onCreatePage = useMatch('/create') !== null;
  const onAccountPage = useMatch('/account') !== null;
  const onNativePage = useMatch('/native') !== null;
  const workspaceLabel = locale === 'zh-CN' ? '工作台' : 'Workspace';
  const navLabel = locale === 'zh-CN' ? '主导航' : 'Primary navigation';
  const clientLabel = host?.platform === 'android' ? (locale === 'zh-CN' ? 'Android 客户端' : 'Android app')
    : (locale === 'zh-CN' ? 'Windows 客户端' : 'Windows app');
  const [avatarFailed, setAvatarFailed] = useState(false);

  const navRef = useRef<HTMLElement>(null);
  const hasMeasuredRef = useRef(false);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;

    const syncIndicator = () => {
      const active = nav.querySelector<HTMLElement>("a[aria-current='page']");
      if (!active) {
        nav.removeAttribute('data-has-active');
        return;
      }
      nav.style.setProperty('--nav-pill-x', `${active.offsetLeft}px`);
      nav.style.setProperty('--nav-pill-w', `${active.offsetWidth}px`);
      nav.setAttribute('data-has-active', 'true');
      if (!hasMeasuredRef.current) {
        hasMeasuredRef.current = true;
        // Enable nonlinear sliding transitions only after initial placement paints.
        requestAnimationFrame(() => {
          navRef.current?.setAttribute('data-ready', 'true');
        });
      }
    };

    syncIndicator();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncIndicator);
    observer.observe(nav);
    for (const child of nav.children) {
      if (child instanceof HTMLElement && child.tagName === 'A') observer.observe(child);
    }
    return () => observer.disconnect();
  }, [pathname, locale, host, state.account]);

  return <div className={`app-root app-shell${host ? ' app-shell-client' : ''}`}>
    <header className="app-bar">
      <Link className="app-brand" to={host ? '/client' : '/'} aria-label={host ? `Babagan ${workspaceLabel}` : copy.home}>
        {!avatarFailed && <img className="app-brand-avatar" src="/theme/sigrika-avatar.png" alt="" width="28" height="28" onError={() => setAvatarFailed(true)} />}
        <span className="app-brand-wordmark">Babagan</span>
        {host && <span className="client-host-label">{clientLabel}</span>}
      </Link>

      <nav ref={navRef} className="app-nav-segments" aria-label={navLabel}>
        <span className="app-nav-indicator" aria-hidden="true" />
        <Link className="app-workspace-link" to="/client" aria-current={onWorkspacePage ? 'page' : undefined}>{workspaceLabel}</Link>
        {state.account && <Link className="app-devices-link" to="/devices" aria-current={onDevicesPage ? 'page' : undefined}>{t('personal.heading')}</Link>}
        <Link className="app-create-link" to="/create" aria-current={onCreatePage ? 'page' : undefined}>{t('create.heading')}</Link>
        {!host && <>
          <a className="app-component-link" href="/native" aria-current={onNativePage ? 'page' : undefined}>{copy.componentNav}</a>
          <a href="/#downloads">{copy.downloads}</a>
        </>}
      </nav>

      <div className="app-bar-actions">
        {host && showClientUpdate && <ClientUpdateStatus />}
        {snapshot.active && !onDevicesPage && <button type="button" className="secondary app-personal-active" onClick={() => directory?.stop()}>{t('personal.stop')}</button>}
        {(state.kind === 'ready' || state.kind === 'sign-out-pending')
          && <Link className="app-account-link" to="/account" aria-current={onAccountPage ? 'page' : undefined}>{t(state.account || state.kind === 'sign-out-pending' ? 'account.heading' : 'account.signIn')}</Link>}
        <LanguageSelector />
      </div>
    </header>
    {children}
  </div>;
}
