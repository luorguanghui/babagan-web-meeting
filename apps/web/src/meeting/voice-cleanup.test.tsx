import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

const requireHere = createRequire(import.meta.url);
const binary = readFileSync(requireHere.resolve('@shiguredo/rnnoise-wasm/dist/rnnoise.wasm'));
const compiled = new WebAssembly.Module(binary);

type Processor = {
  process(input: Float32Array[][], output: Float32Array[][]): boolean;
  port: { onmessage: (event: {data: string}) => void };
};

function makeProcessor() {
  let Processor!: new (options: unknown) => Processor;
  const source = readFileSync(requireHere.resolve('./voice-cleanup.worklet.js'), 'utf8');
  runInNewContext(source, {
    AudioWorkletProcessor: class { port = { postMessage: vi.fn() }; },
    sampleRate: 48_000,
    registerProcessor: (name: string, implementation: typeof Processor) => {
      expect(name).toBe('meeting-microphone');
      Processor = implementation;
    }
  });
  return new Processor({ processorOptions: { module: compiled } });
}

function render(samples: Float32Array, block = 128) {
  const processor = makeProcessor();
  const out = new Float32Array(samples.length);
  for (let i=0;i<samples.length;i+=block) {
    processor.process([[samples.subarray(i,i+block)]], [[out.subarray(i,i+block)]]);
  }
  return out;
}

function rms(values: Float32Array) {
  return Math.sqrt(values.reduce((sum,x)=>sum+x*x,0)/values.length);
}

describe('shipped microphone AudioWorklet and RNNoise model', () => {
  it('attenuates steady background without hard muting or generating nonfinite samples', () => {
    let seed = 501;
    const fan = Float32Array.from({length: 480_000},(_,i) => {
      seed = Math.imul(1664525, seed) + 1013904223 | 0;
      return .005*Math.sin(2*Math.PI*120*i/48000) + seed/2147483648*.004;
    });
    const clean = render(fan).subarray(48000);
    // A long hum can gradually be misclassified as speech by the VAD.
    for (let i = 0; i < clean.length; i += 48000) {
      expect(rms(clean.subarray(i, i+48000))).toBeLessThan(.4*rms(fan.subarray(i, i+48000)));
    }
    expect(rms(clean)).toBeGreaterThan(0);
    expect(clean.every(Number.isFinite)).toBe(true);
  });
  it('aligns the original and denoised paths at exactly two 10 ms frames across render block sizes', () => {
    const raw = new Float32Array(4096);
    raw[171] = .75;
    const out = render(raw,128);
    const peak = out.reduce((p,x,i)=>Math.abs(x)>Math.abs(out[p])?i:p,0);
    expect(peak).toBe(171+960);
    expect(out[peak]).toBeGreaterThan(.10);
    expect(render(raw,192)).toEqual(out);
    expect(render(new Float32Array(2048)).every(x=>x===0)).toBe(true);
  });
  it('releases the WASM state and stops rendering on teardown', () => {
    const processor = makeProcessor();
    processor.port.onmessage({data:'dispose'});
    expect(processor.process([[]],[[new Float32Array(128)]])).toBe(false);
  });
});
