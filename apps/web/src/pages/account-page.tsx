import { AccountInvitationSchema, type AccountInvitation } from '@meeting/contracts';
import {
  Check,
  ChevronRight,
  Copy,
  KeyRound,
  Lock,
  LogIn,
  LogOut,
  Monitor,
  Plus,
  Shield,
  Ticket,
  User,
  UserPlus
} from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';

import { useAccount } from '../account/account-context.js';
import { apiRequest } from '../api/client.js';
import { useClientWebUpdates } from '../client/client-web-updates.js';
import { apiErrorText, useI18n } from '../i18n/i18n.js';
import { usePersonalDevices } from '../personal/personal-devices-context.js';
import { useAppBack } from '../components/use-app-back.js';
import './account-page.css';

export function AccountPage() {
  const { t, locale } = useI18n();
  const { state, signIn, signOut } = useAccount();
  const { snapshot } = usePersonalDevices();
  const [register, setRegister] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [invite, setInvite] = useState<AccountInvitation>();
  const [copied, setCopied] = useState(false);
  const account = state.account;
  useClientWebUpdates(!!account && !pending && !invite && state.kind === 'ready');
  useAppBack('panel', !account && register && !pending, () => {
    setRegister(false);
    setError(undefined);
  });
  const onlineDevices = snapshot.devices.filter(device => device.online).length;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setPending(true);
    setError(undefined);
    try {
      await signIn(String(data.get('username')).trim(), String(data.get('password')),
        register ? String(data.get('invite')).trim() : undefined);
      form.reset();
    } catch (reason) { setError(apiErrorText(reason, t, 'account.failed')); }
    finally { setPending(false); }
  }

  async function logout() {
    setPending(true);
    setError(undefined);
    setInvite(undefined);
    try { await signOut(); }
    catch { setError(t('account.failed')); }
    finally { setPending(false); }
  }

  async function generateInvite() {
    setError(undefined);
    setInvite(undefined);
    setCopied(false);
    setPending(true);
    try {
      setInvite(await apiRequest<AccountInvitation>('/account/invitations', AccountInvitationSchema, { method: 'POST' }));
    } catch (reason) { setError(apiErrorText(reason, t, 'account.failed')); }
    finally { setPending(false); }
  }

  async function copyInvite() {
    if (!invite) return;
    try { await navigator.clipboard.writeText(invite.code); setCopied(true); }
    catch { setError(t('create.copyFailed')); }
  }

  const title = account || state.kind === 'sign-out-pending' ? t('account.heading') : register ? t('account.register') : t('account.signIn');

  return <main className="account-page" data-auth={!account || undefined} aria-labelledby="account-page-heading">
    <header className="account-header">
      <h1 id="account-page-heading">{title}</h1>
      <p>{t('account.intro')}</p>
    </header>

    {state.kind === 'loading' ? <section className="account-card account-status-card" aria-busy="true">
      <p role="status">{t('account.loading')}</p>
    </section>
      : state.kind === 'legacy' ? <section className="account-card account-status-card">
        <p role="status">{t('account.unavailable')}</p>
      </section>
      : state.kind === 'sign-out-pending' ? <section className="account-card account-status-card">
        <p role="status">{t('account.signOutPending')}</p>
        <button type="button" className="danger account-signout-button" disabled={pending} onClick={() => void logout()}>
          <LogOut size={15} strokeWidth={2} aria-hidden="true" /><span>{t('account.signOut')}</span>
        </button>
      </section>
      : account ? <div className="account-dashboard">
        <section className="account-card account-identity-card" aria-label={account.username}>
          <div className="account-identity-main">
            <span className="account-avatar" aria-hidden="true">{[...account.username][0]?.toUpperCase() ?? 'B'}</span>
            <div className="account-identity-meta">
              <div className="account-identity-name-row">
                <h2>{account.username}</h2>
                <span className="account-role-badge" data-role={account.role}>
                  {account.role === 'admin' && <Shield size={12} strokeWidth={2.2} aria-hidden="true" />}
                  <span>{t(account.role === 'admin' ? 'account.adminRole' : 'account.memberRole')}</span>
                </span>
              </div>
              <p className="account-identity-sub">{t('account.signedInStatus')}</p>
            </div>
          </div>
          <button className="danger account-signout-button" type="button" onClick={() => void logout()} disabled={pending}>
            <LogOut size={15} strokeWidth={2} aria-hidden="true" /><span>{t('account.signOut')}</span>
          </button>
        </section>

        <div className="account-quick-grid">
          <Link className="account-quick-tile" to="/devices">
            <span className="account-tile-icon" aria-hidden="true"><Monitor size={19} strokeWidth={2} /></span>
            <span className="account-tile-copy">
              <strong>{t('personal.heading')}</strong>
              <span>{onlineDevices > 0 ? t('account.onlineDevices', { count: onlineDevices }) : t('account.quickDevicesHint')}</span>
            </span>
            <ChevronRight className="account-tile-chevron" size={16} strokeWidth={2} aria-hidden="true" />
          </Link>
          <Link className="account-quick-tile" to="/create">
            <span className="account-tile-icon" aria-hidden="true"><Plus size={19} strokeWidth={2} /></span>
            <span className="account-tile-copy">
              <strong>{t('create.submit')}</strong>
              <span>{t('account.quickCreateHint')}</span>
            </span>
            <ChevronRight className="account-tile-chevron" size={16} strokeWidth={2} aria-hidden="true" />
          </Link>
        </div>

        {account.role === 'admin' && <section className="account-card account-invites">
          <div className="account-invites-head">
            <div>
              <h3>{t('account.invites')}</h3>
              <p>{t('account.invitesHint')}</p>
            </div>
            <button type="button" className="account-generate-button" onClick={() => void generateInvite()} disabled={pending}>
              <KeyRound size={15} strokeWidth={2} aria-hidden="true" /><span>{t('account.createInvite')}</span>
            </button>
          </div>
          {invite && <div className="account-invite-output">
            <div className="account-invite-code-col">
              <output aria-label={t('account.inviteCode')}>{invite.code}</output>
              <p>{t('account.inviteExpiry', { time: new Date(invite.expiresAt).toLocaleString(locale) })}</p>
            </div>
            <button className="secondary account-copy-button" type="button" onClick={() => void copyInvite()}>
              {copied ? <Check size={15} strokeWidth={2.2} aria-hidden="true" /> : <Copy size={15} strokeWidth={2} aria-hidden="true" />}
              <span>{copied ? t('create.copied') : t('account.copyInvite')}</span>
            </button>
          </div>}
        </section>}
      </div> : <section className="account-card account-auth-card">
        <div className="account-mode-switch" role="group" aria-label={t('account.heading')}>
          <button type="button" className={`account-mode-tab${!register ? ' is-active' : ''}`}
            aria-pressed={!register} disabled={pending} onClick={() => { setRegister(false); setError(undefined); }}>
            <LogIn size={15} strokeWidth={2} aria-hidden="true" /><span>{t('account.signIn')}</span>
          </button>
          <button type="button" className={`account-mode-tab${register ? ' is-active' : ''}`}
            aria-pressed={register} disabled={pending} onClick={() => { setRegister(true); setError(undefined); }}>
            <UserPlus size={15} strokeWidth={2} aria-hidden="true" /><span>{t('account.registerTab')}</span>
          </button>
        </div>

        <form className="account-auth-form" aria-label={title} onSubmit={submit} key={register ? 'register' : 'login'}>
          <label className="account-field">
            <span>{t('account.username')}</span>
            <div className="account-input-wrap">
              <User className="account-input-icon" size={16} strokeWidth={2} aria-hidden="true" />
              <input name="username" required minLength={3} maxLength={40}
                pattern="[A-Za-z0-9][A-Za-z0-9_.\-]*" autoComplete="username" autoCapitalize="none" />
            </div>
          </label>
          <label className="account-field">
            <span>{t('account.password')}</span>
            <div className="account-input-wrap">
              <Lock className="account-input-icon" size={16} strokeWidth={2} aria-hidden="true" />
              <input name="password" type="password" required
                minLength={register ? 8 : 1} maxLength={256} autoComplete={register ? 'new-password' : 'current-password'} />
            </div>
          </label>
          {register && <label className="account-field">
            <span>{t('account.inviteCode')}</span>
            <div className="account-input-wrap">
              <Ticket className="account-input-icon" size={16} strokeWidth={2} aria-hidden="true" />
              <input name="invite" required maxLength={80} autoComplete="off" autoCapitalize="none" />
            </div>
          </label>}
          <button type="submit" className="account-submit-button" disabled={pending}>
            {register ? <UserPlus size={16} strokeWidth={2} aria-hidden="true" /> : <LogIn size={16} strokeWidth={2} aria-hidden="true" />}
            <span>{title}</span>
          </button>
        </form>
      </section>}

    {error && <p role="alert" className="account-error-banner message error">{error}</p>}
  </main>;
}
