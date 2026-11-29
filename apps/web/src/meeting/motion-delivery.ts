/** Two independent windows avoid switching on an isolated keyframe or delayed stats message. */
export class MotionDeliveryWindow {
  private previous?: { at: number; source: number; output: number };
  private poorWindows = 0;
  private observedFps = 0;
  get sourceFps(): number { return this.observedFps; }
  private lastPoorAt = -Infinity;

  reset(): void { this.previous = undefined; this.poorWindows = 0; this.observedFps = 0; }

  sample(at: number, source: number, output: number): boolean {
    const last = this.previous;
    if (!last || source < last.source || output < last.output || at < last.at || at - last.at > 5000) {
      this.previous = { at, source, output };
      this.poorWindows = 0; this.observedFps = 0;
      return false;
    }
    const seconds = (at - last.at) / 1000;
    if (seconds < 2) return false;
    this.previous = { at, source, output };
    const input = source - last.source, delivered = output - last.output;
    if (!input && !delivered) {
      if (at - this.lastPoorAt > 10_000) this.poorWindows = 0;
      return false;
    }
    const sustainedLoss = input >= 20 * seconds && delivered < input * 0.8 && input - delivered >= 8 * seconds;
    // An entire window animation can contain only a dozen real frames between long static periods.
    const missedBurst = input >= 8 && delivered < input / 2;
    this.observedFps = input / seconds;
    const poor = sustainedLoss || missedBurst;
    if (poor) this.lastPoorAt = at;
    this.poorWindows = poor ? this.poorWindows + 1 : 0;
    return this.poorWindows >= 2;
  }
}

export const NATIVE_DELIVERY_FALLBACK = 'Native screen delivery cannot keep up; request WebRTC video track';
