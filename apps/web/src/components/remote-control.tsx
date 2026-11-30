import { useCallback, useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type PointerEvent, type ReactNode, type RefObject } from 'react';
import { Keyboard, MousePointer2, MoveVertical, Pointer, Touchpad } from 'lucide-react';

import { useI18n, type MessageKey } from '../i18n/i18n.js';
import type { RemoteControlHostStatus } from '../meeting/remote-control-host.js';
import { isRemoteKeyCode, remotePositionFromFraction, remoteScreenBounds, remoteScreenPosition, REMOTE_MAX_COORDINATE, REMOTE_MAX_RELATIVE_DELTA, REMOTE_TEXT_LIMIT,
  type RemoteEndReason, type RemoteInput, type RemotePointerMode, type RemotePosition, type RemoteScreenBounds } from '../meeting/remote-control-protocol.js';
import type { RemoteControlViewer, RemoteControlViewerStatus } from '../meeting/remote-control-viewer.js';
import './remote-control.css';

export type RemoteTouchMode = 'pointer' | 'right' | 'scroll';
type RemotePointerPreference = 'auto' | 'desktop' | 'game';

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

export function RemoteControlBar({ viewer, status, touchMode, onTouchMode, stopRef, touchpad, relative, toggleRelative, pointerLockFailed,
  pointerPreference, onPointerPreference }: {
  viewer: RemoteControlViewer;
  status: RemoteControlViewerStatus;
  touchMode: RemoteTouchMode;
  onTouchMode: (mode: RemoteTouchMode) => void;
  stopRef: RefObject<HTMLButtonElement | null>;
  touchpad?: ReactNode;
  relative?: boolean;
  toggleRelative?: () => void;
  pointerLockFailed?: boolean;
  pointerPreference?: RemotePointerPreference;
  onPointerPreference?: (mode: RemotePointerPreference) => void;
}) {
  const { t } = useI18n();
  const [keyboard, setKeyboard] = useState(false);
  const [text, setText] = useState('');
  const [textSent, setTextSent] = useState(false);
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
      {status.pointerMode ? <label className="remote-control-mouse-mode">
        {t('remote.mouseMode')}
        <select value={pointerPreference ?? 'auto'} title={pointerPreference === 'game' ? t('remote.gameMouseHint') : undefined}
          onChange={event => onPointerPreference?.(event.currentTarget.value as RemotePointerPreference)}>
          <option value="auto">{t(status.pointerMode === 'relative' ? 'remote.mouseAutoGame' : 'remote.mouseAutoDesktop')}</option>
          <option value="desktop">{t('remote.mouseDesktop')}</option>
          <option value="game">{t('remote.gameMouse')}</option>
        </select>
      </label> : status.relativePointer && <button type="button" className="secondary" aria-pressed={relative}
        title={t('remote.gameMouseHint')} onClick={toggleRelative}>{t('remote.gameMouse')}</button>}
      <button type="button" className="secondary remote-control-touch" aria-pressed={touchMode === 'right'} onClick={() => onTouchMode(touchMode === 'right' ? 'pointer' : 'right')}><Pointer size={16} aria-hidden="true" />{t('remote.rightClick')}</button>
      <button type="button" className="secondary remote-control-touch" aria-pressed={touchMode === 'scroll'} onClick={() => onTouchMode(touchMode === 'scroll' ? 'pointer' : 'scroll')}><MoveVertical size={16} aria-hidden="true" />{t('remote.scroll')}</button>
      <button type="button" className="secondary" aria-expanded={keyboard} onClick={() => setKeyboard(current => !current)}><Keyboard size={17} aria-hidden="true" />{t('remote.keyboard')}</button>
      <button ref={stopRef} type="button" className="danger" onClick={viewer.stop}>{t('remote.stop')}</button>
    </div>
    {pointerLockFailed && <p role="status">{t('remote.gameMouseFailed')}</p>}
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
  origin?: RemotePosition;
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

function clampFraction(value: number): number { return Math.max(0, Math.min(1, value)); }
function wheelAmount(delta: number): number { return Math.round(Math.max(-1_200, Math.min(1_200, delta))); }

export function useRemoteControlInput({ videoRef, viewer, touchMode, fullscreen, onReleaseFocus, relativePointer = false, hostPointerMode }: {
  videoRef: RefObject<HTMLVideoElement | null>;
  viewer?: RemoteControlViewer;
  touchMode: RemoteTouchMode;
  fullscreen: boolean;
  onReleaseFocus: () => void;
  relativePointer?: boolean;
  hostPointerMode?: RemotePointerMode;
}) {
  const { t } = useI18n();
  const surface = useRef<HTMLDivElement>(null);
  const cursorMarker = useRef<HTMLSpanElement>(null);
  const cursor = useRef({ x: 0.5, y: 0.5 });
  const pointer = useRef<RemotePointer>(undefined);
  const lastTap = useRef<{ x: number; y: number; at: number; point: RemotePosition }>(undefined);
  const keys = useRef(new Set<string>());
  const lockedButtons = useRef(new Set<number>());
  const lockTrigger = useRef<number>(undefined);
  const frame = useRef<number>(undefined);
  const pendingMove = useRef<{ point: RemotePosition; updateCursor: boolean }>(undefined);
  const pendingRelative = useRef({ dx: 0, dy: 0 });
  const pendingLock = useRef<HTMLDivElement>(undefined);
  const autoCapture = useRef<number>(undefined);
  const lastMoveAt = useRef(-Infinity);
  const [pointerPreference, choosePointerPreference] = useState<RemotePointerPreference>('auto');
  const [pointerLockFailed, setPointerLockFailed] = useState(false);
  const automaticRelative = pointerPreference === 'auto' && hostPointerMode === 'relative';
  const relative = Boolean(viewer && relativePointer && (pointerPreference === 'game' || automaticRelative));
  const previousFormat = useRef(relative);

  const clearPointerLock = useCallback(() => {
    pendingLock.current = undefined;
    lockTrigger.current = undefined;
    if (surface.current && document.pointerLockElement === surface.current) document.exitPointerLock();
  }, []);

  const exitRelative = useCallback(() => {
    clearPointerLock();
    choosePointerPreference(current => current === 'game' ? 'desktop' : current);
  }, [clearPointerLock]);

  const failPointerLock = useCallback(() => {
    if (!pendingLock.current) return;
    setPointerLockFailed(true);
    exitRelative();
  }, [exitRelative]);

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
    marker.hidden = !bounds;
    if (!bounds) return;
    const surfaceBounds = element.getBoundingClientRect();
    const x = bounds.left - surfaceBounds.left + cursor.current.x * bounds.width;
    const y = bounds.top - surfaceBounds.top + cursor.current.y * bounds.height;
    marker.style.transform = `translate(${x}px, ${y}px)`;
  }, []);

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
    pendingRelative.current = { dx: 0, dy: 0 };
  }, []);

  const release = useCallback(() => {
    cancelMove();
    const previous = pointer.current;
    pointer.current = undefined;
    lastTap.current = undefined;
    if (previous?.kind === 'touch') clearTimeout(previous.hold);
    if (previous?.target.hasPointerCapture?.(previous.id)) previous.target.releasePointerCapture(previous.id);
    if (keys.current.size || lockedButtons.current.size || previous?.pressed) sendInput({ kind: 'release' });
    keys.current.clear();
    lockedButtons.current.clear();
    const capture = autoCapture.current;
    autoCapture.current = undefined;
    if (capture !== undefined && surface.current?.hasPointerCapture?.(capture)) surface.current.releasePointerCapture(capture);
  }, [cancelMove, sendInput]);

  const flushRelative = useCallback(() => {
    const { dx, dy } = pendingRelative.current;
    if (!dx && !dy) return;
    cancelMove();
    lastMoveAt.current = performance.now();
    const x = Math.round(dx), y = Math.round(dy);
    if (x || y) sendInput({ kind: 'move-relative', dx: x, dy: y });
  }, [cancelMove, sendInput]);

  const setPointerPreference = (mode: RemotePointerPreference) => {
    if (!viewer || !relativePointer) return;
    viewer.discardPendingMove();
    release();
    setPointerLockFailed(false);
    if (mode !== 'game') clearPointerLock();
    choosePointerPreference(mode);
    if (mode === 'game') surface.current?.focus({ preventScroll: true });
  };
  const toggleRelative = () => setPointerPreference(relative ? 'desktop' : 'game');

  useLayoutEffect(() => release, [fullscreen, release, touchMode]);
  useLayoutEffect(() => {
    if (previousFormat.current === relative) return;
    previousFormat.current = relative;
    viewer?.discardPendingMove();
    release();
  }, [relative, release, viewer]);
  useLayoutEffect(() => {
    if (!viewer || !relativePointer) {
      clearPointerLock();
      choosePointerPreference('auto');
      setPointerLockFailed(false);
    }
  }, [clearPointerLock, relativePointer, viewer]);
  useEffect(() => { if (viewer) surface.current?.focus({ preventScroll: true }); }, [viewer]);

  useEffect(() => {
    const element = surface.current;
    if (!viewer || !element) return;
    let locked = false;
    const lockChanged = () => {
      if (document.pointerLockElement === element) {
        const requested = pendingLock.current === element;
        pendingLock.current = undefined;
        if ((requested || locked) && element.dataset.relativePointer === 'true') locked = true;
        else document.exitPointerLock();
      } else if (locked) {
        locked = false;
        exitRelative();
      }
    };
    const blur = () => { if (locked) exitRelative(); };
    document.addEventListener('pointerlockchange', lockChanged);
    document.addEventListener('pointerlockerror', failPointerLock);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('blur', blur);
      document.removeEventListener('pointerlockchange', lockChanged);
      document.removeEventListener('pointerlockerror', failPointerLock);
      pendingLock.current = undefined;
      if (document.pointerLockElement === element) document.exitPointerLock();
    };
  }, [exitRelative, failPointerLock, viewer]);

  const receivesRelativeMouse = useCallback((target: HTMLDivElement) =>
    relative && target === surface.current && (automaticRelative || document.pointerLockElement === target),
  [automaticRelative, relative]);

  useEffect(() => {
    if (!viewer) { cursor.current = { x: 0.5, y: 0.5 }; return; }
    const element = surface.current;
    const video = videoRef.current;
    const wheel = (event: WheelEvent) => {
      const point = position(event.clientX, event.clientY);
      if (relative ? !element || !receivesRelativeMouse(element) || !videoBounds() || (automaticRelative && !point) : !point) return;
      event.preventDefault();
      const multiplier = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 120 : 1;
      const dx = wheelAmount(event.deltaX * multiplier), dy = wheelAmount(event.deltaY * multiplier);
      if (dx || dy) {
        flushRelative();
        cancelMove();
        if (relative) sendInput({ kind: 'wheel-relative', dx, dy });
        else if (point) sendInput({ kind: 'wheel', ...point, dx, dy }, true);
      }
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
    window.addEventListener('blur', release);
    const playbackEvents = ['pause', 'emptied', 'ended'];
    for (const event of playbackEvents) video?.addEventListener(event, viewer.stop);
    let frameCallback: number | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    if (video && typeof video.requestVideoFrameCallback === 'function') {
      let latestFrameAt = performance.now();
      const watchFrame = () => { latestFrameAt = performance.now(); frameCallback = video.requestVideoFrameCallback(watchFrame); };
      frameCallback = video.requestVideoFrameCallback(watchFrame);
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
  }, [automaticRelative, cancelMove, flushRelative, paintCursor, position, receivesRelativeMouse, relative, release, sendInput, videoBounds, videoRef, viewer]);

  const sendButton = (press: RemotePointer, point: RemotePosition | undefined, down: boolean) => {
    const button = press.button;
    if (press.origin) return sendInput({ kind: 'button', ...(point ?? press.origin), button, down }, press.kind === 'pointer');
    flushRelative();
    return sendInput({ kind: 'button-relative', button, down });
  };

  const moveBy = (dx: number, dy: number) => {
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || (!dx && !dy)) return;
    const clamp = (pixels: number) => Math.max(-REMOTE_MAX_RELATIVE_DELTA, Math.min(REMOTE_MAX_RELATIVE_DELTA, pixels));
    const pending = pendingRelative.current;
    pending.dx = clamp(pending.dx + dx);
    pending.dy = clamp(pending.dy + dy);
    if (performance.now() - lastMoveAt.current >= 15) { flushRelative(); return; }
    if (frame.current !== undefined) return;
    const send = (now: number) => {
      if (now - lastMoveAt.current < 15) { frame.current = requestAnimationFrame(send); return; }
      frame.current = undefined;
      flushRelative();
    };
    frame.current = requestAnimationFrame(send);
  };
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
    if (!press.origin) {
      const bounds = videoBounds();
      const video = playableVideo();
      if (bounds && video) {
        const scale = relative ? 1 : video.videoWidth / bounds.width;
        moveBy(dx * scale, dy * scale);
      }
      return;
    }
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
    const onPad = event.currentTarget !== surface.current;
    if (onPad ? !touch || fullscreen : touch && !fullscreen) return;
    if (!event.isPrimary && event.pointerType !== 'mouse') { release(); return; }
    if (pointer.current) return;
    const nativeRelative = relative || (relativePointer && onPad);
    const origin = nativeRelative ? undefined : onPad ? (videoBounds() && cursorPosition()) : position(event.clientX, event.clientY);
    if ((nativeRelative ? !videoBounds() : !origin) || event.button < 0 || event.button > 2) return;
    const target = event.currentTarget;
    if (relative && event.pointerType === 'mouse') {
      if (automaticRelative) {
        if (!position(event.clientX, event.clientY)) return;
        target.focus({ preventScroll: true });
        try {
          target.setPointerCapture(event.pointerId);
          autoCapture.current = event.pointerId;
        } catch { /* Mouse-up is still delivered over the surface. */ }
        return;
      }
      if (document.pointerLockElement === target) return;
      if (event.button !== 0 || !position(event.clientX, event.clientY)) return;
      target.focus({ preventScroll: true });
      if (pendingLock.current) return;
      pendingLock.current = target;
      lockTrigger.current = event.button;
      if (!target.requestPointerLock) { failPointerLock(); return; }
      try { target.requestPointerLock()?.catch(failPointerLock); } catch { failPointerLock(); }
      return;
    }
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    if (surface.current) {
      const pointerType = touch ? 'touch' : 'direct';
      if (surface.current.dataset.pointer !== pointerType) {
        surface.current.dataset.pointer = pointerType;
        if (touch) paintCursor(videoBounds());
      }
    }
    cancelMove();
    const mode = touch ? touchMode : 'pointer';
    const base: PointerPress = {
      id: event.pointerId, target: event.currentTarget, button: mode === 'right' ? 2 : event.button as 0 | 1 | 2,
      origin, x: event.clientX, y: event.clientY, pressed: false
    };
    const press: RemotePointer = mode === 'scroll' ? { ...base, kind: 'scroll' }
      : touch ? { ...base, kind: 'touch', relative: onPad || nativeRelative, moved: false } : { ...base, kind: 'pointer' };
    if (document.pointerLockElement !== target) {
      try { target.setPointerCapture(event.pointerId); } catch { /* The pointer may already have ended. */ }
    }
    pointer.current = press;
    if (event.pointerType === 'mouse') press.pressed = sendButton(press, origin, true);
    if (press.kind === 'touch' && press.button === 0) {
      press.hold = setTimeout(() => {
        press.hold = undefined;
        if (pointer.current !== press || !videoBounds()) return;
        lastTap.current = undefined;
        if (!press.relative && origin) placeCursor(origin);
        press.pressed = sendButton(press, origin, true);
      }, TOUCH_HOLD_MS);
    }
  };

  const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const press = pointer.current;
    if (!press && (event.pointerType !== 'mouse' || event.currentTarget !== surface.current || event.currentTarget !== document.activeElement)) return;
    if (press && (press.id !== event.pointerId || press.target !== event.currentTarget)) return;
    if (press?.kind === 'touch') {
      moveTouch(press, event.clientX, event.clientY);
      return;
    }
    if (press?.kind === 'scroll') {
      if (!videoBounds()) return;
      const dx = wheelAmount((press.x - event.clientX) * 2.5), dy = wheelAmount((press.y - event.clientY) * 2.5);
      if (dx || dy) {
        press.x = event.clientX; press.y = event.clientY;
        if (press.origin && fullscreen) placeCursor(press.origin);
        sendInput(press.origin ? { kind: 'wheel', ...press.origin, dx, dy } : { kind: 'wheel-relative', dx, dy });
      }
      return;
    }
    if (relative) return;
    const point = position(event.clientX, event.clientY, Boolean(press));
    if (!point) return;
    event.currentTarget.dataset.pointer = 'direct';
    if (press && !press.pressed) {
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < TOUCH_SLOP) return;
      press.pressed = sendButton(press, press.origin, true);
    }
    moveTo(point, true);
  };

  const pointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (autoCapture.current === event.pointerId) autoCapture.current = undefined;
    const press = pointer.current;
    if (!press || press.id !== event.pointerId || press.target !== event.currentTarget) return;
    pointer.current = undefined;
    if (press.kind === 'touch') {
      clearTimeout(press.hold);
      moveTouch(press, event.clientX, event.clientY);
      if (!press.origin) {
        flushRelative();
        if (press.pressed) sendButton(press, undefined, false);
        else if (!press.moved && videoBounds() && sendButton(press, undefined, true)) sendButton(press, undefined, false);
        return;
      }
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
    if (!press.origin && press.kind === 'pointer') {
      if (press.pressed) sendButton(press, undefined, false);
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
    flushRelative();
    const input: RemoteInput = { kind: 'key', code, down };
    if (sendInput(input)) {
      if (down) keys.current.add(code); else keys.current.delete(code);
    }
  };

  const relativeMouseButton = (target: HTMLDivElement, button: number, down: boolean, x: number, y: number) => {
    if (button === lockTrigger.current) {
      if (!down) lockTrigger.current = undefined;
      return;
    }
    if (!receivesRelativeMouse(target) || (button !== 0 && button !== 1 && button !== 2)) return;
    const held = lockedButtons.current;
    if (down === held.has(button) || (down && (!videoBounds() || (automaticRelative && !position(x, y))))) return;
    flushRelative();
    if (!sendInput({ kind: 'button-relative', button, down })) return;
    if (down) held.add(button); else held.delete(button);
  };

  if (!viewer) return {};
  const inputHandlers: HTMLAttributes<HTMLDivElement> = {
    role: 'application', tabIndex: 0,
    onPointerDown: pointerDown, onPointerMove: pointerMove, onPointerUp: pointerUp,
    onMouseDown: event => relativeMouseButton(event.currentTarget, event.button, true, event.clientX, event.clientY),
    onMouseUp: event => relativeMouseButton(event.currentTarget, event.button, false, event.clientX, event.clientY),
    onMouseMove: event => {
      if (receivesRelativeMouse(event.currentTarget) && videoBounds() && (!automaticRelative || position(event.clientX, event.clientY))) {
        moveBy(event.movementX, event.movementY);
      }
    },
    onPointerCancel: release, onLostPointerCapture: event => {
      if (pointer.current?.id === event.pointerId || autoCapture.current === event.pointerId) release();
    },
    onBlur: release, onContextMenu: event => event.preventDefault(),
    onKeyDown: event => {
      if (event.code === 'Escape' && (event.shiftKey || (relative && document.pointerLockElement === event.currentTarget))) {
        event.preventDefault(); release(); exitRelative(); onReleaseFocus(); return;
      }
      if (event.nativeEvent.isComposing || !isRemoteKeyCode(event.code)) return;
      event.preventDefault(); event.stopPropagation(); sendKey(event.code, true);
    }, onKeyUp: event => {
      if (!keys.current.has(event.code)) return;
      event.preventDefault(); event.stopPropagation(); sendKey(event.code, false);
    }
  };
  return {
    relative, toggleRelative, pointerLockFailed, pointerPreference, setPointerPreference,
    screen: <div {...inputHandlers} ref={surface} className="remote-control-surface" data-touch-mode={touchMode}
      data-native-cursor={relativePointer || undefined} data-relative-pointer={relative || undefined}
      data-direct-touch={fullscreen || undefined} aria-label={t(fullscreen ? 'remote.fullscreenSurface' : 'remote.surface')}>
      {!relativePointer && <span ref={cursorMarker} className="remote-control-cursor" aria-hidden="true" hidden>
        <MousePointer2 size={24} strokeWidth={1.75} />
      </span>}
    </div>,
    touchpad: fullscreen ? undefined : <div {...inputHandlers} className="remote-control-touchpad" aria-label={t('remote.touchpad')}>
      <Touchpad size={20} aria-hidden="true" /> {t('remote.touchpad')}
    </div>
  };
}
