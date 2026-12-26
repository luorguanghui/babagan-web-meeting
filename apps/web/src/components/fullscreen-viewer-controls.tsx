import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { Shrink } from 'lucide-react';
import { useI18n } from '../i18n/i18n.js';

const IDLE_MS = 2800;

/** Only for passive viewing. A granted remote-control session owns its own
 * pointer and keyboard events, and must never wake these buttons. */
export function FullscreenViewerControls({ exitRef, onExit, pending, touch, reason, children }: {
  exitRef: RefObject<HTMLButtonElement | null>;
  onExit: () => void;
  pending: boolean;
  touch: boolean;
  reason?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const rail = useRef<HTMLDivElement>(null);
  const [idle, setIdle] = useState(false);
  useLayoutEffect(() => {
    const controls = rail.current;
    const stage = controls?.closest<HTMLElement>('.screen-stage');
    if (!stage || !controls) return;
    let timer: number | undefined;
    let usingKeyboard = false;
    const show = () => {
      clearTimeout(timer);
      setIdle(false);
      if (pending) return;
      timer = window.setTimeout(() => {
        if (usingKeyboard && controls.contains(document.activeElement)) return;
        if (!touch && controls.matches(':hover')) return;
        setIdle(true);
      }, reason ? 3400 : IDLE_MS);
    };
    const move = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      usingKeyboard = false;
      show();
    };
    const tap = (event: MouseEvent) => {
      if (pending || !(event.target instanceof Element) || event.target.closest('button, [role="dialog"]')) return;
      usingKeyboard = false;
      if (controls.dataset.state === 'idle') show();
      else { clearTimeout(timer); setIdle(true); }
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.defaultPrevented) return;
      usingKeyboard = true;
      if (controls.dataset.state === 'idle') {
        event.preventDefault();
        flushSync(show);
        exitRef.current?.focus({ preventScroll: true });
      } else show();
    };
    show();
    stage.addEventListener('pointermove', move);
    stage.addEventListener('click', tap);
    controls.addEventListener('pointerleave', move);
    document.addEventListener('keydown', key);
    window.addEventListener('resize', show);
    return () => {
      clearTimeout(timer);
      stage.removeEventListener('pointermove', move);
      stage.removeEventListener('click', tap);
      controls.removeEventListener('pointerleave', move);
      document.removeEventListener('keydown', key);
      window.removeEventListener('resize', show);
    };
  }, [exitRef, pending, reason, touch]);

  return <div className="screen-viewer-controls" ref={rail} data-state={idle ? 'idle' : 'open'} data-touch={touch || undefined}>
    <button type="button" ref={exitRef} className="screen-stage-fullscreen-exit"
      aria-label={t('screen.exitFullscreen')} title={t('screen.exitFullscreen')} onClick={onExit}>
      <Shrink size={18} strokeWidth={2} aria-hidden="true" />
    </button>
    {children}
  </div>;
}
