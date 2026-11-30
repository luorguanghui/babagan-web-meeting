// Opt-in local Windows test. Displays only the synthetic backdrop/test window during DXGI capture.
import { execFileSync, fork, spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import console from 'node:console';
import process from 'node:process';
import { build, preview } from '../../web/node_modules/vite/dist/node/index.js';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { transitionChange as analyze } from './transition-observer.mjs';
import { localHostShaper } from './local-host-shaper.mjs';
import { edgeLaunchArguments } from '../dist/cli.js';

if (process.platform !== 'win32' || !process.env.BABAGAN_TEST_FFMPEG || !process.argv.includes('--local-dwm')) {
  throw new Error('This interactive diagnostic requires Windows, BABAGAN_TEST_FFMPEG and --local-dwm.');
}
const root = fileURLToPath(new URL('../../../', import.meta.url));
const dir = await mkdtemp(join(resolve(tmpdir()), 'babagan-transition-'));
const abort = new globalThis.AbortController(), guarded = new EventEmitter();
const modeArg = process.argv.find(a => a.startsWith('--modes='))?.slice(8) ?? 'native,browser';
const modes = modeArg.split(',');
const benchmark = process.argv.includes('--drag-benchmark');
const gpuCapture = process.argv.includes('--gpu-capture');
const shaped = process.argv.includes('--drag-shaper');
const codec = process.argv.find(a => a.startsWith('--codec='))?.slice(8) ?? 'auto';
if (!['auto', 'h265', 'h264'].includes(codec)) throw new Error('Use --codec=auto, --codec=h265 or --codec=h264');
if (!modes.length || !modes.every(m => m === 'native' || m === 'browser')) throw new Error('Invalid comparison modes');
if (benchmark && (modes.length !== 1 || modes[0] !== 'native' || !process.env.BABAGAN_GSTREAMER_PYTHON)) {
  throw new Error('Use --drag-benchmark --modes=native and the bundled GStreamer runtime');
}
if ((gpuCapture || shaped) && !benchmark) throw new Error('--gpu-capture and --drag-shaper require the drag benchmark');
const revision = process.argv.find(a=>a.startsWith('--revision='))?.slice(11);
const results = [];
const nativeRtpSessions=[];
const captureRequests=[];
let startupState;
const output = resolve(root, 'output/native-validation/dwm-transitions-'+Date.now()+'.json');
let modeInProgress;
let site, browser, viewerBrowser, surface, helper, sender, viewer, resourceSampler, hostShim, armed = false, expectedClose = false;
const shaping=shaped ? { coldMs:0,coldMbps:30,steadyMbps:30,pulseMs:4000,pulseMbps:4,rttMs:6,queueMs:45,icePriority:true } : undefined;
async function saveResults(failure) {
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output,JSON.stringify({browser:browser?.version(),revision:revision??'workspace',codec,
    source:'single-monitor Windows DWM synthetic foreground/backdrop, DXGI, loopback', traceThresholdBasisPoints:30,
    ...(benchmark ? { capturePath: gpuCapture ? 'D3D11' : 'I420', browserPreview: gpuCapture ? 'synthetic 1fps placeholder' : 'native raw preview', shaping } : {}),
    results, failure, ...(benchmark ? { nativeRtpSessions, captureRequests, startupState } : {})},null,2));
  console.log(output);
}
function fail(message) {
  if (!armed) return;
  armed=false; abort.abort(new Error(message)); helper?.send({ action:'stop' });
}
async function event(emitter, name, ms=8000) {
  const timeout = globalThis.AbortSignal.timeout(ms);
  try { return (await once(emitter, name, { signal: globalThis.AbortSignal.any([abort.signal, timeout]) }))[0]; }
  catch { throw abort.signal.reason ?? new Error('Timed out waiting for '+name); }
}
async function command(name, expect=name) {
  abort.signal.throwIfAborted();
  const done=event(guarded,expect); surface.stdin.write(name+'\n'); return done;
}
try {
  let source = root;
  if (revision) {
    if (!/^[a-f0-9]{7,40}$/.test(revision)) throw new Error('Expected Git commit hash');
    source = join(dir,'snapshot');await mkdir(source);
    const archive = execFileSync('git',['archive',revision,'apps/web/src','packages/contracts/src','apps/native-capture/src',
      'apps/native-capture/tsconfig.json','apps/native-capture/package.json','tsconfig.base.json','package.json','media/codec-options.mjs'],{cwd:root,maxBuffer:32*1024*1024});
    execFileSync('tar',['xf','-','-C',source],{input:archive});
    for (const base of ['','apps/web','apps/native-capture','packages/contracts']) await symlink(join(root,base,'node_modules'),join(source,base,'node_modules'),'junction');
    execFileSync(process.execPath,[join(root,'node_modules/typescript/bin/tsc'),'-p',join(source,'apps/native-capture/tsconfig.json')],{windowsHide:true});
  }
  const csc=join(process.env.WINDIR,'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), exe=join(dir,'TransitionStimulus.exe');
  execFileSync(csc,['/nologo','/target:exe','/r:System.Windows.Forms.dll','/r:System.Drawing.dll','/out:'+exe,
    resolve(root,'apps/native-capture/diagnostics/TransitionStimulus.cs')],{windowsHide:true});
  const config={ root,configFile:false,publicDir:resolve(root,'apps/web/public'),logLevel:'warn',
    resolve:{alias:{'/apps/web/src':resolve(source,'apps/web/src'),'@meeting/contracts':resolve(source,'packages/contracts/src/index.ts')}},
    build:{outDir:join(dir,'site'),target:'esnext',rollupOptions:{input:resolve(root,'apps/native-capture/diagnostics/nvenc-p2p.html')}} };
  await build(config);
  site=await preview({...config,preview:{host:'127.0.0.1',port:0,headers:{
    'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'}}});
  const origin='http://127.0.0.1:'+site.httpServer.address().port;
  const browserArgs=edgeLaunchArguments('',origin).filter(f=>!f.startsWith('--user-data-dir')&&!f.startsWith('--app='));
  const launch={channel:'msedge',headless:true,args:browserArgs.map(arg=>
    shaping && arg.startsWith('--disable-features=') ? arg+',WebRtcHideLocalIpsWithMdns' : arg)};
  browser=await chromium.launch(launch);
  if (benchmark) viewerBrowser=await chromium.launch(launch);
  for (const mode of modes) {
    modeInProgress=mode;
    const context=await browser.newContext({ viewport:{width:1280,height:720} });
    const receiverContext=viewerBrowser ? await viewerBrowser.newContext({ viewport:{width:1280,height:720} }) : context;
    [sender,viewer]=await Promise.all([context.newPage(),receiverContext.newPage()]);
    if (benchmark) {
      sender.on('response',response=>{
        if (new URL(response.url()).pathname!=='/frames-http') return;
        let gpu;
        try { gpu=response.request().postDataJSON()?.gpuRtp===true; } catch { /* Record status even without a request body. */ }
        captureRequests.push({at:Date.now(),gpu,status:response.status()});
      });
      sender.on('websocket',socket=>{
        if (!/^\/rtp\/[a-f0-9]{32}$/.test(new URL(socket.url()).pathname)) return;
        const trace={at:Date.now(),events:[],closedAt:undefined};
        nativeRtpSessions.push(trace);
        socket.on('framereceived',({payload})=>{
          if (typeof payload!=='string') return;
          try {
            const event=JSON.parse(payload);
            const at=Date.now();
            if (event.type==='offer') trace.events.push({at,type:'offer'});
            if (event.type==='state'||event.type==='error'||event.type==='gpu-stats') trace.events.push({at,...event});
          } catch { trace.events.push({at:Date.now(),type:'invalid-event'}); }
        });
        socket.on('close',()=>{trace.closedAt=Date.now();});
      });
      if (shaping) hostShim=localHostShaper(shaping);
      const peers={sender,viewer};
      const deliver=message=>peers[message.to]?.evaluate(data=>globalThis.coldDeliver?.(data),message).catch(()=>undefined);
      for (const page of [sender,viewer])
        await page.exposeFunction('coldPublish',message=>hostShim ? hostShim.route(message,deliver) : deliver(message));
    }
    const session=randomUUID(), errors=[];
    for(const [role,page] of [['sender',sender],['viewer',viewer]]) {
      page.on('pageerror',e=>errors.push(e.message));
      await page.goto(origin+'/apps/native-capture/diagnostics/nvenc-p2p.html?session='+session+'&role='+role+
        '&transition='+(benchmark ? 'drag' : mode)+(gpuCapture ? '&gpuCapture=1' : '')+(shaped ? '&cold=1' : ''));
      await page.waitForFunction(()=>typeof globalThis.snapshot==='function');
    }
    const legacyTrace=benchmark && !gpuCapture ? join(dir,'legacy-rtp-pads.ndjson') : undefined;
    const diagnosticEnv={...process.env,BABAGAN_TEST_DWM_BENCHMARK:benchmark ? '1' : '0'};
    if (legacyTrace) {
      diagnosticEnv.BABAGAN_TEST_LEGACY_RTP_ORIGINAL=process.env.BABAGAN_GSTREAMER_SCRIPT ?? join(source,'apps/native-capture/gstreamer/sender.py');
      diagnosticEnv.BABAGAN_TEST_LEGACY_RTP_TRACE_FILE=legacyTrace;
      diagnosticEnv.BABAGAN_GSTREAMER_SCRIPT=fileURLToPath(new URL('./trace-legacy-rtp.py',import.meta.url));
    }
    helper=fork(fileURLToPath(new URL('./transition-helper.mjs',import.meta.url)),[origin,join(source,'apps/native-capture/dist')],
      {stdio:['ignore','ignore','inherit','ipc'],windowsHide:true,env:diagnosticEnv});
    const ipc = new EventEmitter();
    helper.on('message',m=>{ipc.emit(m.event,m);if(m.event==='capture'&&m.detail.event==='failed')fail('Capture failed: '+m.detail.code);});
    await event(ipc,'ready');
    expectedClose=false;surface=spawn(exe,[],{windowsHide:true});
    const lines=createInterface({input:surface.stdout});
    lines.on('line',line=>{const m=JSON.parse(line);guarded.emit(m.event,m);
      if (['uncovered','unavailable','shown','covered'].includes(m.event)) console.log(mode,m.event,m.reason ?? '');
      if(m.event==='uncovered'||m.event==='unavailable')fail('Synthetic coverage or DWM availability lost'+(m.reason ? ': '+m.reason : ''));});
    surface.once('exit',()=>{if(!expectedClose)fail('Stimulus exited');});
    await event(guarded,'shown');
    await sleep(120);await command('check','covered');await command('normal');
    armed=true;
    const grant=event(ipc,'grant');helper.send({action:'arm',session});
    const {port,token}=await grant;
    const joinedAt=Date.now();
    const start=sender.evaluate(args=>globalThis.start(args),{port,token,bitrate:10_000_000,
      codec:codec==='h265'?'auto':codec,engine:codec==='h265'?'native-hevc-first':'native-auto'});
    const pulses=globalThis.setInterval(()=>{if(armed&&surface?.stdin.writable)surface.stdin.write('pulse\n');},65);
    try {
      await Promise.race([start,new Promise((_,reject)=>abort.signal.addEventListener('abort',()=>reject(abort.signal.reason),{once:true}))]);
      const startupDeadline=Date.now()+22000;
      for (;;) {
        abort.signal.throwIfAborted();
        const status=await viewer.evaluate(async()=>{
          const r=await globalThis.snapshot(), samples=globalThis.transitionSamples().presented;
          return {state:r.state, count:samples.length, latest:samples.at(-1)?.[1], project:r.project};
        });
        if (benchmark) startupState=status;
        if(status.state==='p2p' && status.count>=4 && status.latest>100)break;
        if(Date.now()>startupDeadline)throw new Error('Viewer did not present the synthetic window before the startup deadline: '+JSON.stringify(status));
        await sleep(100);
      }
    } finally {globalThis.clearInterval(pulses);}
    const readyAt=Date.now();
    if (benchmark) {
      const resources=[];
      const cdp=await browser.newBrowserCDPSession();
      const browserProcesses=await cdp.send('SystemInfo.getProcessInfo');
      await cdp.detach();
      const senderBrowserPid=browserProcesses.processInfo.find(item=>item.type.toLowerCase()==='browser')?.id;
      if (!senderBrowserPid) throw new Error('Could not isolate the sender browser process');
      resourceSampler=spawn('pwsh',['-NoLogo','-NoProfile','-NonInteractive','-File',
        fileURLToPath(new URL('./sample-native-resources.ps1',import.meta.url)),'-HelperProcessId',String(helper.pid),
        '-SenderBrowserProcessId',String(senderBrowserPid)],
        {windowsHide:true,stdio:['ignore','pipe','inherit']});
      createInterface({input:resourceSampler.stdout}).on('line',line=>{
        try { resources.push(JSON.parse(line)); } catch { /* A failed counter read is reflected in the raw summary. */ }
      });
      const quietAt=(await command('normal')).at;
      await sleep(4200);
      const dragEnd=event(guarded,'dragDone',shaped ? 29000 : 11000);
      void dragEnd.catch(()=>{});
      const dragAt=(await command(shaped?'drag-long':'drag','drag')).at;
      await sleep(shaped ? 2000 : 4000);
      abort.signal.throwIfAborted();
      const bitrateAt=Date.now();
      if (hostShim && shaping) {
        if (hostShim.stats.start===null) throw new Error('No media crossed the local shaping ports');
        shaping.pulseAtMs=bitrateAt-hostShim.stats.start;
      } else await sender.evaluate(()=>globalThis.diagnosticSetBitrate(5_000_000));
      const dragEndedAt=(await dragEnd).at;
      await sleep(300);
      abort.signal.throwIfAborted();
      const samples=await viewer.evaluate(()=>globalThis.transitionSamples());
      const [tx,rx]=await Promise.all([sender,viewer].map(page=>page.evaluate(()=>globalThis.snapshot())));
      const report=event(ipc,'report');helper.send({action:'report'});
      const raw=await report;
      const legacyRtp=legacyTrace ? (await readFile(legacyTrace,'utf8')).trim().split('\n').map(line=>JSON.parse(line)) : [];
      const firstSecond=lane=>lane.filter(sample=>sample[0]>=dragAt && sample[0]<dragAt+1000).length;
      const firstSecondMoves=lane=>{
        let previous=lane.findLast(sample=>sample[0]<dragAt && sample[2]!=null)?.[2];
        let changed=0;
        for (const [at, , position] of lane) {
          if (at<dragAt || at>=dragAt+1000 || position==null) continue;
          if (previous===undefined || Math.abs(position-previous)>=25) { changed++; previous=position; }
        }
        return changed;
      };
      const forwardWindow=raw.rtpSubmitted.filter(row=>row[0]>=dragAt+1000 && row[0]<bitrateAt);
      const inputAges=forwardWindow.map(row=>row[0]-row[2]/1000).sort((a,b)=>a-b);
      const describe=ages=>ages.length ? { count:ages.length, medianMs:ages[Math.floor(ages.length*.5)],
        p95Ms:ages[Math.floor(ages.length*.95)] } : undefined;
      const ages=describe(inputAges);
      const rtpAges=describe(legacyRtp.filter(row=>row[0]>=dragAt+1000 && row[0]<bitrateAt)
        .map(row=>row[0]-row[1]/1000).sort((a,b)=>a-b));
      const newRateK=new Set(raw.encoded.filter(row=>row[0]>=bitrateAt && row[3] && row[6]===4_464_285)
        .map(row=>row[4]+'/'+row[2]));
      const stepKey=raw.rtpSubmitted.find(row=>row[0]>=bitrateAt && row[3] && newRateK.has(row[2]+'/'+row[4]));
      const result={mode,quietAt,dragAt,...(shaped ? { congestionAt:bitrateAt, proxy:hostShim.stats } : { bitrateAt }),dragEndedAt,readyAt,transport:rx.transport,
        dimensions:[rx.videoWidth,rx.videoHeight],errors:[...errors,...tx.errors,...rx.errors],
        offers:tx.offers,capturePath:raw.rtpPeers[0]?.format,codec:raw.rtpPeers[0]?.codec,
        firstSecond:{ filtered:firstSecond(raw.samples),encoded:firstSecond(raw.encoded),rtpSubmitted:firstSecond(raw.rtpSubmitted),
          decoded:firstSecond(samples.decoded),presented:firstSecond(samples.presented),
          decodedMoves:firstSecondMoves(samples.decoded),presentedMoves:firstSecondMoves(samples.presented) },
        legacyCaptureToRtpHandoff:ages,legacyCaptureToWebRtc:rtpAges,nextLegacyKeyMs:stepKey ? stepKey[0]-bitrateAt : undefined,
        encoderInstances:raw.encoderInstances,rtpPeers:raw.rtpPeers,resources,raw,legacyRtp,viewer:samples};
      results.push(result);
      const expectedCodec={auto:'av1',h265:'h265',h264:'h264'}[codec];
      if(raw.rtpPeers.length!==1||raw.rtpPeers[0].format!==(gpuCapture?'D3D11':'I420')||raw.rtpPeers[0].codec!==expectedCodec||
        !rx.transport.videoRtp||rx.transport.videoCodec?.toLowerCase()!=='video/'+expectedCodec||
        rx.videoWidth!==1920||rx.videoHeight!==1080||tx.offers.length!==1||
        (shaped && !hostShim.stats.proxyPorts.includes(rx.transport.remotePort)))
        throw new Error('The requested native RTP path did not sustain the guarded benchmark');
      console.log(JSON.stringify({mode,capturePath:result.capturePath,firstSecond:result.firstSecond,ages,rtpAges,
        nextLegacyKeyMs:result.nextLegacyKeyMs,encoderInstances:raw.encoderInstances,resources:resources.length}));
    } else {
    await command('normal');await sleep(750);
    const stages=[];
    const measure = () => sender.evaluate(async()=>{const s=await globalThis.snapshot();return {project:s.project,transport:s.transport};});
    let previous=await measure();
    for(let repeat=0;repeat<5;repeat++) {
      for(const [action,stage] of [['maximize','maximize'],['restore','unmaximize'],['minimize','minimize'],['restore','unminimize']]) {
        const postIdle=repeat>=3 && (stage==='maximize'||stage==='minimize');
        if(postIdle)await sleep(4000);
        const row=await command(action);
        await sleep(850);abort.signal.throwIfAborted();const next=await measure();
        stages.push({repeat,stage,period:postIdle?'after-4s-idle':(!repeat&&stage==='maximize')?'first-after-ready':'warm',at:row.at,
          senderDrops:next.project ? next.project.droppedFrames-previous.project.droppedFrames : undefined,
          senderQueueDrops:next.project ? next.project.queueDrops-previous.project.queueDrops : undefined,
          encodedFrames:next.project ? next.project.encodedFrames-previous.project.encodedFrames : next.transport.framesEncoded-previous.transport.framesEncoded,
          sentBytes:next.project ? next.project.sentBytes-previous.project.sentBytes : undefined});previous=next;
      }
    }
    const samples=await viewer.evaluate(()=>globalThis.transitionSamples());
    const [tx,rx]=await Promise.all([sender,viewer].map(p=>p.evaluate(()=>globalThis.snapshot())));
    const report=event(ipc,'report');helper.send({action:'report'});const raw=await report;
    const metrics=stages.map(s=>{
      const units=raw.encoded.filter(x=>x[0]>=s.at&&x[0]<s.at+650), inputs=raw.admitted.filter(x=>x[0]>=s.at&&x[0]<s.at+650);
      return {...s,dxgiSamples:raw.inputPts.filter(x=>x[0]>=s.at&&x[0]<s.at+650).length,
        helperAccessUnits:units.length, maxUnitBytes:Math.max(0,...units.map(x=>x[2])), keyUnits:units.filter(x=>x[3]).length,
        rejectedInputs:inputs.filter(x=>!x[2]).length,capture:analyze(raw.samples,s.at),decoded:analyze(samples.decoded,s.at),presented:analyze(samples.presented,s.at)};
    });
    const expectedEncoder={auto:'av1_nvenc',h265:'hevc_nvenc',h264:'h264_nvenc'}[codec];
    const result={mode,readyAt,encoder:tx.project?.implementation??tx.transport.videoCodec,transport:rx.transport,
      firstPresentedMs:samples.presented.length?Math.round(samples.presented[0][0]-joinedAt):null,
      requestedNativeStayedActive:mode==='native' ? tx.project?.implementation===expectedEncoder && rx.project?.implementation===expectedEncoder : undefined,
      channels:rx.channels,sender:tx.project??tx.transport,errors:[...errors,...tx.errors,...rx.errors],
      stages:metrics,helperFrames:raw.samples,dxgiFrames:raw.inputPts,encoded:raw.encoded,viewer:samples};
    results.push(result);
    console.log(JSON.stringify({mode,stages:metrics.map(s=>[s.stage,s.capture.distinctChanges,s.decoded.distinctChanges,s.presented.distinctChanges,s.presented.longestGapMs,s.presented.firstMs,s.presented.lastMs])}));
    }
    await sender.evaluate(()=>globalThis.shutdown());await viewer.evaluate(()=>globalThis.shutdown());
    const stopped=once(helper,'exit');helper.send({action:'stop'});await stopped;helper=undefined;
    armed=false;expectedClose=true;const closed=once(surface,'exit');surface.stdin.write('stop\n');await closed;surface=undefined;
    await context.close();
    if (receiverContext!==context) await receiverContext.close();
  }
  await saveResults();
} catch (error) {
  await saveResults({mode:modeInProgress,message:error.message});
  throw error;
} finally {
  armed=false;expectedClose=true;
  hostShim?.close();
  resourceSampler?.kill();
  if(helper?.connected) {const done=once(helper,'exit');helper.send({action:'stop'});await done;}
  if(surface&&surface.exitCode===null) {const done=once(surface,'exit');surface.stdin.write('stop\n');await done;}
  await Promise.all([browser?.close(),viewerBrowser?.close()]);await site?.close();
  if(dirname(dir)===resolve(tmpdir())&&basename(dir).startsWith('babagan-transition-'))await rm(dir,{recursive:true,force:true});
}
