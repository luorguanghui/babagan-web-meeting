import { ArrowLeft, X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import { useAppBack } from './use-app-back.js';

export type MeetingPanel = 'participants' | 'settings' | 'stats' | 'more' | null;

export function MeetingDrawer({
  title,
  closeLabel,
  backLabel,
  onBack,
  onClose,
  returnFocusRef,
  morePanel = false,
  exiting = false,
  modal = true,
  children
}: {
  title: string;
  closeLabel: string;
  backLabel?: string;
  onBack?: () => void;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLButtonElement | null>;
  morePanel?: boolean;
  exiting?: boolean;
  /** Stage panels do not make participants or meeting controls inert. */
  modal?: boolean;
  children: ReactNode;
}) {
  const headingId = useId();
  const drawerRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  const returnFocusRefRef = useRef(returnFocusRef);
  onCloseRef.current = onClose;
  returnFocusRefRef.current = returnFocusRef;
  const close = useCallback(() => {
    const focusTarget = returnFocusRefRef.current?.current
      ?? drawerRef.current?.closest('.screen-stage')?.querySelector<HTMLButtonElement>('.remote-control-tools-trigger, .remote-control-edge-trigger');
    onCloseRef.current();
    queueMicrotask(() => focusTarget?.focus({ preventScroll: true }));
  }, []);
  useAppBack('panel', !exiting, onBack ?? close);
  useEffect(() => {
    if (exiting) return;
    const drawer = drawerRef.current;
    const room = drawer?.closest('.meeting-room');
    const background = modal && room
      ? Array.from(room.children).filter((element) => element !== drawer && !element.classList.contains('meeting-drawer-backdrop'))
      : [];
    const priorAccessibility = background.map((element) => ({
      element, inert: element.hasAttribute('inert'), ariaHidden: element.getAttribute('aria-hidden')
    }));
    background.forEach((element) => { element.setAttribute('inert', ''); element.setAttribute('aria-hidden', 'true'); });
    closeButtonRef.current?.focus({ preventScroll: true });
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
        return;
      }
      if (!modal || event.key !== 'Tab' || !drawer) return;
      const focusable = Array.from(drawer.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), summary, [href], [tabindex]:not([tabindex="-1"])'
      )).filter((element) => {
        if (element.hidden) return false;
        // Closed disclosures keep their controls mounted but out of the tab order.
        // Check every ancestor so nested summaries cannot escape a closed parent.
        let details = element.closest('details');
        while (details) {
          const summary = details.querySelector(':scope > summary');
          if (!details.open && !summary?.contains(element)) return false;
          details = details.parentElement?.closest('details') ?? null;
        }
        return true;
      });
      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first.focus();
      }
    };
    document.addEventListener('keydown', keydown);
    return () => {
      document.removeEventListener('keydown', keydown);
      priorAccessibility.forEach(({ element, inert, ariaHidden }) => {
        if (!inert) element.removeAttribute('inert');
        if (ariaHidden === null) element.removeAttribute('aria-hidden');
        else element.setAttribute('aria-hidden', ariaHidden);
      });
    };
  }, [close, exiting, modal]);
  return <><div className={`meeting-drawer-backdrop${modal ? '' : ' meeting-stage-panel-backdrop'}`} data-state={exiting ? 'exiting' : 'open'} aria-hidden="true" onClick={exiting ? undefined : close} />
  <aside ref={drawerRef} className={`meeting-drawer${modal ? '' : ' meeting-stage-panel'}${morePanel ? ' meeting-more-panel' : ''}`} data-state={exiting ? 'exiting' : 'open'} inert={exiting || undefined} aria-hidden={exiting || undefined} role="dialog" aria-modal={!modal || exiting ? undefined : true} aria-labelledby={headingId}>
    <header className="meeting-drawer-header">
      {onBack && <button type="button" className="meeting-drawer-back" aria-label={backLabel} onClick={onBack}>
        <ArrowLeft aria-hidden="true" size={20} />
      </button>}
      <h2 id={headingId}>{title}</h2>
      <button ref={closeButtonRef} type="button" className="meeting-drawer-close" aria-label={closeLabel} onClick={close}>
        <X aria-hidden="true" size={20} />
      </button>
    </header>
    <div className="meeting-drawer-body">{children}</div>
  </aside></>;
}
