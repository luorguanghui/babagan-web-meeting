// Opt-in local Windows test. Displays only the synthetic backdrop/test window during DXGI capture.
import { execFile, execFileSync, fork, spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';
import console from 'node:console';
import process from 'node:process';
import { build, preview } from '../../web/node_modules/vite/dist/node/index.js';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { transitionChange as analyze } from './transition-observer.mjs';
import { localHostShaper } from './local-host-shaper.mjs';
import { edgeLaunchArguments } from '../dist/cli.js';
import { getWindowsGpuMonitor, gpuOutputSize } from '../dist/gpu-capture.js';

if (process.platform !== 'win32' || !process.env.BABAGAN_TEST_FFMPEG || !process.argv.includes('--local-dwm')) {
  throw new Error('This interactive diagnostic requires Windows, BABAGAN_TEST_FFMPEG and --local-dwm.');
}
const root = fileURLToPath(new URL('../../../', import.meta.url));
const workOverride = process.env.BABAGAN_TEST_RTP_WORK_ROOT;
const reportOverride = process.env.BABAGAN_TEST_RTP_REPORT_ROOT;
if ([workOverride, reportOverride].some(value => value !== undefined && !isAbsolute(value))) {
  throw new Error('RTP diagnostic work and report roots must be absolute paths');
}
const workRoot = resolve(workOverride ?? tmpdir());
const reportRoot = resolve(reportOverride ?? resolve(root, 'output/native-validation'));
await mkdir(workRoot, { recursive: true });
const dir = await mkdtemp(join(workRoot, 'babagan-transition-'));
const abort = new globalThis.AbortController(), guarded = new EventEmitter();
const modeArg = process.argv.find(a => a.startsWith('--modes='))?.slice(8) ?? 'native,browser';
const modes = modeArg.split(',');
const benchmark = process.argv.includes('--drag-benchmark');
const gpuCapture = process.argv.includes('--gpu-capture');
const shaped = process.argv.includes('--drag-shaper');
const comparison = process.argv.find(a => a.startsWith('--rtp-ab='))?.slice(9);
const comparisonRepeats = Number(process.argv.find(a => a.startsWith('--rtp-repeats='))?.slice(14) ?? 3);
const comparisonBitrateArg = process.argv.find(a => a.startsWith('--rtp-bitrate='))?.slice(14);
const comparisonBitrate = Number(comparisonBitrateArg ?? 10_000_000);
const expectedVideo = /^(\d{3,4})x(\d{3,4})$/.exec(process.env.BABAGAN_TEST_RTP_EXPECTED_VIDEO ?? '1920x1080');
if (!expectedVideo) throw new Error('BABAGAN_TEST_RTP_EXPECTED_VIDEO must be WIDTHxHEIGHT');
const [expectedWidth, expectedHeight] = expectedVideo.slice(1).map(Number);
const codec = process.argv.find(a => a.startsWith('--codec='))?.slice(8) ?? 'auto';
if (!['auto', 'h265', 'h264'].includes(codec)) throw new Error('Use --codec=auto, --codec=h265 or --codec=h264');
if (!modes.length || !modes.every(m => m === 'native' || m === 'browser')) throw new Error('Invalid comparison modes');
if (benchmark && (modes.length !== 1 || modes[0] !== 'native' || !process.env.BABAGAN_GSTREAMER_PYTHON)) {
  throw new Error('Use --drag-benchmark --modes=native and the runtime required by the comparison');
}
if ((gpuCapture || shaped) && !benchmark) throw new Error('--gpu-capture and --drag-shaper require the drag benchmark');
if (comparisonBitrateArg !== undefined && (!comparison || !Number.isSafeInteger(comparisonBitrate)
  || comparisonBitrate < 1_000_000 || comparisonBitrate > 40_000_000)) {
  throw new Error('--rtp-bitrate expects a comparison cap from 1000000 to 40000000 bits/s');
}
const revision = process.argv.find(a=>a.startsWith('--revision='))?.slice(11);
if (comparison && (!['gstreamer', 'libwebrtc', 'both'].includes(comparison) || !gpuCapture || shaped || revision
  || !Number.isInteger(comparisonRepeats) || comparisonRepeats < 1 || comparisonRepeats > 10
  || (comparison !== 'gstreamer' && !process.env.BABAGAN_LIBWEBRTC_RTP))) {
  throw new Error('Use the workspace guarded GPU drag fixture, a valid --rtp-ab engine, 1–10 repeats and the built libwebrtc executable when selected.');
}
const runs = comparison ? Array.from({ length: comparisonRepeats }, (_, repeat) =>
  (comparison === 'both' ? (repeat % 2 ? ['libwebrtc', 'gstreamer'] : ['gstreamer', 'libwebrtc']) : [comparison])
    .map(engine => ({ mode: 'native', engine, pair: repeat + 1 }))).flat() : modes.map(mode => ({ mode }));
const results = [];
const nativeRtpSessions=[];
const captureRequests=[];
let startupState;
let captureLayout;
const output = resolve(reportRoot, `${comparison ? 'd3d11-rtp-ab' : 'dwm-transitions'}-${Date.now()}.json`);
let modeInProgress;
let site, browser, viewerBrowser, surface, helper, sender, viewer, resourceSampler, hostShim, armed = false, expectedClose = false;
const shaping=shaped ? { coldMs:0,coldMbps:30,steadyMbps:30,pulseMs:4000,pulseMbps:4,rttMs:6,queueMs:45,icePriority:true } : undefined;
async function saveResults(failure) {
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output,JSON.stringify({browser:browser?.version(),revision:revision??'workspace',codec,
    source:'single-monitor Windows DWM synthetic foreground/backdrop, DXGI, loopback', traceThresholdBasisPoints:30,
    ...(comparison ? { comparison, comparisonRepeats, workload: `${expectedWidth}x${expectedHeight} at 60 fps, ${comparisonBitrate} bits/s, 8 s moving synthetic window, Opus tone and authorized control`,
      pacerBurstMs: process.env.BABAGAN_RTP_PACER_BURST_MS, playoutMaxMs: process.env.BABAGAN_RTP_TEST_PLAYOUT_MAX_MS,
      rtpEventLogDir: process.env.BABAGAN_RTP_EVENT_LOG_DIR,
      bridgeArrivalDiagnostic: process.env.BABAGAN_GPU_HANDOFF_DIAGNOSTICS === '1', captureLayout } : {}),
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
function addTraceFrame(trace, direction, payload) {
  if (typeof payload !== 'string') return;
  try {
    const message = JSON.parse(payload);
    const at = Date.now();
    if (message.type === 'offer' || message.type === 'answer') {
      const lines = message.sdp.split(/\r?\n/);
      const [session, ...media] = message.sdp.split(/\r?\nm=/);
      const video = media.find(section => section.startsWith('video '));
      const playoutDelayExtmaps = video ? (session + '\n' + video).split(/\r?\n/).flatMap(line => {
        const match = /^a=extmap:(\d+)(?:\/(\w+))?\s+https?:\/\/www\.webrtc\.org\/experiments\/rtp-hdrext\/playout-delay(?:\s|$)/.exec(line);
        return match ? [{ id: Number(match[1]), direction: match[2] }] : [];
      }) : [];
      trace.events.push({ at, direction, type: message.type, cursor: lines.includes('a=x-babagan-remote-cursor:1'),
        libwebrtc: lines.includes('a=x-babagan-native-libwebrtc:1'), playoutDelayExtmaps });
    } else if (message.type === 'control') {
      const { id, ...control } = JSON.parse(message.message);
      if (control.type.startsWith('cursor-') || ['request', 'granted', 'ended'].includes(control.type)) {
        trace.events.push({ at, direction, phase: 'control', ...control });
      }
    } else if (message.type?.startsWith('cursor-') || ['state', 'error', 'gpu-stats'].includes(message.type)) {
      trace.events.push({ at, direction, ...message });
    }
  } catch { trace.events.push({ at: Date.now(), type: 'invalid-event' }); }
}

function steadyCadence(frames, start, end) {
  const steady = frames.filter(row => row.at >= start && row.at < end);
  const duration = steady.at(-1)?.at - steady[0]?.at;
  if (!(duration >= 5_000)) throw new Error('Fewer than five seconds of steady frame presentations');
  const gaps = steady.slice(1).map((sample, i) => sample.at - steady[i].at).sort((a, b) => a - b);
  const percentile = fraction => gaps[Math.ceil(gaps.length * fraction) - 1];
  return { durationMs: duration, videoFrames: steady.at(-1).frames - steady[0].frames,
    fps: 1_000 * (steady.at(-1).frames - steady[0].frames) / duration,
    callbacks: steady.length, p95GapMs: percentile(0.95), p99GapMs: percentile(0.99), maxGapMs: gaps.at(-1) };
}

function frameMetadataWindow(frames, start, end) {
  const samples = frames.filter(sample => sample.at >= start && sample.at < end);
  const difference = (a, b) => Number.isFinite(a) && Number.isFinite(b) ? a - b : undefined;
  const intervals = samples.slice(1).map((sample, i) => {
    const previous = samples[i];
    const rtpTicks = difference(sample.rtpTimestamp, previous.rtpTimestamp);
    const mediaSeconds = difference(sample.mediaTime, previous.mediaTime);
    return { presentationMs: sample.at - previous.at, expectedDisplayMs: difference(sample.expectedDisplayAt, previous.expectedDisplayAt),
      callbackMs: difference(sample.actualCallbackAt, previous.actualCallbackAt), receiveMs: difference(sample.receiveAt, previous.receiveAt),
      rtpMs: rtpTicks === undefined ? undefined : (rtpTicks >>> 0) / 90,
      mediaMs: mediaSeconds === undefined ? undefined : mediaSeconds * 1000,
      presentedFrames: sample.frames - previous.frames };
  });
  const distribution = values => {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!sorted.length) return { samples: 0 };
    const percentile = fraction => sorted[Math.ceil(sorted.length * fraction) - 1];
    return { samples: sorted.length, medianMs: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99),
      maxMs: sorted.at(-1), over25Ms: sorted.filter(value => value >= 25).length, negative: sorted.filter(value => value < 0).length };
  };
  return { samples,
    intervals: Object.fromEntries(['presentationMs', 'expectedDisplayMs', 'callbackMs', 'receiveMs', 'rtpMs', 'mediaMs']
      .map(field => [field, distribution(intervals.map(row => row[field]))])),
    processing: distribution(samples.map(frame => frame.processingDurationMs)),
    receiveToExpectedDisplay: distribution(samples.map(frame => difference(frame.expectedDisplayAt, frame.receiveAt))),
    callbackLateness: distribution(samples.map(frame => difference(frame.actualCallbackAt, frame.expectedDisplayAt))),
    multiplePresentationsBetweenCallbacks: intervals.filter(row => row.presentedFrames > 1).length,
    longPresentationGaps: intervals.flatMap((row, i) => row.presentationMs >= 25 ? [{ index: i + 1, ...row }] : []) };
}

function counterDeltas(first, last, fields) {
  return Object.fromEntries(fields.flatMap(field => {
    const before = first[field], after = last[field];
    return Number.isFinite(before) && Number.isFinite(after) && (after >= before || field === 'packetsLost')
      ? [[field, after - before]] : [];
  }));
}

function receiverWindow([first, last], start, end) {
  const durationMs = last.statsAt - first.statsAt;
  if (last.id !== first.id || last.ssrc !== first.ssrc || last.transportId !== first.transportId
    || last.pairId !== first.pairId || !(durationMs >= 5_000)) {
    throw new Error('The steady RTP samples did not span five seconds on the same inbound stream and path');
  }
  const delta = counterDeltas(first.counters, last.counters, Object.keys(last.counters));
  const required = ['framesReceived', 'framesDecoded', 'framesDropped', 'packetsReceived', 'bytesReceived'];
  if (required.some(field => !Number.isFinite(delta[field]))) throw new Error('The steady viewer RTP frame/packet counters were incomplete');
  const rate = field => Number.isFinite(delta[field]) ? delta[field] * 1000 / durationMs : undefined;
  const average = (field, count) => Number.isFinite(delta[field]) && delta[count] > 0 ? 1000 * delta[field] / delta[count] : undefined;
  return { durationMs, first, last, startRequestOffsetMs: first.requestedAt - start, endRequestOffsetMs: last.requestedAt - end,
    delta, receivedFps: rate('framesReceived'), decodedFps: rate('framesDecoded'), droppedFps: rate('framesDropped'),
    payloadBitrateBps: rate('bytesReceived') * 8,
    meanJitterBufferMs: average('jitterBufferDelay', 'jitterBufferEmittedCount'),
    meanJitterBufferTargetMs: average('jitterBufferTargetDelay', 'jitterBufferEmittedCount'),
    meanJitterBufferMinimumMs: average('jitterBufferMinimumDelay', 'jitterBufferEmittedCount'),
    meanFrameAssemblyMs: average('totalAssemblyTime', 'framesAssembledFromMultiplePackets'),
    meanFirstPacketToDecodeMs: average('totalProcessingDelay', 'framesDecoded'),
    meanDecodedFrameIntervalMs: average('totalInterFrameDelay', 'framesDecoded'),
    meanDecodeMs: average('totalDecodeTime', 'framesDecoded') };
}

function encoderWindow(samples, start, end) {
  const rows = samples.filter(row => row.at >= start && row.at < end && Number.isFinite(row.encodedFrames));
  const first = rows[0], last = rows.at(-1);
  if (!first || first === last || last.at <= first.at) return;
  const fields = ['capturedFrames', 'convertedFrames', 'encoderInputFrames', 'encodedFrames', 'encodedBytes',
    'encodedHandoffAcceptedFrames', 'encodedHandoffMissingCaptureFrames', 'encodedHandoffInvalidSizeFrames',
    'encodedHandoffQueueRefusals', 'encodedHandoffWaitingForKeyDrops',
    'bridgeReceivedFrames', 'bridgeSubmittedFrames', 'bridgeDroppedFrames'];
  const durationMs = last.at - first.at;
  const delta = counterDeltas(first, last, fields);
  const rate = field => Number.isFinite(delta[field]) ? delta[field] * 1000 / durationMs : undefined;
  const targets = rows.map(row => row.encoderBitrateBps).filter(Number.isFinite);
  const intervals = rows.filter(row => row.encodedHandoffIntervals).map(row => ({ at: row.at, ...row.encodedHandoffIntervals }));
  const bridgeArrival = rows.filter(row => row.bridgeArrival).map(row => ({ at: row.at, ...row.bridgeArrival }));
  return { durationMs, firstAt: first.at, lastAt: last.at, samples: rows.length, delta,
    capturedFps: rate('capturedFrames'), encodedFps: rate('encodedFrames'),
    bridgeReceivedFps: rate('bridgeReceivedFrames'), bridgeSubmittedFps: rate('bridgeSubmittedFrames'),
    encodedBitrateBps: Number.isFinite(delta.encodedBytes) ? 8 * rate('encodedBytes') : undefined,
    ...(targets.length ? { encoderTargetBps: { min: Math.min(...targets), max: Math.max(...targets) } } : {}),
    intervals, ...(bridgeArrival.length ? { bridgeArrival } : {}) };
}

async function nativeWorkers(helperPid) {
  const query = `
    $all = @(Get-CimInstance -ClassName Win32_Process -Property Name,ProcessId,ParentProcessId)
    $descendants = [Collections.Generic.HashSet[int]]::new()
    [void]$descendants.Add(${helperPid})
    do {
      $changed = $false
      foreach ($item in $all) {
        if ($descendants.Contains($item.ParentProcessId) -and $descendants.Add($item.ProcessId)) { $changed = $true }
      }
    } while ($changed)
    $rows = @(foreach ($item in $all) {
      if ($item.ProcessId -eq ${helperPid} -or !$descendants.Contains($item.ProcessId)) { continue }
      $modules = @(Get-Process -Id $item.ProcessId -Module -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ModuleName)
      [PSCustomObject]@{ name=$item.Name; readableModules=($modules.Count -gt 0);
        mediaModules=@($modules | Where-Object { $_ -match '^(?:lib)?gst|gstreamer|nvencodeapi' }) }
    })
    ConvertTo-Json -InputObject $rows -Depth 3 -Compress
  `;
  const { stdout } = await promisify(execFile)('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', query],
    { encoding: 'utf8', windowsHide: true, timeout: 8_000, signal: abort.signal });
  return JSON.parse(stdout);
}

async function compareCursor(point, trace) {
  await viewer.evaluate(point => window.beginComparisonCursor(point), point);
  const sample = () => viewer.evaluate(() => window.comparisonCursorState());
  const passedBoundary = (shown, event) => Number.isInteger(event?.rtpTimestamp)
    && Number.isInteger(shown.latestRtp) && ((shown.latestRtp - event.rtpTimestamp) >>> 0) < 0x8000_0000;
  const wait = (fn, arg) => viewer.waitForFunction(fn, arg, { timeout: 6500 });
  await wait(point => {
    const state = window.comparisonCursorState(point);
    return state.phase === 'ready' && state.changed > 8 && Number.isInteger(state.latestRtp);
  }, point);
  const before = await sample();
  await viewer.evaluate(() => window.requestComparisonControl());
  await sender.waitForFunction(() => window.comparisonCursorState().awaitingConsent, undefined, { timeout: 6500 });
  const pending = await sample();
  if (await viewer.evaluate(() => window.sendComparisonInput()) || pending.changed <= 8
    || trace.events.some(event => event.type === 'cursor-mode' && event.direction === 'command')) {
    throw new Error('Input or cursor change escaped the pre-consent state');
  }
  await sender.evaluate(() => window.approveComparisonControl());
  await wait(point => {
    const state = window.comparisonCursorState(point);
    return state.phase === 'active' && state.cursor === 'arrow' && state.changed <= 3;
  }, point);
  const local = await sample();
  const hiddenFrame = trace.events.find(event => event.type === 'cursor-mode-applied' && event.showCursor === false);
  if (!passedBoundary(local, hiddenFrame)) throw new Error('Local cursor did not follow the actual hidden RTP frame');
  if (!await viewer.evaluate(() => window.sendComparisonInput())) throw new Error('Could not send granted input');
  await sender.waitForFunction(() => window.nativeRtpControlInputs() === 1, undefined, { timeout: 6500 });
  const unsupported = await command('cursor-unsupported');
  if (!unsupported.valid) throw new Error('The fixture could not set the unsupported cursor');
  await wait(point => {
    const state = window.comparisonCursorState(point);
    return state.reset !== undefined && state.changed <= 3;
  }, point);
  const held = await sample();
  if (held.changed > 3 || held.premature || trace.events.some(event => event.type === 'cursor-mode' && event.direction === 'command' && event.showCursor === true)) {
    throw new Error('Captured cursor reappeared before the reset acknowledgement');
  }
  await viewer.evaluate(epoch => window.acknowledgeComparisonCursorReset(epoch), held.reset);
  const visibleFrame = await wait(point => {
    const state = window.comparisonCursorState(point);
    return state.phase === 'active' && state.cursor === 'video' && state.firstRestored ? state : false;
  }, point);
  // The browser can report the first visible frame before the parallel local
  // WebSocket trace is delivered. Check that exact frame after trace delivery.
  const restored = await visibleFrame.jsonValue();
  await visibleFrame.dispose();
  const findRestore = () => trace.events.findIndex(event => event.epoch === held.reset
    && event.type === 'cursor-mode-applied' && event.showCursor === true);
  const deadline = Date.now() + 1_500;
  let restoreIndex = findRestore();
  while (restoreIndex < 0 && Date.now() < deadline) {
    await sleep(15, undefined, { signal: abort.signal });
    restoreIndex = findRestore();
  }
  const resetAck = trace.events.findIndex(event => event.epoch === held.reset && event.type === 'cursor-reset-ack');
  const request = trace.events.findIndex(event => event.epoch === held.reset && event.type === 'cursor-mode'
    && event.direction === 'command' && event.showCursor === true);
  const restoredFrame = trace.events[restoreIndex];
  if (restored.premature || resetAck < 0 || request <= resetAck || restoreIndex <= request || !passedBoundary(restored.firstRestored, restoredFrame)) {
    throw new Error(`Video cursor restore boundary mismatch (first visible RTP ${restored.firstRestored?.latestRtp}, native boundary ${restoredFrame?.rtpTimestamp}, ACK/request/applied indexes ${resetAck}/${request}/${restoreIndex})`);
  }
  return { before, pending, local, held, restored, hiddenFrame, restoredFrame, authorizedInputs: 1 };
}
try {
  if (comparison) {
    const monitor = await getWindowsGpuMonitor();
    const video = monitor && gpuOutputSize(monitor);
    captureLayout = { display: monitor && [monitor.width, monitor.height], video: video && [video.width, video.height] };
    if (!monitor || video?.width !== expectedWidth || video.height !== expectedHeight) {
      throw new Error(`The fixed ${expectedWidth}×${expectedHeight} capture layout is required; detected ${JSON.stringify(captureLayout)}`);
    }
  }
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
  for (const { mode, engine, pair } of runs) {
    modeInProgress=engine ?? mode;
    const currentRtpSessions = [];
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
        const trace={at:Date.now(),events:[],closedAt:undefined,...(engine ? { engine, pair } : {})};
        currentRtpSessions.push(trace);
        nativeRtpSessions.push(trace);
        socket.on('framereceived',({payload})=>{
          if (engine) { addTraceFrame(trace, 'event', payload); return; }
          if (typeof payload!=='string') return;
          try {
            const event=JSON.parse(payload);
            const at=Date.now();
            if (event.type==='offer') trace.events.push({at,type:'offer'});
            if (event.type==='state'||event.type==='error'||event.type==='gpu-stats') trace.events.push({at,...event});
          } catch { trace.events.push({at:Date.now(),type:'invalid-event'}); }
        });
        if (engine) socket.on('framesent', ({ payload }) => addTraceFrame(trace, 'command', payload));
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
        '&transition='+(benchmark ? 'drag' : mode)+(gpuCapture ? '&gpuCapture=1' : '')+(shaped ? '&cold=1' : '')+
        (engine ? '&sound=1&control=1&rtpComparison=1' : ''));
      await page.waitForFunction(()=>typeof globalThis.snapshot==='function');
    }
    const legacyTrace=benchmark && !gpuCapture ? join(dir,'legacy-rtp-pads.ndjson') : undefined;
    const diagnosticEnv={...process.env,BABAGAN_TEST_DWM_BENCHMARK:benchmark ? '1' : '0'};
    if (engine) {
      diagnosticEnv.BABAGAN_TEST_RTP_ENGINE = engine;
      diagnosticEnv.BABAGAN_LIBWEBRTC_GPU = engine === 'gstreamer' ? '0' : '1';
      diagnosticEnv.BABAGAN_DXGI_CURSOR_SEPARATION_VERIFIED = '1';
    }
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
    expectedClose=false;surface=spawn(exe,engine ? ['--cursor-comparison'] : [],{windowsHide:true});
    const lines=createInterface({input:surface.stdout});
    lines.on('line',line=>{const m=JSON.parse(line);guarded.emit(m.event,m);
      if (['uncovered','unavailable','shown','covered'].includes(m.event)) console.log(mode,m.event,m.reason ?? '');
      if(m.event==='uncovered'||m.event==='unavailable')fail('Synthetic coverage or DWM availability lost'+(m.reason ? ': '+m.reason : ''));});
    surface.once('exit',()=>{if(!expectedClose)fail('Stimulus exited');});
    await event(guarded,'shown');
    await sleep(120);await command('check','covered');await command('normal');
    const cursorPoint = engine ? await command('cursor-arrow') : undefined;
    if (engine && !cursorPoint?.valid) throw new Error('Could not place a verified test cursor on the guarded backdrop');
    armed=true;
    const grant=event(ipc,'grant');helper.send({action:'arm',session});
    const {port,token}=await grant;
    const joinedAt=Date.now();
    const start=sender.evaluate(args=>globalThis.start(args),{port,token,bitrate:engine ? comparisonBitrate : 10_000_000,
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
    if (engine) {
      const [trace] = currentRtpSessions;
      if (!trace || !trace.events.some(event => event.type === 'offer' && event.cursor && event.libwebrtc === (engine === 'libwebrtc'))) {
        throw new Error(`Did not negotiate cursor-enabled ${engine} in the guarded capture`);
      }
      const cursor = await compareCursor(cursorPoint, trace);
      await viewer.evaluate(() => window.beginComparisonCadence());
      await command('normal');
      const dragEnd = event(guarded, 'dragDone', 11000);
      void dragEnd.catch(() => {});
      const dragAt = (await command('drag')).at;
      const [steadyStart, steadyEnd] = [dragAt + 1000, dragAt + 7000];
      const receiverSamples = viewer.evaluate(([start, end]) => window.comparisonRtpBounds(start, end), [steadyStart, steadyEnd]);
      void receiverSamples.catch(() => {});
      await dragEnd;
      abort.signal.throwIfAborted();
      await command('check', 'covered');
      const frames = await viewer.evaluate(() => window.comparisonCadence());
      const receiver = receiverWindow(await receiverSamples, steadyStart, steadyEnd);
      const [tx, rx] = await Promise.all([sender, viewer].map(page => page.evaluate(() => window.snapshot())));
      const firstPresentedAt = (await viewer.evaluate(() => window.transitionSamples().presented))[0]?.[0];
      const report = event(ipc, 'report'); helper.send({ action: 'report' });
      const raw = await report;
      const expectedCodec = { auto: 'av1', h265: 'h265', h264: 'h264' }[codec];
      const [rtpPeer] = raw.rtpPeers;
      const gpu = raw.gpuStats.findLast(row => row.captureMemory && row.encoderMemory && row.encodedFrames > 0);
      const encoder = encoderWindow(raw.gpuStats, steadyStart, steadyEnd);
      const workers = engine === 'libwebrtc' ? await nativeWorkers(helper.pid) : undefined;
      abort.signal.throwIfAborted();
      const run = { mode, engine, pair, startupMs: firstPresentedAt - joinedAt, readyMs: readyAt - joinedAt,
        setting: { bitrate: comparisonBitrate, fps: 60, width: expectedWidth, height: expectedHeight, codec: expectedCodec },
        media: { videoCodec: rx.transport.videoCodec, transport: rx.transport.protocol, audioRms: rx.audioRms, state: rx.state,
          width: rx.videoWidth, height: rx.videoHeight, offers: tx.offers.length,
          audioMeter: rx.audioProbe, steadyAudioGaps: rx.comparisonAudioGaps.filter(gap => gap.at >= steadyStart && gap.at < steadyEnd) },
        steady: { startAt: steadyStart, endAt: steadyEnd, ...steadyCadence(frames, steadyStart, steadyEnd) },
        videoTiming: frameMetadataWindow(frames, steadyStart, steadyEnd),
        gpu: gpu && { capture: gpu.captureMemory, encoderInput: gpu.encoderMemory, encodedFrames: gpu.encodedFrames,
          captureAdapter: gpu.captureAdapterLuid, encoderAdapter: gpu.encoderAdapterLuid, adapterTransfer: gpu.adapterTransfer },
        rtpPeer, receiver, encoder, cursor, workers, errors: [...errors, ...tx.errors, ...rx.errors] };
      results.push(run);
      if (currentRtpSessions.length !== 1 || raw.rtpPeers.length !== 1 || rtpPeer.engine !== engine
        || rtpPeer.format !== 'D3D11' || rtpPeer.codec !== expectedCodec || rtpPeer.maxBitrate !== comparisonBitrate || tx.offers.length !== 1
        || !rx.transport.videoRtp || rx.transport.videoCodec?.toLowerCase() !== 'video/' + expectedCodec
        || rtpPeer.width !== expectedWidth || rtpPeer.height !== expectedHeight
        || rx.videoWidth !== expectedWidth || rx.videoHeight !== expectedHeight || rx.state !== 'p2p'
        || !(rx.audioRms > 0.01) || !(rx.audioProbe?.audibleFrames >= 48_000 * 5) || !Number.isFinite(run.startupMs) || run.errors.length
        || gpu?.captureMemory !== 'D3D11Memory' || gpu.encoderMemory !== 'D3D11Memory'
        || !gpu.captureAdapterLuid || !gpu.encoderAdapterLuid
        || !trace.events.some(event => event.type === 'answer' && event.cursor)) {
        throw new Error(`${engine} did not sustain the requested D3D11 NVENC video, audio and cursor path (presented ${rx.videoWidth}×${rx.videoHeight}, ${tx.offers.length} offers)`);
      }
      const reference = results[0].gpu;
      if (run.gpu.captureAdapter !== reference.captureAdapter || run.gpu.encoderAdapter !== reference.encoderAdapter
        || run.gpu.adapterTransfer !== reference.adapterTransfer) throw new Error('The GPU adapter or texture transfer changed between runs');
      if (workers && (!workers.some(worker => worker.name.toLowerCase() === basename(process.env.BABAGAN_LIBWEBRTC_RTP).toLowerCase()
        && worker.readableModules && !worker.mediaModules.some(name => /^(?:lib)?gst|gstreamer|nvencodeapi/i.test(name)))
        || !workers.some(worker => worker.name.toLowerCase() === basename(process.env.BABAGAN_GSTREAMER_PYTHON).toLowerCase()
          && worker.readableModules && worker.mediaModules.some(name => /^(?:lib)?gst|gstreamer/i.test(name))
          && worker.mediaModules.some(name => /^nvencodeapi/i.test(name))))) {
        throw new Error('The libwebrtc lane did not prove separate GStreamer NVENC and libwebrtc RTP workers');
      }
      console.log(JSON.stringify({ ...run, videoTiming: { ...run.videoTiming, samples: run.videoTiming.samples.length,
        longPresentationGaps: run.videoTiming.longPresentationGaps.length } }));
    } else if (benchmark) {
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
    armed=false;expectedClose=true;
    const restored = engine ? event(guarded, 'cursor-restored') : undefined;
    const closed=once(surface,'exit');surface.stdin.write('stop\n');await closed;surface=undefined;
    if (restored) { await restored; results.at(-1).cursorPositionRestored = true; }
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
  if(dirname(dir)===workRoot&&basename(dir).startsWith('babagan-transition-'))await rm(dir,{recursive:true,force:true});
}
