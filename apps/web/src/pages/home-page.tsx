import { ArrowDown, ArrowUpRight, Monitor, MonitorUp, Shield, Users } from 'lucide-react';

import { useI18n } from '../i18n/i18n.js';
import { ClientDownloads } from './client-downloads.js';
import { homeCopy } from './home-copy.js';
import './home-page.css';

export function HomePage({ downloadsOnly = false }: { downloadsOnly?: boolean }) {
  const { locale } = useI18n();
  const copy = homeCopy[locale];
  const isZh = locale === 'zh-CN';

  return <>
    <main className="home-page" lang={locale}>
      {!downloadsOnly && <section className="home-hero" aria-labelledby="home-title">
        <div className="home-hero-copy">
          <h1 id="home-title">{copy.titleLines.map(line => <span key={line}>{line}</span>)}</h1>
          <p>{copy.intro}</p>
          <div className="home-hero-actions">
            <a className="home-primary-action" href="/create">{copy.web}<ArrowUpRight size={17} aria-hidden="true" /></a>
            <a className="home-secondary-action" href="#downloads">{copy.downloads}<ArrowDown size={16} aria-hidden="true" /></a>
          </div>
        </div>

        <div className="home-preview-card" aria-hidden="true">
          <div className="home-preview-chrome">
            <span className="home-preview-dots"><i /><i /><i /></span>
            <span className="home-preview-tabs">
              <span className="is-active">{isZh ? '我的设备' : 'My devices'}</span>
              <span>{isZh ? '工作台' : 'Workspace'}</span>
              <span>{isZh ? '会议' : 'Meetings'}</span>
            </span>
            <span className="home-preview-relay-pill">
              <span className="home-preview-switch" />
              {isZh ? '优先服务器中继' : 'Prefer relay'}
            </span>
          </div>
          <div className="home-preview-grid">
            <div className="home-preview-tile">
              <div className="home-preview-screen">
                <span className="home-preview-badge is-ok"><i />{isZh ? '在线' : 'Online'}</span>
                <Monitor size={22} strokeWidth={1.6} />
              </div>
              <div className="home-preview-meta">
                <strong>Windows Workstation</strong>
                <span>P2P · 1080p60</span>
              </div>
            </div>
            <div className="home-preview-tile">
              <div className="home-preview-screen">
                <span className="home-preview-badge is-accent"><Users size={11} />{isZh ? '共享中' : 'Live'}</span>
                <MonitorUp size={22} strokeWidth={1.6} />
              </div>
              <div className="home-preview-meta">
                <strong>{isZh ? '屏幕共享会议' : 'Screen Meeting'}</strong>
                <span>H.264 / AV1 · WebRTC</span>
              </div>
            </div>
          </div>
          <div className="home-preview-foot">
            <span><Shield size={13} />{isZh ? 'P2P 直连优先 · 按需切换服务器中继' : 'Direct P2P default · Server relay on demand'}</span>
          </div>
        </div>
      </section>}

      <section className="home-options" id="downloads" aria-labelledby="home-options-title">
        <div className="home-download-layout">
          <div className="home-section-heading">
            <h2 id="home-options-title">{copy.choiceTitle}</h2>
            <p>{copy.choiceIntro}</p>
          </div>
          <section className="home-client-option" aria-labelledby="home-clients-title">
            <h3 id="home-clients-title">{copy.clientsTitle}</h3>
            <p>{copy.clientsIntro}</p>
            <ClientDownloads />
          </section>
        </div>
        {!downloadsOnly && <article className="home-component-option">
          <div className="home-component-symbol"><MonitorUp size={24} strokeWidth={1.75} aria-hidden="true" /></div>
          <div className="home-component-copy"><h3>{copy.componentTitle}</h3><p>{copy.componentBody}</p></div>
          <div className="home-component-end">
            <a className="home-component-action" href="/native">{copy.componentAction}<ArrowUpRight size={16} aria-hidden="true" /></a>
            <p className="home-component-note">{copy.componentNote}</p>
          </div>
        </article>}
      </section>
    </main>
    <footer className="home-footer">
      <span>Babagan</span>
      <p>{copy.footer}</p>
    </footer>
  </>;
}
