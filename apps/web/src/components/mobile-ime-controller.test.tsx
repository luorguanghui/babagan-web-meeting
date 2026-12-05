import { describe, expect, it, vi } from 'vitest';
import { REMOTE_IDC_ARROW, REMOTE_IDC_IBEAM } from '../meeting/remote-control-protocol.js';
import { MobileImeTriggerController } from './mobile-ime-controller.js';

describe('MobileImeTriggerController', () => {
  it('ignores IDC_IBEAM hover updates without an active click window (hover immunity)', () => {
    const show = vi.fn();
    const ctrl = new MobileImeTriggerController({ onRequestShow: show });
    ctrl.onRemoteCursorShape({ cursorType: REMOTE_IDC_IBEAM, u: 0.4, v: 0.8, recvTsMs: 100 }, 100);
    expect(show).not.toHaveBeenCalled();
    expect(ctrl.getLastCursor().cursorType).toBe(REMOTE_IDC_IBEAM);
  });

  it('opens immediately at 0 ms in touchpad mode when cursor is already IDC_IBEAM', () => {
    const show = vi.fn();
    const ctrl = new MobileImeTriggerController({ onRequestShow: show });
    ctrl.onRemoteCursorShape({ cursorType: REMOTE_IDC_IBEAM, u: 0.35, v: 0.82, recvTsMs: 100 }, 100);
    const decision = ctrl.onLeftClickCommitted('touchpad', 0.35, 0.82, 120, 40);
    expect(decision).toEqual({ action: 'show-now', u: 0.35, v: 0.82 });
    expect(show).toHaveBeenCalledExactlyOnceWith(0.35, 0.82);
  });

  it('uses a bounded RTT echo window with spatial correlation in direct tap mode', () => {
    const show = vi.fn();
    const ctrl = new MobileImeTriggerController({ onRequestShow: show });
    ctrl.onRemoteCursorShape({ cursorType: REMOTE_IDC_ARROW, u: 0.1, v: 0.1, recvTsMs: 50 }, 50);

    const decision = ctrl.onLeftClickCommitted('direct', 0.5, 0.8, 100, 60);
    expect(decision).toEqual({ action: 'wait-echo', u: 0.5, v: 0.8, windowMs: 200 });
    expect(show).not.toHaveBeenCalled();

    // Stale distant IDC_IBEAM packet fails spatial correlation (> 0.04) and does not trigger.
    ctrl.onRemoteCursorShape({ cursorType: REMOTE_IDC_IBEAM, u: 0.2, v: 0.2, recvTsMs: 120 }, 120);
    expect(show).not.toHaveBeenCalled();

    // Matching IDC_IBEAM packet within 0.04 opens soft keyboard anchored to host cursor.
    ctrl.onRemoteCursorShape({ cursorType: REMOTE_IDC_IBEAM, u: 0.51, v: 0.81, recvTsMs: 150 }, 150);
    expect(show).toHaveBeenCalledExactlyOnceWith(0.51, 0.81);
    expect(ctrl.hasPendingWindow()).toBe(false);
  });

  it('cancels pending window on drag/scroll, explicit non-IBEAM cursor, or timeout', () => {
    const show = vi.fn();
    const ctrl = new MobileImeTriggerController({ onRequestShow: show });

    ctrl.onLeftClickCommitted('direct', 0.5, 0.5, 100, 50);
    ctrl.onPointerDragOrScroll();
    ctrl.onRemoteCursorShape({ cursorType: REMOTE_IDC_IBEAM, u: 0.5, v: 0.5, recvTsMs: 110 }, 110);
    expect(show).not.toHaveBeenCalled();

    ctrl.onLeftClickCommitted('direct', 0.6, 0.6, 200, 50);
    ctrl.onRemoteCursorShape({ cursorType: REMOTE_IDC_ARROW, u: 0.6, v: 0.6, recvTsMs: 220 }, 220);
    expect(ctrl.hasPendingWindow()).toBe(false);

    ctrl.onLeftClickCommitted('direct', 0.7, 0.7, 300, 200); // clamped max 350ms -> expires 650
    ctrl.onRemoteCursorShape({ cursorType: REMOTE_IDC_IBEAM, u: 0.7, v: 0.7, recvTsMs: 700 }, 700);
    expect(show).not.toHaveBeenCalled();
  });

  it('suppresses automatic IME for hidden cursor and closes it only on entering game mouse mode', () => {
    const show = vi.fn();
    const hide = vi.fn();
    const ctrl = new MobileImeTriggerController({ onRequestShow: show, onRequestHide: hide });
    ctrl.onRemoteCursorShape({ cursorType: REMOTE_IDC_IBEAM, u: 0.5, v: 0.5, recvTsMs: 10 }, 10);

    ctrl.onSpecialGameMouse(true);
    ctrl.onSpecialGameMouse(true);
    expect(hide).toHaveBeenCalledOnce();
    expect(ctrl.onLeftClickCommitted('touchpad', 0.5, 0.5, 20, 40)).toEqual({ action: 'none' });
    expect(show).not.toHaveBeenCalled();

    ctrl.onSpecialGameMouse(false);
    ctrl.onRemoteCursorShape({ cursorType: -1, u: 0.5, v: 0.5, locked: true, recvTsMs: 30 }, 30);
    expect(hide).toHaveBeenCalledOnce();
    expect(ctrl.onLeftClickCommitted('touchpad', 0.5, 0.5, 40, 40)).toEqual({ action: 'none' });
  });
});
