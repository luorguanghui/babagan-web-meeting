import { REMOTE_CONTROL_MESSAGE_LIMIT, REMOTE_MOTION_MESSAGE_LIMIT } from '@meeting/contracts';

export const REMOTE_CONTROL_CHANNEL = 'babagan-remote-control-v1';
export const REMOTE_CONTROL_CHANNEL_OPTIONS = { negotiated: true, id: 24, ordered: true } as const;
export const REMOTE_MOTION_CHANNEL = 'babagan-remote-motion-v1';
export const REMOTE_MOTION_CHANNEL_OPTIONS = { negotiated: true, id: 25, ordered: false, maxRetransmits: 0 } as const;

export function createRemoteMotionChannel(pc: RTCPeerConnection): RTCDataChannel | undefined {
  try { return pc.createDataChannel(REMOTE_MOTION_CHANNEL, REMOTE_MOTION_CHANNEL_OPTIONS); }
  catch { return undefined; }
}

const REMOTE_CONTROL_SDP_ATTRIBUTE = 'a=x-babagan-remote-control:1';
const REMOTE_CURSOR_SDP_ATTRIBUTE = 'a=x-babagan-remote-cursor:1';
const REMOTE_MOTION_SDP_ATTRIBUTE = 'a=x-babagan-remote-motion:1';
const MAX_CURSOR_EPOCH = 0x7fff_ffff;
export const REMOTE_TEXT_LIMIT = 256;
export const REMOTE_CLIPBOARD_TEXT_LIMIT = 2_048;
export const REMOTE_REQUEST_TIMEOUT_MS = 30_000;
export const REMOTE_PULSE_INTERVAL_MS = 1_000;
export const REMOTE_LEASE_TIMEOUT_MS = 5_000;
export const REMOTE_CONTROL_RETRY_DELAY_MS = 2_000;
export const REMOTE_MAX_COORDINATE = 65_535;
const MAX_MESSAGE_LENGTH = 2_048;

/** Optional SDP attribute. Legacy viewers ignore it and receive no DCEP channel. */
export function advertiseRemoteControl(sdp: string): string {
  return sdp.replace(/(\r?\n)(?=m=)/, `$1${REMOTE_CONTROL_SDP_ATTRIBUTE}$1`);
}

export function hasRemoteControl(sdp: string): boolean {
  return sdp.split(/\r?\n/).includes(REMOTE_CONTROL_SDP_ATTRIBUTE);
}

export function advertiseRemoteCursor(sdp: string): string {
  return sdp.replace(/(\r?\n)(?=m=)/, `$1${REMOTE_CURSOR_SDP_ATTRIBUTE}$1`);
}

export function hasRemoteCursor(sdp: string): boolean {
  return sdp.split(/\r?\n/).includes(REMOTE_CURSOR_SDP_ATTRIBUTE);
}

export function advertiseRemoteMotion(sdp: string): string {
  return sdp.replace(/(\r?\n)(?=m=)/, (line) => line + REMOTE_MOTION_SDP_ATTRIBUTE + line);
}

export function hasRemoteMotion(sdp: string): boolean {
  return sdp.split(/\r?\n/).includes(REMOTE_MOTION_SDP_ATTRIBUTE);
}

export interface RemotePosition { x: number; y: number; }

export function isRemotePosition(value: unknown): value is RemotePosition {
  return record(value) && integer(value.x, 0, REMOTE_MAX_COORDINATE) && integer(value.y, 0, REMOTE_MAX_COORDINATE);
}
export interface RemoteMotionMessage extends RemotePosition {
  type: 'motion';
  id: string;
  sequence: number;
  /** Number of input messages that precede this position on the reliable channel. */
  after: number;
}

export type RemoteInput =
  | ({ kind: 'move' } & RemotePosition)
  | ({ kind: 'button'; button: 0 | 1 | 2; down: boolean } & RemotePosition)
  | ({ kind: 'wheel'; dx: number; dy: number } & RemotePosition)
  | { kind: 'key'; code: string; down: boolean }
  | { kind: 'text'; text: string }
  | { kind: 'release' };

/** Windows moves to these events' absolute coordinates before acting. */
export function supersedesRemoteHover(input: RemoteInput): boolean {
  return input.kind === 'wheel' || (input.kind === 'button' && input.down);
}

const endReasons = ['declined', 'busy', 'unavailable', 'timeout', 'ended'] as const;
export type RemoteEndReason = typeof endReasons[number];
const cursorShapes = ['arrow', 'text', 'wait', 'crosshair', 'hand', 'ew-resize', 'ns-resize', 'nwse-resize', 'nesw-resize',
  'move', 'not-allowed', 'progress', 'hidden'] as const;
export type RemoteCursorShape = typeof cursorShapes[number];
interface CursorModeBoundary { type: 'cursor-mode'; id: string; epoch: number; rtpTimestamp: number; }
export type RemoteCursorModeMessage = CursorModeBoundary & ({ mode: 'video' } | { mode: 'local'; shape: RemoteCursorShape });
export type RemoteClipboardRequest =
  | { type: 'clipboard-read'; id: string; requestId: string }
  | { type: 'clipboard-write'; id: string; requestId: string; text: string };
export type RemoteClipboardResult = { ok: true; text?: string } | { ok: false };
export type RemoteControlMessage =
  | { type: 'availability'; available: boolean }
  | { type: 'request' | 'cancel' | 'cancel-request' | 'granted' | 'pulse' | 'ack' | 'cursor-ready' | 'clipboard-ready'; id: string }
  | { type: 'input-timing-ready' | 'input-timing-on'; id: string }
  | { type: 'input-applied'; id: string; sequence: number }
  | { type: 'ended'; id: string; reason: RemoteEndReason }
  | { type: 'input'; id: string; event: RemoteInput }
  | RemoteClipboardRequest
  | ({ type: 'clipboard-result'; id: string; requestId: string } & RemoteClipboardResult)
  | RemoteCursorModeMessage
  | { type: 'cursor-reset' | 'cursor-reset-ack'; id: string; epoch: number }
  | { type: 'cursor-state'; id: string; epoch: number; shape: RemoteCursorShape }
  | { type: 'text-focus-probe'; id: string; sequence: number }
  | ({ type: 'text-focus'; id: string; sequence: number } & RemotePosition);

const keyCodes = /^(Key[A-Z]|Digit[0-9]|Numpad(?:[0-9]|Add|Subtract|Multiply|Divide|Decimal|Enter)|F(?:[1-9]|1[0-2])|Arrow(?:Up|Down|Left|Right)|(?:Shift|Control|Alt|Meta)(?:Left|Right)|Backspace|Tab|Enter|Escape|Space|PageUp|PageDown|Home|End|Insert|Delete|CapsLock|NumLock|ScrollLock|PrintScreen|ContextMenu|Backquote|Minus|Equal|BracketLeft|BracketRight|Backslash|IntlBackslash|Semicolon|Quote|Comma|Period|Slash)$/;
export const isRemoteKeyCode = (code: string) => keyCodes.test(code);

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(value);
}

export function parseRemoteMotionMessage(data: unknown): RemoteMotionMessage | undefined {
  if (typeof data !== 'string' || data.length > REMOTE_MOTION_MESSAGE_LIMIT) return;
  let value: unknown;
  try { value = JSON.parse(data); } catch { return; }
  if (!record(value) || Object.keys(value).length !== 6) return;
  const { type, id, sequence, after, x, y } = value;
  if (type !== 'motion' || !isId(id) || !integer(sequence, 1, Number.MAX_SAFE_INTEGER)
      || !integer(after, 0, Number.MAX_SAFE_INTEGER) || !integer(x, 0, REMOTE_MAX_COORDINATE)
      || !integer(y, 0, REMOTE_MAX_COORDINATE)) return;
  return { type, id, sequence, after, x, y };
}

export function isRemoteClipboardText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= REMOTE_CLIPBOARD_TEXT_LIMIT
    && !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value);
}

export function isRemoteCursorShape(value: unknown): value is RemoteCursorShape {
  return cursorShapes.includes(value as RemoteCursorShape);
}

function parseInput(value: unknown): RemoteInput | undefined {
  if (!record(value)) return;
  const { x, y, kind, down, button, code, text, dx, dy } = value;
  const count = Object.keys(value).length;
  if (kind === 'release' && count === 1) return { kind };
  if (kind === 'text' && count === 2 && typeof text === 'string' && text.length > 0 && text.length <= REMOTE_TEXT_LIMIT && !text.includes('\0')) return { kind, text };
  if (kind === 'key' && count === 3 && typeof code === 'string' && isRemoteKeyCode(code) && typeof down === 'boolean') return { kind, code, down };
  if (!integer(x, 0, REMOTE_MAX_COORDINATE) || !integer(y, 0, REMOTE_MAX_COORDINATE)) return;
  if (kind === 'move' && count === 3) return { kind, x, y };
  if (kind === 'button' && count === 5 && (button === 0 || button === 1 || button === 2) && typeof down === 'boolean') return { kind, button, down, x, y };
  if (kind === 'wheel' && count === 5 && integer(dx, -1_200, 1_200) && integer(dy, -1_200, 1_200) && (dx !== 0 || dy !== 0)) return { kind, dx, dy, x, y };
}

export function parseRemoteControlMessage(data: unknown): RemoteControlMessage | undefined {
  if (typeof data !== 'string' || data.length > REMOTE_CONTROL_MESSAGE_LIMIT) return;
  let value: unknown;
  try { value = JSON.parse(data); } catch { return; }
  if (!record(value)) return;
  const { type, id, available, reason } = value;
  const count = Object.keys(value).length;
  if (type === 'clipboard-read' || type === 'clipboard-write' || type === 'clipboard-result') {
    const { requestId, text, ok } = value;
    if (!isId(id) || !isId(requestId)) return;
    if (type === 'clipboard-read' && count === 3) return { type, id, requestId };
    if (type === 'clipboard-write' && count === 4 && isRemoteClipboardText(text) && text.length) return { type, id, requestId, text };
    if (type === 'clipboard-result') {
      if (count === 4 && ok === false) return { type, id, requestId, ok };
      if (ok === true && count === 4) return { type, id, requestId, ok };
      if (ok === true && count === 5 && isRemoteClipboardText(text)) return { type, id, requestId, ok, text };
    }
    return;
  }
  if (data.length > MAX_MESSAGE_LENGTH) return;
  if (type === 'availability' && count === 2 && typeof available === 'boolean') return { type, available };
  if (!isId(id)) return;
  if (count === 2 && (type === 'input-timing-ready' || type === 'input-timing-on')) return { type, id };
  if (type === 'input-applied' && count === 3 && integer(value.sequence, 1, Number.MAX_SAFE_INTEGER)) {
    return { type, id, sequence: value.sequence };
  }
  if ((type === 'text-focus-probe' || type === 'text-focus') && integer(value.sequence, 1, 0x7fff_ffff)) {
    const { sequence } = value;
    if (type === 'text-focus-probe' && count === 3) return { type, id, sequence };
    if (type === 'text-focus' && count === 5 && isRemotePosition(value)) return { type, id, sequence, x: value.x, y: value.y };
  }
  if (count === 2 && (type === 'request' || type === 'cancel' || type === 'cancel-request' || type === 'granted'
    || type === 'pulse' || type === 'ack' || type === 'cursor-ready' || type === 'clipboard-ready')) return { type, id };
  if ((type === 'cursor-reset' || type === 'cursor-reset-ack') && count === 3 && integer(value.epoch, 1, MAX_CURSOR_EPOCH)) {
    return { type, id, epoch: value.epoch };
  }
  if (type === 'ended' && count === 3 && endReasons.includes(reason as RemoteEndReason)) return { type, id, reason: reason as RemoteEndReason };
  if (type === 'input' && count === 3) {
    const event = parseInput(value.event);
    if (event) return { type, id, event };
  }
  if (type === 'cursor-mode' || type === 'cursor-state') {
    const { epoch, mode, rtpTimestamp, shape } = value;
    if (!integer(epoch, 1, MAX_CURSOR_EPOCH)) return;
    if (type === 'cursor-state' && count === 4 && isRemoteCursorShape(shape)) return { type, id, epoch, shape };
    if (type !== 'cursor-mode' || !integer(rtpTimestamp, 0, 0xffff_ffff)) return;
    if (mode === 'video' && count === 5) return { type, id, epoch, mode, rtpTimestamp };
    if (mode === 'local' && count === 6 && isRemoteCursorShape(shape)) return { type, id, epoch, mode, rtpTimestamp, shape };
  }
}

export function sendRemoteControlMessage(channel: RTCDataChannel, message: RemoteControlMessage): boolean {
  if (channel.readyState !== 'open' || channel.bufferedAmount > REMOTE_CONTROL_MESSAGE_LIMIT) return false;
  try { channel.send(JSON.stringify(message)); return true; }
  catch { return false; }
}

export type RemoteScreenBounds = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;

export function remoteScreenBounds(box: RemoteScreenBounds, videoWidth: number, videoHeight: number): RemoteScreenBounds | undefined {
  if (videoWidth <= 0 || videoHeight <= 0 || box.width <= 0 || box.height <= 0) return;
  const scale = Math.min(box.width / videoWidth, box.height / videoHeight);
  const width = videoWidth * scale, height = videoHeight * scale;
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
}

export function remotePositionFromFraction(x: number, y: number): RemotePosition {
  return { x: Math.round(Math.min(1, Math.max(0, x)) * REMOTE_MAX_COORDINATE), y: Math.round(Math.min(1, Math.max(0, y)) * REMOTE_MAX_COORDINATE) };
}

export function remoteScreenPosition(box: RemoteScreenBounds, videoWidth: number, videoHeight: number,
  clientX: number, clientY: number, clamp = false): RemotePosition | undefined {
  const bounds = remoteScreenBounds(box, videoWidth, videoHeight);
  if (!bounds) return;
  const x = (clientX - bounds.left) / bounds.width;
  const y = (clientY - bounds.top) / bounds.height;
  if (!clamp && (x < 0 || x > 1 || y < 0 || y > 1)) return;
  return remotePositionFromFraction(x, y);
}
