import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type HTMLAttributes,
  type PointerEvent, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { Clipboard, Gamepad2, Hand, Keyboard, MousePointer2, MoveVertical, Pointer, Send, SlidersHorizontal, Square, Touchpad, X } from 'lucide-react';

import { useI18n, type MessageKey } from '../i18n/i18n.js';
import type { RemoteControlHostStatus } from '../meeting/remote-control-host.js';
import { isRemoteClipboardText, isRemoteKeyCode, remotePositionFromFraction, remoteScreenBounds, remoteScreenPosition,
  REMOTE_CLIPBOARD_TEXT_LIMIT, REMOTE_MAX_COORDINATE, REMOTE_TEXT_LIMIT,
  type RemoteCursorShape, type RemoteEndReason, type RemoteInput, type RemotePosition, type RemoteScreenBounds } from '../meeting/remote-control-protocol.js';
import type { RemoteControlViewer, RemoteControlViewerStatus } from '../meeting/remote-control-viewer.js';
import './remote-control.css';

export type RemoteTouchMode = 'pointer' | 'right' | 'scroll';
export type RemoteTouchStyle = 'touchpad' | 'direct';

const reasonLabels: Record<RemoteEndReason, MessageKey> = {
  declined: 'remote.declined', busy: 'remote.busy', unavailable: 'remote.disconnected', timeout: 'remote.timeout', ended: 'remote.ended'
};
const quickKeys = [
  ['Escape', 'remote.escape'], ['Tab', 'remote.tab'], ['Backspace', 'remote.backspace'], ['Enter', 'remote.enter'],
  ['Delete', 'remote.delete'], ['ArrowLeft', 'remote.left'], ['ArrowUp', 'remote.up'],
  ['ArrowDown', 'remote.down'], ['ArrowRight', 'remote.right']
] as const;

export function RemoteControlHostNotice({ status, stop }: { status: RemoteControlHostStatus; stop: () => void }) {
  const { t } = useI18n();
  const active = status.phase === 'active';
  return <div className="remote-control-host">
    <span role="status">{t(active ? 'remote.hostActive' : 'remote.hostPending', { name: status.nickname })}</span>
    <button type="button" className="danger" onClick={stop}>{t(active ? 'remote.stop' : 'remote.cancel')}</button>
  </div>;
}

function RemoteControlFeedback({ reason, fullscreen }: { reason: RemoteEndReason; fullscreen: boolean }) {
  const { t } = useI18n();
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const timeout = setTimeout(() => setExpired(true), 3_000);
    return () => clearTimeout(timeout);
  }, []);
  return fullscreen && expired ? null : <p className="remote-control-feedback" role="status">{t(reasonLabels[reason])}</p>;
}

export function RemoteControlBar({
  viewer, status, touchMode, onTouchMode, touchStyle = 'touchpad', onTouchStyle, onMouseButton,
  stopRef, toolsRef, touchpad, extraActions, fullscreen = false, touchControls = false
}: {
  viewer: RemoteControlViewer;
  status: RemoteControlViewerStatus;
  touchMode: RemoteTouchMode;
  onTouchMode: (mode: RemoteTouchMode) => void;
  touchStyle?: RemoteTouchStyle;
  onTouchStyle?: (style: RemoteTouchStyle) => void;
  onMouseButton?: (button: 0 | 2, down: boolean) => void;
  stopRef: RefObject<HTMLButtonElement | null>;
  toolsRef?: RefObject<HTMLButtonElement | null>;
  touchpad?: ReactNode;
  extraActions?: ReactNode;
  fullscreen?: boolean;
  touchControls?: boolean;
}) {
  const { t } = useI18n();
  const toolPanelId = useId();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [panel, setPanel] = useState<'keyboard' | 'clipboard'>();
  const [text, setText] = useState('');
  const [textSent, setTextSent] = useState(false);
  const cursor = useSyncExternalStore(viewer.subscribe, viewer.getCursorSnapshot);
  const gameCursorOnly = useSyncExternalStore(viewer.subscribe, viewer.getGameCursorOnly);
  const composing = useRef(false);
  const textInput = useRef<HTMLTextAreaElement>(null);
  const bar = fullscreen ? 'remote-control-floating' : 'remote-control-bar';
  const compact = fullscreen && touchControls;
  const touchAttribute = touchControls || undefined;
  const imeSuggested = touchControls && cursor === 'text';
  const ToolIcon = touchMode === 'right' ? Pointer : touchMode === 'scroll' ? MoveVertical : touchStyle === 'direct' ? Hand : SlidersHorizontal;
  const feedback = status.reason && <RemoteControlFeedback key={status.reason} reason={status.reason} fullscreen={fullscreen} />;
  const keyboard = panel === 'keyboard';
  useEffect(() => { setToolsOpen(false); }, [compact]);
  const closeTools = () => {
    setToolsOpen(false);
    setPanel(undefined);
    toolsRef?.current?.focus({ preventScroll: true });
  };
  const selectTouchMode = (mode: RemoteTouchMode) => {
    onTouchMode(touchMode === mode ? 'pointer' : mode);
    if (compact) closeTools();
  };
  const toggleKeyboard = () => {
    if (keyboard) { setPanel(undefined); return; }
    // Focus within the button's user gesture so mobile browsers can open the IME immediately.
    flushSync(() => {
      if (compact) setToolsOpen(false);
      setPanel('keyboard');
    });
    textInput.current?.focus({ preventScroll: true });
  };
  const keepKeyboardFocus = (event: PointerEvent<HTMLButtonElement>) => {
    if (document.activeElement === textInput.current) event.preventDefault();
  };
  const sendCombo = (modifier: 'ControlLeft' | 'AltLeft', key: string) => {
    if (!viewer.sendInput({ kind: 'key', code: modifier, down: true })) return;
    if (viewer.sendInput({ kind: 'key', code: key, down: true })) viewer.sendInput({ kind: 'key', code: key, down: false });
    viewer.sendInput({ kind: 'key', code: modifier, down: false });
  };

  if (status.phase === 'unavailable') return fullscreen && !feedback ? null : <div className={bar} data-touch-controls={touchAttribute}>
    {feedback || <p role="status">{t('remote.directRequired')}</p>}
  </div>;
  if (status.phase === 'ready') return <div className={bar} data-touch-controls={touchAttribute}>
    <button type="button" className="secondary remote-control-toolbar-button" onClick={viewer.request}
      aria-label={t('remote.request')} title={t('remote.request')}><MousePointer2 size={18} aria-hidden="true" /><span>{t('remote.request')}</span></button>
    {feedback}
  </div>;
  if (status.phase === 'requesting') return <div className={bar} data-touch-controls={touchAttribute}>
    <p className={compact ? 'remote-control-compact-status' : undefined} role="status">{t('remote.pending')}</p>
    <button type="button" className="secondary remote-control-toolbar-button" onClick={viewer.stop}
      aria-label={t('remote.cancel')} title={t('remote.cancel')}><X size={18} aria-hidden="true" /><span>{t('remote.cancel')}</span></button>
  </div>;

  const keyboardForm = keyboard && <form className={`remote-control-keyboard remote-control-panel${compact ? ' remote-control-ime-dock' : ''}`} onSubmit={event => {
    event.preventDefault();
    if (!composing.current && text && viewer.sendInput({ kind: 'text', text })) { setText(''); setTextSent(true); }
  }}>
    <div className="remote-control-key-strip" aria-label={t('remote.quickKeys')} role="group">
      {quickKeys.map(([code, label]) => <button key={code} type="button" className="secondary remote-keycap" onPointerDown={keepKeyboardFocus} onClick={() => {
        if (viewer.sendInput({ kind: 'key', code, down: true })) viewer.sendInput({ kind: 'key', code, down: false });
      }}>{t(label)}</button>)}
      <button type="button" className="secondary remote-keycap" onPointerDown={keepKeyboardFocus} onClick={() => {
        if (viewer.sendInput({ kind: 'key', code: 'MetaLeft', down: true })) viewer.sendInput({ kind: 'key', code: 'MetaLeft', down: false });
      }}>Win</button>
      <button type="button" className="secondary remote-keycap" onPointerDown={keepKeyboardFocus} onClick={() => sendCombo('AltLeft', 'Tab')}>Alt+Tab</button>
      {(['A', 'C', 'V', 'Z'] as const).map(letter => <button key={letter} type="button" className="secondary remote-keycap" onPointerDown={keepKeyboardFocus} onClick={() => sendCombo('ControlLeft', 'Key' + letter)}>Ctrl+{letter}</button>)}
    </div>
    <div className="remote-control-ime-row">
      <label className="remote-control-text"><span className="sr-only">{t('remote.text')}</span>
        <textarea ref={textInput} value={text} rows={1} maxLength={REMOTE_TEXT_LIMIT} autoComplete="off" autoCorrect="off"
          autoCapitalize="off" enterKeyHint="send" spellCheck={false} placeholder={t('remote.text')}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onBlur={() => { composing.current = false; }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !composing.current) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          onChange={event => { setText(event.target.value.replaceAll('\0', '')); setTextSent(false); }} />
      </label>
      <button type="submit" className="remote-ime-send" disabled={!text} onPointerDown={keepKeyboardFocus}>
        <Send size={15} aria-hidden="true" /><span>{t('remote.sendText')}</span>
      </button>
      {compact && <button type="button" className="secondary remote-ime-close" aria-label={t('controls.closePanel')} onClick={() => setPanel(undefined)}>
        <X size={16} aria-hidden="true" />
      </button>}
    </div>
    {textSent && <p className="remote-control-sent-status" role="status">{t('remote.textSent')}</p>}
  </form>;

  const touchStyleSwitch = touchControls && onTouchStyle && <div className="segmented-switch remote-touch-style-switch"
    role="group" aria-label={t('remote.tools')} data-active-index={touchStyle === 'direct' ? 1 : 0}>
    <span className="segmented-switch-indicator" aria-hidden="true" />
    <button type="button" aria-pressed={touchStyle === 'touchpad'} onClick={() => onTouchStyle('touchpad')}>
      <Touchpad size={14} aria-hidden="true" /><span>{t('remote.touchpadMode')}</span>
    </button>
    <button type="button" aria-pressed={touchStyle === 'direct'} onClick={() => onTouchStyle('direct')}>
      <Hand size={14} aria-hidden="true" /><span>{t('remote.directTouchMode')}</span>
    </button>
  </div>;

  const mouseDeckButtons = touchControls && !fullscreen && touchStyle === 'touchpad' && onMouseButton && <div className="remote-mouse-buttons">
    <button type="button" className="secondary remote-mouse-btn"
      onPointerDown={event => { event.preventDefault(); onMouseButton(0, true); }}
      onPointerUp={event => { event.preventDefault(); onMouseButton(0, false); }}
      onPointerCancel={() => onMouseButton(0, false)}>
      {t('remote.leftClick')}
    </button>
    <button type="button" className="secondary remote-mouse-btn"
      onPointerDown={event => { event.preventDefault(); onMouseButton(2, true); }}
      onPointerUp={event => { event.preventDefault(); onMouseButton(2, false); }}
      onPointerCancel={() => onMouseButton(2, false)}>
      {t('remote.rightClick')}
    </button>
  </div>;

  const controls = <>
    {touchStyleSwitch}
    <div className="remote-control-actions">
      {!compact && <p role="status" className="remote-control-active-label">{t('remote.active')}</p>}
      {cursor && cursor !== 'video' && <button type="button" className="secondary remote-control-toolbar-button" aria-pressed={gameCursorOnly}
        aria-label={t('remote.gameCursorOnly')} title={t('remote.gameCursorOnly')} onClick={() => viewer.setGameCursorOnly(!gameCursorOnly)}>
        <Gamepad2 size={17} aria-hidden="true" /><span>{t('remote.gameCursorOnly')}</span></button>}
      {touchControls && <><button type="button" className="secondary remote-control-toolbar-button" aria-pressed={touchMode === 'right'}
        aria-label={t('remote.rightClick')} title={t('remote.rightClick')} onClick={() => selectTouchMode('right')}>
        <Pointer size={17} aria-hidden="true" /><span>{t('remote.rightClick')}</span></button>
      <button type="button" className="secondary remote-control-toolbar-button" aria-pressed={touchMode === 'scroll'}
        aria-label={t('remote.scroll')} title={t('remote.scroll')} onClick={() => selectTouchMode('scroll')}>
        <MoveVertical size={17} aria-hidden="true" /><span>{t('remote.scroll')}</span></button></>}
      <button type="button" className="secondary remote-control-toolbar-button" aria-expanded={keyboard}
        data-ime-suggested={imeSuggested || undefined}
        aria-label={t('remote.keyboard')} title={t('remote.keyboard')} onClick={toggleKeyboard}>
        <Keyboard size={17} aria-hidden="true" />
        <span>{t('remote.keyboard')}</span>
        {imeSuggested && <em className="remote-ime-badge">{t('remote.imeReady')}</em>}
      </button>
      {status.clipboard && <button type="button" className="secondary remote-control-toolbar-button" aria-expanded={panel === 'clipboard'}
        aria-label={t('remote.clipboard')} title={t('remote.clipboard')} onClick={() => setPanel(current => current === 'clipboard' ? undefined : 'clipboard')}>
        <Clipboard size={17} aria-hidden="true" /><span>{t('remote.clipboard')}</span></button>}
      {extraActions}
      <button ref={stopRef} type="button" className="danger remote-control-toolbar-button" onClick={viewer.stop}
        aria-label={t('remote.stop')} title={t('remote.stop')}><Square size={16} aria-hidden="true" /><span>{t('remote.stop')}</span></button>
    </div>
    {touchpad && <div className="remote-touchpad-deck">
      {touchpad}
      {mouseDeckButtons}
    </div>}
    {status.clipboard && panel === 'clipboard' && <RemoteClipboardPanel viewer={viewer} />}
    {!compact && keyboardForm}
  </>;

  return <div className={`${bar} remote-control-active`} data-touch-controls={touchAttribute} data-ime-open={(compact && keyboard) || undefined} onKeyDown={event => {
    if (compact && (toolsOpen || keyboard) && event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      closeTools();
    }
  }}>
    {compact ? <>
      <p className="remote-control-compact-status" role="status">{t('remote.active')}</p>
      <div className="remote-uu-edge-cluster">
        {imeSuggested && !keyboard && <button type="button" className="remote-control-toolbar-button remote-uu-ime-shortcut"
          aria-label={t('remote.keyboard')} title={t('remote.keyboard')} onClick={toggleKeyboard}>
          <Keyboard size={18} aria-hidden="true" />
        </button>}
        <button ref={toolsRef} type="button" className="secondary remote-control-toolbar-button remote-uu-handle" aria-expanded={toolsOpen}
          aria-controls={toolsOpen ? toolPanelId : undefined} aria-label={t('remote.tools')} title={t('remote.tools')}
          data-active-mode={touchMode !== 'pointer' || undefined}
          onClick={() => toolsOpen ? closeTools() : setToolsOpen(true)}>
          <ToolIcon size={18} aria-hidden="true" />
        </button>
      </div>
      {toolsOpen && <div id={toolPanelId} role="group" aria-label={t('remote.tools')} className="remote-control-tool-panel">{controls}</div>}
      {keyboardForm}
    </> : controls}
  </div>;
}

function RemoteClipboardPanel({ viewer }: { viewer: RemoteControlViewer }) {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<MessageKey>();
  const input = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const transfer = async (sending: boolean) => {
    setBusy(true);
    setStatus(undefined);
    try {
      let value = sending ? text : undefined;
      if (value === '') {
        try {
          value = await navigator.clipboard.readText();
        } catch {
          setStatus('remote.clipboardPasteHere');
          input.current?.focus({ preventScroll: true });
          return;
        }
        if (!value) { setStatus('remote.clipboardEmpty'); return; }
      }
      if (!mounted.current) return;
      if (value !== undefined && !isRemoteClipboardText(value)) { setStatus('remote.clipboardInvalid'); return; }
      const result = await viewer.exchangeClipboard(value);
      if (!result?.ok) setStatus('remote.clipboardFailed');
      else if (sending) setStatus('remote.clipboardSent');
      else {
        setText(result.text ?? '');
        if (!result.text) setStatus('remote.clipboardEmpty');
      }
    } finally { setBusy(false); }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setStatus('remote.clipboardCopied');
    } catch {
      input.current?.focus({ preventScroll: true });
      input.current?.select();
      setStatus('remote.clipboardCopyHere');
    }
  };

  return <div className="remote-control-panel" role="group" aria-label={t('remote.clipboard')}>
    <label className="remote-control-text"><span>{t('remote.clipboardText')}</span>
      <textarea ref={input} rows={2} value={text} maxLength={REMOTE_CLIPBOARD_TEXT_LIMIT + 1} readOnly={busy}
        onChange={event => { setText(event.target.value); setStatus(undefined); }} />
    </label>
    <div className="remote-control-actions">
      <button type="button" className="secondary" disabled={busy} onClick={() => { void transfer(true); }}>{t('remote.clipboardSend')}</button>
      <button type="button" className="secondary" disabled={busy} onClick={() => { void transfer(false); }}>{t('remote.clipboardRead')}</button>
      <button type="button" className="secondary" disabled={busy || !text} onClick={() => { void copy(); }}>{t('remote.clipboardCopy')}</button>
    </div>
    {status && <p role="status">{t(status)}</p>}
  </div>;
}

interface PointerPress {
  id: number;
  target: HTMLDivElement;
  button: 0 | 1 | 2;
  origin: RemotePosition;
  x: number;
  y: number;
  pressed: boolean;
}

type TouchPress = PointerPress & { kind: 'touch'; moved: boolean; hold?: ReturnType<typeof setTimeout> };
type RemotePointer = TouchPress | (PointerPress & { kind: 'pointer' | 'scroll' });

const TOUCH_SLOP = 6;
const TOUCH_HOLD_MS = 420;
const POINTER_SEND_INTERVAL_MS = 15;
type VisibleCursorShape = Exclude<RemoteCursorShape, 'hidden'>;
const resizeCursorPath = 'M2 12 8 6v4h8V6l6 6-6 6v-4H8v4Z';
const cursorPaths: Record<VisibleCursorShape, string> = {
  arrow: 'M4 4v15l4.4-4.4L12 21l3-1.5-3.6-6.4H18Z',
  text: 'M6 3h12v3h-4v12h4v3H6v-3h4V6H6Z',
  wait: 'M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20Z',
  crosshair: 'M10 3h4v7h7v4h-7v7h-4v-7H3v-4h7Z',
  hand: 'M9 3a2 2 0 0 1 4 0v6a1.7 1.7 0 0 1 3-.5 1.7 1.7 0 0 1 3 1 1.7 1.7 0 0 1 3 1v4c0 4-2 7-6 7h-3c-2 0-3-1-4-3l-4-5a2 2 0 0 1 3-2.5l1 1Z',
  'ew-resize': resizeCursorPath, 'ns-resize': resizeCursorPath, 'nwse-resize': resizeCursorPath, 'nesw-resize': resizeCursorPath,
  move: 'M12 2l4 4h-2v4h4V8l4 4-4 4v-2h-4v4h2l-4 4-4-4h2v-4H6v2l-4-4 4-4v2h4V6H8Z',
  'not-allowed': 'M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20Z',
  progress: 'M3 3v15l4-4 2.5 5 3-1.5L9.8 12H17ZM17 12a5 5 0 1 1 0 10 5 5 0 0 1 0-10Z'
};
const cursorRotations: Partial<Record<VisibleCursorShape, number>> = { 'ns-resize': 90, 'nwse-resize': 45, 'nesw-resize': -45 };
const cursorHotspots: Partial<Record<VisibleCursorShape, [number, number]>> = { arrow: [4, 4], hand: [10, 2], progress: [3, 3] };

function RemoteCursorGlyph({ shape }: { shape: VisibleCursorShape }) {
  const [left, top] = cursorHotspots[shape] ?? [12, 12];
  const angle = cursorRotations[shape];
  return <svg data-shape={shape} width="24" height="24" viewBox="0 0 24 24" fill="#fff" stroke="#211d20"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ marginLeft: -left, marginTop: -top }}>
    <path d={cursorPaths[shape]} transform={angle === undefined ? undefined : `rotate(${angle} 12 12)`} />
    {shape === 'wait' && <path d="M12 6v6l4 2" fill="none" />}
    {shape === 'progress' && <path d="M17 14.5v2.5l2 1" fill="none" />}
    {shape === 'not-allowed' && <path d="m5.5 5.5 13 13" fill="none" />}
  </svg>;
}
const readNoCursor = () => undefined;
const subscribeToNoCursor = () => () => undefined;

/** The screen owner remains mounted when the input overlay is dismissed. */
export function useRemoteCursorResetAck(viewer?: RemoteControlViewer): void {
  const cursorReset = useSyncExternalStore(viewer?.subscribe ?? subscribeToNoCursor, viewer?.getCursorResetSnapshot ?? readNoCursor);
  useLayoutEffect(() => {
    if (cursorReset !== undefined) viewer?.acknowledgeCursorReset(cursorReset);
  }, [cursorReset, viewer]);
}

function clampFraction(value: number): number { return Math.max(0, Math.min(1, value)); }
function wheelAmount(delta: number): number { return Math.round(Math.max(-1_200, Math.min(1_200, delta))); }

export function useRemoteControlInput({ videoRef, viewer, touchMode, touchStyle = 'touchpad', touchControls, fullscreen, onReleaseFocus }: {
  videoRef: RefObject<HTMLVideoElement | null>;
  viewer?: RemoteControlViewer;
  touchMode: RemoteTouchMode;
  touchStyle?: RemoteTouchStyle;
  touchControls: boolean;
  fullscreen: boolean;
  onReleaseFocus: () => void;
}) {
  const { t } = useI18n();
  const localCursor = useSyncExternalStore(viewer?.subscribe ?? subscribeToNoCursor, viewer?.getCursorSnapshot ?? readNoCursor);
  const surface = useRef<HTMLDivElement>(null);
  const cursorMarker = useRef<HTMLSpanElement>(null);
  const cursor = useRef({ x: 0.5, y: 0.5 });
  const pointer = useRef<RemotePointer>(undefined);
  const keys = useRef(new Set<string>());
  const moveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const rippleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pendingMove = useRef<{ point: RemotePosition; updateCursor: boolean }>(undefined);
  const lastMoveAt = useRef(-Infinity);

  const playableVideo = useCallback(() => {
    const video = videoRef.current;
    return video && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !video.paused ? video : undefined;
  }, [videoRef]);

  const position = useCallback((x: number, y: number, clamp = false) => {
    const video = playableVideo();
    return video && remoteScreenPosition(video.getBoundingClientRect(), video.videoWidth, video.videoHeight, x, y, clamp);
  }, [playableVideo]);

  const videoBounds = useCallback(() => {
    const video = playableVideo();
    return video && remoteScreenBounds(video.getBoundingClientRect(), video.videoWidth, video.videoHeight);
  }, [playableVideo]);

  const paintCursor = useCallback((bounds?: RemoteScreenBounds) => {
    const marker = cursorMarker.current;
    const element = surface.current;
    if (!marker || !element) return;
    marker.hidden = !bounds || element.dataset.pointer === 'direct';
    if (marker.hidden || !bounds) return;
    const surfaceBounds = element.getBoundingClientRect();
    const x = bounds.left - surfaceBounds.left + cursor.current.x * bounds.width;
    const y = bounds.top - surfaceBounds.top + cursor.current.y * bounds.height;
    marker.style.transform = `translate(${x}px, ${y}px)`;
  }, []);

  const flashClickRipple = useCallback(() => {
    const marker = cursorMarker.current;
    if (!marker || marker.hidden) return;
    clearTimeout(rippleTimer.current);
    marker.dataset.clicking = 'true';
    rippleTimer.current = setTimeout(() => {
      if (cursorMarker.current) delete cursorMarker.current.dataset.clicking;
    }, 220);
  }, []);

  const selectCursorInput = useCallback((input: 'touch' | 'direct') => {
    const element = surface.current;
    if (!element || element.dataset.pointer === input) return;
    element.dataset.pointer = input;
    paintCursor(videoBounds());
  }, [paintCursor, videoBounds]);

  const cursorPosition = () => remotePositionFromFraction(cursor.current.x, cursor.current.y);
  const placeCursor = useCallback((point: RemotePosition) => {
    cursor.current = { x: point.x / REMOTE_MAX_COORDINATE, y: point.y / REMOTE_MAX_COORDINATE };
    if (surface.current?.dataset.pointer !== 'direct') paintCursor(videoBounds());
  }, [paintCursor, videoBounds]);

  const sendInput = useCallback((input: RemoteInput, updateCursor = false) => {
    if (!viewer?.sendInput(input)) return false;
    if (updateCursor && 'x' in input) placeCursor(input);
    return true;
  }, [placeCursor, viewer]);

  const cancelMove = useCallback(() => {
    clearTimeout(moveTimer.current);
    moveTimer.current = undefined;
    pendingMove.current = undefined;
  }, []);

  const release = useCallback(() => {
    cancelMove();
    const previous = pointer.current;
    pointer.current = undefined;
    if (previous?.kind === 'touch') clearTimeout(previous.hold);
    if (previous?.target.hasPointerCapture?.(previous.id)) previous.target.releasePointerCapture(previous.id);
    if (keys.current.size || previous?.pressed) sendInput({ kind: 'release' });
    keys.current.clear();
  }, [cancelMove, sendInput]);

  useLayoutEffect(() => release, [fullscreen, release, touchControls, touchMode, touchStyle]);

  useEffect(() => {
    if (!viewer) { cursor.current = { x: 0.5, y: 0.5 }; return; }
    const element = surface.current;
    const video = videoRef.current;
    const wheel = (event: WheelEvent) => {
      if (!pointer.current) selectCursorInput('direct');
      const point = position(event.clientX, event.clientY);
      if (!point) return;
      event.preventDefault();
      const multiplier = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 120 : 1;
      const dx = wheelAmount(event.deltaX * multiplier), dy = wheelAmount(event.deltaY * multiplier);
      if (dx || dy) { cancelMove(); sendInput({ kind: 'wheel', ...point, dx, dy }, true); }
    };
    const refreshCursor = () => paintCursor(videoBounds());
    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(refreshCursor) : undefined;
    if (element) resizeObserver?.observe(element);
    if (video) resizeObserver?.observe(video);
    const cursorEvents = ['loadeddata', 'playing', 'resize'];
    for (const event of cursorEvents) video?.addEventListener(event, refreshCursor);
    window.addEventListener('resize', refreshCursor);
    refreshCursor();
    element?.addEventListener('wheel', wheel, { passive: false });
    element?.focus({ preventScroll: true });
    window.addEventListener('blur', release);
    const playbackEvents = ['pause', 'emptied', 'ended'];
    for (const event of playbackEvents) video?.addEventListener(event, viewer.playbackInterrupted);
    let frameCallback: number | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    if (video && typeof video.requestVideoFrameCallback === 'function') {
      let latestFrameAt = performance.now();
      const watchFrame = (): void => {
        const source = video.srcObject;
        frameCallback = video.requestVideoFrameCallback((_now, metadata) => {
          latestFrameAt = performance.now();
          watchFrame();
          viewer.observeVideoFrame(source, metadata.rtpTimestamp);
        });
      };
      watchFrame();
      timer = setInterval(() => { if (performance.now() - latestFrameAt >= 5_000) viewer.playbackInterrupted(); }, 1_000);
    }
    return () => {
      clearTimeout(rippleTimer.current);
      element?.removeEventListener('wheel', wheel);
      window.removeEventListener('blur', release);
      window.removeEventListener('resize', refreshCursor);
      for (const event of cursorEvents) video?.removeEventListener(event, refreshCursor);
      resizeObserver?.disconnect();
      for (const event of playbackEvents) video?.removeEventListener(event, viewer.playbackInterrupted);
      if (frameCallback !== undefined) video?.cancelVideoFrameCallback(frameCallback);
      clearInterval(timer);
    };
  }, [cancelMove, paintCursor, position, release, selectCursorInput, sendInput, videoBounds, videoRef, viewer]);

  const sendButton = (press: RemotePointer, point: RemotePosition, down: boolean) => {
    const ok = sendInput({ kind: 'button', ...point, button: press.button, down }, press.kind === 'pointer');
    if (ok && down && press.kind === 'touch') flashClickRipple();
    return ok;
  };
  const mouseButton = useCallback((button: 0 | 2, down: boolean) => {
    if (!videoBounds()) return;
    selectCursorInput('touch');
    const point = cursorPosition();
    if (sendInput({ kind: 'button', ...point, button, down }) && down) flashClickRipple();
  }, [flashClickRipple, selectCursorInput, sendInput, videoBounds]);

  const moveTo = (point: RemotePosition, updateCursor = false) => {
    const now = performance.now();
    const remaining = POINTER_SEND_INTERVAL_MS - (now - lastMoveAt.current);
    if (remaining <= 0) {
      cancelMove();
      lastMoveAt.current = now;
      sendInput({ kind: 'move', ...point }, updateCursor);
      return;
    }
    pendingMove.current = { point, updateCursor };
    if (moveTimer.current !== undefined) return;
    moveTimer.current = setTimeout(() => {
      moveTimer.current = undefined;
      const latest = pendingMove.current;
      pendingMove.current = undefined;
      if (latest) {
        lastMoveAt.current = performance.now();
        sendInput({ kind: 'move', ...latest.point }, latest.updateCursor);
      }
    }, Math.ceil(remaining));
  };

  const moveTouch = (press: TouchPress, x: number, y: number) => {
    const dx = x - press.x, dy = y - press.y;
    if ((!dx && !dy) || (!press.moved && Math.hypot(dx, dy) < TOUCH_SLOP)) return;
    press.moved = true;
    clearTimeout(press.hold);
    press.hold = undefined;
    press.x = x; press.y = y;
    const bounds = videoBounds();
    if (!bounds) return;
    const next = {
      x: clampFraction(cursor.current.x + dx / bounds.width),
      y: clampFraction(cursor.current.y + dy / bounds.height)
    };
    if (next.x === cursor.current.x && next.y === cursor.current.y) return;
    cursor.current = next;
    paintCursor(bounds);
    moveTo(cursorPosition());
  };

  const pointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const touch = event.pointerType === 'touch';
    const screen = event.currentTarget === surface.current;
    const directTouch = touch && touchStyle === 'direct';
    if (touch ? (directTouch ? !screen : screen !== fullscreen) : !screen) return;
    if (!event.isPrimary && event.pointerType !== 'mouse') { release(); return; }
    if (pointer.current) return;
    if (!touch) selectCursorInput('direct');
    const origin = touch && !directTouch ? (videoBounds() && cursorPosition()) : position(event.clientX, event.clientY);
    if (!origin || event.button < 0 || event.button > 2) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    if (touch) selectCursorInput('touch');
    cancelMove();
    const mode = touch ? touchMode : 'pointer';
    const base: PointerPress = {
      id: event.pointerId, target: event.currentTarget, button: mode === 'right' ? 2 : event.button as 0 | 1 | 2,
      origin, x: event.clientX, y: event.clientY, pressed: false
    };
    const press: RemotePointer = mode === 'scroll' ? { ...base, kind: 'scroll' }
      : touch && !directTouch ? { ...base, kind: 'touch', moved: false } : { ...base, kind: 'pointer' };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* The pointer may already have ended. */ }
    pointer.current = press;
    if (directTouch) {
      placeCursor(origin);
      if (mode !== 'scroll') flashClickRipple();
    }
    if (event.pointerType === 'mouse') press.pressed = sendButton(press, origin, true);
    if (press.kind === 'touch' && press.button === 0) {
      press.hold = setTimeout(() => {
        press.hold = undefined;
        if (pointer.current !== press || !videoBounds()) return;
        press.pressed = sendButton(press, origin, true);
      }, TOUCH_HOLD_MS);
    }
  };

  const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const press = pointer.current;
    if (press && (press.id !== event.pointerId || press.target !== event.currentTarget)) return;
    if (event.currentTarget === surface.current && (event.pointerType === 'mouse' || event.pointerType === 'pen')) selectCursorInput('direct');
    if (!press && (event.pointerType !== 'mouse' || event.currentTarget !== surface.current || event.currentTarget !== document.activeElement)) return;
    if (press?.kind === 'touch') {
      moveTouch(press, event.clientX, event.clientY);
      return;
    }
    if (press?.kind === 'scroll') {
      if (!videoBounds()) return;
      const dx = wheelAmount((press.x - event.clientX) * 2.5), dy = wheelAmount((press.y - event.clientY) * 2.5);
      if (dx || dy) {
        press.x = event.clientX; press.y = event.clientY;
        sendInput({ kind: 'wheel', ...press.origin, dx, dy });
      }
      return;
    }
    const point = position(event.clientX, event.clientY, Boolean(press));
    if (!point) return;
    if (press && !press.pressed) {
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < TOUCH_SLOP) return;
      press.pressed = sendButton(press, press.origin, true);
    }
    moveTo(point, true);
  };

  const pointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const press = pointer.current;
    if (!press || press.id !== event.pointerId || press.target !== event.currentTarget) return;
    pointer.current = undefined;
    if (press.kind === 'touch') {
      clearTimeout(press.hold);
      moveTouch(press, event.clientX, event.clientY);
      const latest = pendingMove.current;
      cancelMove();
      if (latest) {
        lastMoveAt.current = performance.now();
        sendInput({ kind: 'move', ...latest.point }, latest.updateCursor);
      }
      const point = cursorPosition();
      if (press.pressed) sendButton(press, point, false);
      else if (!press.moved && videoBounds()) {
        if (sendButton(press, point, true)) sendButton(press, point, false);
      }
      return;
    }
    cancelMove();
    if (press.kind === 'scroll') return;
    const point = position(event.clientX, event.clientY, press.pressed);
    if (press.pressed) sendButton(press, point ?? press.origin, false);
    else if (point && sendButton(press, point, true)) sendButton(press, point, false);
  };

  const sendKey = (code: string, down: boolean) => {
    if (!down && !keys.current.has(code)) return;
    const input: RemoteInput = { kind: 'key', code, down };
    if (sendInput(input)) {
      if (down) keys.current.add(code); else keys.current.delete(code);
    }
  };

  if (!viewer) return {};
  const inputHandlers: HTMLAttributes<HTMLDivElement> = {
    role: 'application', tabIndex: 0,
    onPointerDown: pointerDown, onPointerMove: pointerMove, onPointerUp: pointerUp,
    onPointerCancel: release, onLostPointerCapture: event => { if (pointer.current?.id === event.pointerId) release(); },
    onBlur: release, onContextMenu: event => event.preventDefault(),
    onKeyDown: event => {
      if (event.shiftKey && event.code === 'Escape') { event.preventDefault(); release(); onReleaseFocus(); return; }
      if (event.nativeEvent.isComposing || !isRemoteKeyCode(event.code)) return;
      event.preventDefault(); event.stopPropagation(); sendKey(event.code, true);
    }, onKeyUp: event => {
      if (!keys.current.has(event.code)) return;
      event.preventDefault(); event.stopPropagation(); sendKey(event.code, false);
    }
  };
  const cursorShape = localCursor === 'video' || localCursor === 'hidden' ? undefined : localCursor ?? 'arrow';
  const cursorStyle = localCursor === 'video' || localCursor === 'hidden' ? 'none'
    : localCursor === 'arrow' ? 'default' : localCursor === 'hand' ? 'pointer' : localCursor;
  return {
    mouseButton,
    screen: <div {...inputHandlers} ref={surface} className="remote-control-surface" data-touch-mode={touchMode}
      data-touchpad={(fullscreen || touchStyle === 'direct') || undefined}
      onPointerEnter={event => {
        if (!pointer.current && (event.pointerType === 'mouse' || event.pointerType === 'pen')) selectCursorInput('direct');
      }}
      style={cursorStyle ? { '--remote-control-direct-cursor': cursorStyle } as CSSProperties : undefined}
      aria-label={t(touchControls && fullscreen ? 'remote.fullscreenSurface' : 'remote.surface')}>
      <span ref={cursorMarker} className="remote-control-cursor" aria-hidden="true" hidden>
        {cursorShape && <RemoteCursorGlyph shape={cursorShape} />}
      </span>
    </div>,
    touchpad: !touchControls || fullscreen || touchStyle === 'direct' ? undefined : <div {...inputHandlers} className="remote-control-touchpad" aria-label={t('remote.touchpad')}>
      <span className="remote-touchpad-title"><Touchpad size={18} aria-hidden="true" />{t('remote.touchpad')}</span>
      <span className="remote-touchpad-hint">{t('remote.touchpadHint')}</span>
    </div>
  };
}
