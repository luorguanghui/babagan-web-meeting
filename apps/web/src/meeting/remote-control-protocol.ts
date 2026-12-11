import { REMOTE_CONTROL_MESSAGE_LIMIT, REMOTE_MOTION_MESSAGE_LIMIT } from '@meeting/contracts';

export const REMOTE_CONTROL_CHANNEL = 'babagan-remote-control-v1';
export const REMOTE_CONTROL_CHANNEL_OPTIONS = { negotiated: true, id: 24, ordered: true } as const;
export const REMOTE_MOTION_CHANNEL = 'babagan-remote-motion-v1';
export const REMOTE_MOTION_CHANNEL_OPTIONS = { negotiated: true, id: 25, ordered: false, maxRetransmits: 0 } as const;

export function createRemoteMotionChannel<T>(pc: { createDataChannel(label: string, options: RTCDataChannelInit): T }): T | undefined {
  try { return pc.createDataChannel(REMOTE_MOTION_CHANNEL, REMOTE_MOTION_CHANNEL_OPTIONS); }
  catch { return undefined; }
}

const REMOTE_CONTROL_SDP_ATTRIBUTE = 'a=x-babagan-remote-control:1';
const REMOTE_CURSOR_SDP_ATTRIBUTE = 'a=x-babagan-remote-cursor:1';
const REMOTE_MOTION_SDP_ATTRIBUTE = 'a=x-babagan-remote-motion:1';
const MAX_CURSOR_EPOCH = 0x7fff_ffff;
export const REMOTE_TEXT_LIMIT = 256;
export const REMOTE_CLIPBOARD_TEXT_LIMIT = 2_048;
export const REMOTE_CLIPBOARD_INSTANT_TEXT_LIMIT = 8_192;
export const REMOTE_CHUNK_RAW_BYTES = 8_192;
export const REMOTE_CHUNK_BASE64_LIMIT = 11_200;
export const REMOTE_CLIPBOARD_MAX_BYTES = 16 * 1024 * 1024;
export const REMOTE_FILE_MAX_BYTES = 200 * 1024 * 1024;
export const REMOTE_FILE_MAX_COUNT = 32;
export const REMOTE_IDC_ARROW = 32_512;
export const REMOTE_IDC_IBEAM = 32_513;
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
const clipboardFormats = ['text/plain', 'text/html', 'image/png', 'files'] as const;
export type RemoteClipboardFormat = typeof clipboardFormats[number];
export type RemoteClipboardDataFormat = Exclude<RemoteClipboardFormat, 'files'>;
export interface RemoteClipboardFileDescriptor {
  index: number;
  name: string;
  size: number;
  lastModified?: number;
}
export interface RemoteFileOfferItem {
  fileIndex: number;
  name: string;
  size: number;
  lastModified?: number;
  mime?: string;
}
export type RemoteFileTransferMode = 'auto-save' | 'ole-drop';
export type RemoteControlMessage =
  | { type: 'availability'; available: boolean }
  | { type: 'request' | 'cancel' | 'cancel-request' | 'granted' | 'pulse' | 'ack' | 'cursor-ready' | 'clipboard-ready'; id: string }
  | { type: 'features-ready'; id: string; clipboardV2?: true; fileTransfer?: true; cursorHint?: true }
  | { type: 'input-timing-ready' | 'input-timing-on' | 'drag-motion-ready'; id: string }
  | { type: 'input-applied' | 'motion-applied'; id: string; sequence: number }
  | { type: 'ended'; id: string; reason: RemoteEndReason }
  | { type: 'input'; id: string; event: RemoteInput }
  | RemoteClipboardRequest
  | ({ type: 'clipboard-result'; id: string; requestId: string } & RemoteClipboardResult)
  | { type: 'clipboard-text-change'; id: string; seq: number; text: string }
  | { type: 'clipboard-format-list'; id: string; seq: number; formats: RemoteClipboardFormat[]; files?: RemoteClipboardFileDescriptor[] }
  | { type: 'clipboard-data-ask'; id: string; requestId: string; format: RemoteClipboardDataFormat }
  | { type: 'clipboard-data-confirm'; id: string; requestId: string; ok: boolean; totalSize?: number; format?: RemoteClipboardDataFormat }
  | { type: 'clipboard-data-block'; id: string; requestId: string; blockIndex: number; totalBlocks: number; data: string }
  | { type: 'clipboard-data-block-ack'; id: string; requestId: string; blockIndex: number }
  | { type: 'file-offer'; id: string; transferId: string; mode: RemoteFileTransferMode; x?: number; y?: number; files: RemoteFileOfferItem[] }
  | { type: 'file-accept'; id: string; transferId: string; ok: boolean; resumeOffsets?: number[]; reason?: string }
  | { type: 'file-pull-request'; id: string; transferId: string; fileIndices: number[] }
  | { type: 'file-pull-accept'; id: string; transferId: string; ok: boolean; files?: RemoteFileOfferItem[]; reason?: string }
  | { type: 'file-chunk'; id: string; transferId: string; fileIndex: number; offset: number; data: string }
  | { type: 'file-chunk-ack'; id: string; transferId: string; fileIndex: number; nextOffset: number }
  | { type: 'file-location'; id: string; transferId: string; directory: string }
  | { type: 'file-complete'; id: string; transferId: string; ok: boolean; successCount: number; totalCount: number; savedNames?: string[]; reason?: string }
  | { type: 'file-cancel'; id: string; transferId: string; reason?: string }
  | RemoteCursorModeMessage
  | { type: 'cursor-reset' | 'cursor-reset-ack'; id: string; epoch: number }
  | { type: 'cursor-state'; id: string; epoch: number; shape: RemoteCursorShape }
  | ({ type: 'cursor-hint'; id: string; cursorType: number; shape: RemoteCursorShape; locked?: boolean } & RemotePosition)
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

export function isRemoteInstantClipboardText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= REMOTE_CLIPBOARD_INSTANT_TEXT_LIMIT
    && !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value);
}

export function isSafeRemoteFileName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) return false;
  if (value.includes('\0') || value.includes('/') || value.includes('\\') || value.includes(':')) return false;
  if (value === '.' || value === '..' || value.endsWith('.') || value.endsWith(' ')) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || '<>"|?*'.includes(value[i])) return false;
  }
  const stem = value.split('.')[0].toUpperCase();
  return !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem);
}

export function isRemoteSaveDirectory(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1_024 && /^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+\\)/i.test(value)
    && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value); // eslint-disable-line no-control-regex -- Reject control characters in remote save paths.
}

function isBase64Chunk(value: unknown): value is string {
  return typeof value === 'string' && value.length <= REMOTE_CHUNK_BASE64_LIMIT
    && (value.length === 0 || /^[A-Za-z0-9+/]+={0,2}$/.test(value));
}

function isClipboardFormat(value: unknown): value is RemoteClipboardFormat {
  return clipboardFormats.includes(value as RemoteClipboardFormat);
}

function isClipboardDataFormat(value: unknown): value is RemoteClipboardDataFormat {
  return value === 'text/plain' || value === 'text/html' || value === 'image/png';
}

function parseClipboardFileDescriptors(value: unknown): RemoteClipboardFileDescriptor[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > REMOTE_FILE_MAX_COUNT) return;
  const result: RemoteClipboardFileDescriptor[] = [];
  for (const item of value) {
    if (!record(item)) return;
    const keys = Object.keys(item).length;
    if (keys !== 3 && keys !== 4) return;
    if (!integer(item.index, 0, REMOTE_FILE_MAX_COUNT - 1) || !isSafeRemoteFileName(item.name)
      || !integer(item.size, 0, REMOTE_FILE_MAX_BYTES)) return;
    if (keys === 4 && !integer(item.lastModified, 0, Number.MAX_SAFE_INTEGER)) return;
    result.push({
      index: item.index, name: item.name, size: item.size,
      ...(typeof item.lastModified === 'number' ? { lastModified: item.lastModified } : {})
    });
  }
  return result;
}

function parseFileOfferItems(value: unknown): RemoteFileOfferItem[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > REMOTE_FILE_MAX_COUNT) return;
  const result: RemoteFileOfferItem[] = [];
  for (const item of value) {
    if (!record(item)) return;
    if (!integer(item.fileIndex, 0, REMOTE_FILE_MAX_COUNT - 1) || !isSafeRemoteFileName(item.name)
      || !integer(item.size, 0, REMOTE_FILE_MAX_BYTES)) return;
    const hasLastMod = item.lastModified !== undefined;
    const hasMime = item.mime !== undefined;
    if (hasLastMod && !integer(item.lastModified, 0, Number.MAX_SAFE_INTEGER)) return;
    if (hasMime && (typeof item.mime !== 'string' || item.mime.length > 128 || item.mime.includes('\0'))) return;
    if (Object.keys(item).length !== 3 + (hasLastMod ? 1 : 0) + (hasMime ? 1 : 0)) return;
    result.push({
      fileIndex: item.fileIndex, name: item.name, size: item.size,
      ...(hasLastMod ? { lastModified: item.lastModified as number } : {}),
      ...(hasMime ? { mime: item.mime as string } : {})
    });
  }
  return result;
}

export function isRemoteCursorShape(value: unknown): value is RemoteCursorShape {
  return cursorShapes.includes(value as RemoteCursorShape);
}

export function isValidRemoteCursorType(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && (value === -1 || value === 0 || (value >= 32_512 && value <= 32_672));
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
  if (type === 'clipboard-text-change' || type === 'clipboard-format-list' || type === 'clipboard-data-ask'
    || type === 'clipboard-data-confirm' || type === 'clipboard-data-block' || type === 'clipboard-data-block-ack') {
    if (!isId(id)) return;
    if (type === 'clipboard-text-change' && count === 4 && integer(value.seq, 1, 0x7fff_ffff) && isRemoteInstantClipboardText(value.text)) {
      return { type, id, seq: value.seq, text: value.text };
    }
    if (type === 'clipboard-format-list' && (count === 4 || count === 5) && integer(value.seq, 1, 0x7fff_ffff)
      && Array.isArray(value.formats) && value.formats.length <= 8 && value.formats.every(isClipboardFormat)) {
      const files = value.files === undefined ? undefined : parseClipboardFileDescriptors(value.files);
      if (value.files !== undefined && !files) return;
      if (count === 4 && value.files !== undefined) return;
      return { type, id, seq: value.seq, formats: [...value.formats], ...(files ? { files } : {}) };
    }
    if (type === 'clipboard-data-ask' && count === 4 && isId(value.requestId) && isClipboardDataFormat(value.format)) {
      return { type, id, requestId: value.requestId, format: value.format };
    }
    if (type === 'clipboard-data-confirm' && isId(value.requestId) && typeof value.ok === 'boolean') {
      const hasSize = value.totalSize !== undefined;
      const hasFormat = value.format !== undefined;
      if (hasSize && !integer(value.totalSize, 0, REMOTE_CLIPBOARD_MAX_BYTES)) return;
      if (hasFormat && !isClipboardDataFormat(value.format)) return;
      if (count !== 4 + (hasSize ? 1 : 0) + (hasFormat ? 1 : 0)) return;
      return {
        type, id, requestId: value.requestId, ok: value.ok,
        ...(hasSize ? { totalSize: value.totalSize as number } : {}),
        ...(hasFormat ? { format: value.format as RemoteClipboardDataFormat } : {})
      };
    }
    if (type === 'clipboard-data-block' && count === 6 && isId(value.requestId)
      && integer(value.blockIndex, 0, 4_096) && integer(value.totalBlocks, 1, 4_096)
      && value.blockIndex < value.totalBlocks && isBase64Chunk(value.data)) {
      return { type, id, requestId: value.requestId, blockIndex: value.blockIndex, totalBlocks: value.totalBlocks, data: value.data };
    }
    if (type === 'clipboard-data-block-ack' && count === 4 && isId(value.requestId) && integer(value.blockIndex, 0, 4_096)) {
      return { type, id, requestId: value.requestId, blockIndex: value.blockIndex };
    }
    return;
  }
  if (type === 'file-offer' || type === 'file-accept' || type === 'file-pull-request' || type === 'file-pull-accept'
    || type === 'file-chunk' || type === 'file-chunk-ack' || type === 'file-location' || type === 'file-complete' || type === 'file-cancel') {
    if (!isId(id) || !isId(value.transferId)) return;
    const transferId = value.transferId;
    if (type === 'file-offer') {
      if (value.mode !== 'auto-save' && value.mode !== 'ole-drop') return;
      const files = parseFileOfferItems(value.files);
      if (!files) return;
      const hasX = value.x !== undefined, hasY = value.y !== undefined;
      if (hasX !== hasY) return;
      if (hasX && (!integer(value.x, 0, REMOTE_MAX_COORDINATE) || !integer(value.y, 0, REMOTE_MAX_COORDINATE))) return;
      if (count !== 5 + (hasX ? 2 : 0)) return;
      return {
        type, id, transferId, mode: value.mode, files,
        ...(hasX ? { x: value.x as number, y: value.y as number } : {})
      };
    }
    if (type === 'file-accept' && typeof value.ok === 'boolean') {
      const hasOffsets = value.resumeOffsets !== undefined;
      const hasReason = value.reason !== undefined;
      if (hasOffsets && (!Array.isArray(value.resumeOffsets) || value.resumeOffsets.length > REMOTE_FILE_MAX_COUNT
        || !value.resumeOffsets.every(item => integer(item, 0, REMOTE_FILE_MAX_BYTES)))) return;
      if (hasReason && (typeof value.reason !== 'string' || value.reason.length > 128)) return;
      if (count !== 4 + (hasOffsets ? 1 : 0) + (hasReason ? 1 : 0)) return;
      return {
        type, id, transferId, ok: value.ok,
        ...(hasOffsets ? { resumeOffsets: [...(value.resumeOffsets as number[])] } : {}),
        ...(hasReason ? { reason: value.reason as string } : {})
      };
    }
    if (type === 'file-pull-request' && count === 4 && Array.isArray(value.fileIndices)
      && value.fileIndices.length > 0 && value.fileIndices.length <= REMOTE_FILE_MAX_COUNT
      && value.fileIndices.every(item => integer(item, 0, REMOTE_FILE_MAX_COUNT - 1))) {
      return { type, id, transferId, fileIndices: [...value.fileIndices] };
    }
    if (type === 'file-pull-accept' && typeof value.ok === 'boolean') {
      const files = value.files === undefined ? undefined : parseFileOfferItems(value.files);
      if (value.files !== undefined && !files) return;
      const hasReason = value.reason !== undefined;
      if (hasReason && (typeof value.reason !== 'string' || value.reason.length > 128)) return;
      if (count !== 4 + (files ? 1 : 0) + (hasReason ? 1 : 0)) return;
      return {
        type, id, transferId, ok: value.ok,
        ...(files ? { files } : {}),
        ...(hasReason ? { reason: value.reason as string } : {})
      };
    }
    if (type === 'file-chunk' && count === 6 && integer(value.fileIndex, 0, REMOTE_FILE_MAX_COUNT - 1)
      && integer(value.offset, 0, REMOTE_FILE_MAX_BYTES) && isBase64Chunk(value.data)) {
      return { type, id, transferId, fileIndex: value.fileIndex, offset: value.offset, data: value.data };
    }
    if (type === 'file-chunk-ack' && count === 5 && integer(value.fileIndex, 0, REMOTE_FILE_MAX_COUNT - 1)
      && integer(value.nextOffset, 0, REMOTE_FILE_MAX_BYTES)) {
      return { type, id, transferId, fileIndex: value.fileIndex, nextOffset: value.nextOffset };
    }
    if (type === 'file-location' && count === 4 && isRemoteSaveDirectory(value.directory)) {
      return { type, id, transferId, directory: value.directory };
    }
    if (type === 'file-complete' && typeof value.ok === 'boolean'
      && integer(value.successCount, 0, REMOTE_FILE_MAX_COUNT) && integer(value.totalCount, 0, REMOTE_FILE_MAX_COUNT)) {
      const hasNames = value.savedNames !== undefined;
      const hasReason = value.reason !== undefined;
      if (hasNames && (!Array.isArray(value.savedNames) || value.savedNames.length > REMOTE_FILE_MAX_COUNT
        || !value.savedNames.every(isSafeRemoteFileName))) return;
      if (hasReason && (typeof value.reason !== 'string' || value.reason.length > 128)) return;
      if (count !== 6 + (hasNames ? 1 : 0) + (hasReason ? 1 : 0)) return;
      return {
        type, id, transferId, ok: value.ok, successCount: value.successCount, totalCount: value.totalCount,
        ...(hasNames ? { savedNames: [...(value.savedNames as string[])] } : {}),
        ...(hasReason ? { reason: value.reason as string } : {})
      };
    }
    if (type === 'file-cancel') {
      const hasReason = value.reason !== undefined;
      if (hasReason && (typeof value.reason !== 'string' || value.reason.length > 128)) return;
      if (count !== 3 + (hasReason ? 1 : 0)) return;
      return { type, id, transferId, ...(hasReason ? { reason: value.reason as string } : {}) };
    }
    return;
  }
  if (data.length > MAX_MESSAGE_LENGTH) return;
  if (type === 'availability' && count === 2 && typeof available === 'boolean') return { type, available };
  if (!isId(id)) return;
  if (type === 'features-ready') {
    const c2 = value.clipboardV2, ft = value.fileTransfer, ch = value.cursorHint;
    if ((c2 !== undefined && c2 !== true) || (ft !== undefined && ft !== true) || (ch !== undefined && ch !== true)) return;
    if (count !== 2 + (c2 ? 1 : 0) + (ft ? 1 : 0) + (ch ? 1 : 0)) return;
    return { type, id, ...(c2 ? { clipboardV2: true } : {}), ...(ft ? { fileTransfer: true } : {}), ...(ch ? { cursorHint: true } : {}) };
  }
  if (type === 'cursor-hint') {
    const { cursorType, shape, locked } = value;
    if (!isValidRemoteCursorType(cursorType) || !isRemoteCursorShape(shape) || !isRemotePosition(value)) return;
    const hasLocked = locked !== undefined;
    if (hasLocked && typeof locked !== 'boolean') return;
    if (count !== 6 + (hasLocked ? 1 : 0)) return;
    return { type, id, cursorType, shape, x: value.x, y: value.y, ...(hasLocked ? { locked: locked as boolean } : {}) };
  }
  if (count === 2 && (type === 'input-timing-ready' || type === 'input-timing-on' || type === 'drag-motion-ready')) return { type, id };
  if ((type === 'input-applied' || type === 'motion-applied') && count === 3 && integer(value.sequence, 1, Number.MAX_SAFE_INTEGER)) {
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

export function sendRemoteControlMessage(channel: Pick<RTCDataChannel, 'readyState' | 'bufferedAmount'> &
  { send(data: string): void }, message: RemoteControlMessage): boolean {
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

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let binary = '';
  const step = 0x2000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + step)));
  }
  return btoa(binary);
}

export function base64ToBytes(encoded: string): Uint8Array {
  if (!encoded) return new Uint8Array(0);
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
