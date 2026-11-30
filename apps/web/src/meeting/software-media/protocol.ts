import { screenVideoBitrateBudget } from '@meeting/contracts';
import type { FragmentBurst } from './native-link-pressure.js';

export const CONTROL_LABEL = 'meeting-screen-control-v1';
export const MEDIA_LABEL = 'meeting-screen-media-v1';
export const HEADER_BYTES = 32;
export const MEDIA_DEADLINE_MS = 150;
export const NATIVE_KEYFRAME_DEADLINE_MS = 200;
export const NATIVE_KEYFRAME_RECOVERY_PROTOCOL = 'babagan-native-keyframe-repair-v1';
export const MAX_REPAIR_FRAGMENTS = 2;
export const MAX_QUEUED_VIDEO_FRAMES = Math.ceil(MEDIA_DEADLINE_MS * 60 / 1000);
const TIMED_HEADER_BYTES = HEADER_BYTES + 8;
const REORDER_GRACE_MS = 25;
const REPAIR_TIME_MS = 40;
const MAX_MESSAGE = 12 * 1024;
const MAX_FRAME = 2 * 1024 * 1024;
const MAX_AUDIO_FRAME = 64 * 1024;
export interface EncodedFrame {
  kind: 'video' | 'audio';
  id: number;
  timestampUs: number;
  keyframe: boolean;
  data: Uint8Array;
}
export interface MediaFragment extends EncodedFrame {
  generation: number;
  total: number;
  index: number;
  count: number;
  sentAtMs?: number;
}
function validUint32(value: number): boolean { return Number.isInteger(value) && value >= 0 && value <= 0xffffffff; }
export function mediaDeadlineMs(frame: Pick<EncodedFrame, 'kind' | 'keyframe'>, keyframeRecovery: boolean): number {
  return keyframeRecovery && frame.kind === 'video' && frame.keyframe ? NATIVE_KEYFRAME_DEADLINE_MS : MEDIA_DEADLINE_MS;
}
function mediaFragmentPayloadSize(maxMessageSize: number, headerBytes: number): number {
  const size = Math.min(MAX_MESSAGE, maxMessageSize === 0 ? MAX_MESSAGE : maxMessageSize);
  if (!(size > headerBytes)) throw new Error('SCTP message limit is too small');
  return Math.floor(size) - headerBytes;
}
export function framedMediaBytes(bytes: number, maxMessageSize: number, timed = false): number {
  const headerBytes = timed ? TIMED_HEADER_BYTES : HEADER_BYTES;
  return bytes + headerBytes * Math.ceil(bytes / mediaFragmentPayloadSize(maxMessageSize, headerBytes));
}
export function fragmentFrame(frame: EncodedFrame, generation: number, maxMessageSize: number, timed = false): ArrayBuffer[] {
  if (!validUint32(generation) || !validUint32(frame.id) || !Number.isSafeInteger(frame.timestampUs) || frame.timestampUs < 0 ||
    !frame.data.length || frame.data.length > (frame.kind === 'audio' ? MAX_AUDIO_FRAME : MAX_FRAME)) throw new Error('Invalid media frame');
  const headerBytes = timed ? TIMED_HEADER_BYTES : HEADER_BYTES;
  const payloadSize = mediaFragmentPayloadSize(maxMessageSize, headerBytes);
  const count = Math.ceil(frame.data.length / payloadSize);
  if (count > 256) throw new Error('Too many media fragments');
  return Array.from({ length: count }, (_, index) => {
    const data = frame.data.subarray(index * payloadSize, (index + 1) * payloadSize);
    const buffer = new ArrayBuffer(headerBytes + data.length), view = new DataView(buffer);
    view.setUint16(0, 0x534d, true);
    view.setUint8(2, timed ? 2 : 1);
    view.setUint8(3, frame.kind === 'video' ? 0 : 1);
    view.setUint32(4, generation, true);
    view.setUint32(8, frame.id, true);
    view.setFloat64(12, frame.timestampUs, true);
    view.setUint32(20, frame.data.length, true);
    view.setUint16(24, index, true);
    view.setUint16(26, count, true);
    view.setUint8(28, frame.keyframe ? 1 : 0);
    new Uint8Array(buffer, headerBytes).set(data);
    return buffer;
  });
}
export function stampMediaFragment(buffer: ArrayBuffer, sentAtMs: number): void {
  new DataView(buffer).setFloat64(HEADER_BYTES, sentAtMs, true);
}
export function parseFragment(buffer: ArrayBuffer): MediaFragment {
  if (buffer.byteLength <= HEADER_BYTES || buffer.byteLength > MAX_MESSAGE) throw new Error('Invalid media message length');
  const view = new DataView(buffer), version = view.getUint8(2), kindByte = view.getUint8(3);
  const headerBytes = version === 2 ? TIMED_HEADER_BYTES : HEADER_BYTES;
  if ((version !== 1 && version !== 2) || buffer.byteLength <= headerBytes) throw new Error('Invalid media message header');
  const sentAtMs = version === 2 ? view.getFloat64(HEADER_BYTES, true) : undefined;
  const timestampUs = view.getFloat64(12, true), total = view.getUint32(20, true), count = view.getUint16(26, true);
  const index = view.getUint16(24, true), flags = view.getUint8(28);
  if (view.getUint16(0, true) !== 0x534d || kindByte > 1 || flags > 1 ||
    view.getUint8(29) || view.getUint8(30) || view.getUint8(31) || !Number.isSafeInteger(timestampUs) || timestampUs < 0 ||
    (sentAtMs !== undefined && (!Number.isFinite(sentAtMs) || sentAtMs < 0)) ||
    !total || total > (kindByte === 1 ? MAX_AUDIO_FRAME : MAX_FRAME) || !count || count > 256 || index >= count ||
    buffer.byteLength - headerBytes > total || total < count || total > count * (MAX_MESSAGE - headerBytes)) throw new Error('Invalid media fragment');
  return { kind: kindByte === 0 ? 'video' : 'audio', id: view.getUint32(8, true), generation: view.getUint32(4, true),
    timestampUs, keyframe: flags === 1, total, index, count, sentAtMs, data: new Uint8Array(buffer, headerBytes) };
}
interface KeyframeRepair { id: number; missing: number[]; }
interface Assembly {
  first: MediaFragment; started: number; parts: Map<number, Uint8Array>; bytes: number; highestIndex: number;
  delaySum: number; timedParts: number; repairCandidate?: { missing: number[]; since: number }; repairRequested?: boolean;
}
export class FrameAssembler {
  private readonly frames = new Map<string, Assembly>();
  private readonly finished = new Map<string, boolean>();
  private minimumVideoId = 0;
  pendingBytes = 0;
  droppedFrames = 0;
  lostVideoFrames = 0;
  highestLostVideoId = -1;
  completedAfterRepair = 0;
  constructor(private readonly generation: number, private readonly keyframeRecovery = false,
    private readonly events?: { onBurst?: (burst: FragmentBurst) => void; onVideoStart?: (at: number) => void }) {}
  get pendingFrames(): number { return this.frames.size; }
  hasVideoAssembly(id: number): boolean { return this.frames.has(`video:${id}`); }
  wasVideoDropped(id: number): boolean { return this.finished.get(`video:${id}`) === true; }
  expire(now: number): void {
    for (const [key, frame] of this.frames) {
      if (now - frame.started <= mediaDeadlineMs(frame.first, this.keyframeRecovery)) continue;
      this.noteBurst(frame, now);
      this.remove(key, true);
    }
  }
  takeKeyframeRepair(now: number): KeyframeRepair | undefined {
    if (!this.keyframeRecovery) return;
    for (const frame of this.frames.values()) {
      if (frame.first.kind !== 'video' || !frame.first.keyframe || frame.repairRequested ||
        now - frame.started > NATIVE_KEYFRAME_DEADLINE_MS - REPAIR_TIME_MS) continue;
      const missing: number[] = [];
      // A higher fragment has arrived, so these were submitted even if the paced burst is still in progress.
      for (let index = 0; index < frame.highestIndex && missing.length <= MAX_REPAIR_FRAGMENTS; index++) {
        if (!frame.parts.has(index)) missing.push(index);
      }
      if (!missing.length || missing.length > MAX_REPAIR_FRAGMENTS) { frame.repairCandidate = undefined; continue; }
      const candidate = frame.repairCandidate;
      if (candidate?.missing.length !== missing.length || missing.some((index, i) => index !== candidate.missing[i])) {
        frame.repairCandidate = { missing, since: now }; continue;
      }
      if (now - candidate.since < REORDER_GRACE_MS) continue;
      frame.repairRequested = true;
      return { id: frame.first.id, missing };
    }
  }
  clear(): void { this.frames.clear(); this.finished.clear(); this.pendingBytes = 0; this.minimumVideoId = 0; }
  discardVideoBefore(id: number): void {
    this.minimumVideoId = Math.max(id, this.minimumVideoId);
    for (const [key, frame] of this.frames) {
      if (frame.first.kind === 'video' && frame.first.id < this.minimumVideoId) this.remove(key, false);
    }
  }
  private remove(key: string, dropped: boolean): void {
    const frame = this.frames.get(key);
    if (!frame) return;
    this.pendingBytes -= frame.first.total;
    this.frames.delete(key);
    this.finished.set(key, dropped);
    if (this.finished.size > 64) this.finished.delete(this.finished.keys().next().value!);
    if (dropped) {
      this.droppedFrames++;
      if (frame.first.kind === 'video') {
        this.lostVideoFrames++; this.highestLostVideoId = Math.max(this.highestLostVideoId, frame.first.id);
      }
    }
  }
  private noteBurst(frame: Assembly, at: number): void {
    if (!this.keyframeRecovery || frame.first.kind !== 'video' || frame.repairRequested ||
      !frame.timedParts || frame.timedParts !== frame.parts.size) return;
    const total = frame.highestIndex + 1;
    const missing = total - frame.parts.size;
    // A tail that never arrived could have expired in the sender's pacer before being dispatched.
    if (!missing && total < frame.first.count) return;
    this.events?.onBurst?.({ at, delayMs: frame.delaySum / frame.timedParts, missing, total });
  }
  push(buffer: ArrayBuffer, now: number): EncodedFrame | null {
    this.expire(now);
    const fragment = parseFragment(buffer);
    if (fragment.generation !== this.generation || (fragment.kind === 'video' && fragment.id < this.minimumVideoId)) return null;
    const key = `${fragment.kind}:${fragment.id}`;
    if (this.finished.has(key)) return null;
    let frame = this.frames.get(key);
    if (!frame) {
      while (this.frames.size >= 8 || this.pendingBytes + fragment.total > 8 * 1024 * 1024) {
        const oldest = this.frames.keys().next().value;
        if (oldest === undefined) return null;
        this.remove(oldest, true);
      }
      frame = { first: fragment, started: now, parts: new Map(), bytes: 0, highestIndex: 0, delaySum: 0, timedParts: 0 };
      this.frames.set(key, frame);
      this.pendingBytes += fragment.total;
      if (fragment.kind === 'video') this.events?.onVideoStart?.(now);
    }
    const first = frame.first;
    if (first.total !== fragment.total || first.count !== fragment.count || first.timestampUs !== fragment.timestampUs || first.keyframe !== fragment.keyframe) {
      this.remove(key, true); throw new Error('Conflicting media metadata');
    }
    const previous = frame.parts.get(fragment.index);
    if (previous) {
      if (previous.length !== fragment.data.length || previous.some((byte, index) => byte !== fragment.data[index])) {
        this.remove(key, true); throw new Error('Conflicting duplicate fragment');
      }
      return null;
    }
    frame.parts.set(fragment.index, fragment.data);
    frame.highestIndex = Math.max(frame.highestIndex, fragment.index);
    if (fragment.sentAtMs !== undefined) { frame.delaySum += now - fragment.sentAtMs; frame.timedParts++; }
    frame.bytes += fragment.data.length;
    if (frame.bytes > fragment.total) { this.remove(key, true); throw new Error('Media assembly overflow'); }
    if (frame.parts.size !== fragment.count) return null;
    if (frame.bytes !== fragment.total) { this.remove(key, true); throw new Error('Incomplete media length'); }
    const data = new Uint8Array(fragment.total);
    let offset = 0;
    for (let index = 0; index < fragment.count; index++) {
      const part = frame.parts.get(index)!;
      data.set(part, offset); offset += part.length;
    }
    this.noteBurst(frame, now);
    if (frame.repairRequested) this.completedAfterRepair++;
    this.remove(key, false);
    return { kind: first.kind, id: first.id, timestampUs: first.timestampUs, keyframe: first.keyframe, data };
  }
}
export function softwareBudget(selected: number, viewers: number): { videoBps: number; wireBps: number } {
  if (!Number.isSafeInteger(selected) || selected < 100000 || selected > 40000000 || !Number.isSafeInteger(viewers) || viewers < 1 || viewers > 4) {
    throw new Error('Invalid software uplink budget');
  }
  const wireBps = Math.min(selected, Math.floor(40000000 / viewers));
  const videoBps = screenVideoBitrateBudget(wireBps);
  if (videoBps < 100000) throw new Error('Insufficient wire budget for video and shared audio');
  return { wireBps, videoBps };
}
