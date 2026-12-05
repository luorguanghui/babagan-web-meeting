import { REMOTE_IDC_ARROW, REMOTE_IDC_IBEAM, REMOTE_MAX_COORDINATE, type RemotePosition } from '../meeting/remote-control-protocol.js';

export type MobileControlMode = 'touchpad' | 'direct' | 'native';

export interface CursorSemanticSnapshot {
  cursorType: number; // 32513 == IDC_IBEAM, -1 == hidden, 0 == custom
  u: number;          // normalized [0, 1]
  v: number;          // normalized [0, 1]
  locked?: boolean;
  recvTsMs: number;
}

export type LeftClickImeDecision =
  | { action: 'show-now'; u: number; v: number }
  | { action: 'wait-echo'; u: number; v: number; windowMs: number }
  | { action: 'none' };

interface PendingTapImeWindow {
  active: boolean;
  tapU: number;
  tapV: number;
  expireTsMs: number;
  tapSeq: number;
}

const DIRECT_SPATIAL_EPSILON = 0.04;
const IMMEDIATE_SPATIAL_EPSILON = 0.02;
const MIN_ECHO_WINDOW_MS = 150;
const MAX_ECHO_WINDOW_MS = 350;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function normalizedToRemotePosition(u: number, v: number): RemotePosition {
  return {
    x: Math.round(clamp(u, 0, 1) * REMOTE_MAX_COORDINATE),
    y: Math.round(clamp(v, 0, 1) * REMOTE_MAX_COORDINATE)
  };
}

/**
 * Click-edge-triggered + IDC_IBEAM-gated mobile soft keyboard controller (16 §1.3).
 * Ensures hovering over text boxes never pops up the keyboard while single taps on
 * input fields trigger immediately (0 ms in touchpad mode) or within a bounded
 * spatial-correlation echo window (direct tap mode).
 */
export class MobileImeTriggerController {
  private autoImeEnabled = true;
  private inGameRelativeMode = false;
  private lastCursor: CursorSemanticSnapshot = {
    cursorType: REMOTE_IDC_ARROW,
    u: 0.5,
    v: 0.5,
    locked: false,
    recvTsMs: 0
  };
  private pending: PendingTapImeWindow = {
    active: false,
    tapU: 0,
    tapV: 0,
    expireTsMs: 0,
    tapSeq: 0
  };

  constructor(private readonly callbacks: {
    onRequestShow: (anchorU: number, anchorV: number) => void;
    onRequestHide?: () => void;
  }) {}

  setAutoImeEnabled(enabled: boolean): void {
    this.autoImeEnabled = enabled;
    if (!enabled) this.pending.active = false;
  }

  getLastCursor(): Readonly<CursorSemanticSnapshot> {
    return this.lastCursor;
  }

  hasPendingWindow(): boolean {
    return this.pending.active;
  }

  isSuppressed(): boolean {
    return !this.autoImeEnabled || this.inGameRelativeMode || this.lastCursor.locked === true || this.lastCursor.cursorType === -1;
  }

  /** 1) Host pushed CursorShape / cursor-hint. Never pops keyboard without an active tap window. */
  onRemoteCursorShape(snap: CursorSemanticSnapshot, nowMs: number): void {
    this.lastCursor = { ...snap, recvTsMs: nowMs };
    if (snap.locked === true || snap.cursorType === -1) {
      // Hosts also hide the pointer during ordinary typing. Keep an open IME focused.
      this.pending.active = false;
      return;
    }

    if (!this.pending.active) return;
    if (nowMs > this.pending.expireTsMs) {
      this.pending.active = false;
      return;
    }

    if (snap.cursorType === REMOTE_IDC_IBEAM && !this.isSuppressed()) {
      const du = snap.u - this.pending.tapU;
      const dv = snap.v - this.pending.tapV;
      if (du * du + dv * dv <= DIRECT_SPATIAL_EPSILON * DIRECT_SPATIAL_EPSILON) {
        this.pending.active = false;
        this.callbacks.onRequestShow(snap.u, snap.v);
      }
    } else if (snap.cursorType !== REMOTE_IDC_IBEAM && snap.cursorType !== 0) {
      // Explicit non-text cursor at the clicked location cancels the wait immediately.
      this.pending.active = false;
    }
  }

  /** 2) Game / locked-mouse state change suppresses automatic IME popups. */
  onSpecialGameMouse(locked: boolean): void {
    if (locked === this.inGameRelativeMode) return;
    this.inGameRelativeMode = locked;
    if (locked) {
      this.pending.active = false;
      this.callbacks.onRequestHide?.();
    }
  }

  /** 3) Any drag, scroll, or pinch immediately invalidates the tap window (hover/drag immunity). */
  onPointerDragOrScroll(): void {
    this.pending.active = false;
  }

  /** 4) Edge-triggered evaluation on valid single left-click commit (lift within drag slop). */
  onLeftClickCommitted(mode: MobileControlMode, tapU: number, tapV: number, nowMs: number, rttMs = 60): LeftClickImeDecision {
    if (this.isSuppressed() || mode === 'native') return { action: 'none' };

    const u = clamp(tapU, 0, 1);
    const v = clamp(tapV, 0, 1);
    const windowMs = clamp(Math.round(rttMs * 2 + 80), MIN_ECHO_WINDOW_MS, MAX_ECHO_WINDOW_MS);

    if (mode === 'touchpad') {
      // Branch A: virtual pointer was already hovering over target before tap -> 0 ms synchronous trigger.
      if (this.lastCursor.cursorType === REMOTE_IDC_IBEAM) {
        this.pending.active = false;
        const anchorU = this.lastCursor.recvTsMs > 0 ? this.lastCursor.u : u;
        const anchorV = this.lastCursor.recvTsMs > 0 ? this.lastCursor.v : v;
        this.callbacks.onRequestShow(anchorU, anchorV);
        return { action: 'show-now', u: anchorU, v: anchorV };
      }
      // Also arm short echo window in case clicking activates an input whose cursor turns IBEAM right after click.
      this.pending = { active: true, tapU: u, tapV: v, expireTsMs: nowMs + windowMs, tapSeq: this.pending.tapSeq + 1 };
      return { action: 'wait-echo', u, v, windowMs };
    }

    // Branch B: direct screen tap — check if already IBEAM right at tap point, otherwise wait for host echo.
    const du = this.lastCursor.u - u;
    const dv = this.lastCursor.v - v;
    if (this.lastCursor.cursorType === REMOTE_IDC_IBEAM && this.lastCursor.recvTsMs > 0
      && (du * du + dv * dv) <= IMMEDIATE_SPATIAL_EPSILON * IMMEDIATE_SPATIAL_EPSILON) {
      this.pending.active = false;
      this.callbacks.onRequestShow(u, v);
      return { action: 'show-now', u, v };
    }

    this.pending = { active: true, tapU: u, tapV: v, expireTsMs: nowMs + windowMs, tapSeq: this.pending.tapSeq + 1 };
    return { action: 'wait-echo', u, v, windowMs };
  }

  /** 5) Manual toolbar keyboard fallback for custom-drawn controls that never request IDC_IBEAM. */
  onManualKeyboardButtonClicked(): { u: number; v: number } | undefined {
    this.pending.active = false;
    if (this.lastCursor.recvTsMs <= 0) return undefined;
    const u = this.lastCursor.u;
    const v = this.lastCursor.v;
    this.callbacks.onRequestShow(u, v);
    return { u, v };
  }

  reset(): void {
    this.pending.active = false;
    this.inGameRelativeMode = false;
    this.lastCursor = { cursorType: REMOTE_IDC_ARROW, u: 0.5, v: 0.5, locked: false, recvTsMs: 0 };
  }
}
