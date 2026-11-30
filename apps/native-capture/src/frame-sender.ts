import { NATIVE_CAPTURE_HEADER_BYTES, NATIVE_CAPTURE_PACKET_MAGIC, NATIVE_CAPTURE_RAW_PREVIEW_LEASE_MS,
  type NativeCaptureCounters, type NativeCaptureRawFrameRate } from '@meeting/contracts';
import type { CaptureFrameStage, TimedFrame } from './timestamps.js';
export interface FrameTransport {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: Buffer, options: { binary: true; fin: boolean }, callback?: (error?: Error) => void): void;
}
export class FrameSender {
  private capturedFrames = 0;
  private sentFrames = 0;
  private droppedFrames = 0;
  private contentChangedFrames = 0;
  private pendingFrames = 0;
  private readonly captureCounts: Partial<Record<CaptureFrameStage, number>> = {};
  private previousFrame: Buffer | undefined;
  private previewUntil = 0;
  private throttledFrames = 0;
  private nextRawFrameAt = 0;
  private deferredFrame?: TimedFrame;
  private rawFrameTimer?: ReturnType<typeof setTimeout>;
  constructor(private readonly transport: FrameTransport) {}

  observeCaptureFrame(stage: CaptureFrameStage): void {
    this.captureCounts[stage] = (this.captureCounts[stage] ?? 0) + 1;
  }

  send(sample: TimedFrame): void {
    this.capturedFrames++;
    // Count content transitions separately from actual capture samples, including candidates dropped by transport.
    if (!this.previousFrame?.equals(sample.frame)) this.contentChangedFrames++;
    this.previousFrame = sample.frame;
    const now = this.previewUntil ? performance.now() : 0;
    if (now >= this.previewUntil) {
      if (this.previewUntil) {
        // When capture resumes after a stall, send the newer sample and cancel the old timer.
        this.previewUntil = 0;
        if (this.deferredFrame) this.throttledFrames++;
        this.discardPending();
      }
      this.write(sample);
      return;
    }
    // Deliver the last desktop change even if DXGI supplies no further frames.
    if (this.deferredFrame) this.throttledFrames++;
    this.deferredFrame = sample;
    if (this.rawFrameTimer !== undefined) return;
    const delay = Math.ceil(this.nextRawFrameAt - now);
    if (delay <= 0) this.flushDeferredFrame();
    else this.rawFrameTimer = setTimeout(() => this.flushDeferredFrame(), delay).unref();
  }

  setRawFrameRate(rate: NativeCaptureRawFrameRate): void {
    if (rate === 15) {
      this.previewUntil = performance.now() + NATIVE_CAPTURE_RAW_PREVIEW_LEASE_MS;
    } else {
      this.previewUntil = 0;
      this.flushDeferredFrame();
    }
  }

  discardPending(): void {
    clearTimeout(this.rawFrameTimer);
    this.rawFrameTimer = undefined;
    this.deferredFrame = undefined;
    this.nextRawFrameAt = 0;
  }

  private flushDeferredFrame(): void {
    const frame = this.deferredFrame;
    this.discardPending();
    if (!frame) return;
    if (this.previewUntil) {
      const now = performance.now();
      if (now < this.previewUntil) this.nextRawFrameAt = now + 1000 / 15;
      else this.previewUntil = 0;
    }
    this.write(frame);
  }

  private write({ frame, index, captureUs }: TimedFrame): void {
    const packetBytes = NATIVE_CAPTURE_HEADER_BYTES + frame.length;
    if (this.transport.readyState !== 1 || this.pendingFrames >= 2 || this.transport.bufferedAmount > packetBytes * 2) {
      this.droppedFrames++;
      return;
    }
    const header = Buffer.allocUnsafe(NATIVE_CAPTURE_HEADER_BYTES);
    header.writeUInt32BE(NATIVE_CAPTURE_PACKET_MAGIC, 0);
    header.writeUInt32BE(index >>> 0, 4);
    header.writeDoubleBE(captureUs, 8);
    let completed = false;
    this.pendingFrames++;
    const complete = (failed: boolean) => {
      if (completed) return;
      completed = true;
      this.pendingFrames--;
      if (failed) this.droppedFrames++;
      else this.sentFrames++;
    };
    try {
      // The transport groups header and pixels into one packet without copying the full I420 frame again.
      this.transport.send(header, { binary: true, fin: false });
      this.transport.send(frame, { binary: true, fin: true }, (error) => complete(Boolean(error)));
    } catch {
      complete(true);
    }
  }

  stats(): NativeCaptureCounters {
    return { type: 'stats', capturedFrames: this.capturedFrames, sentFrames: this.sentFrames,
      droppedFrames: this.droppedFrames, contentChangedFrames: this.contentChangedFrames,
      ...(this.throttledFrames ? { throttledFrames: this.throttledFrames } : {}),
      ...(this.captureCounts.dxgi !== undefined ? { dxgiFrames: this.captureCounts.dxgi } : {}),
      ...(this.captureCounts.filtered !== undefined ? { filteredFrames: this.captureCounts.filtered } : {}) };
  }
}
