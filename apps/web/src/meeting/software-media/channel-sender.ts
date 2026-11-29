import { fragmentFrame, MAX_QUEUED_VIDEO_FRAMES, MAX_REPAIR_FRAGMENTS, MEDIA_DEADLINE_MS, mediaDeadlineMs,
  stampMediaFragment, type EncodedFrame } from './protocol.js';
interface Channel { readyState: RTCDataChannelState; bufferedAmount: number; send(data: ArrayBuffer): void; }
interface Pending { frame: EncodedFrame; deadline: number; finish: (sent: boolean) => void; }
interface CachedKeyframe { id: number; deadline: number; fragments: ArrayBuffer[]; submitted: number; repairQueued: boolean; }
interface PendingRepair {
  frame: CachedKeyframe; fragments: ArrayBuffer[]; allowed: () => boolean; finish: (sent: boolean) => void;
}
const wireOverhead = 1.12;
const nativeTimerCreditMs = 20;
export function minimumMediaWireBps(bytes: number, deadlineMs = MEDIA_DEADLINE_MS): number {
  return bytes * wireOverhead * 8000 / deadlineMs;
}
export function fitsMediaDeadline(bytes: number, wireBps: number, deadlineMs = MEDIA_DEADLINE_MS): boolean {
  return minimumMediaWireBps(bytes, deadlineMs) <= wireBps;
}
export class ChannelSender {
  private readonly queue: Pending[] = [];
  private running = false;
  private closed = false;
  private nextSendAt = 0;
  private keyframeRecovery = false;
  private cachedKeyframe?: CachedKeyframe;
  private pendingRepair?: PendingRepair;
  sentBytes = 0;
  droppedFrames = 0;
  resentFragments = 0;
  constructor(private readonly channel: Channel, private readonly generation: number,
    private readonly maxMessageSize: () => number, private wireBps: number,
    private readonly clock = { now: () => performance.now(), sleep: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)) }) {}
  setBitrate(bps: number): void {
    if (!Number.isFinite(bps) || bps <= 0) throw new Error('Invalid channel bitrate');
    if (bps === this.wireBps) return;
    const now = this.clock.now();
    if (this.nextSendAt > now) this.nextSendAt = now + (this.nextSendAt - now) * this.wireBps / bps;
    this.wireBps = bps;
  }
  enableKeyframeRecovery(): void { this.keyframeRecovery = true; }
  close(): void {
    this.closed = true;
    this.cachedKeyframe = undefined;
    this.pendingRepair?.finish(false);
    this.pendingRepair = undefined;
    for (const pending of this.queue.splice(0)) pending.finish(false);
  }
  send(frame: EncodedFrame): Promise<boolean> {
    if (this.closed || this.channel.readyState !== 'open') return Promise.resolve(false);
    const deadlineMs = mediaDeadlineMs(frame, this.keyframeRecovery);
    if (!this.fitsQueue(frame, deadlineMs, this.queue) && !this.releaseDeltasBeforeKey(frame, deadlineMs)) {
      this.droppedFrames++; return Promise.resolve(false);
    }
    return new Promise(resolve => {
      this.queue.push({ frame, deadline: this.clock.now() + deadlineMs, finish: resolve });
      if (!this.running) void this.drain();
    });
  }
  private fitsQueue(frame: EncodedFrame, deadlineMs: number, queue: readonly Pending[]): boolean {
    let bytes = frame.data.byteLength, sameKind = 0;
    for (const pending of queue) {
      bytes += pending.frame.data.byteLength;
      if (pending.frame.kind === frame.kind) sameKind++;
    }
    return sameKind < (frame.kind === 'audio' ? 8 : MAX_QUEUED_VIDEO_FRAMES) && fitsMediaDeadline(bytes, this.wireBps, deadlineMs);
  }
  private releaseDeltasBeforeKey(frame: EncodedFrame, deadlineMs: number): boolean {
    if (!this.keyframeRecovery || frame.kind !== 'video' || frame.keyframe) return false;
    const keyIndex = this.queue.findLastIndex(pending => pending.frame.kind === 'video' && pending.frame.keyframe);
    if (keyIndex <= 0) return false;
    // A queued keyframe starts a new reference chain. Keep its successors when the old chain fills the queue.
    const keep = (pending: Pending, index: number) => index >= keyIndex || pending.frame.kind !== 'video' || pending.frame.keyframe;
    const retained = this.queue.filter(keep);
    if (retained.length === this.queue.length || !this.fitsQueue(frame, deadlineMs, retained)) return false;
    for (const [index, pending] of this.queue.entries()) {
      if (!keep(pending, index)) { this.droppedFrames++; pending.finish(false); }
    }
    this.queue.splice(0, this.queue.length, ...retained);
    return true;
  }
  repairKeyframe(id: number, missing: readonly number[], allowed: () => boolean): Promise<boolean> {
    const frame = this.cachedKeyframe;
    if (this.closed || this.channel.readyState !== 'open' || frame?.id !== id || frame.repairQueued ||
      this.clock.now() >= frame.deadline || !missing.length || missing.length > MAX_REPAIR_FRAGMENTS ||
      new Set(missing).size !== missing.length || missing.some(index => !Number.isInteger(index) || index < 0 || index >= frame.submitted) ||
      !allowed()) return Promise.resolve(false);
    frame.repairQueued = true;
    return new Promise(resolve => {
      this.pendingRepair = { frame, fragments: missing.map(index => frame.fragments[index]), allowed, finish: resolve };
      if (!this.running) void this.drain();
    });
  }
  private async drain(): Promise<void> {
    this.running = true;
    while (!this.closed && (this.pendingRepair || this.queue.length)) {
      if (this.pendingRepair) {
        const { frame, fragments, allowed, finish } = this.pendingRepair;
        this.pendingRepair = undefined;
        let sent = false;
        try {
          if (this.cachedKeyframe === frame) {
            sent = await this.sendFragments(fragments, frame.deadline, { repairAllowed: allowed });
          }
        } catch { sent = false; }
        finish(sent);
        continue;
      }
      const pending = this.queue.shift()!;
      let sent = false;
      try { sent = await this.transmit(pending); } catch { sent = false; }
      if (!sent) this.droppedFrames++;
      pending.finish(sent);
    }
    this.running = false;
  }
  private transmit({ frame, deadline }: Pending): Promise<boolean> {
    const timed = this.keyframeRecovery && frame.kind === 'video';
    const fragments = fragmentFrame(frame, this.generation, this.maxMessageSize(), timed);
    let keyframe: CachedKeyframe | undefined;
    if (timed && frame.keyframe) {
      keyframe = { id: frame.id, fragments, deadline, submitted: 0, repairQueued: false };
      this.cachedKeyframe = keyframe;
    }
    return this.sendFragments(fragments, deadline, { timed, keyframe });
  }
  private async sendFragments(fragments: ArrayBuffer[], deadline: number,
    { timed, keyframe, repairAllowed }: { timed?: boolean; keyframe?: CachedKeyframe; repairAllowed?: () => boolean }): Promise<boolean> {
    const estimatedMs = fragments.reduce((sum, bytes) => sum + bytes.byteLength, 0) * wireOverhead * 8000 / this.wireBps;
    if (Math.max(this.clock.now(), this.nextSendAt) + estimatedMs > deadline) return false;
    for (const fragment of fragments) {
      while (!this.closed && this.channel.readyState === 'open') {
        const now = this.clock.now();
        if (now >= deadline || (repairAllowed && !repairAllowed())) return false;
        if (now >= this.nextSendAt && this.channel.bufferedAmount + fragment.byteLength <= 256 * 1024) break;
        await this.clock.sleep(Math.min(5, deadline - now, Math.max(1, this.nextSendAt - now)));
      }
      if (this.closed || this.channel.readyState !== 'open') return false;
      if (timed) stampMediaFragment(fragment, this.clock.now());
      this.channel.send(fragment);
      this.sentBytes += fragment.byteLength;
      if (keyframe) keyframe.submitted++;
      if (repairAllowed) this.resentFragments++;
      // Retain one native timer tick of pacing credit across a late wakeup.
      // The credit scales with the link budget and cannot grow during longer stalls.
      const oneMessageMs = Math.min(12 * 1024, this.maxMessageSize() || 12 * 1024) * wireOverhead * 8000 / this.wireBps;
      const creditMs = this.keyframeRecovery ? Math.max(nativeTimerCreditMs, oneMessageMs) : oneMessageMs;
      this.nextSendAt = Math.max(this.nextSendAt, this.clock.now() - creditMs) + fragment.byteLength * wireOverhead * 8000 / this.wireBps;
    }
    return true;
  }
}
