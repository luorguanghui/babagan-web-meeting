// Opt-in local Windows test. Displays only the synthetic backdrop/test window during DXGI capture.
import { execFileSync, fork, spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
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
import { edgeLaunchArguments } from '../dist/cli.js';

if (process.platform !== 'win32' || !process.env.BABAGAN_TEST_FFMPEG || !process.argv.includes('--local-dwm')) {
  throw new Error('This interactive diagnostic requires Windows, BABAGAN_TEST_FFMPEG and --local-dwm.');
}
const root = fileURLToPath(new URL('../../../', import.meta.url));
const dir = await mkdtemp(join(resolve(tmpdir()), 'babagan-transition-'));
const abort = new globalThis.AbortController(), guarded = new EventEmitter();
const modeArg = process.argv.find(a => a.startsWith('--modes='))?.slice(8) ?? 'native,browser';
const modes = modeArg.split(',');
const codec = process.argv.find(a => a.startsWith('--codec='))?.slice(8) ?? 'auto';
if (!['auto', 'h265', 'h264'].includes(codec)) throw new Error('Use --codec=auto, --codec=h265 or --codec=h264');
if (!modes.length || !modes.every(m => m === 'native' || m === 'browser')) throw new Error('Invalid comparison modes');
const revision = process.argv.find(a=>a.startsWith('--revision='))?.slice(11);
const results = [];
const output = resolve(root, 'output/native-validation/dwm-transitions-'+Date.now()+'.json');
let modeInProgress;
let site, browser, surface, helper, sender, viewer, armed = false, expectedClose = false;
async function saveResults(failure) {
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output,JSON.stringify({browser:browser?.version(),revision:revision??'workspace',codec,
    source:'single-monitor Windows DWM synthetic foreground/backdrop, DXGI, loopback', traceThresholdBasisPoints:30,
    results, failure},null,2));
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
  browser=await chromium.launch({channel:'msedge',headless:true,args:edgeLaunchArguments('',origin).filter(f=>!f.startsWith('--user-data-dir')&&!f.startsWith('--app='))});
  for (const mode of modes) {
    modeInProgress=mode;
    const context=await browser.newContext({ viewport:{width:1280,height:720} });
    [sender,viewer]=await Promise.all([context.newPage(),context.newPage()]);
    const session=randomUUID(), errors=[];
    for(const [role,page] of [['sender',sender],['viewer',viewer]]) {
      page.on('pageerror',e=>errors.push(e.message));
      await page.goto(origin+'/apps/native-capture/diagnostics/nvenc-p2p.html?session='+session+'&role='+role+'&transition='+mode);
      await page.waitForFunction(()=>typeof globalThis.snapshot==='function');
    }
    helper=fork(fileURLToPath(new URL('./transition-helper.mjs',import.meta.url)),[origin,join(source,'apps/native-capture/dist')],
      {stdio:['ignore','ignore','inherit','ipc'],windowsHide:true});
    const ipc = new EventEmitter();
    helper.on('message',m=>{ipc.emit(m.event,m);if(m.event==='capture'&&m.detail.event==='failed')fail('Capture failed: '+m.detail.code);});
    await event(ipc,'ready');
    expectedClose=false;surface=spawn(exe,[],{windowsHide:true});
    const lines=createInterface({input:surface.stdout});
    lines.on('line',line=>{const m=JSON.parse(line);guarded.emit(m.event,m);
      if (['uncovered','unavailable','shown','covered'].includes(m.event)) console.log(mode,m.event);
      if(m.event==='uncovered'||m.event==='unavailable')fail('Synthetic coverage or DWM availability lost');});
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
        if(status.state==='p2p' && status.count>=4 && status.latest>100)break;
        if(Date.now()>startupDeadline)throw new Error('Viewer did not present the synthetic window before the startup deadline: '+JSON.stringify(status));
        await sleep(100);
      }
    } finally {globalThis.clearInterval(pulses);}
    const readyAt=Date.now();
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
    await sender.evaluate(()=>globalThis.shutdown());await viewer.evaluate(()=>globalThis.shutdown());
    const stopped=once(helper,'exit');helper.send({action:'stop'});await stopped;helper=undefined;
    armed=false;expectedClose=true;const closed=once(surface,'exit');surface.stdin.write('stop\n');await closed;surface=undefined;
    await context.close();
  }
  await saveResults();
} catch (error) {
  await saveResults({mode:modeInProgress,message:error.message});
  throw error;
} finally {
  armed=false;expectedClose=true;
  if(helper?.connected) {const done=once(helper,'exit');helper.send({action:'stop'});await done;}
  if(surface&&surface.exitCode===null) {const done=once(surface,'exit');surface.stdin.write('stop\n');await done;}
  await browser?.close();await site?.close();
  if(dirname(dir)===resolve(tmpdir())&&basename(dir).startsWith('babagan-transition-'))await rm(dir,{recursive:true,force:true});
}
