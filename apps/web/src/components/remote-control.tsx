import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type HTMLAttributes,
  type PointerEvent, type ReactNode, type RefObject } from 'react';
import { Keyboard, MousePointer2, MoveVertical, Pointer, Touchpad } from 'lucide-react';

import { useI18n, type MessageKey } from '../i18n/i18n.js';
import type { RemoteControlHostStatus } from '../meeting/remote-control-host.js';
import { isRemoteKeyCode, remotePositionFromFraction, remoteScreenBounds, remoteScreenPosition, REMOTE_MAX_COORDINATE, REMOTE_TEXT_LIMIT,
  type RemoteCursorShape, type RemoteEndReason, type RemoteInput, type RemotePosition, type RemoteScreenBounds } from '../meeting/remote-control-protocol.js';
import type { RemoteControlViewer, RemoteControlViewerStatus } from '../meeting/remote-control-viewer.js';
import './remote-control.css';

export type RemoteTouchMode = 'pointer' | 'right' | 'scroll';

const reasonLabels: Record<RemoteEndReason, MessageKey> = {
  declined: 'remote.declined', busy: 'remote.busy', unavailable: 'remote.disconnected', timeout: 'remote.timeout', ended: 'remote.ended'
};
const quickKeys = ['Escape', 'Tab', 'Backspace', 'Enter'] as const;
const quickKeyNames: Record<typeof quickKeys[number], MessageKey> = {
  Escape: 'remote.escape', Tab: 'remote.tab', Backspace: 'remote.backspace', Enter: 'remote.enter'
};

export function RemoteControlHostNotice({ status, stop }: { status: RemoteControlHostStatus; stop: () => void }) {
  const { t } = useI18n();
  const active = status.phase === 'active';
  return <div className="remote-control-host">
    <span role="status">{t(active ? 'remote.hostActive' : 'remote.hostPending', { name: status.nickname })}</span>
    <button type="button" className="danger" onClick={stop}>{t(active ? 'remote.stop' : 'remote.cancel')}</button>
  </div>;
}

export function RemoteControlBar({ viewer, status, touchMode, onTouchMode, stopRef, touchpad }: {
  viewer: RemoteControlViewer;
  status: RemoteControlViewerStatus;
  touchMode: RemoteTouchMode;
  onTouchMode: (mode: RemoteTouchMode) => void;
  stopRef: RefObject<HTMLButtonElement | null>;
  touchpad?: ReactNode;
}) {
  const { t } = useI18n();
  const [keyboard, setKeyboard] = useState(false);
  const [text, setText] = useState('');
  const [textSent, setTextSent] = useState(false);
  const cursor = useSyncExternalStore(viewer.subscribe, viewer.getCursorSnapshot);
  const gameCursorOnly = useSyncExternalStore(viewer.subscribe, viewer.getGameCursorOnly);
  const composing = useRef(false);

  if (status.phase === 'unavailable') return <div className="remote-control-bar">
    <p role="status">{t(status.reason ? reasonLabels[status.reason] : 'remote.directRequired')}</p>
  </div>;
  if (status.phase === 'ready') return <div className="remote-control-bar">
    <button type="button" className="secondary" onClick={viewer.request}><MousePointer2 size={16} aria-hidden="true" /> {t('remote.request')}</button>
    {status.reason && <p role="status">{t(reasonLabels[status.reason])}</p>}
  </div>;
  if (status.phase === 'requesting') return <div className="remote-control-bar">
    <p role="status">{t('remote.pending')}</p>
    <button type="button" className="secondary" onClick={viewer.stop}>{t('remote.cancel')}</button>
  </div>;

  return <div className="remote-control-bar remote-control-active">
    <div className="remote-control-actions">
      <p role="status" className="remote-control-active-label">{t('remote.active')}</p>
      {cursor && cursor !== 'video' && <button type="button" className="secondary" aria-pressed={gameCursorOnly}
        onClick={() => viewer.setGameCursorOnly(!gameCursorOnly)}>{t('remote.gameCursorOnly')}</button>}
      <button type="button" className="secondary remote-control-touch" aria-pressed={touchMode === 'right'} onClick={() => onTouchMode(touchMode === 'right' ? 'pointer' : 'right')}><Pointer size={16} aria-hidden="true" />{t('remote.rightClick')}</button>
      <button type="button" className="secondary remote-control-touch" aria-pressed={touchMode === 'scroll'} onClick={() => onTouchMode(touchMode === 'scroll' ? 'pointer' : 'scroll')}><MoveVertical size={16} aria-hidden="true" />{t('remote.scroll')}</button>
      <button type="button" className="secondary" aria-expanded={keyboard} onClick={() => setKeyboard(current => !current)}><Keyboard size={17} aria-hidden="true" />{t('remote.keyboard')}</button>
      <button ref={stopRef} type="button" className="danger" onClick={viewer.stop}>{t('remote.stop')}</button>
    </div>
    {touchpad}
    {keyboard && <form className="remote-control-keyboard" onSubmit={event => {
      event.preventDefault();
      if (!composing.current && text && viewer.sendInput({ kind: 'text', text })) { setText(''); setTextSent(true); }
    }}>
      <div className="remote-control-actions" aria-label={t('remote.quickKeys')} role="group">
        {quickKeys.map(code => <button key={code} type="button" className="secondary" onClick={() => {
          if (viewer.sendInput({ kind: 'key', code, down: true })) viewer.sendInput({ kind: 'key', code, down: false });
        }}>{t(quickKeyNames[code])}</button>)}
        {(['A', 'C', 'V', 'Z'] as const).map(letter => <button key={letter} type="button" className="secondary" onClick={() => {
          if (!viewer.sendInput({ kind: 'key', code: 'ControlLeft', down: true })) return;
          const code = 'Key' + letter;
          if (viewer.sendInput({ kind: 'key', code, down: true })) viewer.sendInput({ kind: 'key', code, down: false });
          viewer.sendInput({ kind: 'key', code: 'ControlLeft', down: false });
        }}>Ctrl+{letter}</button>)}
      </div>
      <label className="remote-control-text"><span>{t('remote.text')}</span>
        <textarea value={text} rows={2} maxLength={REMOTE_TEXT_LIMIT} autoComplete="off" spellCheck={false}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onBlur={() => { composing.current = false; }}
          onKeyDown={event => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing && !composing.current) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          onChange={event => { setText(event.target.value.replaceAll('\0', '')); setTextSent(false); }} />
      </label>
      <button type="submit" disabled={!text}>{t('remote.sendText')}</button>
      {textSent && <p role="status">{t('remote.textSent')}</p>}
    </form>}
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

type TouchPress = PointerPress & { kind: 'touch'; relative: boolean; moved: boolean; hold?: ReturnType<typeof setTimeout> };
type RemotePointer = TouchPress | (PointerPress & { kind: 'pointer' | 'scroll' });

const TOUCH_SLOP = 6;
const TOUCH_HOLD_MS = 420;
const DOUBLE_TAP_MS = 350;
const DOUBLE_TAP_SLOP = 16;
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
export function useRemoteCursorResetAck(viewer: RemoteControlViewer): void {
  const cursorReset = useSyncExternalStore(viewer.subscribe, viewer.getCursorResetSnapshot);
  useLayoutEffect(() => {
    if (cursorReset !== undefined) viewer.acknowledgeCursorReset(cursorReset);
  }, [cursorReset, viewer]);
}

function clampFraction(value: number): number { return Math.max(0, Math.min(1, value)); }
function wheelAmount(delta: number): number { return Math.round(Math.max(-1_200, Math.min(1_200, delta))); }

export function useRemoteControlInput({ videoRef, viewer, touchMode, fullscreen, onReleaseFocus }: {
  videoRef: RefObject<HTMLVideoElement | null>;
  viewer?: RemoteControlViewer;
  touchMode: RemoteTouchMode;
  fullscreen: boolean;
  onReleaseFocus: () => void;
}) {
  const { t } = useI18n();
  const localCursor = useSyncExternalStore(viewer?.subscribe ?? subscribeToNoCursor, viewer?.getCursorSnapshot ?? readNoCursor);
  const surface = useRef<HTMLDivElement>(null);
  const cursorMarker = useRef<HTMLSpanElement>(null);
  const cursor = useRef({ x: 0.5, y: 0.5 });
  const pointer = useRef<RemotePointer>(undefined);
  const lastTap = useRef<{ x: number; y: number; at: number; point: RemotePosition }>(undefined);
  const keys = useRef(new Set<string>());
  const frame = useRef<number>(undefined);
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
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
    pendingMove.current = undefined;
  }, []);

  const release = useCallback(() => {
    cancelMove();
    const previous = pointer.current;
    pointer.current = undefined;
    lastTap.current = undefined;
    if (previous?.kind === 'touch') clearTimeout(previous.hold);
    if (previous?.target.hasPointerCapture?.(previous.id)) previous.target.releasePointerCapture(previous.id);
    if (keys.current.size || previous?.pressed) sendInput({ kind: 'release' });
    keys.current.clear();
  }, [cancelMove, sendInput]);

  useLayoutEffect(() => release, [fullscreen, release, touchMode]);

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
    for (const event of playbackEvents) video?.addEventListener(event, viewer.stop);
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
      timer = setInterval(() => { if (performance.now() - latestFrameAt >= 5_000) viewer.stop(); }, 1_000);
    }
    return () => {
      element?.removeEventListener('wheel', wheel);
      window.removeEventListener('blur', release);
      window.removeEventListener('resize', refreshCursor);
      for (const event of cursorEvents) video?.removeEventListener(event, refreshCursor);
      resizeObserver?.disconnect();
      for (const event of playbackEvents) video?.removeEventListener(event, viewer.stop);
      if (frameCallback !== undefined) video?.cancelVideoFrameCallback(frameCallback);
      clearInterval(timer);
    };
  }, [cancelMove, paintCursor, position, release, selectCursorInput, sendInput, videoBounds, videoRef, viewer]);

  const sendButton = (press: RemotePointer, point: RemotePosition, down: boolean) =>
    sendInput({ kind: 'button', ...point, button: press.button, down }, press.kind === 'pointer');
  const moveTo = (point: RemotePosition, updateCursor = false) => {
    const now = performance.now();
    if (now - lastMoveAt.current >= 15) {
      cancelMove();
      lastMoveAt.current = now;
      sendInput({ kind: 'move', ...point }, updateCursor);
      return;
    }
    pendingMove.current = { point, updateCursor };
    if (frame.current !== undefined) return;
    const send = (now: number) => {
      if (now - lastMoveAt.current < 15) { frame.current = requestAnimationFrame(send); return; }
      frame.current = undefined;
      const latest = pendingMove.current;
      pendingMove.current = undefined;
      if (latest) { lastMoveAt.current = now; sendInput({ kind: 'move', ...latest.point }, latest.updateCursor); }
    };
    frame.current = requestAnimationFrame(send);
  };

  const moveTouch = (press: TouchPress, x: number, y: number) => {
    const dx = x - press.x, dy = y - press.y;
    if ((!dx && !dy) || (!press.moved && Math.hypot(dx, dy) < TOUCH_SLOP)) return;
    press.moved = true;
    lastTap.current = undefined;
    clearTimeout(press.hold);
    press.hold = undefined;
    press.x = x; press.y = y;
    if (!press.relative) {
      const point = position(x, y, true);
      if (point) { placeCursor(point); moveTo(point); }
      return;
    }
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
    const relative = event.currentTarget !== surface.current;
    if (relative ? !touch || fullscreen : touch && !fullscreen) return;
    if (!event.isPrimary && event.pointerType !== 'mouse') { release(); return; }
    if (pointer.current) return;
    if (!touch) selectCursorInput('direct');
    const origin = relative ? (videoBounds() && cursorPosition()) : position(event.clientX, event.clientY);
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
      : touch ? { ...base, kind: 'touch', relative, moved: false } : { ...base, kind: 'pointer' };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* The pointer may already have ended. */ }
    pointer.current = press;
    if (event.pointerType === 'mouse') press.pressed = sendButton(press, origin, true);
    if (press.kind === 'touch' && press.button === 0) {
      press.hold = setTimeout(() => {
        press.hold = undefined;
        if (pointer.current !== press || !videoBounds()) return;
        lastTap.current = undefined;
        if (!press.relative) placeCursor(origin);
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
        if (fullscreen) placeCursor(press.origin);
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
        let clickPoint = press.relative ? point : press.origin;
        if (!press.relative && press.button === 0) {
          const previous = lastTap.current;
          const now = performance.now();
          if (previous && now - previous.at <= DOUBLE_TAP_MS && Math.hypot(press.x - previous.x, press.y - previous.y) <= DOUBLE_TAP_SLOP) {
            clickPoint = previous.point;
            lastTap.current = undefined;
          } else lastTap.current = { x: press.x, y: press.y, at: now, point: clickPoint };
        }
        if (!press.relative) placeCursor(clickPoint);
        if (sendButton(press, clickPoint, true)) sendButton(press, clickPoint, false);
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
    screen: <div {...inputHandlers} ref={surface} className="remote-control-surface" data-touch-mode={touchMode}
      data-direct-touch={fullscreen || undefined}
      onPointerEnter={event => {
        if (!pointer.current && (event.pointerType === 'mouse' || event.pointerType === 'pen')) selectCursorInput('direct');
      }}
      style={cursorStyle ? { '--remote-control-direct-cursor': cursorStyle } as CSSProperties : undefined}
      aria-label={t(fullscreen ? 'remote.fullscreenSurface' : 'remote.surface')}>
      <span ref={cursorMarker} className="remote-control-cursor" aria-hidden="true" hidden>
        {cursorShape && <RemoteCursorGlyph shape={cursorShape} />}
      </span>
    </div>,
    touchpad: fullscreen ? undefined : <div {...inputHandlers} className="remote-control-touchpad" aria-label={t('remote.touchpad')}>
      <Touchpad size={20} aria-hidden="true" /> {t('remote.touchpad')}
    </div>
  };
}
