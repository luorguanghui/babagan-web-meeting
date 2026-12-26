import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore,
  type ClipboardEvent, type ComponentProps, type CSSProperties, type DragEvent, type HTMLAttributes,
  type PointerEvent, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { ChevronDown, ChevronUp, Clipboard, Command, Download, EllipsisVertical, Expand, FolderUp, Gamepad2, Image as ImageIcon, Keyboard, Mouse, MousePointer2,
  Scan, Shrink, SlidersHorizontal, Square, Touchpad, Upload, X } from 'lucide-react';

import { getClientHost } from '../client/client-host.js';
import { useI18n, type MessageKey } from '../i18n/i18n.js';
import type { NativeScreenPeer } from '../meeting/native-screen-peer.js';
import type { RemoteControlHostStatus } from '../meeting/remote-control-host.js';
import { isRemoteClipboardText, isRemoteInstantClipboardText, isRemoteKeyCode, remotePositionFromFraction, remoteScreenBounds, remoteScreenPosition,
  REMOTE_CLIPBOARD_INSTANT_TEXT_LIMIT, REMOTE_CLIPBOARD_TEXT_LIMIT, REMOTE_MAX_COORDINATE, REMOTE_TEXT_LIMIT,
  type RemoteCursorShape, type RemoteEndReason, type RemoteFileTransferMode, type RemoteInput,
  type RemotePosition, type RemoteScreenBounds } from '../meeting/remote-control-protocol.js';
import type { RemoteControlViewer, RemoteControlViewerStatus, RemoteFileTransferProgress } from '../meeting/remote-control-viewer.js';
import type { MobileControlMode } from './mobile-ime-controller.js';
import { useExitPresence } from './use-exit-presence.js';
import { useViewportPanel } from './use-viewport-panel.js';
import { useAppBack } from './use-app-back.js';
import { constrainView, fittedView, remoteViewBounds, TOUCH_SLOP, TwoFingerGesture, type RemoteView } from './remote-viewport.js';
import './remote-control.css';

export type RemoteTouchMode = 'pointer' | 'direct';
export type RemoteKeyboardControl = { open(focus: boolean): void; close(): void };

const IME_SENTINEL = '\u200B';
const downloadedTransfers = new WeakSet<RemoteFileTransferProgress>();
const reasonLabels: Record<RemoteEndReason, MessageKey> = {
  declined: 'remote.declined', busy: 'remote.busy', unavailable: 'remote.disconnected', timeout: 'remote.timeout', ended: 'remote.ended'
};
const quickKeys = [
  ['Escape', 'remote.escape'], ['Tab', 'remote.tab'], ['Backspace', 'remote.backspace'], ['Enter', 'remote.enter'],
  ['Delete', 'remote.delete'], ['ArrowLeft', 'remote.left'], ['ArrowUp', 'remote.up'],
  ['ArrowDown', 'remote.down'], ['ArrowRight', 'remote.right']
] as const;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function legacyCopyText(text: string): boolean {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = Object.assign(document.createElement('textarea'), { value: text });
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  document.body.append(field);
  field.select();
  try {
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}

async function readNativeOrWebClipboardText(): Promise<string | undefined> {
  const host = getClientHost();
  if (host?.platform === 'android') {
    try {
      const res = await host.request<{ ok?: boolean; text?: string }>('clipboard.read', undefined, { timeoutMs: 1_500 });
      if (res?.ok && typeof res.text === 'string') return res.text;
    } catch { /* Fall back to Web Clipboard API. */ }
  }
  if (navigator.clipboard?.readText) {
    return await navigator.clipboard.readText();
  }
  return undefined;
}

async function writeNativeOrWebClipboardText(text: string): Promise<boolean> {
  const host = getClientHost();
  if (host?.platform === 'android') {
    try {
      const res = await host.request<{ ok?: boolean }>('clipboard.write', { text }, { timeoutMs: 1_500 });
      if (res?.ok) return true;
    } catch { /* Fall back to Web Clipboard API. */ }
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* Try legacy fallback below. */ }
  return legacyCopyText(text);
}

async function fileToPngBytes(file: Blob): Promise<Uint8Array | undefined> {
  if (file.type === 'image/png') {
    return new Uint8Array(await file.arrayBuffer());
  }
  if (typeof createImageBitmap !== 'function') return undefined;
  try {
    const bitmap = await createImageBitmap(file);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return undefined;
      ctx.drawImage(bitmap, 0, 0);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!blob) return undefined;
      return new Uint8Array(await blob.arrayBuffer());
    } finally {
      bitmap.close();
    }
  } catch {
    return undefined;
  }
}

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

export function RemoteControlBar({ viewer, status, touchMode, onTouchMode, stopRef, toolsRef, touchpad, wheel, resetView, extraActions,
  fullscreen = false, touchControls = false, keyboardControl, onImePanel, onImeFocus,
  onManualKeyboard, onToggleFullscreen, fullscreenButtonRef }: {
  viewer: RemoteControlViewer;
  status: RemoteControlViewerStatus;
  touchMode: RemoteTouchMode;
  onTouchMode?: (mode: RemoteTouchMode) => void;
  stopRef: RefObject<HTMLButtonElement | null>;
  toolsRef?: RefObject<HTMLButtonElement | null>;
  touchpad?: ReactNode;
  wheel?: ReactNode;
  resetView?: () => void;
  extraActions?: ReactNode;
  fullscreen?: boolean;
  touchControls?: boolean;
  keyboardControl?: RefObject<RemoteKeyboardControl | null>;
  onImePanel?: (element: HTMLFormElement | null) => void;
  onImeFocus?: (focused: boolean) => void;
  onManualKeyboard?: () => void;
  onToggleFullscreen?: () => void;
  fullscreenButtonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useI18n();
  const toolPanelId = useId();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);
  const [keyboard, setKeyboard] = useState(false);
  const [details, setDetails] = useState<'clipboard' | 'files' | null>(null);
  const detailsPresence = useExitPresence(details, 140);
  const [text, setText] = useState('');
  const [liveImeValue, setLiveImeValue] = useState(IME_SENTINEL);
  const [textSent, setTextSent] = useState(false);
  const cursor = useSyncExternalStore(viewer.subscribe, viewer.getCursorSnapshot);
  const gameCursorOnly = useSyncExternalStore(viewer.subscribe, viewer.getGameCursorOnly);
  const clipboardState = useSyncExternalStore(viewer.subscribe, viewer.getClipboardState);
  const fileTransfers = useSyncExternalStore(viewer.subscribe, viewer.getFileTransfers);
  const composing = useRef(false);
  const lastBackspaceKeyAt = useRef(-Infinity);
  const lastSyncedLocalText = useRef('');
  const textInput = useRef<HTMLTextAreaElement>(null);
  const keyboardButton = useRef<HTMLButtonElement>(null);
  const localToolsButton = useRef<HTMLButtonElement>(null);
  const toolsButton = toolsRef ?? localToolsButton;
  const toolsPanel = useRef<HTMLDivElement>(null);
  useViewportPanel(toolsPanel, toolsButton, toolsOpen && !fullscreen, 'remote');
  const detailsTrigger = useRef<HTMLButtonElement | null>(null);
  const bar = !fullscreen ? 'remote-control-bar'
    : status.phase === 'active' ? 'remote-control-floating' : 'screen-viewer-request';
  const systemKeyboardOnly = fullscreen && touchControls;
  const touchAttribute = touchControls || undefined;
  const feedback = status.reason && <RemoteControlFeedback key={status.reason} reason={status.reason} fullscreen={fullscreen} />;
  const activeTransferCount = fileTransfers.filter(item => item.status === 'offering' || item.status === 'transferring').length;
  const remoteFileCount = clipboardState.remoteFiles.length;
  const fileBadgeCount = activeTransferCount > 0 ? activeTransferCount : remoteFileCount;

  useLayoutEffect(() => {
    setToolsOpen(false);
    setKeysOpen(false);
    if (fullscreen && !touchControls) {
      setKeyboard(false);
      setDetails(null);
    }
  }, [fullscreen, touchControls]);
  useLayoutEffect(() => { if (!toolsOpen) setConfirmStop(false); }, [toolsOpen]);

  useEffect(() => {
    if (!toolsOpen) return;
    const dismissOutside = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !barRef.current?.contains(event.target)) {
        setToolsOpen(false);
        setKeysOpen(false);
        if (event.target instanceof Element && event.target.closest('.remote-control-surface, .remote-control-touchpad')) {
          event.preventDefault();
          event.stopPropagation();
        }
      }
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    return () => document.removeEventListener('pointerdown', dismissOutside, true);
  }, [toolsOpen]);
  useLayoutEffect(() => {
    if (!keyboard) return;
    return () => onImeFocus?.(false);
  }, [keyboard, onImeFocus]);

  useEffect(() => {
    if (status.phase !== 'active') return;
    for (const item of fileTransfers) {
      if (item.direction !== 'download' || item.status !== 'completed' || !item.downloads?.length
        || downloadedTransfers.has(item)) continue;
      downloadedTransfers.add(item);
      for (const file of item.downloads) {
        if (!file.url) continue;
        const link = document.createElement('a');
        link.href = file.url;
        link.download = file.name;
        link.hidden = true;
        document.body.append(link);
        link.click();
        link.remove();
      }
    }
  }, [fileTransfers, status.phase]);

  // Bidirectional automatic clipboard inheritance (16 §4.2 Track A):
  // - PC -> local device on remote clipboard update
  // - Local device -> PC on window focus return
  useEffect(() => {
    if (status.phase !== 'active' || !status.clipboardV2 || !clipboardState.autoSync) return;
    const unsubscribe = viewer.onClipboardRemoteChange(state => {
      if (!state.remoteText || state.remoteText === lastSyncedLocalText.current) return;
      lastSyncedLocalText.current = state.remoteText;
      if (document.hasFocus()) {
        void writeNativeOrWebClipboardText(state.remoteText);
      }
    });
    const syncLocalToRemote = () => {
      if (document.visibilityState === 'hidden') return;
      void readNativeOrWebClipboardText().then(localText => {
        if (!localText || localText === lastSyncedLocalText.current || !isRemoteInstantClipboardText(localText)) return;
        lastSyncedLocalText.current = localText;
        viewer.pushClipboardText(localText);
      }).catch(() => undefined);
    };
    window.addEventListener('focus', syncLocalToRemote);
    return () => {
      unsubscribe();
      window.removeEventListener('focus', syncLocalToRemote);
    };
  }, [clipboardState.autoSync, status.clipboardV2, status.phase, viewer]);

  const placeSentinelCaret = useCallback(() => {
    const input = textInput.current;
    if (!input || !touchControls) return;
    try { input.setSelectionRange(input.value.length, input.value.length); } catch { /* Ignore */ }
  }, [touchControls]);

  const sendTextChunked = useCallback((raw: string): boolean => {
    const clean = raw.replaceAll(IME_SENTINEL, '').replaceAll('\0', '');
    if (!clean) return false;
    let ok = true;
    for (let i = 0; i < clean.length; i += REMOTE_TEXT_LIMIT) {
      const chunk = clean.slice(i, i + REMOTE_TEXT_LIMIT);
      if (!viewer.sendInput({ kind: 'text', text: chunk })) { ok = false; break; }
    }
    return ok;
  }, [viewer]);

  const sendTapKey = useCallback((code: string) => {
    if (viewer.sendInput({ kind: 'key', code, down: true })) {
      viewer.sendInput({ kind: 'key', code, down: false });
    }
  }, [viewer]);

  const openKeyboard = useCallback((focus: boolean) => {
    if (status.phase !== 'active' || (systemKeyboardOnly && !focus)) return;
    if (touchControls && document.activeElement === textInput.current) return;
    flushSync(() => {
      if (touchControls) setLiveImeValue(IME_SENTINEL);
      setKeyboard(true);
      if (touchControls) {
        setToolsOpen(false);
        setKeysOpen(false);
      }
    });
    if (focus) {
      textInput.current?.focus({ preventScroll: true });
      if (touchControls) placeSentinelCaret();
    }
  }, [placeSentinelCaret, status.phase, systemKeyboardOnly, touchControls]);

  const closeKeyboard = useCallback(() => {
    viewer.cancelTextFocus();
    textInput.current?.blur();
    setKeyboard(false);
  }, [viewer]);

  useLayoutEffect(() => {
    if (!keyboardControl) return;
    keyboardControl.current = { open: openKeyboard, close: closeKeyboard };
    return () => { keyboardControl.current = null; };
  }, [closeKeyboard, keyboardControl, openKeyboard]);

  const dismissKeyboard = () => {
    viewer.cancelTextFocus();
    textInput.current?.blur();
    setKeyboard(false);
    (keyboardButton.current ?? toolsButton.current)?.focus({ preventScroll: true });
  };
  const closeTools = () => {
    viewer.cancelTextFocus();
    setToolsOpen(false);
    setKeysOpen(false);
    setKeyboard(false);
    toolsButton.current?.focus({ preventScroll: true });
  };
  useAppBack('dialog', !!details, () => setDetails(null));
  useAppBack('tools', toolsOpen || keyboard, () => {
    if (confirmStop) setConfirmStop(false);
    else if (keysOpen) setKeysOpen(false);
    else if (keyboard) dismissKeyboard();
    else closeTools();
  });
  const openDetails = (next: 'clipboard' | 'files', trigger: HTMLButtonElement) => {
    closeKeyboard();
    detailsTrigger.current = touchControls ? toolsButton.current : trigger;
    setToolsOpen(false);
    setKeysOpen(false);
    setDetails(next);
  };
  const selectTouchMode = (mode: RemoteTouchMode) => {
    viewer.cancelTextFocus();
    onTouchMode?.(mode);
    closeTools();
  };
  const toggleKeyboard = () => {
    viewer.cancelTextFocus();
    if (keyboard && (!touchControls || (systemKeyboardOnly && barRef.current?.closest('[data-remote-ime-open]')))) {
      dismissKeyboard();
      return;
    }
    if (touchControls && textInput.current === document.activeElement) textInput.current?.blur();
    onManualKeyboard?.();
    // Focus within the button's user gesture so mobile browsers open the IME immediately.
    openKeyboard(true);
  };
  const keepKeyboardFocus = (event: PointerEvent<HTMLButtonElement>) => {
    if (document.activeElement === textInput.current) event.preventDefault();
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
    <p className={touchControls && !fullscreen ? 'remote-control-compact-status' : undefined} role="status">{t('remote.pending')}</p>
    <button type="button" className="secondary remote-control-toolbar-button" onClick={viewer.stop}
      aria-label={t('remote.cancel')} title={t('remote.cancel')}><X size={18} aria-hidden="true" /><span>{t('remote.cancel')}</span></button>
  </div>;

  // Keep the clipboard and transfer subscriptions mounted during desktop fullscreen.
  if (fullscreen && !touchControls) return null;

  const isImeComposingKey = (event: React.KeyboardEvent<HTMLTextAreaElement>) =>
    event.nativeEvent.isComposing || composing.current || event.keyCode === 229;

  const quickKeyStrip = <div className="remote-control-actions" aria-label={t('remote.quickKeys')} role="group">
    {quickKeys.map(([code, label]) => <button key={code} type="button" className="secondary" onPointerDown={keepKeyboardFocus} onClick={() => {
      sendTapKey(code);
    }}>{t(label)}</button>)}
    {(['A', 'C', 'V', 'Z'] as const).map(letter => <button key={letter} type="button" className="secondary" onPointerDown={keepKeyboardFocus} onClick={() => {
      if (!viewer.sendInput({ kind: 'key', code: 'ControlLeft', down: true })) return;
      sendTapKey('Key' + letter);
      viewer.sendInput({ kind: 'key', code: 'ControlLeft', down: false });
    }}>Ctrl+{letter}</button>)}
  </div>;

  // Mobile uses direct live-streaming IME (no intermediate box + Send button needed).
  // Desktop keeps submit-on-Enter/button panel for manual fallback text entry.
  const keyboardPanel = keyboard && (touchControls ? <form ref={systemKeyboardOnly ? undefined : onImePanel}
    className={systemKeyboardOnly ? 'remote-control-ime-proxy' : 'remote-control-ime'} onSubmit={event => {
      event.preventDefault();
      if (composing.current) return;
      const pending = liveImeValue.replaceAll(IME_SENTINEL, '');
      if (pending) {
        sendTextChunked(pending);
        setLiveImeValue(IME_SENTINEL);
        requestAnimationFrame(placeSentinelCaret);
      } else {
        sendTapKey('Enter');
      }
    }}>
      {!systemKeyboardOnly && quickKeyStrip}
      <div className="remote-control-ime-live-row">
        <label className="remote-control-text remote-control-ime-live-field">
          <span className="remote-control-sr-only">{t('remote.text')}</span>
          <textarea ref={textInput} value={liveImeValue} rows={1} autoComplete="off" autoCorrect="off"
            autoCapitalize="off" enterKeyHint="send" spellCheck={false}
            tabIndex={systemKeyboardOnly ? -1 : undefined}
            placeholder={systemKeyboardOnly ? undefined : t('remote.imePlaceholder')}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={event => {
              composing.current = false;
              const committed = event.currentTarget.value.replaceAll(IME_SENTINEL, '');
              if (committed) sendTextChunked(committed);
              setLiveImeValue(IME_SENTINEL);
              requestAnimationFrame(placeSentinelCaret);
            }}
            onFocus={() => {
              onImeFocus?.(true);
              requestAnimationFrame(placeSentinelCaret);
            }}
            onBlur={() => { composing.current = false; onImeFocus?.(false); }}
            onPaste={event => {
              const pasted = event.clipboardData?.getData('text/plain');
              if (!pasted) return;
              event.preventDefault();
              sendTextChunked(pasted);
              setLiveImeValue(IME_SENTINEL);
              requestAnimationFrame(placeSentinelCaret);
            }}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                if (isImeComposingKey(event)) return;
                sendTapKey('Enter');
                return;
              }
              if (event.key === 'Backspace') {
                if (isImeComposingKey(event)) return;
                event.preventDefault();
                lastBackspaceKeyAt.current = performance.now();
                sendTapKey('Backspace');
                return;
              }
              if (!isImeComposingKey(event) && (event.key === 'Tab' || event.key === 'Escape' || event.key === 'Delete' || event.key.startsWith('Arrow'))) {
                event.preventDefault();
                sendTapKey(event.key);
              }
            }}
            onChange={event => {
              const raw = event.target.value;
              if (composing.current) {
                setLiveImeValue(raw);
                return;
              }
              if (raw.length === 0) {
                // Mobile virtual keyboards often signal Backspace by deleting the sentinel character.
                if (performance.now() - lastBackspaceKeyAt.current > 40) sendTapKey('Backspace');
                setLiveImeValue(IME_SENTINEL);
                requestAnimationFrame(placeSentinelCaret);
                return;
              }
              const delta = raw.replaceAll(IME_SENTINEL, '').replaceAll('\0', '');
              if (delta === '\n') {
                sendTapKey('Enter');
              } else if (delta.length > 0) {
                sendTextChunked(delta);
              }
              setLiveImeValue(IME_SENTINEL);
              requestAnimationFrame(placeSentinelCaret);
            }} />
        </label>
        {!systemKeyboardOnly && <button type="button" className="secondary" aria-label={t('controls.closePanel')} onClick={dismissKeyboard}>
          <X size={18} aria-hidden="true" />
        </button>}
      </div>
    </form> : <form className="remote-control-keyboard remote-control-panel" onSubmit={event => {
      event.preventDefault();
      if (!composing.current && text && viewer.sendInput({ kind: 'text', text })) { setText(''); setTextSent(true); }
    }}>
      {quickKeyStrip}
      <label className="remote-control-text"><span>{t('remote.text')}</span>
        <textarea ref={textInput} value={text} rows={2} maxLength={REMOTE_TEXT_LIMIT} autoComplete="off" autoCorrect="off"
          autoCapitalize="off" enterKeyHint="send" spellCheck={false}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onFocus={() => onImeFocus?.(true)}
          onBlur={() => { composing.current = false; onImeFocus?.(false); }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              if (isImeComposingKey(event)) return;
              event.currentTarget.form?.requestSubmit();
            }
          }}
          onChange={event => { setText(event.target.value.replaceAll('\0', '')); setTextSent(false); }} />
      </label>
      <button type="submit" disabled={!text} onPointerDown={keepKeyboardFocus}>{t('remote.sendText')}</button>
      {textSent && <p role="status">{t('remote.textSent')}</p>}
    </form>);

  const keyboardAction = <button ref={keyboardButton} type="button" className="secondary remote-control-toolbar-button"
    aria-expanded={keyboard} aria-label={t('remote.keyboard')} title={t('remote.keyboard')} onClick={toggleKeyboard}>
    <span className="t-ico" aria-hidden="true"><Keyboard size={17} strokeWidth={2} /></span><span>{t('remote.keyboard')}</span>
  </button>;

  const controls = <>
    <div className="remote-control-actions">
      {systemKeyboardOnly && keyboardAction}
      {touchControls && onTouchMode && !resetView && <button type="button" className="secondary remote-control-toolbar-button"
        aria-pressed={touchMode === 'pointer'} onClick={() => selectTouchMode(touchMode === 'pointer' ? 'direct' : 'pointer')}>
        <span className="t-ico" aria-hidden="true"><Touchpad size={17} /></span><span>{t('remote.touchpad')}</span>
      </button>}
      {!touchControls && <p role="status" className="remote-control-active-label">{t('remote.active')}</p>}
      {cursor && cursor !== 'video' && <button type="button" className="secondary remote-control-toolbar-button" aria-pressed={gameCursorOnly}
        aria-label={t('remote.gameCursorOnly')} title={t('remote.gameCursorOnly')} onClick={() => viewer.setGameCursorOnly(!gameCursorOnly)}>
        <span className="t-ico" aria-hidden="true"><Gamepad2 size={17} strokeWidth={2} /></span><span>{t(touchControls ? 'remote.gameCursor' : 'remote.gameCursorOnly')}</span></button>}
      {!touchControls && keyboardAction}
      {status.clipboard && <button type="button" className="secondary remote-control-toolbar-button" aria-haspopup="dialog"
        aria-label={t('remote.clipboard')} title={t('remote.clipboard')} onClick={event => openDetails('clipboard', event.currentTarget)}>
        <span className="t-ico" aria-hidden="true"><Clipboard size={17} strokeWidth={2} /></span><span>{t('remote.clipboard')}</span>
      </button>}
      {status.fileTransfer && <button type="button" className="secondary remote-control-toolbar-button remote-control-files-button" aria-haspopup="dialog"
        aria-label={t('remote.files')} title={t('remote.files')} onClick={event => openDetails('files', event.currentTarget)}>
        <span className="t-ico" aria-hidden="true"><FolderUp size={17} strokeWidth={2} /></span>
        <span>{t('remote.files')}</span>
        {fileBadgeCount > 0 && <span className="remote-control-badge" aria-hidden="true">{fileBadgeCount}</span>}
      </button>}
      {systemKeyboardOnly && <button type="button" className="secondary remote-control-toolbar-button"
        aria-expanded={keysOpen} onClick={() => setKeysOpen(!keysOpen)}>
        <span className="t-ico" aria-hidden="true"><Command size={17} strokeWidth={2} /></span><span>{t('remote.quickKeys')}</span>
      </button>}
      {extraActions}
      {!touchControls && <button ref={stopRef} type="button" className="danger remote-control-toolbar-button" onClick={viewer.stop}
        aria-label={t('remote.stop')} title={t('remote.stop')}><span className="t-ico" aria-hidden="true"><Square size={15} strokeWidth={2.2} /></span><span>{t('remote.stop')}</span></button>}
    </div>
    {keysOpen && systemKeyboardOnly && quickKeyStrip}
    {touchControls && <div className="remote-control-tools-footer">
      {resetView ? <button type="button" className="remote-control-fit" onClick={() => { resetView(); closeTools(); }}>
        <Scan size={16} aria-hidden="true" />{t('remote.fit')}
      </button> : <span>{t('remote.wheelHint')}</span>}
      <button ref={stopRef} type="button" className="remote-control-stop" onClick={() => setConfirmStop(true)}>
        <Square size={14} aria-hidden="true" />{t('remote.stop')}
      </button>
    </div>}
    {!touchControls && keyboardPanel}
  </>;

  const showFullscreenButton = touchControls && Boolean(onToggleFullscreen);
  const FullscreenIcon = fullscreen ? Shrink : Expand;
  const fullscreenLabel = t(fullscreen ? 'screen.exitFullscreen' : 'screen.fullscreen');
  const toolbar = <div ref={barRef} className={`${bar} remote-control-active`} data-touch-controls={touchAttribute}
    data-has-fullscreen-button={showFullscreenButton || undefined} onKeyDown={event => {
    if (toolsOpen && event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      closeTools();
    }
  }}>
    {touchControls ? <>
      <p className="remote-control-compact-status" role="status">{t('remote.active')}</p>
      {!fullscreen && keyboardAction}
      {wheel}
      <RemoteTapButton ref={toolsButton}
        className={systemKeyboardOnly ? 'remote-control-edge-trigger' : 'secondary remote-control-toolbar-button remote-control-tools-trigger'}
        data-touch-mode={touchMode}
        aria-expanded={toolsOpen}
        aria-controls={toolsOpen ? toolPanelId : undefined}
        aria-label={t('remote.tools')} title={t('remote.tools')}
        onTap={() => {
          viewer.cancelTextFocus();
          if (toolsOpen) closeTools();
          else {
            if (systemKeyboardOnly) closeKeyboard();
            setToolsOpen(true);
          }
        }}>
        {systemKeyboardOnly ? <EllipsisVertical size={18} strokeWidth={2} aria-hidden="true" /> : <SlidersHorizontal size={18} aria-hidden="true" />}
        {!fullscreen && <span>{t('remote.tools')}</span>}
      </RemoteTapButton>
      {showFullscreenButton && <RemoteTapButton ref={fullscreen ? undefined : fullscreenButtonRef}
        className="secondary remote-control-toolbar-button remote-control-fullscreen-trigger"
        aria-label={fullscreenLabel} title={fullscreenLabel} onTap={() => { closeTools(); onToggleFullscreen?.(); }}>
        <FullscreenIcon size={19} aria-hidden="true" />
      </RemoteTapButton>}
      {toolsOpen && <div ref={toolsPanel} id={toolPanelId} role="group" aria-label={t('remote.tools')}
        className="remote-control-tool-panel" onClick={event => {
          if (event.target instanceof Element && event.target.closest('[aria-haspopup="dialog"]')) setToolsOpen(false);
        }}>{confirmStop ? <div className="remote-control-confirm">
          <p role="alert">{t('remote.confirmStop')}</p>
          <button type="button" className="danger" onClick={viewer.stop}>{t('remote.disconnect')}</button>
          <button type="button" className="secondary" autoFocus onClick={() => {
            flushSync(() => setConfirmStop(false));
            stopRef.current?.focus({ preventScroll: true });
          }}>{t('remote.continueControl')}</button>
        </div> : controls}</div>}
    </> : controls}
  </div>;

  return <>
    {touchControls && !fullscreen ? <div className="remote-control-console">{toolbar}{touchpad}</div> : toolbar}
    {touchControls && keyboardPanel}
    {detailsPresence.value && <RemoteControlDetails
      title={t(detailsPresence.value === 'clipboard' ? 'remote.clipboard' : 'remote.files')}
      closeLabel={t('controls.closePanel')} exiting={detailsPresence.exiting}
      onClose={() => setDetails(null)} returnFocusRef={detailsTrigger}>
      {detailsPresence.value === 'clipboard' ? <RemoteClipboardPanel viewer={viewer} status={status} />
        : <RemoteFileTransferPanel viewer={viewer} />}
    </RemoteControlDetails>}
  </>;
}

function RemoteControlDetails({ title, closeLabel, exiting, onClose, returnFocusRef, children }: {
  title: string;
  closeLabel: string;
  exiting: boolean;
  onClose: () => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useLayoutEffect(() => {
    const element = dialog.current;
    return () => {
      if (element?.open) {
        element.close();
        returnFocusRef.current?.focus({ preventScroll: true });
      }
    };
  }, [returnFocusRef]);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (exiting) {
      element.close();
      returnFocusRef.current?.focus({ preventScroll: true });
    } else if (!element.open) {
      element.showModal();
    }
  }, [exiting, returnFocusRef]);

  return <dialog ref={dialog} className="remote-control-details" aria-labelledby={heading}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="remote-control-details-surface">
      <header className="remote-control-details-header">
        <h2 id={heading}>{title}</h2>
        <button type="button" className="secondary" autoFocus aria-label={closeLabel} onClick={onClose}>
          <X size={20} aria-hidden="true" />
        </button>
      </header>
      <div className="remote-control-details-body">{children}</div>
    </div>
  </dialog>;
}

function RemoteClipboardPanel({ viewer, status }: { viewer: RemoteControlViewer; status: RemoteControlViewerStatus }) {
  const { t } = useI18n();
  const clipboardState = useSyncExternalStore(viewer.subscribe, viewer.getClipboardState);
  const [text, setText] = useState(clipboardState.remoteText ?? '');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<MessageKey>();
  const [loadingImage, setLoadingImage] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const imagePicker = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const lastAppliedSeq = useRef(clipboardState.remoteSeq);
  const maxChars = status.clipboardV2 ? REMOTE_CLIPBOARD_INSTANT_TEXT_LIMIT : REMOTE_CLIPBOARD_TEXT_LIMIT;

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (clipboardState.remoteSeq !== lastAppliedSeq.current) {
      lastAppliedSeq.current = clipboardState.remoteSeq;
      if (clipboardState.remoteText !== undefined) {
        setText(clipboardState.remoteText);
        setFeedback('remote.clipboardRemoteUpdated');
      }
    }
  }, [clipboardState.remoteSeq, clipboardState.remoteText]);

  const transfer = async (sending: boolean) => {
    setBusy(true);
    setFeedback(undefined);
    try {
      let value = sending ? text : undefined;
      if (value === '') {
        try {
          value = await readNativeOrWebClipboardText();
        } catch {
          setFeedback('remote.clipboardPasteHere');
          input.current?.focus({ preventScroll: true });
          return;
        }
        if (!value) { setFeedback('remote.clipboardEmpty'); return; }
      }
      if (!mounted.current) return;
      if (value !== undefined) {
        if (status.clipboardV2 && isRemoteInstantClipboardText(value)) {
          if (viewer.pushClipboardText(value)) setFeedback('remote.clipboardSent');
          else setFeedback('remote.clipboardFailed');
          return;
        }
        if (!isRemoteClipboardText(value)) { setFeedback('remote.clipboardInvalid'); return; }
      }
      const result = await viewer.exchangeClipboard(value);
      if (!result?.ok) setFeedback('remote.clipboardFailed');
      else if (sending) setFeedback('remote.clipboardSent');
      else {
        setText(result.text ?? '');
        if (!result.text) setFeedback('remote.clipboardEmpty');
      }
    } finally { setBusy(false); }
  };

  const copy = async () => {
    const ok = await writeNativeOrWebClipboardText(text);
    if (ok) {
      setFeedback('remote.clipboardCopied');
    } else {
      input.current?.focus({ preventScroll: true });
      input.current?.select();
      setFeedback('remote.clipboardCopyHere');
    }
  };

  const sendImageBlob = async (blob: Blob) => {
    setBusy(true);
    setFeedback(undefined);
    try {
      const png = await fileToPngBytes(blob);
      if (!mounted.current) return;
      if (png && viewer.announceLocalClipboard({ imagePng: png })) {
        setFeedback('remote.clipboardImageSent');
      } else {
        setFeedback('remote.clipboardFailed');
      }
    } finally { setBusy(false); }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!status.clipboardV2) return;
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) {
          event.preventDefault();
          void sendImageBlob(blob);
          return;
        }
      }
    }
  };

  const loadRemoteImage = async () => {
    setLoadingImage(true);
    setFeedback(undefined);
    try {
      const bytes = await viewer.pullRemoteClipboardFormat('image/png');
      if (mounted.current && !bytes) setFeedback('remote.clipboardFailed');
    } finally {
      if (mounted.current) setLoadingImage(false);
    }
  };

  return <div className="remote-control-panel remote-clipboard-panel" role="group" aria-label={t('remote.clipboard')}>
    {status.clipboardV2 && <label className="remote-clipboard-toggle">
      <input type="checkbox" checked={clipboardState.autoSync}
        onChange={event => viewer.setClipboardAutoSync(event.target.checked)} />
      <span>{t('remote.clipboardAutoSync')}</span>
    </label>}
    <label className="remote-control-text"><span>{t('remote.clipboardText')}</span>
      <textarea ref={input} rows={2} value={text} maxLength={maxChars + 1} readOnly={busy}
        onPaste={handlePaste}
        onChange={event => { setText(event.target.value); setFeedback(undefined); }} />
    </label>
    <div className="remote-control-actions">
      <button type="button" className="secondary" disabled={busy} onClick={() => { void transfer(true); }}>{t('remote.clipboardSend')}</button>
      <button type="button" className="secondary" disabled={busy} onClick={() => { void transfer(false); }}>{t('remote.clipboardRead')}</button>
      <button type="button" className="secondary" disabled={busy || !text} onClick={() => { void copy(); }}>{t('remote.clipboardCopy')}</button>
      {status.clipboardV2 && <>
        <input ref={imagePicker} type="file" accept="image/*" hidden onChange={event => {
          const picked = event.target.files?.[0];
          event.target.value = '';
          if (picked) void sendImageBlob(picked);
        }} />
        <button type="button" className="secondary" disabled={busy} onClick={() => imagePicker.current?.click()}>
          <ImageIcon size={16} aria-hidden="true" /><span>{t('remote.clipboardImageSend')}</span>
        </button>
      </>}
    </div>
    {status.clipboardV2 && clipboardState.remoteFormats.includes('image/png') && <div className="remote-clipboard-image-box">
      <div className="remote-control-actions">
        <span>{t('remote.clipboardImageReady')}</span>
        <button type="button" className="secondary" disabled={loadingImage} onClick={() => { void loadRemoteImage(); }}>
          {t('remote.clipboardImageLoad')}
        </button>
      </div>
      {clipboardState.remoteImageUrl && <img className="remote-clipboard-preview" src={clipboardState.remoteImageUrl} alt={t('remote.clipboardImageReady')} />}
    </div>}
    {status.fileTransfer && clipboardState.remoteFiles.length > 0 && <div className="remote-clipboard-files">
      <span>{t('remote.filesRemoteCopied')} ({clipboardState.remoteFiles.length})</span>
      <button type="button" className="secondary" onClick={() => { void viewer.downloadClipboardFiles(); }}>
        <Download size={16} aria-hidden="true" /><span>{t('remote.filesDownloadAll')}</span>
      </button>
    </div>}
    <p role="status" className="remote-clipboard-status">{feedback ? t(feedback) : ''}</p>
  </div>;
}

function RemoteFileTransferPanel({ viewer }: { viewer: RemoteControlViewer }) {
  const { t } = useI18n();
  const clipboardState = useSyncExternalStore(viewer.subscribe, viewer.getClipboardState);
  const transfers = useSyncExternalStore(viewer.subscribe, viewer.getFileTransfers);
  const [mode, setMode] = useState<RemoteFileTransferMode>('auto-save');
  const [draggingOver, setDraggingOver] = useState(false);
  const [copiedDirectory, setCopiedDirectory] = useState<string>();
  const fileInput = useRef<HTMLInputElement>(null);
  const sendSelectedFiles = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    void viewer.sendFiles(Array.from(list), mode);
  };

  const hasFinished = transfers.some(item => item.status !== 'offering' && item.status !== 'transferring');

  return <div className="remote-control-panel remote-files-panel" role="group" aria-label={t('remote.files')}>
    <div className="remote-files-modes" role="radiogroup" aria-label={t('remote.files')}>
      <label className="remote-files-mode-option">
        <input type="radio" name="remote-file-mode" checked={mode === 'auto-save'} onChange={() => setMode('auto-save')} />
        <span>{t('remote.filesModeAutoSave')}</span>
      </label>
      <label className="remote-files-mode-option">
        <input type="radio" name="remote-file-mode" checked={mode === 'ole-drop'} onChange={() => setMode('ole-drop')} />
        <span>{t('remote.filesModeOleDrop')}</span>
      </label>
    </div>
    <div className={`remote-files-dropzone${draggingOver ? ' is-dragging' : ''}`}
      onDragOver={event => { event.preventDefault(); setDraggingOver(true); }}
      onDragLeave={() => setDraggingOver(false)}
      onDrop={event => {
        event.preventDefault();
        setDraggingOver(false);
        sendSelectedFiles(event.dataTransfer?.files ?? null);
      }}>
      <input ref={fileInput} type="file" multiple hidden onChange={event => {
        sendSelectedFiles(event.target.files);
        event.target.value = '';
      }} />
      <p>{t('remote.filesDropHint')}</p>
      <button type="button" className="secondary" onClick={() => fileInput.current?.click()}>
        <Upload size={16} aria-hidden="true" /><span>{t('remote.filesChoose')}</span>
      </button>
    </div>
    {clipboardState.remoteFiles.length > 0 && <div className="remote-files-remote-list">
      <div className="remote-control-actions">
        <strong>{t('remote.filesRemoteCopied')}</strong>
        <button type="button" className="secondary" onClick={() => { void viewer.downloadClipboardFiles(); }}>
          <Download size={16} aria-hidden="true" /><span>{t('remote.filesDownloadAll')}</span>
        </button>
      </div>
      <ul>
        {clipboardState.remoteFiles.map(file => <li key={file.index}>
          <span>{file.name} ({formatBytes(file.size)})</span>
          <button type="button" className="secondary" onClick={() => { void viewer.downloadClipboardFiles([file.index]); }}>
            <Download size={14} aria-hidden="true" />
          </button>
        </li>)}
      </ul>
    </div>}
    {transfers.length > 0 && <div className="remote-files-transfers">
      <div className="remote-control-actions">
        <strong>{t('remote.filesProgress')}</strong>
        {hasFinished && <button type="button" className="secondary" onClick={viewer.clearFinishedFileTransfers}>{t('remote.filesClear')}</button>}
      </div>
      <ul>
        {transfers.map(item => {
          const active = item.status === 'offering' || item.status === 'transferring';
          const label = item.files.length === 1 ? item.files[0].name : `${item.files[0]?.name ?? ''} (+${item.files.length - 1})`;
          const max = Math.max(1, item.totalBytes);
          const pct = item.totalBytes > 0 ? Math.min(100, Math.round((item.transferredBytes / item.totalBytes) * 100))
            : (item.status === 'completed' ? 100 : 0);
          return <li key={item.transferId} className="remote-files-transfer-item">
            <div className="remote-files-transfer-head">
              <span className="remote-files-name">{label}</span>
              <span className="remote-files-meta">{formatBytes(item.transferredBytes)} / {formatBytes(item.totalBytes)} ({pct}%)</span>
              {active && <button type="button" className="secondary" onClick={() => viewer.cancelFileTransfer(item.transferId)}>
                <X size={14} aria-hidden="true" />
              </button>}
            </div>
            <progress className="remote-files-progress" value={item.status === 'completed' ? max : item.transferredBytes} max={max}
              aria-label={`${label} ${pct}%`} />
            {item.status === 'completed' && <p role="status">
              {t(item.direction === 'upload' ? 'remote.filesSavedOnComputer' : 'remote.filesCompleted')}
              {item.downloads?.map(d => d.url ? <a key={d.name} href={d.url} download={d.name} className="remote-files-download-link"> {d.name}</a> : null)}
            </p>}
            {item.status === 'cancelled' && <p role="status">{t('remote.filesCancelled')}</p>}
            {item.status === 'failed' && <p role="status">{t('remote.filesFailed')}</p>}
            {item.direction === 'upload' && (item.status === 'completed' || Boolean(item.savedNames?.length)) && <>
              {item.savedNames && item.savedNames.length > 0 &&
                <p className="remote-files-receipt">{t('remote.filesSavedNames', { names: item.savedNames.join(', ') })}</p>}
              {item.savedDirectory ? <div className="remote-files-destination">
                <span>{t('remote.filesSavedDirectory')}</span>
                <code dir="ltr">{item.savedDirectory}</code>
                <button type="button" className="secondary" onClick={async () => {
                  if (item.savedDirectory && await writeNativeOrWebClipboardText(item.savedDirectory)) {
                    setCopiedDirectory(item.transferId);
                  }
                }}>{t(copiedDirectory === item.transferId ? 'remote.filesPathCopied' : 'remote.filesCopyPath')}</button>
              </div> : <p>{t('remote.filesDirectoryUnreported')}</p>}
            </>}
          </li>;
        })}
      </ul>
    </div>}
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

type TouchPress = PointerPress & {
  kind: 'touch'; moved: boolean; directTap: boolean; started: number; outside: boolean;
  hold?: ReturnType<typeof setTimeout>; pair?: TwoFingerGesture;
};
type RemotePointer = TouchPress | (PointerPress & { kind: 'pointer' });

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

/** Touch browsers may suppress a synthesized click immediately after a swipe.
 * Commit once on touch release, retaining native mouse and keyboard activation. */
function RemoteTapButton({ onTap, ...props }: ComponentProps<'button'> & { onTap: () => void }) {
  const tap = useRef<{ id: number; x: number; y: number }>(undefined);
  const fromTouch = useRef(false);
  const cancel = () => { tap.current = undefined; };
  return <button {...props} type="button"
    onPointerDown={event => {
      fromTouch.current = event.pointerType === 'touch';
      if (!fromTouch.current || !event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      tap.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    }}
    onPointerCancel={cancel} onLostPointerCapture={cancel} onPointerLeave={cancel}
    onPointerUp={event => {
      const start = tap.current;
      if (start?.id !== event.pointerId) return;
      cancel();
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 10) onTap();
    }}
    onClick={event => { if (!fromTouch.current || event.detail === 0) onTap(); }} />;
}

export function useRemoteControlInput({ videoRef, viewer, touchMode, touchControls, fullscreen, onReleaseFocus,
  onTextTap, onDragOrScroll, cursorViewport, viewRef, nativeSize, nativePeer }: {
  videoRef: RefObject<HTMLVideoElement | null>;
  viewer?: RemoteControlViewer;
  touchMode: RemoteTouchMode;
  touchControls: boolean;
  fullscreen: boolean;
  onReleaseFocus: () => void;
  onTextTap?: (point: RemotePosition, mode: MobileControlMode) => void;
  onDragOrScroll?: () => void;
  cursorViewport?: RefObject<HTMLDivElement | null>;
  viewRef?: RefObject<RemoteView>;
  nativeSize?: { width: number; height: number };
  nativePeer?: NativeScreenPeer;
}) {
  const { t } = useI18n();
  const localCursor = useSyncExternalStore(viewer?.subscribe ?? subscribeToNoCursor, viewer?.getCursorSnapshot ?? readNoCursor);
  const cursorShape = localCursor === 'video' || localCursor === 'hidden' ? undefined : localCursor ?? 'arrow';
  const cursorShapeRef = useRef(cursorShape);
  cursorShapeRef.current = cursorShape;
  const viewerStatus = useSyncExternalStore(viewer?.subscribe ?? subscribeToNoCursor, viewer?.getSnapshot ?? readNoCursor);
  const [screenFileDropActive, setScreenFileDropActive] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const cursorMarker = useRef<HTMLSpanElement>(null);
  const cursor = useRef({ x: 0.5, y: 0.5 });
  const pointer = useRef<RemotePointer>(undefined);
  const localView = useRef(fittedView);
  const view = viewRef ?? localView;
  const [zoomed, setZoomed] = useState(false);
  const [scrollMode, setScrollMode] = useState(false);
  useLayoutEffect(() => { setScrollMode(false); }, [touchControls, viewer]);
  const keys = useRef(new Set<string>());
  const moveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pendingMove = useRef<{ point: RemotePosition; updateCursor: boolean }>(undefined);
  const lastMoveAt = useRef(-Infinity);

  const playableVideo = useCallback(() => {
    const video = videoRef.current;
    return video && (nativeSize || video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !video.paused) ? video : undefined;
  }, [videoRef, nativeSize]);

  const position = useCallback((x: number, y: number, clamp = false) => {
    const video = playableVideo();
    return video && remoteScreenPosition(video.getBoundingClientRect(), nativeSize?.width ?? video.videoWidth,
      nativeSize?.height ?? video.videoHeight, x, y, clamp);
  }, [playableVideo, nativeSize]);

  const videoBounds = useCallback(() => {
    const video = playableVideo();
    return video && remoteScreenBounds(video.getBoundingClientRect(), nativeSize?.width ?? video.videoWidth,
      nativeSize?.height ?? video.videoHeight);
  }, [playableVideo, nativeSize]);

  const paintCursor = useCallback((bounds?: RemoteScreenBounds) => {
    const marker = cursorMarker.current;
    const element = surface.current;
    if (!marker || !element) return;
    marker.hidden = !bounds || element.dataset.pointer === 'direct';
    if (nativePeer?.supportsCursor) {
      const shape = cursorShapeRef.current;
      const touch = element.dataset.pointer === 'touch' || (element.dataset.pointer === undefined
        && window.matchMedia?.('(pointer: coarse)').matches);
      nativePeer.setCursor(shape && touch && !marker.hidden
        ? { shape, ...remotePositionFromFraction(cursor.current.x, cursor.current.y) } : null);
      marker.hidden = true;
      return;
    }
    if (marker.hidden || !bounds) return;
    // The marker shares the keyboard translation with the video. Paint from the unshifted media box.
    const video = videoRef.current;
    const viewport = cursorViewport?.current;
    if (viewport && video) bounds = remoteViewBounds(viewport.getBoundingClientRect(), video.videoWidth, video.videoHeight, view.current) ?? bounds;
    const surfaceBounds = element.getBoundingClientRect();
    const x = bounds.left - surfaceBounds.left + cursor.current.x * bounds.width;
    const y = bounds.top - surfaceBounds.top + cursor.current.y * bounds.height;
    marker.style.transform = `translate(${x}px, ${y}px)`;
  }, [cursorViewport, nativePeer, videoRef, view]);

  const applyView = useCallback((next: RemoteView) => {
    const video = videoRef.current;
    const box = surface.current?.getBoundingClientRect();
    if (!video || !box) return;
    const image = remoteScreenBounds(box, video.videoWidth, video.videoHeight);
    const bounded = image ? constrainView(next, box, image) : fittedView;
    const previous = view.current;
    if (previous.scale === bounded.scale && previous.x === bounded.x && previous.y === bounded.y) return;
    view.current = bounded;
    if ((previous.scale > 1) !== (bounded.scale > 1)) setZoomed(bounded.scale > 1);
    video.style.transform = bounded.scale === 1 ? '' : `translate(${bounded.x}px, ${bounded.y}px) scale(${bounded.scale})`;
    paintCursor(videoBounds());
  }, [paintCursor, videoBounds, videoRef, view]);

  useLayoutEffect(() => {
    const video = videoRef.current;
    view.current = fittedView;
    setZoomed(false);
    return () => {
      if (video && view.current.scale > 1) video.style.transform = '';
      view.current = fittedView;
    };
  }, [fullscreen, touchControls, videoRef, viewer, view]);

  useLayoutEffect(() => { paintCursor(videoBounds()); }, [cursorShape, paintCursor, videoBounds]);

  useEffect(() => {
    if (viewer && nativePeer?.supportsCursor) {
      return nativePeer.watchPresentedFrames(timestamp => viewer.observeVideoFrame(nativePeer.stream ?? null, timestamp));
    }
  }, [nativePeer, viewer]);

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
    if (previous) {
      const ids = previous.kind === 'touch' && previous.pair ? previous.pair.ids : [previous.id];
      for (const id of ids) if (previous.target.hasPointerCapture?.(id)) previous.target.releasePointerCapture(id);
    }
    if (keys.current.size || previous?.pressed) sendInput({ kind: 'release' });
    keys.current.clear();
  }, [cancelMove, sendInput]);

  useLayoutEffect(() => release, [fullscreen, release, touchControls, touchMode]);

  useEffect(() => {
    if (!viewer) { cursor.current = { x: 0.5, y: 0.5 }; return; }
    const element = surface.current;
    const video = videoRef.current;
    const wheel = (event: WheelEvent) => {
      if (!pointer.current) selectCursorInput('direct');
      const point = position(event.clientX, event.clientY);
      if (!point) return;
      event.preventDefault();
      onDragOrScroll?.();
      const multiplier = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 120 : 1;
      const dx = wheelAmount(event.deltaX * multiplier), dy = wheelAmount(event.deltaY * multiplier);
      if (dx || dy) { cancelMove(); sendInput({ kind: 'wheel', ...point, dx, dy }, true); }
    };
    const refreshCursor = () => {
      if (view.current.scale > 1) applyView(view.current);
      paintCursor(videoBounds());
    };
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
    if (!nativeSize && video && typeof video.requestVideoFrameCallback === 'function') {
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
      element?.removeEventListener('wheel', wheel);
      window.removeEventListener('blur', release);
      window.removeEventListener('resize', refreshCursor);
      for (const event of cursorEvents) video?.removeEventListener(event, refreshCursor);
      resizeObserver?.disconnect();
      for (const event of playbackEvents) video?.removeEventListener(event, viewer.playbackInterrupted);
      if (frameCallback !== undefined) video?.cancelVideoFrameCallback(frameCallback);
      clearInterval(timer);
    };
  }, [applyView, cancelMove, onDragOrScroll, paintCursor, position, release, selectCursorInput, sendInput, videoBounds, videoRef, viewer, nativeSize, view]);

  const sendButton = (press: RemotePointer, point: RemotePosition, down: boolean) =>
    sendInput({ kind: 'button', ...point, button: press.button, down }, press.kind === 'pointer');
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
    onDragOrScroll?.();
    clearTimeout(press.hold);
    press.hold = undefined;
    press.x = x; press.y = y;
    if (!scrollMode && press.target === surface.current && view.current.scale > 1) {
      const current = view.current;
      applyView({ ...current, x: current.x + dx, y: current.y + dy });
      return;
    }
    if (press.outside && !scrollMode) return;
    const bounds = videoBounds();
    if (!bounds) return;
    const delta = scrollMode ? wheelAmount(dy * 3) : 0;
    if (press.directTap && !press.outside) {
      const point = position(x, y, true);
      if (!point) return;
      placeCursor(point);
    } else {
      const next = {
        x: clampFraction(cursor.current.x + dx / bounds.width),
        y: clampFraction(cursor.current.y + dy / bounds.height)
      };
      if (!delta && next.x === cursor.current.x && next.y === cursor.current.y) return;
      cursor.current = next;
      paintCursor(bounds);
    }
    // Wheel events also position the remote cursor. Keep scrolling at a screen edge.
    if (delta) {
      cancelMove();
      sendInput({ kind: 'wheel', ...cursorPosition(), dx: 0, dy: delta });
    } else moveTo(cursorPosition());
  };

  const pointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const touch = event.pointerType === 'touch';
    const screen = event.currentTarget === surface.current;
    if ((!screen && !touch) || (touch && !touchControls && !fullscreen)) return;
    const first = pointer.current;
    if (touch && first?.kind === 'touch') {
      event.preventDefault();
      if (first.pair || first.target !== event.currentTarget || first.id === event.pointerId) {
        release();
        return;
      }
      clearTimeout(first.hold);
      cancelMove();
      onDragOrScroll?.();
      if (first.pressed) sendInput({ kind: 'release' });
      first.pair = new TwoFingerGesture(first.id, { x: first.x, y: first.y }, event.pointerId,
        { x: event.clientX, y: event.clientY }, view.current, first.target.getBoundingClientRect(),
        !first.pressed && !first.moved && !first.outside);
      first.pressed = false;
      try { first.target.setPointerCapture?.(event.pointerId); } catch { release(); }
      return;
    }
    if (first || (!event.isPrimary && event.pointerType !== 'mouse')) return;
    const isDirectTapMode = touch && screen && (touchMode === 'direct' || view.current.scale > 1);
    if (!touch) selectCursorInput('direct');
    const hit = position(event.clientX, event.clientY);
    // Keep a contact in the letterbox eligible for a pinch, never for a direct click.
    const origin = !touch || (isDirectTapMode && hit) ? hit : videoBounds() && cursorPosition();
    if (!origin || event.button < 0 || event.button > 2) return;
    viewer?.cancelTextFocus();
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    if (touch) selectCursorInput('touch');
    cancelMove();
    lastMoveAt.current = -Infinity;
    const base: PointerPress = {
      id: event.pointerId, target: event.currentTarget, button: event.button as 0 | 1 | 2,
      origin, x: event.clientX, y: event.clientY, pressed: false
    };
    const press: RemotePointer = touch
      ? { ...base, kind: 'touch', moved: false, directTap: isDirectTapMode, started: performance.now(), outside: isDirectTapMode && !hit }
      : { ...base, kind: 'pointer' };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* The pointer may already have ended. */ }
    pointer.current = press;
    if (event.pointerType === 'mouse') press.pressed = sendButton(press, origin, true);
    if (press.kind === 'touch' && press.button === 0 && !press.outside && !scrollMode && !(screen && view.current.scale > 1)) {
      press.hold = setTimeout(() => {
        press.hold = undefined;
        if (pointer.current !== press || !videoBounds()) return;
        onDragOrScroll?.();
        if (press.directTap) placeCursor(origin);
        press.pressed = sendButton(press, origin, true);
      }, TOUCH_HOLD_MS);
    }
  };

  const handlePair = (press: TouchPress, pair: TwoFingerGesture, event: PointerEvent<HTMLDivElement>, lift: boolean) => {
    if (event.currentTarget !== press.target || !pair.has(event.pointerId)) return;
    const next = pair.move(event.pointerId, { x: event.clientX, y: event.clientY }, view.current);
    if (next && press.target === surface.current) applyView(next);
    if (!lift) return;
    pair.lift(event.pointerId);
    if (!pair.finished) return;
    pointer.current = undefined;
    if (pair.tapped && performance.now() - press.started < TOUCH_HOLD_MS && videoBounds()) {
      const point = press.origin;
      if (sendInput({ kind: 'button', ...point, button: 2, down: true }, true)) {
        sendInput({ kind: 'button', ...point, button: 2, down: false });
      }
    }
  };

  const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const press = pointer.current;
    if (press?.kind === 'touch' && press.pair) return handlePair(press, press.pair, event, false);
    if (press && (press.id !== event.pointerId || press.target !== event.currentTarget)) return;
    if (event.currentTarget === surface.current && (event.pointerType === 'mouse' || event.pointerType === 'pen')) selectCursorInput('direct');
    if (!press && (event.pointerType !== 'mouse' || event.currentTarget !== surface.current || event.currentTarget !== document.activeElement)) return;
    if (press?.kind === 'touch') {
      moveTouch(press, event.clientX, event.clientY);
      return;
    }
    const point = position(event.clientX, event.clientY, Boolean(press));
    if (!point) return;
    if (press && !press.pressed) {
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < TOUCH_SLOP) return;
      onDragOrScroll?.();
      press.pressed = sendButton(press, press.origin, true);
    }
    moveTo(point, true);
  };

  const pointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const press = pointer.current;
    if (press?.kind === 'touch' && press.pair) return handlePair(press, press.pair, event, true);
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
      const point = press.directTap ? (position(event.clientX, event.clientY, true) ?? press.origin) : cursorPosition();
      if (press.pressed) sendButton(press, point, false);
      else if (!press.moved && !press.outside && videoBounds()) {
        if (press.directTap) {
          placeCursor(point);
          sendInput({ kind: 'move', ...point });
        }
        if (sendButton(press, point, true) && sendButton(press, point, false) && touchControls && press.button === 0) {
          onTextTap?.(point, press.directTap ? 'direct' : 'touchpad');
        }
      }
      return;
    }
    cancelMove();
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

  const handleScreenDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!viewerStatus?.fileTransfer || !event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setScreenFileDropActive(true);
  };

  const handleScreenDrop = (event: DragEvent<HTMLDivElement>) => {
    setScreenFileDropActive(false);
    if (!viewerStatus?.fileTransfer) return;
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    event.preventDefault();
    const dropPoint = position(event.clientX, event.clientY, true) ?? cursorPosition();
    void viewer?.sendFiles(Array.from(files), 'ole-drop', dropPoint);
  };

  if (!viewer) return {};
  const inputHandlers: HTMLAttributes<HTMLDivElement> = {
    role: 'application', tabIndex: 0,
    onPointerDown: pointerDown, onPointerMove: pointerMove, onPointerUp: pointerUp,
    onPointerCancel: release, onLostPointerCapture: event => {
      const press = pointer.current;
      if (press?.kind === 'touch' && press.pair ? press.pair.has(event.pointerId) : press?.id === event.pointerId) release();
    },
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
  const cursorStyle = localCursor === 'video' || localCursor === 'hidden' ? 'none'
    : localCursor === 'arrow' ? 'default' : localCursor === 'hand' ? 'pointer' : localCursor;
  return {
    resetView: zoomed ? () => applyView(fittedView) : undefined,
    surfaceRef: surface,
    wheel: touchControls && <RemoteTapButton className="secondary remote-control-toolbar-button remote-control-wheel"
      aria-label={t('remote.wheel')} aria-pressed={scrollMode} title={t(scrollMode ? 'remote.wheelOff' : 'remote.wheelHint')}
      onTap={() => {
        release();
        viewer.cancelTextFocus();
        setScrollMode(active => !active);
      }}>
      <span className="remote-control-wheel-glyph" aria-hidden="true">
        <ChevronUp size={11} /><Mouse size={19} /><ChevronDown size={11} />
      </span>
    </RemoteTapButton>,
    screen: <div {...inputHandlers} ref={surface} className="remote-control-surface" data-touch-mode={touchMode}
      data-touchpad={touchControls || undefined}
      onDragOver={handleScreenDragOver}
      onDragLeave={() => setScreenFileDropActive(false)}
      onDrop={handleScreenDrop}
      onPointerEnter={event => {
        if (!pointer.current && (event.pointerType === 'mouse' || event.pointerType === 'pen')) selectCursorInput('direct');
      }}
      style={cursorStyle ? { '--remote-control-direct-cursor': cursorStyle } as CSSProperties : undefined}
      aria-label={t(touchControls ? 'remote.fullscreenSurface' : 'remote.surface')}>
      <span ref={cursorMarker} className="remote-control-cursor" aria-hidden="true" hidden>
        {cursorShape && <RemoteCursorGlyph shape={cursorShape} />}
      </span>
      {screenFileDropActive && <div className="remote-control-drop-overlay" role="status">{t('remote.filesScreenDrop')}</div>}
    </div>,
    touchpad: !touchControls || fullscreen ? undefined : <div {...inputHandlers} className="remote-control-touchpad" aria-label={t('remote.touchpad')}>
      <span className="remote-control-touchpad-title" aria-hidden="true"><Touchpad size={18} strokeWidth={2} />{t('remote.touchpad')}</span>
      <span className="remote-control-touchpad-hint" aria-hidden="true">{t(scrollMode ? 'remote.scrollHint' : 'remote.touchpadHint')}</span>
    </div>
  };
}
