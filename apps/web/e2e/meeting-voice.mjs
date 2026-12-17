/* global window, AudioContext, MediaStream, RTCPeerConnection, setTimeout */
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'vite';
import { once } from 'node:events';
import process from 'node:process';
import console from 'node:console';

// Build with production asset handling: data URLs, worklet registration and
// structured cloning of WebAssembly.Module can't be exercised with jsdom.
const root = fileURLToPath(new URL('../',import.meta.url));
const id = root + 'voice-test-entry.js';
const bundle = await build({root, configFile:false, logLevel:'error',
  plugins:[{name:'voice-test',resolveId:s=>s===id?id:null,load:s=>s===id?[
    'import {LocalAudioTrack, RemoteAudioTrack} from "livekit-client";',
    'import {AudioPlayback} from "./src/meeting/audio-playback.ts";',
    'import {enhanceMicrophone} from "./src/meeting/voice-processor.ts";',
    'import {watchVoicePlayout} from "./src/meeting/voice-playout.ts";',
    'window.testVoice = {LocalAudioTrack, RemoteAudioTrack, AudioPlayback, enhanceMicrophone, watchVoicePlayout};'
  ].join('\n'):null}],
  build:{write:false,rollupOptions:{input:id, output:{entryFileNames:'run.js'}}}});
const assets = new Map(bundle.output.map(item=>['/'+item.fileName, item.code ?? item.source]));
const server = createServer((req,res)=>{
  if(req.url==='/') return res.end('<script type="module" src="/run.js"></script>');
  if(!assets.has(req.url)){res.writeHead(404);res.end();return;}
  res.setHeader('Content-Type',req.url.endsWith('.wasm')?'application/wasm':'text/javascript');
  res.end(assets.get(req.url));
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const browser=await chromium.launch({channel:process.env.VOICE_BROWSER??'msedge',headless:true,
  args:['--autoplay-policy=no-user-gesture-required']}).catch(error => { server.close(); throw error; });
try {
  const page=await browser.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:'+server.address().port);
  await page.waitForFunction(()=>!!window.testVoice);
  const evidence=await page.evaluate(async()=>{
    const {LocalAudioTrack,RemoteAudioTrack,AudioPlayback,enhanceMicrophone,watchVoicePlayout}=window.testVoice;
    const sleep=ms=>new Promise(done=>setTimeout(done,ms));
    const ctx=new AudioContext({sampleRate:48000});
    await ctx.resume();
    const input=ctx.createMediaStreamDestination();
    const buffer=ctx.createBuffer(1,48000,48000);
    const floats=buffer.getChannelData(0);
    let seed=32;
    for(let i=0;i<floats.length;i++){
      seed=(Math.imul(seed,1664525)+1013904223)|0;
      floats[i]=seed/2147483648*.015;
    }
    const source=ctx.createBufferSource();source.buffer=buffer;source.loop=true;
    source.connect(input);source.start();
    const mic=input.stream.getAudioTracks()[0];
    const track=new LocalAudioTrack(mic,undefined,false,ctx);
    const send=new RTCPeerConnection({iceServers:[]}), recv=new RTCPeerConnection({iceServers:[]});
    const sender=send.addTrack(mic,input.stream);
    track.sender=sender;
    send.onicecandidate=({candidate})=>{if(candidate)void recv.addIceCandidate(candidate)};
    recv.onicecandidate=({candidate})=>{if(candidate)void send.addIceCandidate(candidate)};
    await send.setLocalDescription(await send.createOffer());
    await recv.setRemoteDescription(send.localDescription);
    await recv.setLocalDescription(await recv.createAnswer());
    await send.setRemoteDescription(recv.localDescription);
    const receiver=recv.getReceivers()[0];
    const stop=watchVoicePlayout(receiver);
    const meter=stream=>{
      const analyser=ctx.createAnalyser();
      analyser.fftSize=2048;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const data=new Float32Array(analyser.fftSize);
      return ()=>{analyser.getFloatTimeDomainData(data);return Math.sqrt(data.reduce((a,x)=>a+x*x,0)/data.length)};
    };
    const before=meter(input.stream);
    await enhanceMicrophone(track,()=>true);
    const processed=track.mediaStreamTrack;
    const after=meter(new MediaStream([processed]));
    await sleep(1600);
    const a=before(),b=after();
    const selected=sender.track===processed && mic!==processed;
    await track.mute();
    const muted=!processed.enabled && !mic.enabled;
    await track.unmute();
    const resumed=processed.enabled && mic.enabled;
    const stats=Array.from((await receiver.getStats()).values()).find(s=>s.type==='inbound-rtp');
    const target=receiver.jitterBufferTarget;
    // Send a steady, quiet tone through real Opus and measure the stream
    // actually assigned to the LiveKit speaker element on the receiving end.
    const tone=ctx.createOscillator(), quiet=ctx.createGain(), toneOut=ctx.createMediaStreamDestination();
    quiet.gain.value=.02;
    tone.connect(quiet).connect(toneOut);tone.start();
    await sender.replaceTrack(toneOut.stream.getAudioTracks()[0]);
    const remote=new RemoteAudioTrack(receiver.track,'voice',receiver);
    const speaker=remote.attach();
    window.document.body.append(speaker);
    const original=speaker.srcObject;
    const playback=new AudioPlayback();
    await playback.add(speaker,'quiet');
    const raw=meter(original);
    playback.setParticipantVolume('quiet',3);
    await sleep(800);
    const amplified=speaker.srcObject;
    const mixed=meter(amplified);
    // The two analysers sample different render quanta. Measure a sustained
    // level, rather than a single frame during Opus startup or jitter repair.
    const measure=async()=>{
      await sleep(200);
      const ratios=[];
      for(let i=0;i<11;i++){
        await sleep(70);
        const input=raw();
        if(input>.001) ratios.push(mixed()*speaker.volume/input);
      }
      if(ratios.length<8) throw new Error('Insufficient received audio');
      ratios.sort((a,b)=>a-b);
      return ratios[Math.floor(ratios.length/2)];
    };
    const gain=await measure();
    playback.setVolume(.5);
    const half=await measure();
    const playing=!speaker.paused && !speaker.muted && speaker.srcObject===amplified;
    playback.setVolume(0);
    const masterMuted=speaker.volume===0;
    playback.setVolume(.5);
    playback.setParticipantVolume('quiet',1);
    await sleep(300);
    const restored=speaker.srcObject===original && speaker.volume===.5 && !speaker.paused && raw()>0
      && amplified.getAudioTracks()[0].readyState==='ended';
    playback.setParticipantVolume('quiet',2);
    const secondOutput=speaker.srcObject.getAudioTracks()[0];
    playback.clear();remote.detach(speaker);tone.stop();
    const released=secondOutput.readyState==='ended' && receiver.track.readyState==='live';
    stop();track.stop();send.close();recv.close();await ctx.close();
    return {selected,muted,resumed,outputEnded:processed.readyState==='ended',target,gain,half,playing,masterMuted,restored,released,
      received:stats?.packetsReceived,attenuationDb:Math.round(20*Math.log10(a/b)*10)/10};
  });
  console.log(JSON.stringify({evidence,errors}));
  assert.deepEqual(errors,[]);
  assert(evidence.selected && evidence.muted && evidence.resumed && evidence.outputEnded);
  assert(evidence.received>5);
  assert(evidence.target>=40 && evidence.target<=140);
  assert(Number.isFinite(evidence.attenuationDb) && evidence.attenuationDb>=8);
  assert(evidence.playing && evidence.masterMuted && evidence.restored && evidence.released);
  assert(Math.abs(evidence.gain-3)<.15 && Math.abs(evidence.half-1.5)<.1);
} finally {
  await browser.close();server.close();
}
