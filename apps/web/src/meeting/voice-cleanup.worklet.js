/* global AudioWorkletProcessor, registerProcessor, sampleRate, WebAssembly */
// Only the WASM binary from @shiguredo/rnnoise-wasm is used. Its ABI takes
// signed PCM-scale floats in frames of 480 at 48 kHz. See /licenses/rnnoise.txt.
class MeetingMicrophone extends AudioWorkletProcessor {
  constructor({processorOptions}) {
    super();
    const instance = new WebAssembly.Instance(processorOptions.module, { env: {
      emscripten_memcpy_big: (dst, src, count) => {
        new Uint8Array(instance.exports.memory.buffer).copyWithin(dst, src, src + count);
        return dst;
      },
      emscripten_resize_heap: () => 0,
      __assert_fail: () => { throw new Error('RNNoise assertion'); }
    } });
    const wasm = this.wasm = instance.exports;
    wasm.__wasm_call_ctors();
    const size = wasm.rnnoise_get_frame_size();
    if (sampleRate !== 48000 || size !== 480) throw new Error('Unsupported speech format');
    this.state = wasm.rnnoise_create(0);
    this.ptr = wasm.malloc(size * 4);
    if (!this.state || !this.ptr) throw new Error('No RNNoise state');
    this.pcm = new Float32Array(wasm.memory.buffer, this.ptr, size);
    this.previous = new Float32Array(size);
    this.rendered = new Float32Array(size);
    this.index = 0;
    this.dry = .16;
    this.gain = 1;
    this.hold = 0;
    this.energy = 0;
    this.floorPower = 0;
    this.steadyFrames = 0;
    this.port.onmessage = ({data}) => {
      if (data === 'dispose' && this.state) {
        wasm.rnnoise_destroy(this.state);
        wasm.free(this.ptr);
        this.state = 0;
      }
    };
  }

  process(inputs, outputs) {
    if (!this.state) return false;
    const input = inputs[0]?.[0], output = outputs[0][0];
    const {pcm, previous, rendered} = this;
    // No allocation or messaging in the render loop. Reuse the output frame
    // for input as each sample is consumed. Browser quanta can straddle frames.
    for (let n = 0; n < output.length; n++) {
      const i = this.index;
      output[n] = rendered[i];
      rendered[i] = input ? input[n] : 0;
      this.energy += rendered[i] * rendered[i];
      pcm[i] = rendered[i] * 32768;
      if (++this.index < pcm.length) continue;
      this.index = 0;
      // The model occasionally reports continuous speech on quiet, tonal
      // fan noise. Require 700 ms of stable low power before overriding it.
      // The first change in level releases the override before the mix.
      const power = this.energy / pcm.length;
      this.energy = 0;
      if (power < .0004 && Math.abs(power - this.floorPower) <= this.floorPower * .4) {
        this.floorPower += (power - this.floorPower) * .1;
        this.steadyFrames = Math.min(70, this.steadyFrames + 1);
      } else {
        this.floorPower = power;
        this.steadyFrames = 0;
      }
      const confidence = this.wasm.rnnoise_process_frame(this.state, this.ptr, this.ptr);
      const speech = this.steadyFrames >= 70 ? 0 : confidence;
      // Keep some dry voice for soft consonants. RNNoise has one frame of
      // lookahead, so mixing the current input here would create comb filtering.
      // A steady hum can survive spectral suppression. Ease it down during
      // pauses, never mute a low-confidence syllable or amplify quiet noise.
      if (speech >= .60) this.hold = 20;
      else if (this.hold) this.hold--;
      const gainTarget = this.hold ? 1 : .25 + .75 * Math.max(0, Math.min(1, (speech - .38) / .22));
      const gainStep = (gainTarget - this.gain) * (gainTarget > this.gain ? 1 : .05) / pcm.length;
      const target = .16 + .30 * speech;
      const step = (target - this.dry) * (target > this.dry ? .75 : .1) / pcm.length;
      for (let j = 0; j < pcm.length; j++) {
        this.dry += step;
        const value = previous[j] * this.dry + (pcm[j] / 32768) * (1 - this.dry);
        previous[j] = rendered[j];
        this.gain += gainStep;
        rendered[j] = Math.min(1, Math.max(-1, value * this.gain));
      }
    }
    return true;
  }
}

registerProcessor('meeting-microphone', MeetingMicrophone);
