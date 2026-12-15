import { afterEach, expect, it, vi } from 'vitest';
import { Track, TrackEvent, type LocalAudioTrack } from 'livekit-client';
import { VoiceProcessor } from './voice-processor.js';

afterEach(() => vi.unstubAllGlobals());

function setup() {
  const output = () => ({ enabled:true, stop:vi.fn() });
  const source = {connect: vi.fn(), disconnect:vi.fn()};
  const port = { postMessage:vi.fn(), close:vi.fn() };
  const node = {port, connect:vi.fn(), disconnect:vi.fn(), onprocessorerror: undefined as (()=>void) | undefined};
  vi.stubGlobal('AudioWorkletNode',vi.fn(function(){return node;}));
  vi.stubGlobal('MediaStream',vi.fn(function(){}));
  const outputs = [output(),output()];
  let index = 0;
  const audioContext = {
    sampleRate:48000, state:'running',
    audioWorklet:{addModule:vi.fn(async()=>{})},
    createMediaStreamSource:vi.fn(()=>source),
    createMediaStreamDestination:vi.fn(()=>({stream:{getAudioTracks:()=>[outputs[index++]]}})),
    addEventListener:vi.fn(), removeEventListener:vi.fn()
  };
  const handlers = new Map<string,()=>void>();
  const local = { on:(event:string,cb:()=>void)=>handlers.set(event,cb), off:(event:string)=>handlers.delete(event),
    getProcessor:()=>processor, stopProcessor:vi.fn(async()=>{}), isMuted:false };
  const track = {kind:'audio',readyState:'live',enabled:true,stop:vi.fn()};
  const processor:VoiceProcessor = new VoiceProcessor({} as WebAssembly.Module,local as unknown as LocalAudioTrack);
  const opts={track:track as unknown as MediaStreamTrack, kind:Track.Kind.Audio as const,
    audioContext:audioContext as unknown as AudioContext};
  return {processor,track,outputs,handlers,node,source,opts,audioContext};
}

it('keeps the microphone mute boundary and tears down only its own output on device change',async()=>{
  const {processor,track,outputs,handlers,opts,audioContext}=setup();
  await processor.init(opts);
  expect(processor.processedTrack).toBe(outputs[0]);
  handlers.get(TrackEvent.Muted)!();
  expect(outputs[0].enabled).toBe(false);
  handlers.get(TrackEvent.Unmuted)!();
  expect(outputs[0].enabled).toBe(true);
  await processor.restart({kind:Track.Kind.Audio,track:opts.track});
  expect(audioContext.audioWorklet.addModule).toHaveBeenCalledTimes(1);
  expect(outputs[0].stop).toHaveBeenCalledOnce();
  expect(processor.processedTrack).toBe(outputs[1]);
  await processor.destroy();
  expect(handlers.size).toBe(0);
  expect(outputs[1].stop).toHaveBeenCalledOnce();
  expect(track.stop).not.toHaveBeenCalled();
});

it('switches to an unprocessed passthrough if the worklet fails, without losing the call',async()=>{
  const {processor,opts,node,source}=setup();
  await processor.init(opts);
  const output=node.connect.mock.calls[0][0];
  node.onprocessorerror!();
  expect(source.connect).toHaveBeenLastCalledWith(output);
  expect(node.disconnect).toHaveBeenCalled();
  await processor.destroy();
});

it('leaves the native microphone untouched for unsupported audio formats',async()=>{
  const {processor,audioContext,opts}=setup();
  audioContext.sampleRate=44100;
  await expect(processor.init(opts)).rejects.toThrow();
  expect(audioContext.createMediaStreamSource).not.toHaveBeenCalled();
  expect(processor.processedTrack).toBeUndefined();
});
