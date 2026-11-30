import { fragmentFrame, framedMediaBytes, MAX_QUEUED_VIDEO_FRAMES, MAX_REPAIR_FRAGMENTS, MEDIA_DEADLINE_MS, NATIVE_KEYFRAME_DEADLINE_MS,
  mediaDeadlineMs, stampMediaFragment, type EncodedFrame } from './protocol.js';
import { FrameCadence } from './frame-cadence.js';
interface Channel { readyState: RTCDataChannelState; bufferedAmount: number; send(data: ArrayBuffer): void; }
interface FragmentBatch { fragments: ArrayBuffer[]; remainingBytes: number; lastBytes: number; nextIndex: number; }
interface Pending { frame: EncodedFrame; batch: FragmentBatch; timed: boolean; extended: boolean; deadline: number; finish: (sent: boolean) => void; }
type PendingAudio = Pick<Pending, 'batch' | 'deadline' | 'finish'>;
interface CachedKeyframe { id: number; deadline: number; fragments: ArrayBuffer[]; submitted: number; repairQueued: boolean; }
interface PendingRepair {
  frame: CachedKeyframe; batch: FragmentBatch; allowed: () => boolean; finish: (sent: boolean) => void;
}
const wireOverhead = 1.12;
const nativeTimerCreditMs = 20;
const maxPacedMessageBytes = 12 * 1024;
const maxSctpQueueBytes = 256 * 1024;
const maxNativeRecoveryFrames = Math.ceil(NATIVE_KEYFRAME_DEADLINE_MS * 60 / 1000);
// Project Opus emits one 320-byte packet every 20 ms (128 kbps CBR).
const opusPacketBytes = 320;
const opusPacketIntervalMs = 20;
export function minimumMediaWireBps(bytes: number, deadlineMs = MEDIA_DEADLINE_MS): number {
  return bytes * wireOverhead * 8000 / deadlineMs;
}
export function fitsMediaDeadline(bytes: number, wireBps: number, deadlineMs = MEDIA_DEADLINE_MS): boolean {
  return minimumMediaWireBps(bytes, deadlineMs) <= wireBps;
}
export function nativeQueueHighWater(wireBps: number): number {
  return Math.min(maxSctpQueueBytes - maxPacedMessageBytes, Math.max(2 * maxPacedMessageBytes, wireBps * 0.1 / 8));
}
function fragmentBatch(fragments: ArrayBuffer[]): FragmentBatch {
  return {
    fragments,
    remainingBytes: fragments.reduce((sum, bytes) => sum + bytes.byteLength, 0),
    lastBytes: fragments.at(-1)!.byteLength,
    nextIndex: 0
  };
}
export class ChannelSender {
  private readonly queue: Pending[] = [];
  private readonly audioQueue: PendingAudio[] = [];
  private running = false;
  private closed = false;
  private nextSendAt = 0;
  private active?: { batch: FragmentBatch; keyframe: boolean; extended: boolean; nativeDelta: boolean; superseded: boolean };
  private keyframeRecovery = false;
  private sharedAudio = false;
  private queueWireBps = Infinity;
  private cachedKeyframe?: CachedKeyframe;
  private pendingRepair?: PendingRepair;
  private readonly videoDispatchCadence = new FrameCadence();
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
  setQueueWireBps(bps: number): void { this.queueWireBps = bps; }
  enableKeyframeRecovery(sharedAudio = false): void { this.keyframeRecovery = true; this.sharedAudio = sharedAudio; }
  dispatchCadence(at: number) { return this.videoDispatchCadence.snapshot(at); }
  canUpgradeAtKeyframe(bytes: number, frameIntervalMs: number): boolean {
    if (this.closed || this.channel.readyState !== 'open') return false;
    const queuedBytes = this.queue.reduce((total, entry) => total + entry.batch.remainingBytes,
      (this.active?.batch.remainingBytes ?? 0) + (this.pendingRepair?.batch.remainingBytes ?? 0));
    const framed = framedMediaBytes(bytes, this.maxMessageSize(), this.keyframeRecovery);
    const now = this.clock.now();
    const pacingDebt = Math.max(0, this.pacedAfterAudio(now) - now,
      this.keyframeRecovery ? minimumMediaWireBps(this.channel.bufferedAmount, 1) / Math.min(this.wireBps, this.queueWireBps) : 0);
    const windowMs = this.keyframeRecovery ? NATIVE_KEYFRAME_DEADLINE_MS : MEDIA_DEADLINE_MS;
    // Replacing a live encoder needs room for the new keyframe and its first dependent frame.
    return pacingDebt + this.plannedVideoSendTime(queuedBytes + framed) + frameIntervalMs <= windowMs;
  }
  close(): void {
    this.closed = true;
    this.cachedKeyframe = undefined;
    this.pendingRepair?.finish(false);
    this.pendingRepair = undefined;
    for (const pending of this.audioQueue.splice(0)) pending.finish(false);
    for (const pending of this.queue.splice(0)) pending.finish(false);
  }
  send(frame: EncodedFrame): Promise<boolean> {
    if (this.closed || this.channel.readyState !== 'open') return Promise.resolve(false);
    const now = this.clock.now();
    const timed = this.keyframeRecovery && frame.kind === 'video';
    const priorityAudio = this.sharedAudio && frame.kind === 'audio';
    const deadlineMs = mediaDeadlineMs(frame, timed);
    if (priorityAudio) this.expireAudio(now);
    if (priorityAudio ? this.audioQueue.length >= 8 : !timed && !this.fitsQueue(frame, deadlineMs)) {
      this.droppedFrames++; return Promise.resolve(false);
    }
    let batch: FragmentBatch;
    try { batch = fragmentBatch(fragmentFrame(frame, this.generation, this.maxMessageSize(), timed)); }
    catch { this.droppedFrames++; return Promise.resolve(false); }
    if (priorityAudio && this.pacedAfterAudio(now) + this.sendTime(batch.remainingBytes) > now + deadlineMs) {
      this.droppedFrames++; return Promise.resolve(false);
    }
    const deadline = timed ? this.nativeAdmissionDeadline(frame, batch, now, deadlineMs) : now + deadlineMs;
    if (deadline === undefined) {
      this.droppedFrames++; return Promise.resolve(false);
    }
    return new Promise(resolve => {
      if (priorityAudio) this.audioQueue.push({ batch, deadline, finish: resolve });
      else this.queue.push({ frame, batch, timed, extended: deadline > now + deadlineMs, deadline, finish: resolve });
      if (!this.running) void this.drain();
    });
  }
  private fitsQueue(frame: EncodedFrame, deadlineMs: number): boolean {
    let bytes = frame.data.byteLength, sameKind = 0;
    for (const pending of this.queue) {
      bytes += pending.frame.data.byteLength;
      if (pending.frame.kind === frame.kind) sameKind++;
    }
    return sameKind < (frame.kind === 'audio' ? 8 : MAX_QUEUED_VIDEO_FRAMES) && fitsMediaDeadline(bytes, this.wireBps, deadlineMs);
  }
  private nativeAdmissionDeadline(frame: EncodedFrame, batch: FragmentBatch, now: number, deadlineMs: number): number | undefined {
    const deadline = now + deadlineMs;
    const original = this.nativeQueueDeadline(frame, batch, now, deadline, this.queue);
    if (original !== undefined) return original;
    const keyIndex = frame.keyframe ? this.queue.length
      : this.queue.findLastIndex(pending => pending.frame.kind === 'video' && pending.frame.keyframe);
    if (keyIndex < 0) return undefined;
    // Only discard unsent deltas from before the new reference chain, and only
    // when doing so is needed for the incoming frame to meet its deadline.
    const keep = (pending: Pending, index: number) => index >= keyIndex || pending.frame.kind !== 'video' || pending.frame.keyframe;
    const retained = this.queue.filter(keep);
    let trimmed = retained.length < this.queue.length ? this.nativeQueueDeadline(frame, batch, now, deadline, retained) : undefined;
    const active = this.active;
    if (trimmed === undefined && active?.nativeDelta && !active.superseded && active.batch.remainingBytes) {
      // If the old delta still in progress would cost an independently
      // decodable newer chain, stop submitting its tail. Pacing debt from
      // the fragments already handed to SCTP remains in the schedule.
      const referenceId = frame.keyframe ? frame.id : this.queue[keyIndex].frame.id;
      trimmed = this.nativeQueueDeadline(frame, batch, now, deadline, retained, referenceId);
      if (trimmed !== undefined) active.superseded = true;
    }
    if (trimmed === undefined) return undefined;
    for (const [index, pending] of this.queue.entries()) {
      if (!keep(pending, index)) { this.droppedFrames++; pending.finish(false); }
    }
    this.queue.splice(0, this.queue.length, ...retained);
    return trimmed;
  }
  private nativeQueueDeadline(frame: EncodedFrame, batch: FragmentBatch, now: number, deadline: number,
    queue: readonly Pending[], replacesActiveAt?: number): number | undefined {
    const queuedVideos = queue.filter(pending => pending.frame.kind === 'video').length;
    if (queuedVideos >= maxNativeRecoveryFrames) return undefined;
    let availableAt = now, pacedUntil = this.pacedAfterAudio(now), keyMs = 0;
    const active = replacesActiveAt === undefined && !this.active?.superseded ? this.active : undefined;
    if (active?.batch.remainingBytes) {
      const plan = this.schedule(active.batch, now, pacedUntil);
      availableAt = plan.lastAt; pacedUntil = plan.pacedUntil;
      if (active.keyframe) keyMs = this.plannedVideoSendTime(active.batch.remainingBytes);
    }
    if (this.pendingRepair) {
      const repair = this.schedule(this.pendingRepair.batch, availableAt, pacedUntil);
      if (repair.firstAt + this.plannedVideoSendTime(this.pendingRepair.batch.remainingBytes) <= this.pendingRepair.frame.deadline) {
        availableAt = repair.lastAt; pacedUntil = repair.pacedUntil;
      }
    }
    let nextReferenceId = replacesActiveAt;
    for (const pending of queue) {
      const video = pending.frame.kind === 'video', keyframe = video && pending.frame.keyframe;
      const plan = this.schedule(pending.batch, availableAt, pacedUntil);
      const fits = pending.timed ? this.fitsNativeWindow(plan, pending.deadline, keyframe)
        : plan.firstAt + this.sendTime(pending.batch.remainingBytes) <= pending.deadline;
      if (video && replacesActiveAt !== undefined && pending.frame.id >= replacesActiveAt) {
        if (!fits || pending.frame.id !== nextReferenceId) return undefined;
        nextReferenceId = pending.frame.id + 1;
      }
      if (keyframe) keyMs = fits ? this.plannedVideoSendTime(pending.batch.remainingBytes) : 0;
      if (fits) { availableAt = plan.lastAt; pacedUntil = plan.pacedUntil; }
    }
    if (nextReferenceId !== undefined && frame.id !== nextReferenceId) return undefined;
    if (queuedVideos >= MAX_QUEUED_VIDEO_FRAMES && (frame.keyframe ||
      !keyMs && !active?.extended && !queue.some(pending => pending.extended))) return undefined;
    const plan = this.schedule(batch, availableAt, pacedUntil);
    // Reserve the native media window when a pending key can delay a delta beyond
    // the predicted finish. The delta still has 150 ms from its first fragment.
    const recoveryDeadline = now + NATIVE_KEYFRAME_DEADLINE_MS;
    if (!frame.keyframe && keyMs > 0 && plan.lastAt - keyMs < deadline &&
      this.fitsNativeWindow(plan, recoveryDeadline, false)) return recoveryDeadline;
    return this.fitsNativeWindow(plan, deadline, frame.keyframe) ? deadline : undefined;
  }
  private sendTime(bytes: number): number { return minimumMediaWireBps(bytes, 1) / this.wireBps; }
  private plannedVideoSendTime(bytes: number): number {
    const audioWireBps = this.sharedAudio
      ? minimumMediaWireBps(framedMediaBytes(opusPacketBytes, this.maxMessageSize()), opusPacketIntervalMs) : 0;
    return minimumMediaWireBps(bytes, 1) / Math.max(1, this.wireBps - audioWireBps);
  }
  private pacedAfterAudio(now: number): number {
    const queued = this.audioQueue.reduce((bytes, pending) => pending.deadline > now ? bytes + pending.batch.remainingBytes : bytes, 0);
    return queued ? Math.max(now, this.nextSendAt) + this.sendTime(queued) : this.nextSendAt;
  }
  private pacingCredit(): number {
    const oneMessageMs = this.sendTime(Math.min(maxPacedMessageBytes, this.maxMessageSize() || maxPacedMessageBytes));
    return this.keyframeRecovery ? Math.max(nativeTimerCreditMs, oneMessageMs) : oneMessageMs;
  }
  private schedule(batch: FragmentBatch, availableAt: number, pacedUntil = this.nextSendAt) {
    const firstAt = Math.max(availableAt, pacedUntil);
    const start = Math.max(pacedUntil, firstAt - this.pacingCredit());
    const lastAt = Math.max(firstAt, start + this.plannedVideoSendTime(batch.remainingBytes - batch.lastBytes));
    return { firstAt, lastAt, pacedUntil: start + this.plannedVideoSendTime(batch.remainingBytes) };
  }
  private fitsNativeWindow({ firstAt, lastAt }: { firstAt: number; lastAt: number }, deadline: number, keyframe: boolean): boolean {
    return lastAt < deadline && (keyframe || lastAt - firstAt < MEDIA_DEADLINE_MS);
  }
  repairKeyframe(id: number, missing: readonly number[], allowed: () => boolean): Promise<boolean> {
    const frame = this.cachedKeyframe;
    if (this.closed || this.channel.readyState !== 'open' || frame?.id !== id || frame.repairQueued ||
      this.clock.now() >= frame.deadline || !missing.length || missing.length > MAX_REPAIR_FRAGMENTS ||
      new Set(missing).size !== missing.length || missing.some(index => !Number.isInteger(index) || index < 0 || index >= frame.submitted) ||
      !allowed()) return Promise.resolve(false);
    frame.repairQueued = true;
    return new Promise(resolve => {
      this.pendingRepair = { frame, batch: fragmentBatch(missing.map(index => frame.fragments[index])), allowed, finish: resolve };
      if (!this.running) void this.drain();
    });
  }
  private async drain(): Promise<void> {
    this.running = true;
    while (!this.closed && (this.audioQueue.length || this.pendingRepair || this.queue.length)) {
      const now = this.clock.now();
      this.expireAudio(now);
      const audio = this.audioQueue[0];
      if (audio) {
        if (this.channel.readyState !== 'open') this.completeAudio(false);
        else if (!this.sendAudioFragment(now)) await this.waitForPace(now, audio.deadline);
        continue;
      }
      if (this.pendingRepair) {
        const { frame, batch, allowed, finish } = this.pendingRepair;
        this.pendingRepair = undefined;
        let sent = false;
        try {
          if (this.cachedKeyframe === frame) {
            sent = await this.sendFragments(batch, frame.deadline, { repairAllowed: allowed });
          }
        } catch { sent = false; }
        finish(sent);
        continue;
      }
      const pending = this.queue.shift();
      if (!pending) break;
      let sent = false;
      try { sent = await this.transmit(pending); } catch { sent = false; }
      if (!sent) this.droppedFrames++;
      pending.finish(sent);
      if (!sent && pending.timed) this.discardQueuedVideoDependencies();
    }
    this.running = false;
  }
  private discardQueuedVideoDependencies(): void {
    // The receiver needs the next independent picture after a reference is
    // lost. Spending pacing budget on its queued successors delays recovery.
    const nextKey = this.queue.findIndex(({ frame }) => frame.kind === 'video' && frame.keyframe);
    const end = nextKey === -1 ? this.queue.length : nextKey;
    for (let index = end - 1; index >= 0; index--) {
      const pending = this.queue[index];
      if (pending.frame.kind !== 'video') continue;
      this.queue.splice(index, 1);
      this.droppedFrames++;
      pending.finish(false);
    }
  }
  private transmit({ frame, batch, timed, extended, deadline }: Pending): Promise<boolean> {
    let keyframe: CachedKeyframe | undefined;
    if (timed && frame.keyframe) {
      keyframe = { id: frame.id, fragments: batch.fragments, deadline, submitted: 0, repairQueued: false };
      this.cachedKeyframe = keyframe;
    }
    return this.sendFragments(batch, deadline, { timed, keyframe, extended });
  }
  private async sendFragments(batch: FragmentBatch, deadline: number,
    { timed, keyframe, extended = false, repairAllowed }: { timed?: boolean; keyframe?: CachedKeyframe; extended?: boolean; repairAllowed?: () => boolean }): Promise<boolean> {
    const now = this.clock.now();
    const pacedUntil = this.pacedAfterAudio(now);
    if (timed ? !this.fitsNativeWindow(this.schedule(batch, now, pacedUntil), deadline, Boolean(keyframe))
      : Math.max(now, pacedUntil) + this.plannedVideoSendTime(batch.remainingBytes) > deadline) return false;
    const active = { batch, keyframe: Boolean(keyframe), extended, nativeDelta: Boolean(timed && !keyframe), superseded: false };
    this.active = active;
    try {
      for (const fragment of batch.fragments) {
        while (!this.closed && this.channel.readyState === 'open') {
          const now = this.clock.now();
          if (active.superseded || now >= deadline || (repairAllowed && !repairAllowed())) return false;
          this.expireAudio(now);
          const audio = this.audioQueue[0];
          if (audio) {
            // Yield each fragment boundary to audio while retaining a single pacing budget.
            if (this.sendAudioFragment(now)) continue;
          } else if (this.canSendFragment(fragment, now)) break;
          await this.waitForPace(now, Math.min(deadline, audio?.deadline ?? Infinity));
        }
        if (this.closed || this.channel.readyState !== 'open') return false;
        const sentAt = this.clock.now();
        if (timed) {
          if (!batch.nextIndex && !keyframe) deadline = Math.min(deadline, sentAt + MEDIA_DEADLINE_MS);
          stampMediaFragment(fragment, sentAt);
        }
        this.submitFragment(batch, fragment);
        if (timed) this.videoDispatchCadence.note(sentAt);
        if (keyframe) keyframe.submitted++;
        if (repairAllowed) this.resentFragments++;
      }
      return true;
    } finally { this.active = undefined; }
  }
  private expireAudio(now: number): void {
    while (this.audioQueue.length && now >= this.audioQueue[0].deadline) this.completeAudio(false);
  }
  private completeAudio(sent: boolean): void {
    if (!sent) this.droppedFrames++;
    this.audioQueue.shift()!.finish(sent);
  }
  private sendAudioFragment(now: number): boolean {
    const { batch } = this.audioQueue[0];
    const fragment = batch.fragments[batch.nextIndex];
    if (!this.canSendFragment(fragment, now, true)) return false;
    try {
      this.submitFragment(batch, fragment);
      if (!batch.remainingBytes) this.completeAudio(true);
    } catch { this.completeAudio(false); }
    return true;
  }
  private canSendFragment(fragment: ArrayBuffer, now: number, priorityAudio = false): boolean {
    // SCTP bytes cannot be retracted. Keep the native video backlog near its
    // rate-based high-water mark and leave room to submit Opus while it drains.
    const limit = this.keyframeRecovery && !priorityAudio
      ? nativeQueueHighWater(Math.min(this.wireBps, this.queueWireBps)) + maxPacedMessageBytes : maxSctpQueueBytes;
    return now >= this.nextSendAt && this.channel.bufferedAmount + fragment.byteLength <= limit;
  }
  private waitForPace(now: number, deadline: number): Promise<void> {
    return this.clock.sleep(Math.min(5, deadline - now, Math.max(1, this.nextSendAt - now)));
  }
  private submitFragment(batch: FragmentBatch, fragment: ArrayBuffer): void {
    this.channel.send(fragment);
    this.sentBytes += fragment.byteLength;
    batch.remainingBytes -= fragment.byteLength;
    batch.nextIndex++;
    // Retain one native timer tick of pacing credit across a late wakeup.
    // The credit scales with the link budget and cannot grow during longer stalls.
    this.nextSendAt = Math.max(this.nextSendAt, this.clock.now() - this.pacingCredit()) + this.sendTime(fragment.byteLength);
  }
}
