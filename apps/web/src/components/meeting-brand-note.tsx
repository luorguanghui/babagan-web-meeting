import { useI18n } from '../i18n/i18n.js';

export function MeetingBrandNote() {
  const { t } = useI18n();
  return <div className="meeting-brand-note">
    <p className="meeting-brand-note-copy">{t('room.brandNote')}</p>
  </div>;
}
