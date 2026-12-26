import {
  CreateMeetingRequestSchema,
  CreateMeetingResponseSchema,
  type CreateMeetingRequest,
  type CreateMeetingResponse
} from '@meeting/contracts';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { useAccount } from '../account/account-context.js';
import { ApiRequestError, apiNoContent, apiRequest } from '../api/client.js';
import { useClientWebUpdates } from '../client/client-web-updates.js';
import { CurrentMeetingCard } from '../components/current-meeting-card.js';
import { TaskPageLayout } from '../components/task-page-layout.js';
import { apiErrorText, type MessageKey, useI18n } from '../i18n/i18n.js';
import { useOpenMeetings } from './use-open-meetings.js';
import './create-meeting-page.css';

type CreateField = keyof CreateMeetingRequest;
const meetingPasswordMin = CreateMeetingRequestSchema.properties.meetingPassword.minLength!;

export function CreateMeetingPage() {
  const { t } = useI18n();
  const { state: account } = useAccount();
  const legacy = account.kind === 'legacy';
  const fieldId = useId();
  const invitationRef = useRef<HTMLElement>(null);
  const [name, setName] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [meetingPassword, setMeetingPassword] = useState('');
  const [error, setError] = useState<string>();
  const [fieldError, setFieldError] = useState<{ field: CreateField; message: MessageKey }>();
  const [created, setCreated] = useState<CreateMeetingResponse>();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [copyStatus, setCopyStatus] = useState<'copied' | 'failed'>();
  const open = useOpenMeetings();
  useClientWebUpdates(!name && !adminPassword && !meetingPassword && !created && !isSubmitting);

  useEffect(() => {
    if (created) invitationRef.current?.focus();
  }, [created]);

  function fieldAttributes(field: CreateField) {
    const invalid = fieldError?.field === field;
    return {
      name: field,
      'aria-invalid': invalid || undefined,
      'aria-describedby': invalid || field !== 'name' ? `${fieldId}-${field}` : undefined
    };
  }

  function fieldFeedback(field: CreateField, hint?: string) {
    const invalid = fieldError?.field === field;
    if (!hint && !invalid) return null;
    return <span id={`${fieldId}-${field}`} className={invalid ? 'field-error' : 'field-hint'} role={invalid ? 'alert' : undefined}>
      {invalid ? t(fieldError.message, { min: meetingPasswordMin }) : hint}
    </span>;
  }

  async function createMeeting(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(undefined);
    if (open.atCapacity) return setError(t('error.MEETING_LIMIT_REACHED'));
    const form = event.currentTarget;
    function flagField(field: CreateField, message: MessageKey) {
      setFieldError({ field, message });
      const input = form.elements.namedItem(field);
      if (input instanceof HTMLInputElement) input.focus();
    }
    if (!name.trim()) return flagField('name', 'create.nameRequired');
    if (legacy && !adminPassword) return flagField('adminPassword', 'create.adminRequired');
    if (meetingPassword && [...meetingPassword].length < meetingPasswordMin) return flagField('meetingPassword', 'create.passwordLength');
    setFieldError(undefined);
    const body: CreateMeetingRequest = { name: name.trim(), ...(legacy ? { adminPassword } : {}),
      ...(meetingPassword ? { meetingPassword } : {}) };
    setIsSubmitting(true);
    try {
      const response = await apiRequest<CreateMeetingResponse>('/meetings', CreateMeetingResponseSchema, { method: 'POST', body: JSON.stringify(body) });
      setCopyStatus(undefined);
      setCreated(response);
      open.add({
        slug: response.slug,
        name: body.name,
        status: 'created',
        joinUrl: response.joinUrl,
        requiresPassword: Boolean(body.meetingPassword),
        isFull: false
      });
      setAdminPassword('');
      setMeetingPassword('');
      void open.refresh();
    } catch (reason) {
      setError(reason instanceof ApiRequestError ? apiErrorText(reason, t, 'create.failed') : t('create.failed'));
      if (reason instanceof ApiRequestError && reason.details?.error.code === 'MEETING_LIMIT_REACHED') void open.refresh();
    } finally { setIsSubmitting(false); }
  }

  async function copyLink() {
    if (!created) return;
    try { await navigator.clipboard.writeText(created.joinUrl); setCopyStatus('copied'); }
    catch { setCopyStatus('failed'); }
  }

  async function endMeeting(slug: string, adminPassword: string) {
    await apiNoContent(`/meetings/${encodeURIComponent(slug)}/admin-end`, {
      method: 'POST', body: JSON.stringify({ adminPassword })
    });
  }

  const openMeetings = (
    <section className="open-meetings-list" id="open-meetings" tabIndex={-1} aria-label={t('open.heading')} aria-busy={open.loading}>
      <h2>{t('open.heading')}</h2>
      {open.meetings.length > 0 && <p className="open-meetings-count">{t('open.capacity', { count: open.meetings.length, max: open.maxOpenMeetings })}</p>}
      {open.loading && !open.loaded && <p role="status">{t('open.loading')}</p>}
      {open.loaded && !open.meetings.length && <p>{t('open.empty')}</p>}
      {open.meetings.map(meeting => <CurrentMeetingCard key={meeting.slug} meeting={meeting} onEnd={password => endMeeting(meeting.slug, password)} onEnded={() => {
        open.remove(meeting.slug);
        setCreated(value => value?.slug === meeting.slug ? undefined : value);
        void open.refresh();
      }} />)}
      {open.meetings.some(meeting => meeting.unavailable) && <p className="message notice">{t('open.unavailableHint')} <button type="button" className="text-button" disabled={open.loading} onClick={() => void open.refresh()}>{t('current.retry')}</button></p>}
      {open.failed && <p className="message error" role="alert">{t('open.lookupFailed')} <button type="button" className="text-button" onClick={() => void open.refresh()}>{t('current.retry')}</button></p>}
    </section>
  );

  return <TaskPageLayout
    className="create-meeting-page"
    title={t('create.heading')}
    lede={t('create.lede')}
    context={<a className="open-meetings-jump" href="#open-meetings">{t('open.view')}</a>}
    supplement={openMeetings}
  >
    {account.kind === 'loading' ? <p role="status">{t('account.loading')}</p> : !legacy && !account.account
      ? <div><p>{t('account.createHint')}</p><Link className="host-link" to="/account">{t('account.signIn')}</Link></div>
      : <form aria-label={t('create.submit')} onSubmit={createMeeting} noValidate>
      <label>
        <span>{t('create.name')}</span>
        <input aria-label={t('create.name')} {...fieldAttributes('name')} value={name} onChange={(event) => {
          setName(event.target.value);
          if (fieldError?.field === 'name') setFieldError(undefined);
        }} required maxLength={80} autoComplete="off" />
        {fieldFeedback('name')}
      </label>
      {legacy && <label>
        <span>{t('create.adminPassword')}</span>
        <input aria-label={t('create.adminPassword')} {...fieldAttributes('adminPassword')} type="password" value={adminPassword} onChange={(event) => {
          setAdminPassword(event.target.value);
          if (fieldError?.field === 'adminPassword') setFieldError(undefined);
        }} required maxLength={256} autoComplete="new-password" />
        {fieldFeedback('adminPassword', t('create.adminHint'))}
      </label>}
      <label>
        <span className="meeting-password-label">{t('create.meetingPassword')} <span className="optional">{t('common.optional')}</span></span>
        <input aria-label={t('create.meetingPassword')} {...fieldAttributes('meetingPassword')} type="password" value={meetingPassword} onChange={(event) => {
          setMeetingPassword(event.target.value);
          if (fieldError?.field === 'meetingPassword') setFieldError(undefined);
        }} minLength={meetingPasswordMin} maxLength={128} autoComplete="new-password" />
        {fieldFeedback('meetingPassword', t('create.passwordHint', { min: meetingPasswordMin }))}
      </label>
      {error && <p className="message error" role="alert">{error}</p>}
      {open.atCapacity && <p className="message notice" role="status">{t('error.MEETING_LIMIT_REACHED')}</p>}
      <button type="submit" disabled={isSubmitting || open.atCapacity}>{isSubmitting ? t('create.submitting') : t('create.submit')}</button>
    </form>}
    {created && <section ref={invitationRef} tabIndex={-1} className="created-link" aria-label={t('create.linkRegion')}>
      <h2>{t('create.linkRegion')}</h2>
      <output>{created.joinUrl}</output>
      <div className="created-link-actions">
        <a className="host-link" href={created.joinUrl}>{t('create.enterHost')}</a>
        <button type="button" className="secondary" onClick={copyLink}>{t('create.copyLink')}</button>
      </div>
      {copyStatus === 'copied' && <p className="message success" role="status">{t('create.copied')}</p>}
      {copyStatus === 'failed' && <p className="message error" role="alert">{t('create.copyFailed')}</p>}
    </section>}
  </TaskPageLayout>;
}
