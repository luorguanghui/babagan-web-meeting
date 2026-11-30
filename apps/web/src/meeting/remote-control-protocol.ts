export const REMOTE_CONTROL_CHANNEL = 'babagan-remote-control-v1';
export const REMOTE_CONTROL_CHANNEL_OPTIONS = { negotiated: true, id: 24, ordered: true } as const;
const REMOTE_CONTROL_SDP_ATTRIBUTE = 'a=x-babagan-remote-control:1';
export const REMOTE_TEXT_LIMIT = 256;
export const REMOTE_REQUEST_TIMEOUT_MS = 30_000;
export const REMOTE_PULSE_INTERVAL_MS = 1_000;
export const REMOTE_LEASE_TIMEOUT_MS = 5_000;
export const REMOTE_MAX_COORDINATE = 65_535;
export const REMOTE_MAX_RELATIVE_DELTA = 2_048;
const MAX_MESSAGE_LENGTH = 2_048;

/** Optional SDP attribute. Legacy viewers ignore it and receive no DCEP channel. */
export function advertiseRemoteControl(sdp: string): string {
  return sdp.replace(/(\r?\n)(?=m=)/, `$1${REMOTE_CONTROL_SDP_ATTRIBUTE}$1`);
}

export function hasRemoteControl(sdp: string): boolean {
  return sdp.split(/\r?\n/).includes(REMOTE_CONTROL_SDP_ATTRIBUTE);
}

export interface RemotePosition { x: number; y: number; }
export type RemoteRelativeInput =
  | { kind: 'move-relative'; dx: number; dy: number }
  | { kind: 'button-relative'; button: 0 | 1 | 2; down: boolean }
  | { kind: 'wheel-relative'; dx: number; dy: number };
export type RemoteInput =
  | ({ kind: 'move' } & RemotePosition)
  | ({ kind: 'button'; button: 0 | 1 | 2; down: boolean } & RemotePosition)
  | ({ kind: 'wheel'; dx: number; dy: number } & RemotePosition)
  | { kind: 'key'; code: string; down: boolean }
  | { kind: 'text'; text: string }
  | { kind: 'release' }
  | RemoteRelativeInput;

export function isRelativeInput(event: RemoteInput): event is RemoteRelativeInput {
  return event.kind === 'move-relative' || event.kind === 'button-relative' || event.kind === 'wheel-relative';
}

/** Windows moves to these events' absolute coordinates before acting. */
export function supersedesRemoteHover(input: RemoteInput): boolean {
  return input.kind === 'wheel' || (input.kind === 'button' && input.down);
}

const endReasons = ['declined', 'busy', 'unavailable', 'timeout', 'ended'] as const;
export type RemoteEndReason = typeof endReasons[number];
export type RemotePointerMode = 'absolute' | 'relative';
export function isRemotePointerMode(value: unknown): value is RemotePointerMode { return value === 'absolute' || value === 'relative'; }

export type RemoteControlMessage =
  | { type: 'availability'; available: boolean }
  | { type: 'request' | 'cancel' | 'granted' | 'relative-pointer' | 'pulse' | 'ack'; id: string }
  | { type: 'ended'; id: string; reason: RemoteEndReason }
  | { type: 'pointer-mode'; id: string; mode: RemotePointerMode }
  | { type: 'input'; id: string; event: RemoteInput };

const keyCodes = /^(Key[A-Z]|Digit[0-9]|Numpad(?:[0-9]|Add|Subtract|Multiply|Divide|Decimal|Enter)|F(?:[1-9]|1[0-2])|Arrow(?:Up|Down|Left|Right)|(?:Shift|Control|Alt|Meta)(?:Left|Right)|Backspace|Tab|Enter|Escape|Space|PageUp|PageDown|Home|End|Insert|Delete|CapsLock|NumLock|ScrollLock|PrintScreen|ContextMenu|Backquote|Minus|Equal|BracketLeft|BracketRight|Backslash|IntlBackslash|Semicolon|Quote|Comma|Period|Slash)$/;
export const isRemoteKeyCode = (code: string) => keyCodes.test(code);

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function parseInput(value: unknown): RemoteInput | undefined {
  if (!record(value)) return;
  const { x, y, kind, down, button, code, text, dx, dy } = value;
  const count = Object.keys(value).length;
  if (kind === 'release' && count === 1) return { kind };
  if (kind === 'text' && count === 2 && typeof text === 'string' && text.length > 0 && text.length <= REMOTE_TEXT_LIMIT && !text.includes('\0')) return { kind, text };
  if (kind === 'key' && count === 3 && typeof code === 'string' && isRemoteKeyCode(code) && typeof down === 'boolean') return { kind, code, down };
  const validButton = button === 0 || button === 1 || button === 2;
  const validWheel = integer(dx, -1_200, 1_200) && integer(dy, -1_200, 1_200) && (dx !== 0 || dy !== 0);
  if (kind === 'move-relative' && count === 3 && integer(dx, -REMOTE_MAX_RELATIVE_DELTA, REMOTE_MAX_RELATIVE_DELTA)
    && integer(dy, -REMOTE_MAX_RELATIVE_DELTA, REMOTE_MAX_RELATIVE_DELTA) && (dx !== 0 || dy !== 0)) return { kind, dx, dy };
  if (kind === 'button-relative' && count === 3 && validButton && typeof down === 'boolean') return { kind, button, down };
  if (kind === 'wheel-relative' && count === 3 && validWheel) return { kind, dx, dy };
  if (!integer(x, 0, REMOTE_MAX_COORDINATE) || !integer(y, 0, REMOTE_MAX_COORDINATE)) return;
  if (kind === 'move' && count === 3) return { kind, x, y };
  if (kind === 'button' && count === 5 && validButton && typeof down === 'boolean') return { kind, button, down, x, y };
  if (kind === 'wheel' && count === 5 && validWheel) return { kind, dx, dy, x, y };
}

export function parseRemoteControlMessage(data: unknown): RemoteControlMessage | undefined {
  if (typeof data !== 'string' || data.length > MAX_MESSAGE_LENGTH) return;
  let value: unknown;
  try { value = JSON.parse(data); } catch { return; }
  if (!record(value)) return;
  const { type, id, available, reason } = value;
  const count = Object.keys(value).length;
  if (type === 'availability' && count === 2 && typeof available === 'boolean') return { type, available };
  if (typeof id !== 'string' || !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(id)) return;
  if (count === 2 && (type === 'request' || type === 'cancel' || type === 'granted' || type === 'relative-pointer' || type === 'pulse' || type === 'ack')) return { type, id };
  if (type === 'ended' && count === 3 && endReasons.includes(reason as RemoteEndReason)) return { type, id, reason: reason as RemoteEndReason };
  if (type === 'pointer-mode' && count === 3 && isRemotePointerMode(value.mode)) return { type, id, mode: value.mode };
  if (type === 'input' && count === 3) {
    const event = parseInput(value.event);
    if (event) return { type, id, event };
  }
}

export function sendRemoteControlMessage(channel: RTCDataChannel, message: RemoteControlMessage): boolean {
  if (channel.readyState !== 'open' || channel.bufferedAmount > 16_384) return false;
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
