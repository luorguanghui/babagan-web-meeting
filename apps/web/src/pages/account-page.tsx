import { AccountInvitationSchema, type AccountInvitation } from '@meeting/contracts';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';

import { useAccount } from '../account/account-context.js';
import { apiRequest } from '../api/client.js';
import { TaskPageLayout } from '../components/task-page-layout.js';
import { apiErrorText, useI18n } from '../i18n/i18n.js';
import './personal-devices-page.css';

export function AccountPage() {
  const { t, locale } = useI18n();
  const { state, signIn, signOut } = useAccount();
  const [register, setRegister] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [invite, setInvite] = useState<AccountInvitation>();
  const [copied, setCopied] = useState(false);
  const account = state.account;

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
  return <TaskPageLayout className="account-page" title={title} lede={t('account.intro')}>
    {state.kind === 'loading' ? <p role="status">{t('account.loading')}</p>
      : state.kind === 'legacy' ? <p role="status">{t('account.unavailable')}</p>
      : state.kind === 'sign-out-pending' ? <div className="account-tools">
        <p role="status">{t('account.signOutPending')}</p>
        <button type="button" disabled={pending} onClick={() => void logout()}>{t('account.signOut')}</button>
      </div>
      : account ? <div className="account-tools">
        <h2>{account.username}</h2>
        <div className="personal-actions">
          <Link className="host-link" to="/devices">{t('personal.heading')}</Link>
          <Link className="host-link" to="/create">{t('create.submit')}</Link>
          <button className="secondary" type="button" onClick={() => void logout()} disabled={pending}>{t('account.signOut')}</button>
        </div>
        {account.role === 'admin' && <section className="account-invites">
          <h3>{t('account.invites')}</h3>
          <button type="button" onClick={() => void generateInvite()} disabled={pending}>{t('account.createInvite')}</button>
          {invite && <div className="account-invite-output">
            <output aria-label={t('account.inviteCode')}>{invite.code}</output>
            <p>{t('account.inviteExpiry', { time: new Date(invite.expiresAt).toLocaleString(locale) })}</p>
            <button className="secondary" type="button" onClick={() => void copyInvite()}>{copied ? t('create.copied') : t('account.copyInvite')}</button>
          </div>}
        </section>}
      </div> : <div className="account-auth-shell">
        <div className="segmented-switch" role="group" aria-label={t('account.heading')} data-active-index={register ? 1 : 0}>
          <span className="segmented-switch-indicator" aria-hidden="true" />
          <button type="button" aria-pressed={!register} disabled={pending} onClick={() => { setRegister(false); setError(undefined); }}>
            {t('account.signIn')}
          </button>
          <button type="button" aria-pressed={register} disabled={pending} onClick={() => { setRegister(true); setError(undefined); }}>
            {t('account.register')}
          </button>
        </div>
        <form aria-label={title} onSubmit={submit} key={register ? 'register' : 'login'}>
          <label>{t('account.username')}<input name="username" required minLength={3} maxLength={40}
            pattern="[A-Za-z0-9][A-Za-z0-9_.\-]*" autoComplete="username" autoCapitalize="none" /></label>
          <label>{t('account.password')}<input name="password" type="password" required
            minLength={register ? 8 : 1} maxLength={256} autoComplete={register ? 'new-password' : 'current-password'} /></label>
          {register && <label>{t('account.inviteCode')}<input name="invite" required maxLength={80} autoComplete="off" autoCapitalize="none" /></label>}
          <button type="submit" disabled={pending}>{title}</button>
        </form>
      </div>}
    {error && <p role="alert" className="message error">{error}</p>}
  </TaskPageLayout>;
}
