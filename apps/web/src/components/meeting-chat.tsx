import {
  CHAT_MAX_TEXT, CHAT_TTL_MS, ChatHistorySchema, ChatMessageSchema,
  type ChatHistory, type ChatMessage
} from '@meeting/contracts';
import { Clock3, ImagePlus, MessageCircle, Send, X, ArrowDown } from 'lucide-react';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ApiRequestError, apiRequest } from '../api/client.js';
import { useI18n } from '../i18n/i18n.js';
import { prepareChatImage } from '../meeting/chat-image.js';
import { useAppBack } from './use-app-back.js';
import './meeting-chat.css';

export function ChatText({ text }: { text: string }) {
  const parts = text.split(/((?:https?:\/\/|www\.)[^\s<>"'，。！？、；：）】》]+)/giu);
  return <>{parts.map((part, index) => {
    if (index % 2 === 0) return part;
    const link = part.replace(/[.,;:!?\]}]+$/u, '').replace(/\)$/, value => part.includes('(') ? value : '');
    try {
      const url = new URL(/^www\./i.test(link) ? 'https://' + link : link);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return part;
      return <span key={index}><a href={url.href} target="_blank" rel="noopener noreferrer nofollow">{link}</a>{part.slice(link.length)}</span>;
    } catch { return part; }
  })}</>;
}

function ChatImage({ src, width, height }: { src: string; width: number; height: number }) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  const [large, setLarge] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useAppBack('dialog', large, () => dialog.current?.close());
  if (failed) return <span>{t('chat.imageExpired')}</span>;
  return <>
    <button type="button" className="chat-thumbnail" aria-label={t('chat.enlarge')}
      onClick={() => { dialog.current?.showModal(); setLarge(true); }}>
      <img src={src} alt={t('chat.image')} width={width} height={height} loading="lazy" decoding="async" onError={() => setFailed(true)} />
    </button>
    <dialog className="chat-lightbox" ref={dialog} onClose={() => setLarge(false)}
      aria-label={t('chat.image')} onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
      <button type="button" aria-label={t('controls.closePanel')} onClick={() => dialog.current?.close()}><X size={22}/></button>
      {large && <img src={src} alt={t('chat.image')} />}
    </dialog>
  </>;
}

const ChatRow = memo(function ChatRow({ message, own, grouped, path }: {
  message: ChatMessage; own: boolean; grouped: boolean; path: string;
}) {
  const { t, locale } = useI18n();
  const time = useMemo(() => new Date(message.sentAt).toLocaleTimeString(locale, {
    hour: '2-digit', minute: '2-digit', hour12: false
  }), [locale, message.sentAt]);
  return <div className="chat-row" data-self={own || undefined} data-grouped={grouped || undefined}>
    {!grouped && <div className="chat-byline">
      <bdi>{own ? t('participants.you') : message.name}</bdi>
      <time dateTime={new Date(message.sentAt).toISOString()}>{time}</time>
    </div>}
    <div className="chat-bubble">
      {message.image && <ChatImage src={'/api/v1' + path + '/images/' + message.id} {...message.image} />}
      {message.text && <p dir="auto"><ChatText text={message.text} /></p>}
    </div>
  </div>;
});

export function MeetingChat({ slug, identity, open, revision, signaling, onClose }: {
  slug: string; identity: string; open: boolean; revision: number; signaling: boolean; onClose: () => void;
}) {
  const { t } = useI18n();
  const path = '/meetings/' + encodeURIComponent(slug) + '/chat';
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [jpeg, setJpeg] = useState<string>();
  const [busy, setBusy] = useState<'image' | 'sending'>();
  const [error, setError] = useState<'chat.imageFailed' | 'chat.sendFailed' | 'chat.slow'>();
  const [loadError, setLoadError] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [reload, setReload] = useState(0);
  const [below, setBelow] = useState(false);
  const history = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLElement>(null);
  const following = useRef(true);
  const offset = useRef(0);
  const generation = useRef(0);
  const last = messages.at(-1)?.id;

  // Mobile browsers can shrink only the visual viewport for the keyboard.
  // Android's native container already resizes the layout, so count only the
  // part of this panel still covered after layout.
  useLayoutEffect(() => {
    const element = panel.current, viewport = window.visualViewport;
    if (!open || !element) return;
    const fit = () => {
      const occluded = viewport && viewport.scale === 1 && window.innerHeight - viewport.height > 80;
      element.toggleAttribute('data-chat-keyboard', !!occluded);
      const overlap = occluded ? Math.max(0, element.getBoundingClientRect().bottom - viewport.offsetTop - viewport.height) : 0;
      element.style.paddingBottom = Math.round(overlap) + 'px';
      if (following.current && history.current) history.current.scrollTop = history.current.scrollHeight;
    };
    fit();
    viewport?.addEventListener('resize', fit);
    viewport?.addEventListener('scroll', fit);
    window.addEventListener('resize', fit);
    return () => {
      viewport?.removeEventListener('resize', fit);
      viewport?.removeEventListener('scroll', fit);
      window.removeEventListener('resize', fit);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const refresh = () => { if (!document.hidden) setReload(x => x + 1); };
    document.addEventListener('visibilitychange', refresh);
    const timer = signaling ? undefined : setInterval(refresh, 15_000);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [open, signaling]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const request = ++generation.current;
    const timeout = setTimeout(() => controller.abort(), 12_000);
    void apiRequest<ChatHistory>(path, ChatHistorySchema, { signal: controller.signal, cache: 'no-store' }).then(result => {
      if (request !== generation.current) return;
      offset.current = result.now - Date.now();
      setMessages(current => {
        const known = new Map(current.map(message => [message.id, message]));
        return result.messages.map(message => known.get(message.id) ?? message);
      });
      setLoaded(true);
      setLoadError(false);
    }).catch(error => {
      if (request !== generation.current) return;
      if (error instanceof ApiRequestError && [401, 403, 410].includes(error.status)) setMessages([]);
      setLoadError(true);
    }).finally(() => clearTimeout(timeout));
    return () => { generation.current++; clearTimeout(timeout); controller.abort(); };
  }, [open, path, revision, reload]);

  useEffect(() => {
    if (!messages.length) return;
    const delay = messages[0].sentAt + CHAT_TTL_MS - Date.now() - offset.current;
    const timer = setTimeout(() => {
      setMessages(current => current.filter(message => message.sentAt + CHAT_TTL_MS > Date.now() + offset.current));
    }, Math.max(1, delay));
    return () => clearTimeout(timer);
  }, [messages]);

  function bottom() {
    following.current = true;
    setBelow(false);
    if (history.current) history.current.scrollTop = history.current.scrollHeight;
  }
  useLayoutEffect(() => {
    if (!open) return;
    panel.current?.focus({ preventScroll: true });
    bottom();
  }, [open]);
  useLayoutEffect(() => {
    if (!open || !last) return;
    if (following.current) bottom();
    else setBelow(true);
  }, [open, last]);

  async function attach(image: File) {
    if (busy) return;
    setBusy('image');
    setError(undefined);
    try { setJpeg(await prepareChatImage(image)); }
    catch { setError('chat.imageFailed'); }
    finally { setBusy(undefined); }
  }
  async function send() {
    const text = draft.trim();
    if (busy || (!text && !jpeg)) return;
    setBusy('sending');
    setError(undefined);
    try {
      const sent = await apiRequest<ChatMessage>(path, ChatMessageSchema, {
        method: 'POST', signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ participantIdentity: identity, text, jpeg })
      });
      generation.current++;
      following.current = true;
      setMessages(current => current.some(item => item.id === sent.id) ? current : [...current, sent]);
      setDraft('');
      setJpeg(undefined);
      setReload(value => value + 1);
    } catch (err) {
      setError(err instanceof ApiRequestError && err.status === 429 ? 'chat.slow' : 'chat.sendFailed');
    } finally { setBusy(undefined); }
  }
  if (!open) return null;
  return <aside ref={panel} className="meeting-members-sidebar meeting-chat" id="meeting-chat"
    aria-label={t('chat.title')} tabIndex={-1}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing && !event.currentTarget.querySelector('dialog[open]')) {
        event.stopPropagation(); onClose();
      }
    }}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
    onDrop={event => { event.preventDefault(); const image = event.dataTransfer.files[0]; if (image) void attach(image); }}>
    <header className="chat-header">
      <h2>{t('chat.title')}</h2>
      <button type="button" aria-label={t('chat.close')} onClick={onClose}><X size={19} /></button>
    </header>
    <div className="chat-retention"><Clock3 size={13} aria-hidden="true" />{t('chat.retention')}</div>
    <div className="chat-log" ref={history} role="log" aria-label={t('chat.title')} aria-live="polite" aria-relevant="additions"
      onScroll={event => {
        const el = event.currentTarget;
        following.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
        if (following.current) setBelow(false);
      }}>
      {loadError && <div className="chat-error" role="alert">{t('chat.loadFailed')} <button type="button" onClick={() => setReload(x => x + 1)}>{t('chat.retry')}</button></div>}
      {!loadError && !messages.length && <div className="chat-empty">
        <MessageCircle size={30} strokeWidth={1.6} aria-hidden="true" />
        <strong>{t(loaded ? 'chat.empty' : 'chat.loading')}</strong>
        <span>{t('chat.hint')}</span>
      </div>}
      {messages.map((message, i) => {
        const previous = messages[i - 1];
        const grouped = previous?.sender === message.sender && message.sentAt - previous.sentAt < 60_000;
        return <ChatRow key={message.id} message={message} own={message.sender === identity} grouped={grouped} path={path} />;
      })}
    </div>
    {below && <button type="button" className="chat-latest" onClick={bottom}><ArrowDown size={15} />{t('chat.latest')}</button>}
    <form className="chat-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
      {error && <p role="alert" className="chat-error">{t(error)}</p>}
      {jpeg && <div className="chat-preview">
        <img src={'data:image/jpeg;base64,' + jpeg} alt={t('chat.image')} />
        <button type="button" aria-label={t('chat.remove')} disabled={!!busy} onClick={() => setJpeg(undefined)}><X size={14} /></button>
      </div>}
      <textarea aria-label={t('chat.message')} placeholder={t('chat.message')} rows={2} maxLength={CHAT_MAX_TEXT}
        readOnly={busy === 'sending'} value={draft} onChange={event => setDraft(event.target.value)}
        onPaste={event => {
          const image = Array.from(event.clipboardData.files).find(item => item.type.startsWith('image/'));
          if (image) { event.preventDefault(); void attach(image); }
        }}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault(); void send();
          }
        }} />
      <div className="chat-tools">
        <input type="file" hidden accept="image/png,image/jpeg,image/webp,image/gif,image/avif" ref={file}
          onChange={event => { const image = event.target.files?.[0]; event.target.value = ''; if (image) void attach(image); }} />
        <button type="button" title={t('chat.add')} aria-label={t('chat.add')} disabled={!!busy} onClick={() => file.current?.click()}><ImagePlus size={20} /></button>
        <span>{busy ? t(busy === 'image' ? 'chat.preparing' : 'chat.sending') : draft.length > 1800 ? draft.length + ' / ' + CHAT_MAX_TEXT : t('chat.everyone')}</span>
        <button type="submit" disabled={!!busy || (!draft.trim() && !jpeg)}><Send size={15} />{t('chat.send')}</button>
      </div>
    </form>
  </aside>;
}
