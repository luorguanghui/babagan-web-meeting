/* global AudioWorkletProcessor, currentFrame, sampleRate, registerProcessor */

class AudioGapMeter extends AudioWorkletProcessor {
  heardTone = false;
  silentFrames = 0;
  audibleFrames = 0;
  checkedFrames = 0;
  nextReport = 0;

  process(inputs, outputs) {
    const samples = inputs[0]?.[0], frames = outputs[0][0].length;
    if (samples?.some(sample => Math.abs(sample) > 0.01)) {
      if (this.silentFrames >= sampleRate * 0.02) {
        this.port.postMessage({ startMs: 1000 * (currentFrame - this.silentFrames) / sampleRate,
          durationMs: 1000 * this.silentFrames / sampleRate });
      }
      this.heardTone = true;
      this.audibleFrames += frames;
      this.silentFrames = 0;
    } else if (this.heardTone) {
      this.silentFrames += frames;
    }
    if (this.heardTone) this.checkedFrames += frames;
    if (currentFrame >= this.nextReport) {
      this.nextReport = currentFrame + sampleRate / 2;
      this.port.postMessage({ checkedFrames: this.checkedFrames, audibleFrames: this.audibleFrames,
        currentGapMs: 1000 * this.silentFrames / sampleRate });
    }
    return true;
  }
}

registerProcessor('diagnostic-audio-gap-meter', AudioGapMeter);
