// Real, cold high-motion joins. Every start (including failure or no picture) is persisted.
import { fork, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import process from 'node:process';
import console from 'node:console';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { build, preview } from '../../web/node_modules/vite/dist/node/index.js';
import { localHostShaper } from './local-host-shaper.mjs';
import { edgeLaunchArguments } from '../dist/cli.js';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const arg = (name, fallback) => process.argv.find(a => a.startsWith('--' + name + '='))?.split('=')[1] ?? fallback;
const revision = arg('revision', 'workspace'), routes = arg('routes', 'direct,turn,cold').split(','), codecs = arg('codecs', 'av1,h265').split(',');
const repeats = Number(arg('repeats', '2')), seconds = Number(arg('seconds', '12')), viewers = Number(arg('viewers', '2'));
const chart = process.env.BABAGAN_TEST_PAN_SOURCE ? resolve(process.env.BABAGAN_TEST_PAN_SOURCE) : undefined;
const quality = process.argv.includes('--quality');
const gstreamerRtp = process.argv.includes('--gstreamer-rtp');
const remoteControl = process.argv.includes('--remote-control');
const expectedRtpCodec = arg('expect-rtp-codec', undefined);
const audio = process.argv.includes('--audio'), videoPauses = process.argv.includes('--video-pauses');
const profiles = { direct: null, turn: null,
  hostpulse: { coldMs: 0, coldMbps: 30, steadyMbps: 30, pulseAtMs: 5000, pulseMs: 1250, pulseMbps: 6, rttMs: 6, queueMs: 60, icePriority: true },
  hostcold: { coldMs: 4200, coldMbps: 3.6, steadyMbps: 30, rttMs: 6, queueMs: 35, icePriority: true },
  hoststall: { coldMs: 2500, coldMbps: 30, steadyMbps: 0.35, rttMs: 6, queueMs: 35, icePriority: true },
  cold: { coldMs: 4200, coldMbps: 3.6, steadyMbps: 30, rttMs: 12, queueMs: 35 },
  lowrtt: { coldMs: 4200, coldMbps: 3.6, steadyMbps: 30, rttMs: 6, queueMs: 35, icePriority: true },
  weak: { coldMs: 60000, coldMbps: 3.6, steadyMbps: 3.6, rttMs: 12, queueMs: 35 },
  wan: { coldMs: 4200, coldMbps: 4, steadyMbps: 14, rttMs: 80, queueMs: 45 } };
if (!process.env.BABAGAN_TEST_FFMPEG || (quality && !chart) || (videoPauses && !audio) || !routes.every(r => Object.hasOwn(profiles, r)) || !codecs.every(c => ['av1', 'h265', 'h264', 'rtp-av1'].includes(c))
  || (gstreamerRtp && (revision !== 'workspace' || !process.env.BABAGAN_GSTREAMER_PYTHON || codecs.includes('rtp-av1')))
  || (remoteControl && (!gstreamerRtp || routes.some(route => route !== 'direct')))
  || (expectedRtpCodec && (!gstreamerRtp || codecs.length !== 1 || !['av1', 'h265', 'h264'].includes(expectedRtpCodec)))
  || !Number.isInteger(repeats) || repeats < 1 || repeats > 20 || ![1, 2].includes(viewers) || !Number.isInteger(seconds) || seconds < 5 || seconds > 60)
  throw new Error('Invalid cold-run arguments');
const temp = await mkdtemp(join(resolve(tmpdir()), 'babagan-cold-')), out = resolve(root, 'output/native-validation/cold-' + Date.now());
await mkdir(out, { recursive: true });
const runtime = join(temp, 'native-runtime'), compiled = join(runtime, 'dist');
await mkdir(runtime);
await symlink(join(root, 'apps/native-capture/node_modules'), join(runtime, 'node_modules'), 'junction');
await writeFile(join(runtime, 'package.json'), JSON.stringify({ type: 'module' }));
let site, browsers = [], source = root;
const worker = (file, args = [], extra = {}) => fork(fileURLToPath(new URL(file, import.meta.url)), args, {
  stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true, env: { ...process.env, ...extra }
});
const message = child => once(child, 'message', { signal: globalThis.AbortSignal.timeout(12000) }).then(([m]) => m);
const request = async (child, body) => { const response = message(child); child.send(body); return response; };
const stop = async (child) => {
  if (!child?.connected)
    return;
  const exited = once(child, 'exit', { signal: globalThis.AbortSignal.timeout(4500) }).catch(() => child.kill());
  child.send('stop');
  await exited;
};
const summaries = [];
try {
  if (revision !== 'workspace') {
    if (!/^[a-f0-9]{7,40}$/.test(revision))
      throw new Error('Invalid revision');
    source = join(temp, 'source');
    await mkdir(source);
    const archive = execFileSync('git', ['archive', revision, 'apps/web/src', 'packages/contracts/src', 'apps/native-capture/src', 'apps/native-capture/tsconfig.json',
      'apps/native-capture/package.json', 'tsconfig.base.json', 'package.json', 'media/codec-options.mjs'], { cwd: root, maxBuffer: 32 * 1024 * 1024 });
    execFileSync('tar', ['xf', '-', '-C', source], { input: archive });
    for (const base of ['', 'apps/web', 'apps/native-capture', 'packages/contracts'])
      await symlink(join(root, base, 'node_modules'), join(source, base, 'node_modules'), 'junction');
  }
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(source, 'apps/native-capture/tsconfig.json'), '--outDir', compiled], { windowsHide: true });
  const config = { root, publicDir: resolve(root, 'apps/web/public'), configFile: false, logLevel: 'warn', resolve: { alias: {
        '/apps/web/src': resolve(source, 'apps/web/src'), '@meeting/contracts': resolve(source, 'packages/contracts/src/index.ts')
      } },
    build: { outDir: join(temp, 'bundle'), emptyOutDir: false, target: 'esnext', rollupOptions: { input: resolve(root, 'apps/native-capture/diagnostics/nvenc-p2p.html') } } };
  await build(config);
  const codeHashes = {};
  for (const [kind, location] of [['helper', compiled], ['web', join(temp, 'bundle/assets')]]) {
    for (const file of (await readdir(location)).filter(name => name.endsWith('.js')).sort()) {
      codeHashes[kind + '/' + file] = createHash('sha256').update(await readFile(join(location, file))).digest('hex');
    }
  }
  await writeFile(join(out, 'manifest.json'), JSON.stringify({ revision, head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    routes, codecs, seconds, repeats, viewers, profiles, codeHashes, quality, audio, videoPauses, gstreamerRtp, remoteControl, expectedRtpCodec,
    stimulus: chart ? { type: 'pan-chart', sha256: createHash('sha256').update(await readFile(chart)).digest('hex') } : { type: 'testsrc2' }
  }, null, 2));
  site = await preview({ ...config, preview: { host: '127.0.0.1', port: 0, headers: {
        'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp'
      } } });
  const origin = 'http://127.0.0.1:' + site.httpServer.address().port;
  for (let i = 0; i <= viewers; i++)
    browsers.push(await chromium.launch({ channel: 'msedge', headless: true, args: edgeLaunchArguments('', origin).filter(a => !a.startsWith('--user-data-dir') && !a.startsWith('--app=')).map(a => routes.some(route => route.startsWith('host')) && a.startsWith('--disable-features=') ? a + ',WebRtcHideLocalIpsWithMdns' : a) }));
  console.log(JSON.stringify({ out, revision, routes, codecs, repeats, seconds, viewers, audio, videoPauses, browser: browsers[0].version() }));
  const plan = [];
  const finalMatrix = process.argv.includes('--final-matrix');
  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const route of routes) {
      if (finalMatrix && repeat > 1 && ['hostcold','weak','lowrtt'].includes(route)) continue;
      for (const codec of codecs) plan.push({repeat, route, codec, seconds});
    }
  }
  if (finalMatrix) plan.push({ repeat: 'long', route: 'cold', codec: 'av1', seconds: 30 });
  for (const { repeat, route, codec, seconds } of plan) {
        let helper, relay, hostShim, contexts = [], tx, rx = [], joinMs, trialError;
        const id = codec + '-' + route + '-' + repeat, session = randomUUID();
        const samples = [], errors = [], ids = Array.from({ length: viewers }, (_, i) => i ? 'viewer' + (i + 1) : 'viewer');
        const nativeRtpSessions = [];
        let encoded = [], relayStats, senderEvents = [], viewerEvents = [], gpuStart = [], gpuEnd = [], controlledInputs;
        const gpuStatus = async () => Promise.all(browsers.map(async (b) => {
          const cdp = await b.newBrowserCDPSession();
          try {
            const [info, procs] = await Promise.all([cdp.send('SystemInfo.getInfo'), cdp.send('SystemInfo.getProcessInfo')]);
            return { decode: info.gpu.featureStatus.video_decode, device: info.gpu.devices[0]?.deviceString,
              gpuProcess: procs.processInfo.filter(p => p.type.toLowerCase() === 'gpu').map(p => p.id) };
          }
          finally {
            await cdp.detach();
          }
        }));
        try {
          contexts = await Promise.all(browsers.map(b => b.newContext({ viewport: { width: 1280, height: 720 } })));
          if (route.startsWith('host'))
            hostShim = localHostShaper(profiles[route]);
          else if (route !== 'direct') {
            relay = worker('./loopback-turn.mjs', [], profiles[route] ? { BABAGAN_TURN_SHAPING: JSON.stringify(profiles[route]) } : {});
            const server = await message(relay);
            await Promise.all(contexts.map(ctx => ctx.addInitScript(value => { globalThis.testTurn = value; }, server)));
          }
          helper = worker('./nvenc-p2p-helper.mjs', [origin, 'auto', compiled],
            { BABAGAN_COLD_TRACE: '1', BABAGAN_TEST_QUALITY_PANEL: quality ? '1' : '0', BABAGAN_TEST_VIDEO_PAUSES: videoPauses ? '1' : '0',
              ...(gstreamerRtp ? { BABAGAN_GSTREAMER_SCRIPT: resolve(source, 'apps/native-capture/gstreamer/sender.py') } : {}),
              ...(chart ? { BABAGAN_TEST_PAN_SOURCE: chart } : {}) });
          [tx, ...rx] = await Promise.all(contexts.map(ctx => ctx.newPage()));
          if (gstreamerRtp) tx.on('websocket', socket => {
            if (!/^\/rtp\/[a-f0-9]{32}$/.test(new URL(socket.url()).pathname)) return;
            const runtime = { codec: undefined, offers: 0, connected: false, closed: false, failures: [],
              iceStates: [], localCandidateTypes: [], remoteCandidateTypes: [], motionPackets: 0 };
            const candidateType = candidate => candidate?.candidate?.match(/\btyp (host|srflx|prflx|relay)\b/)?.[1] ?? 'end';
            nativeRtpSessions.push(runtime);
            socket.on('framesent', ({ payload }) => {
              if (typeof payload !== 'string') return;
              try {
                const message = JSON.parse(payload);
                if (message.type === 'start') runtime.codec = message.codec;
                if (message.type === 'candidate') runtime.remoteCandidateTypes.push(candidateType(message.candidate));
              } catch { runtime.failures.push('Invalid local signaling command'); }
            });
            socket.on('framereceived', ({ payload }) => {
              if (typeof payload !== 'string') return;
              try {
                const event = JSON.parse(payload);
                if (event.type === 'offer') {
                  runtime.offers++;
                  runtime.offerStreams = event.sdp.split(/\r?\n/).filter(line => /^m=|^a=msid:|^a=ssrc:\d+ msid:/.test(line));
                  runtime.offeredMotion = event.sdp.split(/\r?\n/).includes('a=x-babagan-remote-motion:1');
                }
                if (event.type === 'control-motion') runtime.motionPackets++;
                if (event.type === 'candidate') runtime.localCandidateTypes.push(candidateType(event.candidate));
                if (event.type === 'state') {
                  runtime.iceStates.push([event.connectionState, event.iceConnectionState, event.iceGatheringState]);
                  if (event.connectionState === 'connected') runtime.connected = true;
                }
                if (event.type === 'error') runtime.failures.push(String(event.message).slice(0, 180));
              } catch { runtime.failures.push('Invalid local signaling event'); }
            });
            socket.on('close', () => { runtime.closed = true; });
          });
          const peers = new Map([['sender', tx], ...ids.map((id, i) => [id, rx[i]])]);
          await Promise.all([tx, ...rx].map(async (page, i) => {
            const deliver = m => { const target = peers.get(m.to); if (target && !target.isClosed())
              return target.evaluate(data => globalThis.coldDeliver?.(data), m).catch(() => undefined); };
            await page.exposeFunction('coldPublish', m => hostShim ? hostShim.route(m, deliver) : deliver(m));
            page.on('pageerror', error => errors.push([Date.now(), i, error.message]));
            await page.goto(origin + '/apps/native-capture/diagnostics/nvenc-p2p.html?session=' + session + '&cold=1&sound=' + Number(audio) + '&control=' + Number(remoteControl)
              + '&role=' + (i ? 'viewer&id=' + ids[i - 1] : 'sender'));
            await page.waitForFunction(() => typeof globalThis.start === 'function');
            if (audio) await page.locator('video').click();
          }));
          gpuStart = await gpuStatus();
          const grant = await request(helper, session);
          await tx.evaluate(args => globalThis.prepare(args), grant);
          await sleep(500); // Existing high-motion share; no viewer, transport or encoder has been warmed.
          if (quality) {
            const reference = await request(helper, 'quality-reference');
            if (!reference) throw new Error('Missing reference text from the raw capture');
            await Promise.all(rx.map(p => p.evaluate(ref => globalThis.setQualityReference(ref), reference)));
          }
          joinMs = Date.now();
          const engines = { av1: 'native-auto', h265: 'native-hevc-first', h264: 'native-auto', 'rtp-av1': 'browser' };
          const start = tx.evaluate(args => globalThis.start(args), { bitrate: 10000000, viewerIds: ids,
            engine: engines[codec], ...(codec === 'h264' ? { codec } : {}) })
            .catch(error => errors.push([Date.now(), 'start', error.message]));
          const control = remoteControl && rx[0].waitForFunction(() => globalThis.tryNativeRtpControl(), null, { timeout: 12_000 })
            .then(() => true, () => false);
          const end = joinMs + seconds * 1000;
          while (Date.now() < end) {
            const [sender, ...receivers] = await Promise.all([tx, ...rx].map(p => p.evaluate(async () => {
              const { time, state, project, allProject, transport, offers, errors, presentedFrames, physicalDecoderSupport, capture, videoWidth, videoHeight, drawAges, audioProbe, audioWorkletProbe, receiveTracks, displayedTracks } = await globalThis.snapshot();
              return { time, state, project, allProject, transport, offers, errors, presentedFrames, physicalDecoderSupport,
                capture, videoWidth, videoHeight, drawAges, audioProbe, audioWorkletProbe, receiveTracks, displayedTracks, visibility: globalThis.document.visibilityState };
            })));
            samples.push({ sender, receivers });
            await sleep(Math.max(0, Math.min(450, end - Date.now())));
          }
          await Promise.race([start, sleep(500)]);
          if (control) {
            const accepted = await control;
            controlledInputs = await tx.evaluate(() => globalThis.nativeRtpControlInputs());
            if (!accepted || !controlledInputs) throw new Error('GStreamer remote control did not deliver a consented input');
            if (nativeRtpSessions.some(s => s.offeredMotion) && !nativeRtpSessions.some(s => s.motionPackets > 0)) {
              throw new Error('GStreamer remote control did not deliver motion on the negotiated channel');
            }
          }
          encoded = await request(helper, 'encoded');
          if (relay)
            relayStats = await request(relay, 'stats');
          [senderEvents, ...viewerEvents] = await Promise.all([tx, ...rx].map(p => p.evaluate(() => globalThis.coldEvents())));
          gpuEnd = await gpuStatus();
          if (codec === 'rtp-av1' && samples.at(-1)?.receivers.some(r => r.transport.videoCodec !== 'video/AV1'))
            throw new Error('Browser run did not negotiate AV1 RTP');
          if (gstreamerRtp) {
            const expected = expectedRtpCodec ?? codec;
            const connected = nativeRtpSessions.filter(s => s.offers === 1 && s.connected && !s.closed && !s.failures.length);
            const requested = nativeRtpSessions.filter(s => s.codec === codec);
            if (connected.length !== viewers || requested.length !== viewers || !connected.every(s => s.codec === expected)
              || !encoded.some(e => e[1] === expected)
              || !samples.at(-1)?.receivers.every(r => r.transport.videoCodec?.toLowerCase() === 'video/' + expected
                && r.transport.framesDecoded > 0 && r.presentedFrames > 0 && r.videoWidth > 0
                && (route !== 'turn' || r.transport.candidate === 'relay')
                && (!audio || r.audioProbe?.audibleFrames > 0)))
              throw new Error('Expected GStreamer peers carrying presented NVENC video and requested audio over browser RTP');
          }
          if (hostShim) {
            relayStats = hostShim.stats;
            const last = samples.at(-1);
            const checked = last && [last.sender, ...last.receivers].every(r => ['host', 'prflx'].includes(r.transport.candidate) && r.transport.remoteCandidate === 'host' && relayStats.proxyPorts.includes(r.transport.remotePort));
            if (!checked || !relayStats.packets)
              throw new Error('Selected ICE pair did not traverse the local host proxy');
          }
        }
        catch (error) {
          trialError = error.message;
        }
        const end = (joinMs ?? Date.now()) + seconds * 1000, spans = events => events.filter(e => e[0] >= joinMs && e[0] <= end);
        const reports = ids.map((identity, i) => {
          const events = spans(viewerEvents[i] ?? []), presentations = events.filter(e => e[1] === 'presented');
          const times = presentations.map(e => e[0]);
          const between = times.slice(1).map((t, j) => t - times[j]), off = senderEvents.filter(e => e[1] === 'offer' && e[4] === identity);
          const initialRtp = codec === 'rtp-av1' || gstreamerRtp;
          const firstFallback = initialRtp ? undefined : off.find(e => e[2] === 'rtp'), last = samples.at(-1)?.receivers[i];
          const nativeEnd = initialRtp ? joinMs : Math.min(end, firstFallback?.[0] ?? end);
          const native = presentations.filter(e => e[4] === 'native' && e[0] < nativeEnd).map(e => e[0]);
          const firstRtp = presentations.find(e => e[4] === 'rtp')?.[0];
          const nativeGaps = native.slice(1).map((t, j) => t - native[j]);
          const nativeFreezeMs = Math.round(Math.max(native.length ? nativeEnd - native.at(-1) : nativeEnd - joinMs, 0, ...nativeGaps));
          const buckets = Array(seconds).fill(0);
          const nativePayload = events.filter(e => e[1] === 'received' && e[0] < nativeEnd);
          const tailAt = end - 5000;
          const tailNativeReceived = nativePayload.filter(e => e[0] >= tailAt && e[6] === 'video').length;
          let previousCounter = 0, totalPresented = 0, nativePresented = 0, rtpPresented = 0, tailNativePresented = 0;
          let skippedCallbacks = 0, confirmedNativeGap = 0, lastNativeAt;
          for (const [timestamp, , counter, , path] of presentations) {
            // A busy renderer can present multiple frames between callbacks. A stream replacement can reset its counter.
            const delta = counter >= previousCounter ? counter - previousCounter : counter;
            previousCounter = counter;
            skippedCallbacks += Math.max(0, delta - 1);
            totalPresented += delta;
            if (path === 'rtp') rtpPresented += delta;
            if (path === 'native' && timestamp < nativeEnd) {
              nativePresented += delta;
              if (timestamp >= tailAt) tailNativePresented += delta;
              if (lastNativeAt !== undefined && delta > 0) confirmedNativeGap = Math.max(confirmedNativeGap, (timestamp - lastNativeAt) / delta);
              lastNativeAt = timestamp;
            }
            const bin = Math.floor((timestamp - joinMs) / 1000);
            if (bin >= 0 && bin < seconds) buckets[bin] += delta;
          }
          const payloadBps = (start, stop) =>
            stop > start ? nativePayload.filter(e => e[0] >= start).reduce((total, e) => total + e[4], 0) * 8000 / (stop - start) : 0;
          const qualityEvents = events.filter(e => e[1] === 'quality');
          const gaps = kind => events.filter(e => e[1] === kind && e[3] < nativeEnd).map(e => [Math.round(e[3] - joinMs), e[2]]);
          const audioArrivals = events.filter(e => e[1] === 'received' && e[6] === 'audio' && e[0] < nativeEnd);
          const drawAges = samples.flatMap(sample => sample.receivers[i]?.drawAges ?? []).filter(Number.isFinite).sort((a, b) => a - b);
          const drawAgeP95 = drawAges.length ? Math.round(drawAges[Math.ceil(drawAges.length * 0.95) - 1]) : undefined;
          return { identity, route: last?.transport.candidate, state: last?.state, codec: events.filter(e => e[1] === 'channel' && String(e[3]).endsWith('_nvenc')).map(e => e[3])[0],
            nativePresented, nativeFps: initialRtp ? null : nativePresented * 1000 / (nativeEnd - joinMs), nativeWindowMs: nativeEnd - joinMs, nativeFreezeMs,
            nativeReceivedBps: payloadBps(joinMs, nativeEnd), tailNativeFps: nativeEnd === end ? tailNativePresented / 5 : null,
            tailNativeReceivedFps: nativeEnd === end ? tailNativeReceived / 5 : null,
            tailNativeReceivedBps: nativeEnd === end ? payloadBps(tailAt, end) : null,
            confirmedInteriorNativeGapMs: Math.round(confirmedNativeGap),
            firstNativeMs: native.length ? Math.round(native[0] - joinMs) : null, nativeDecoded: events.filter(e => e[1] === 'decoded' && e[0] < nativeEnd).length,
            drawAgeP95,
            configuredCodecs: [...new Set(events.filter(e => e[1] === 'decoderConfig').map(e => e[2].codec))],
            afterRtpOfferPresented: totalPresented - nativePresented, skippedCallbacks,
            firstRtpMs: firstRtp === undefined ? null : Math.round(firstRtp - joinMs),
            rtpPresented, rtpFps: firstRtp === undefined ? null : rtpPresented * 1000 / (end - firstRtp),
            rtpCodec: last?.transport.videoCodec,
            ...(quality ? { quality: qualityEvents.map(e => [Math.round(e[0] - joinMs), e[2], e[3], e[4]]) } : {}),
            ...(audio ? { audioGaps: gaps('audioGap'), audioWorkletGaps: gaps('audioWorkletGap'), audioArrivals: audioArrivals.length,
              audioProbe: last?.audioProbe, audioWorkletProbe: last?.audioWorkletProbe,
              audioMaxReceiveGapMs: Math.round(Math.max(0, ...audioArrivals.slice(1).map((e, j) => e[0] - audioArrivals[j][0]))) } : {}),
            finalMode: last?.project?.implementation ?? (last?.transport?.videoRtp ? 'rtp' : 'none'),
            firstMs: times.length ? Math.round(times[0] - joinMs) : null, presented: totalPresented, fpsBuckets: buckets,
            longestPostFirstGapMs: times.length ? Math.round(Math.max(end - times.at(-1), 0, ...between)) : null,
            longestIncludingStartupMs: Math.round(Math.max(times.length ? times[0] - joinMs : seconds * 1000, times.length ? end - times.at(-1) : 0, ...between)),
            fallbackMs: firstFallback ? Math.round(firstFallback[0] - joinMs) : null, presentedFpsAfter5s: buckets.slice(5).reduce((a, b) => a + b, 0) / Math.max(1, buckets.length - 5),
            postLastMs: times.length ? Math.round(end - times.at(-1)) : seconds * 1000,
            offers: off.map(e => [Math.round(e[0] - joinMs), e[2]]), last: samples.at(-1)?.sender.allProject?.[identity]?.project, receiver: last?.project };
        });
        const dispatch = [...Map.groupBy(spans(senderEvents).filter(e => e[1] === 'dispatch'), e => e[2])].map(([channel, events]) => ({
          channel, fragments: events.length, maxGapMs: Math.round(Math.max(0, ...events.slice(1).map((e, i) => e[0] - events[i][0])))
        }));
        const summary = { id, route, codec, repeat, joinMs, seconds, trialError, errors, reports, relayStats,
          ...(gstreamerRtp ? { nativeRtpSessions, controlledInputs } : {}),
          firstKeys: encoded.filter(e => e[5]).filter((e, i, a) => a.findIndex(x => x[7] === e[7]) === i),
          dispatch,
          failures: spans(senderEvents).filter(e => e[1] === 'senderError' || (e[1] === 'deliveryPolicy' && e.at(-1) === true)) };
        summaries.push(summary);
        await writeFile(join(out, id + '.json'), JSON.stringify({ summary, profile: profiles[route], gpuStart, gpuEnd, samples, encoded, senderEvents, viewerEvents }));
        await writeFile(join(out, 'summary.json'), JSON.stringify({ revision, seconds, viewers, summaries }, null, 2));
        console.log(JSON.stringify({ id, error: trialError, first: reports.map(v => v.firstMs), gaps: reports.map(v => v.longestPostFirstGapMs), frames: reports.map(v => v.presented), fallback: reports.map(v => v.fallbackMs), fail: summary.failures, drop: relayStats?.dropped }));
        await Promise.allSettled([tx, ...rx].filter(Boolean).map(p => p.evaluate(() => globalThis.shutdown?.())));
        await Promise.allSettled(contexts.map(ctx => ctx.close()));
        await stop(helper);
        await stop(relay);
        hostShim?.close();
      }
}
finally {
  await Promise.allSettled(browsers.map(b => b.close()));
  await site?.close();
  if (dirname(temp) === resolve(tmpdir()) && basename(temp).startsWith('babagan-cold-'))
    await rm(temp, { recursive: true, force: true });
}
if (gstreamerRtp && summaries.some(trial => trial.trialError)) process.exitCode = 1;
