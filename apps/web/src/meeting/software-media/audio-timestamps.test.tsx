import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectAudioCapture, ProjectAudioPlayback } from './audio.js';
import { PlaybackClock } from './playback-clock.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });
type WorkletMessage = { samples: Float32Array; startFrame: number } | { type: string };
async function setupPlayback(clock = new PlaybackClock(), deliver?: (message: WorkletMessage) => void) {
  const messages: WorkletMessage[] = [];
  const outputs: AudioDecoderInit['output'][] = [];
  const decodedPackets: number[] = [];
  const contexts: Array<{ currentTime: number; state: string; onstatechange?: () => void }> = [];
  vi.spyOn(performance, 'now').mockReturnValue(100);
  vi.stubGlobal('AudioDecoder', class {
    static isConfigSupported = async () => ({ supported: true });
    state = 'configured'; decodeQueueSize = 0;
    constructor(options: AudioDecoderInit) { outputs.push(options.output); }
    configure() {} decode(chunk: { options: EncodedAudioChunkInit }) { decodedPackets.push(chunk.options.timestamp); }
    close() { this.state = 'closed'; }
  });
  vi.stubGlobal('EncodedAudioChunk', class { constructor(readonly options: EncodedAudioChunkInit) {} });
  vi.stubGlobal('AudioContext', class {
    state = 'running'; currentTime = 128 / 48_000;
    constructor() { contexts.push(this); }
    audioWorklet = { addModule: async () => {} };
    createMediaStreamDestination() { return { stream: { getAudioTracks: () => [{ stop() {} }] } }; }
    async resume() {} async close() { this.state = 'closed'; }
  });
  vi.stubGlobal('AudioWorkletNode', class {
    port = { postMessage: (message: WorkletMessage) => { messages.push(message); deliver?.(message); } };
    connect() {} disconnect() {}
  });
  const playback = new ProjectAudioPlayback(clock, message => { throw new Error(message); });
  await playback.initialize();
  const emit = (timestamp: number, numberOfFrames = 960, output = outputs.at(-1)!, sample = .2) => {
    const close = vi.fn();
    output({ timestamp, numberOfFrames, numberOfChannels: 2,
      copyTo: (destination: Float32Array) => destination.fill(sample), close } as unknown as AudioData);
    return close;
  };
  return { playback, clock, outputs, emit, context: contexts[0], decodedPackets, pcm: () => messages.filter(message => 'samples' in message) };
}
it('keeps missing Opus packet time as silence when the decoder returns continuous timestamps', async () => {
  const { playback, emit, pcm } = await setupPlayback();
  playback.packet(new Uint8Array([1]), 1000000);
  playback.packet(new Uint8Array([2]), 1060000); // Two 20ms packets were lost.
  emit(1000000); emit(1020000); // Native decoder compacted the missing time.
  expect(pcm()).toHaveLength(2);
  expect(pcm()[1].startFrame - pcm()[0].startFrame).toBe(2880);
  await playback.close();
});
it('splits a coalesced PCM output at a missing packet boundary', async () => {
  const { playback, emit, pcm } = await setupPlayback();
  playback.packet(new Uint8Array([1]), 1000000);
  playback.packet(new Uint8Array([2]), 1060000);
  emit(1000000, 1920);
  expect(pcm().map(message => message.samples.length)).toEqual([1920, 1920]);
  expect(pcm()[1].startFrame - pcm()[0].startFrame).toBe(2880);
  await playback.close();
});
it('rejects decoded audio left over from the previous media generation', async () => {
  const { playback, clock, outputs, emit, pcm } = await setupPlayback();
  playback.packet(new Uint8Array([1]), 1000000);
  const old = outputs[0]; clock.reset(); playback.clear();
  playback.packet(new Uint8Array([2]), 2000000);
  expect(emit(1000000, 960, old)).toHaveBeenCalledOnce();
  expect(pcm()).toHaveLength(0);
  emit(1020000);
  expect(pcm()).toHaveLength(1);
  await playback.close();
});
it('calibrates the playback clock after the audio graph starts, rather than at resume', async () => {
  const { playback, clock, context, emit, pcm } = await setupPlayback();
  clock.anchor(1000000, 100);
  vi.mocked(performance.now).mockReturnValue(150);
  context.currentTime = .02; // Graph started 30ms after resume returned.
  playback.packet(new Uint8Array([1]), 1000000); emit(1000000);
  expect(pcm()[0].startFrame).toBe(3360); // 20ms cursor + 50ms until common due time.
  await playback.close();
});
it('waits for the native audio graph to render before moving the video timeline to PCM', async () => {
  const clock = new PlaybackClock(); clock.reset(true);
  const { playback, context, emit, pcm } = await setupPlayback(clock);
  clock.anchor(1_000_000, 100);
  vi.mocked(performance.now).mockReturnValue(130);
  context.currentTime = 0;
  playback.packet(Uint8Array.of(1), 1_000_000); emit(1_000_000);
  expect(pcm()).toHaveLength(0);
  vi.mocked(performance.now).mockReturnValue(150);
  context.currentTime = .02;
  playback.packet(Uint8Array.of(2), 1_020_000); emit(1_020_000);
  expect(pcm()).toHaveLength(1);
  clock.anchor(1_300_000, 160); // Fresh video after an old first keyframe must not rebase playing audio.
  expect(clock.dueAt(1_020_000)).toBeCloseTo(130 + pcm()[0].startFrame / 48, 8);
  await playback.close();
});
it('clears the PCM phase when the audio context is suspended', async () => {
  const clock = new PlaybackClock(); clock.reset(true);
  const { playback, context } = await setupPlayback(clock);
  try {
    clock.anchor(0, 100);
    clock.anchorAudio(0, 150);
    expect(clock.dueAt(0)).toBe(150);
    context.state = 'suspended';
    context.onstatechange?.();
    expect(clock.dueAt(0)).toBe(200);
  } finally { await playback.close(); }
});
it('schedules decoded Opus inside the worklet queue after a cold video keyframe and late first audio packet', async () => {
  const { playback, clock, context, emit, pcm } = await setupPlayback();
  const epoch = 1_795_958_000_000_000;
  clock.anchor(epoch, 173.49);
  for (let i = 10; i < 720; i++) {
    const timestamp = Math.round(i * 1_000_000 / 60);
    clock.anchor(epoch + timestamp, timestamp / 1000 + 42.96);
  }
  const now = 12_400;
  vi.mocked(performance.now).mockReturnValue(now);
  context.currentTime = 12;
  playback.packet(new Uint8Array([1]), epoch + (now - 389) * 1000);
  emit(0);
  playback.packet(new Uint8Array([2]), epoch + (now - 53) * 1000);
  emit(20000);
  const [audible] = pcm();
  expect(pcm()).toHaveLength(1); // Only the stale startup audio should be discarded.
  const aheadMs = audible.startFrame / 48 - context.currentTime * 1000;
  expect(aheadMs).toBeGreaterThan(0);
  expect(aheadMs).toBeLessThan(200);
  await playback.close();
});
async function startNativeAudio() {
  vi.useFakeTimers();
  const clock = new PlaybackClock(); clock.reset(true);
  const player = await setupPlayback(clock);
  const packet = (id: number) => player.playback.packet(Uint8Array.of(id), id * 20_000, id);
  for (const id of [0, 1, 2]) {
    packet(id);
    player.emit(id * 20_000);
  }
  player.context.currentTime = .125;
  vi.mocked(performance.now).mockReturnValue(222.333);
  return { ...player, packet };
}
it('decodes a promptly reordered native Opus packet before the newer packet and schedules continuous PCM', async () => {
  const { playback, packet, decodedPackets, emit, pcm } = await startNativeAudio();
  packet(4);
  expect(decodedPackets).toEqual([0, 20_000, 40_000]);
  await vi.advanceTimersByTimeAsync(1);
  packet(3);
  expect(decodedPackets).toEqual([0, 20_000, 40_000, 60_000, 80_000]);
  emit(60_000); emit(80_000);
  expect(pcm().map(x => x.startFrame - pcm()[0].startFrame)).toEqual([0, 960, 1920, 2880, 3840]);
  await playback.close();
});
it('uses spare queued PCM time for a reordered Opus packet without moving the audio timeline', async () => {
  const { playback, packet, decodedPackets, context, emit, pcm } = await startNativeAudio();
  context.currentTime = .11;
  packet(4);
  await vi.advanceTimersByTimeAsync(11);
  packet(3);
  expect(decodedPackets).toEqual([0, 20_000, 40_000, 60_000, 80_000]);
  emit(60_000); emit(80_000);
  expect(pcm()[4].startFrame - pcm()[2].startFrame).toBe(1920);
  await playback.close();
});
it('releases a successor within one short timer when the expected native Opus packet is lost', async () => {
  const { playback, packet, decodedPackets, emit, pcm } = await startNativeAudio();
  packet(4);
  expect(decodedPackets).toEqual([0, 20_000, 40_000]);
  await vi.advanceTimersByTimeAsync(8);
  expect(decodedPackets).toEqual([0, 20_000, 40_000, 80_000]);
  emit(80_000);
  expect(pcm()[3].startFrame - pcm()[2].startFrame).toBe(1920);
  packet(3);
  expect(decodedPackets).toEqual([0, 20_000, 40_000, 80_000]);
  await playback.close();
});
it('drops an Opus packet held for reorder when the media generation is cleared', async () => {
  const { playback, clock, packet, decodedPackets } = await startNativeAudio();
  packet(4);
  clock.reset(true); playback.clear();
  packet(0);
  await vi.advanceTimersByTimeAsync(8);
  expect(decodedPackets).toEqual([0, 20_000, 40_000, 0]);
  await playback.close();
});
it.each([.05, .159])('decodes native Opus immediately during startup or when PCM is almost due at %s seconds', async currentTime => {
  const { playback, packet, decodedPackets, context } = await startNativeAudio();
  context.currentTime = currentTime;
  packet(4);
  expect(decodedPackets).toEqual([0, 20_000, 40_000, 80_000]);
  await playback.close();
});
it('flushes a held Opus packet as the viewer goes into the background', async () => {
  const { playback, packet, decodedPackets } = await startNativeAudio();
  const visibility = vi.spyOn(document, 'visibilityState', 'get');
  packet(4);
  expect(decodedPackets).toEqual([0, 20_000, 40_000]);
  visibility.mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  packet(6);
  expect(decodedPackets).toEqual([0, 20_000, 40_000, 80_000, 120_000]);
  await playback.close();
});
it('continues to decode immediately in the legacy software audio timeline', async () => {
  const { playback, clock, decodedPackets } = await startNativeAudio();
  clock.reset();
  playback.packet(Uint8Array.of(4), 80_000, 4);
  expect(decodedPackets).toEqual([0, 20_000, 40_000, 80_000]);
  await playback.close();
});
it('plays the remainder of the current Opus block when ten more start within the next 200ms', () => {
  let worklet!: { port: { onmessage(event: { data: WorkletMessage }): void };
    process(inputs: [], outputs: Float32Array[][]): boolean };
  const workletGlobals = {
    currentFrame: 128, sampleRate: 48_000, AudioWorkletProcessor: class { port = {}; },
    registerProcessor(_: string, Processor: new () => typeof worklet) { worklet = new Processor(); }
  };
  runInNewContext(readFileSync(new NodeURL('./audio-playback.worklet.js', import.meta.url), 'utf8'), workletGlobals);
  for (let index = 0; index <= 10; index++) {
    const samples = new Float32Array(1920).fill((index + 1) / 16);
    worklet.port.onmessage({ data: { samples, startFrame: index * 960 } });
  }
  const tally = new Uint16Array(11);
  let silentFrames = 0;
  for (let frame = 128; frame < 10_560; frame += 128) {
    workletGlobals.currentFrame = frame;
    const stereo = [new Float32Array(128), new Float32Array(128)];
    worklet.process([], [stereo]);
    for (const sample of stereo[0].subarray(0, Math.min(128, 10_560 - frame))) {
      if (sample) tally[sample * 16 - 1]++;
      else silentFrames++;
    }
  }
  expect(silentFrames).toBe(0);
  expect(Array.from(tally)).toEqual([832, 960, 960, 960, 960, 960, 960, 960, 960, 960, 960]);
});
it.each([false, true])('plays steady Opus through delayed video recovery with missing audio %s', async missing => {
  let worklet!: { port: { onmessage(event: { data: WorkletMessage }): void };
    process(inputs: [], outputs: Float32Array[][]): boolean };
  const workletGlobals = {
    currentFrame: 0, sampleRate: 48_000, AudioWorkletProcessor: class { port = {}; },
    registerProcessor(_: string, Processor: new () => typeof worklet) { worklet = new Processor(); }
  };
  runInNewContext(readFileSync(new NodeURL('./audio-playback.worklet.js', import.meta.url), 'utf8'), workletGlobals);
  const clock = new PlaybackClock(); clock.reset(true);
  const { playback, context, emit } = await setupPlayback(clock, data => worklet.port.onmessage({ data }));
  const events: Array<{ at: number; run(): void }> = [];
  for (let i = 0; i < 144; i++) {
    const capturedAt = i * 1000 / 60;
    if (i >= 60 && i < 72) continue;
    const at = capturedAt + (i >= 72 ? 165 : 20);
    events.push({ at, run: () => clock.anchor(Math.round(capturedAt * 1000), at) });
  }
  for (let i = 0; i < 120; i++) {
    if (missing && i === 90) continue;
    // Source timestamps rounded to microseconds may differ from the ideal sample grid.
    const timestamp = i * 20_000 + i % 2;
    events.push({ at: i * 20 + 28, run: () => {
      playback.packet(Uint8Array.of(1), timestamp);
      emit(timestamp, 960, undefined, (i + 1) / 128);
    } });
  }
  const gaps: number[] = [];
  const renderedSamples = new Uint16Array(120);
  let started = false, gap = 0;
  for (let frame = 0; frame < 48_000 * 2.4; frame += 128) {
    events.push({ at: frame / 48, run() {
      workletGlobals.currentFrame = frame;
      context.currentTime = frame / 48_000;
      const stereo = [new Float32Array(128), new Float32Array(128)];
      worklet.process([], [stereo]);
      for (const sample of stereo[0]) {
        if (sample) {
          renderedSamples[sample * 128 - 1]++;
          started = true;
          if (gap) gaps.push(gap);
          gap = 0;
        } else if (started) gap++;
      }
    } });
  }
  for (const event of events.sort((a, b) => a.at - b.at)) {
    vi.mocked(performance.now).mockReturnValue(event.at);
    event.run();
  }
  expect(started).toBe(true);
  expect(gaps).toEqual(missing ? [960] : []);
  // The final packets may be queued when observation ends. Every earlier block
  // must play in full, including while calibration wants to move time backwards.
  expect(Array.from(renderedSamples.slice(0, 110))).toEqual(Array.from({ length: 110 }, (_, index) => missing && index === 90 ? 0 : 960));
  await playback.close();
});
it('starts native Cloudflare screen audio with local Opus when available and closes it on stop', async () => {
  const worker = vi.fn(), close = vi.fn(), releaseFrame = vi.fn(), packet = vi.fn(), error = vi.fn();
  let output!: EncodedAudioChunkOutputCallback;
  let port!: MessagePort;
  vi.stubGlobal('Worker', worker);
  vi.stubGlobal('AudioData', class {
    constructor(readonly init: AudioDataInit) {}
    close = releaseFrame;
  });
  const configure = vi.fn();
  const encode = vi.fn(({ init }: { init: AudioDataInit }) => output({
    timestamp: init.timestamp, byteLength: 3, copyTo: (dest: ArrayBuffer) => new Uint8Array(dest).set([1, 2, 3])
  } as EncodedAudioChunk));
  vi.stubGlobal('AudioEncoder', class {
    static isConfigSupported = async () => ({ supported: true });
    state = 'configured'; encodeQueueSize = 0;
    constructor(init: AudioEncoderInit) { output = init.output; }
    configure = configure;
    encode = encode;
    close = close;
  });
  vi.stubGlobal('MediaStream', class {});
  vi.stubGlobal('AudioContext', class {
    currentTime = .04;
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource() { return { connect() {} }; }
    createGain() { return { gain: { value: 0 }, connect() {} }; }
    async resume() {} async close() {}
  });
  vi.stubGlobal('AudioWorkletNode', class {
    port = {} as MessagePort;
    constructor() { port = this.port; }
    connect() {} disconnect() {}
  });
  const capture = new ProjectAudioCapture(packet, error, { localOpus: true });
  const stop = vi.fn();
  await capture.start({ clone: () => ({ stop }) } as unknown as MediaStreamTrack);
  expect(worker).not.toHaveBeenCalled();
  expect(configure).toHaveBeenCalledWith(expect.objectContaining({
    codec: 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000, opus: { frameDuration: 20000 }
  }));
  const pcm = new MessageEvent('message', { data: { data: new Float32Array(1920), contextTime: 0.02 } });
  port.onmessage!(pcm);
  expect(encode.mock.calls[0][0].init).toMatchObject({ numberOfFrames: 960, format: 'f32', numberOfChannels: 2 });
  expect(releaseFrame).toHaveBeenCalledOnce();
  expect(new Uint8Array(packet.mock.calls[0][0])).toEqual(Uint8Array.of(1, 2, 3));
  expect(packet.mock.calls[0][1]).toBe(encode.mock.calls[0][0].init.timestamp);
  await capture.close();
  port.onmessage!(pcm);
  expect(encode).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
  expect(error).not.toHaveBeenCalled();
});

it('calibrates captured PCM timestamps from the running graph instead of its suspended zero clock', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(100);
  const track = { clone: () => ({ stop() {} }) } as unknown as MediaStreamTrack;
  const pcm: Array<{ timestampUs: number }> = [];
  const contexts: Array<{ currentTime: number; onstatechange?: () => void }> = [];
  let capturePort!: { onmessage?: (event: MessageEvent) => void };
  vi.stubGlobal('Worker', class {
    onmessage?: (event: MessageEvent) => void;
    postMessage(data: { type: string; timestampUs: number }) {
      if (data.type === 'pcm') pcm.push(data);
      else queueMicrotask(() => this.onmessage?.(new MessageEvent('message', { data: { type: data.type === 'init' ? 'ready' : 'stopped' } })));
    }
    terminate() {}
  });
  vi.stubGlobal('MediaStream', class {});
  vi.stubGlobal('AudioContext', class {
    state = 'running'; currentTime = 0;
    constructor() { contexts.push(this); }
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource() { return { connect() {} }; }
    createGain() { return { gain: { value: 0 }, connect() {} }; }
    async resume() {} async close() { this.state = 'closed'; }
  });
  vi.stubGlobal('AudioWorkletNode', class {
    port = {}; constructor() { capturePort = this.port; }
    connect() {} disconnect() {}
  });
  const capture = new ProjectAudioCapture(() => {}, message => { throw new Error(message); });
  await capture.start(track);
  now.mockReturnValue(150); contexts[0].currentTime = .02;
  capturePort.onmessage?.(new MessageEvent('message', { data: { data: new Float32Array(1920), contextTime: 0 } }));
  expect(pcm[0].timestampUs).toBe(Math.round((performance.timeOrigin + 130) * 1000));
  now.mockReturnValue(1000); contexts[0].onstatechange?.();
  capturePort.onmessage?.(new MessageEvent('message', { data: { data: new Float32Array(1920), contextTime: .02 } }));
  expect(pcm[1].timestampUs).toBe(Math.round((performance.timeOrigin + 1000) * 1000));
  await capture.close();
});
