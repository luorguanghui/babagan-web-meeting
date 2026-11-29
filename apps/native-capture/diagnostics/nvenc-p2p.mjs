// Run after building @meeting/native-capture. Only the FFmpeg acquisition input and signaling are synthetic.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import console from 'node:console';
import process from 'node:process';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { build, preview } from '../../web/node_modules/vite/dist/node/index.js';
import { edgeLaunchArguments } from '../dist/cli.js';


const ffmpeg = process.env.BABAGAN_TEST_FFMPEG;
if (!ffmpeg) throw new Error('Set BABAGAN_TEST_FFMPEG to the bundled FFmpeg executable');
const seconds = Number(process.argv[2] ?? 30), bitrate = Number(process.argv[3] ?? 10_000_000);
const publisher = process.argv[4] ?? 'auto';
const localTurn = process.argv.includes('--local-turn');
const expectedTransport = localTurn ? 'turn' : 'p2p';
const withAudio = process.argv.includes('--audio');
const denyViewerAv1 = process.argv.includes('--viewer-no-av1');
if (!['auto', 'h265', 'h264'].includes(publisher) || !Number.isInteger(seconds) || seconds < 5 || seconds > 600
  || !Number.isInteger(bitrate) || bitrate < 1e6 || bitrate > 40e6) {
  throw new Error('Usage: node nvenc-p2p.mjs [5–600 seconds] [1000000–40000000 bps] [auto|h265|h264 publisher ceiling] [--audio] [--viewer-no-av1]');
}
const root = fileURLToPath(new URL('../../../', import.meta.url));
const config = { root, publicDir: resolve(root, 'apps/web/public'), configFile: false,
  resolve: { alias: { '@meeting/contracts': resolve(root, 'packages/contracts/src/index.ts') } } };
const hosting = { host: '127.0.0.1', port: 0, headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' } };
let vite, bundle, helper, relay, browser, sender, viewer;
const errors = [], samples = [], session = randomUUID();
try {
  // Serve production bundles for reproducible worker/worklet startup time across all trials.
  bundle = await mkdtemp(join(resolve(tmpdir()), 'babagan-nvenc-e2e-'));
  const buildOptions = { ...config, logLevel: 'warn', build: { outDir: bundle, emptyOutDir: false, target: 'esnext',
    rollupOptions: { input: resolve(root, 'apps/native-capture/diagnostics/nvenc-p2p.html') } } };
  await build(buildOptions);
  vite = await preview({ ...buildOptions, preview: hosting });
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  helper = fork(fileURLToPath(new URL('./nvenc-p2p-helper.mjs', import.meta.url)), [origin, publisher], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true
  });
  const args = edgeLaunchArguments('', origin).filter(flag => !flag.startsWith('--user-data-dir=') && !flag.startsWith('--app='));
  browser = await chromium.launch({ channel: 'msedge', headless: true, args });
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  if (localTurn) {
    relay = fork(fileURLToPath(new URL('./loopback-turn.mjs', import.meta.url)), { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
    const [server] = await Promise.race([once(relay, 'message'), once(relay, 'exit').then(() => { throw new Error('Local relay failed to start'); })]);
    await context.addInitScript(config => { globalThis.testTurn = config; }, server);
  }
  [sender, viewer] = await Promise.all([context.newPage(), context.newPage()]);
  const url = origin + '/apps/native-capture/diagnostics/nvenc-p2p.html?session=' + session + '&sound=' + Number(withAudio) + '&denyAv1=' + Number(denyViewerAv1);
  for (const [name, page] of [['sender', sender], ['viewer', viewer]]) {
    page.on('pageerror', error => errors.push(name + ': ' + error.message));
    page.on('requestfailed', request => {
      if (request.failure()?.errorText !== 'net::ERR_ABORTED') console.error(name, new URL(request.url()).pathname, request.failure());
    });
    page.on('response', async response => {
      if (response.status() >= 400) console.error(name, new URL(response.url()).pathname, response.status(), await response.text().catch(() => ''));
    });
    await page.goto(url + '&role=' + name);
    await page.waitForFunction(() => typeof globalThis.snapshot === 'function');
    if (withAudio) await page.locator('video').click();
  }
  const grant = once(helper, 'message');
  helper.send(session);
  const [{ port, token }] = await grant;
  await sender.evaluate(config => globalThis.start(config), { port, token, bitrate });
  const snapshot = async () => {
    const [tx, rx] = await Promise.all([sender, viewer].map(page => page.evaluate(() => globalThis.snapshot())));
    return { tx, rx };
  };
  const helperTimings = async () => {
    const result = once(helper, 'message'); helper.send('timings'); return (await result)[0];
  };
  // Allow initial negotiation, decoder start and the pacer to warm up before measuring steady output.
  const deadline = Date.now() + (withAudio ? 45_000 : 20_000);
  let row;
  do {
    row = await snapshot();
    if (row.tx.offers.some(offer => offer.videoRtp) || row.tx.errors.length || row.rx.errors.length || errors.length) break;
    if (row.rx.presentedFrames >= 60 && row.rx.state === expectedTransport && (!withAudio || row.rx.audioRms > 0.01)) break;
    await sleep(150);
  } while (Date.now() < deadline);
  if (row.rx.presentedFrames < 60 || !row.rx.project?.implementation || (withAudio && !(row.rx.audioRms > 0.01))) {
    const out = resolve(root, 'output/native-validation');
    await mkdir(out, { recursive: true });
    const path = resolve(out, 'nvenc-p2p-startup-' + publisher + '-' + Date.now() + '.json');
    await writeFile(path, JSON.stringify({ publisher, withAudio, ...row, errors, helperAgeMs: await helperTimings() }, null, 2));
    console.error('Startup diagnostic:', path);
    throw new Error('Native P2P playback unavailable: ' + JSON.stringify({ ...row, errors }));
  }
  await viewer.evaluate(() => globalThis.measure());
  samples.push(await snapshot());
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) { await sleep(Math.min(1000, end - Date.now())); samples.push(await snapshot()); }
  const intervals = await viewer.evaluate(() => globalThis.completeSeconds());
  const intervalRate = field => ({
    avg: Number((intervals.reduce((sum, row) => sum + row[field], 0) / intervals.length).toFixed(2)),
    min: Math.min(...intervals.map(row => row[field]))
  });
  const { tx, rx } = samples.at(-1), first = samples[0];
  const rate = (end, start, elapsed) => Number(((end - start) * 1000 / elapsed).toFixed(2));
  const txMs = tx.time - first.tx.time, rxMs = rx.time - first.rx.time;
  const distribution = field => {
    const values = samples.slice(1).flatMap(s => s.rx[field]).sort((a, b) => a - b);
    const at = percentile => Number(values[Math.floor((values.length - 1) * percentile)]?.toFixed(1));
    return { p50: at(.5), p95: at(.95), p99: at(.99), samples: values.length };
  };
  const expectedCodec = tx.advertisedCodecs?.find(codec => rx.decoderSupport[codec]);
  const expectedEncoder = { av1: 'av1_nvenc', h265: 'hevc_nvenc', h264: 'h264_nvenc' }[expectedCodec];
  const rmsSamples = samples.slice(1).map(s => s.rx.audioRms).filter(Number.isFinite).sort((a, b) => a - b);
  const summary = { browser: browser.version(), source: '1920x1080p60 testsrc2 horizontal scroll', requestedBitrate: bitrate,
    localTurn, publisherCeiling: publisher, advertisedCodecs: tx.advertisedCodecs, decoderSupport: rx.decoderSupport, expectedEncoder,
    ...(denyViewerAv1 ? { deniedViewerCodec: 'av1', physicalDecoderSupport: rx.physicalDecoderSupport } : {}),
    measureSeconds: Number((rxMs / 1000).toFixed(2)), nativeEncoder: tx.project?.implementation, receiverEncoder: rx.project?.implementation,
    width: rx.videoWidth, height: rx.videoHeight, senderState: tx.state, receiverState: rx.state,
    encodedFps: rate(tx.project?.encodedFrames, first.tx.project?.encodedFrames, txMs),
    decodedFps: rate(rx.project?.decodedFrames, first.rx.project?.decodedFrames, rxMs),
    canvasRenderedFps: rate(rx.project?.renderedFrames, first.rx.project?.renderedFrames, rxMs),
    videoPresentedFps: rate(rx.presentedFrames, first.rx.presentedFrames, rxMs),
    sameTaskDraws: rx.sameTaskDraws - first.rx.sameTaskDraws, elementDropped: rx.elementDropped - first.rx.elementDropped,
    oneSecondFps: { intervals: intervals.length, received: intervalRate('received'), presented: intervalRate('presented') },
    syntheticTimestampToCanvasMs: distribution('drawAges'),
    helperAgeMs: await helperTimings(),
    ...(withAudio ? { decodedToCanvasMs: distribution('holdTimes'), receivedOpusPackets: rx.audioPackets - first.rx.audioPackets,
      viewerAudioRms: { min: rmsSamples[0], median: rmsSamples[Math.floor(rmsSamples.length / 2)],
        activeSamples: rmsSamples.filter(rms => rms > 0.01).length, samples: rmsSamples.length, polls: samples.length - 1 } } : {}),
    encodedMbps: rate(tx.project?.encodedBytes * 8e-6, first.tx.project?.encodedBytes * 8e-6, txMs),
    receivedMediaMbps: rate(rx.project?.receivedBytes * 8e-6, first.rx.project?.receivedBytes * 8e-6, rxMs),
    encoderTargetBps: tx.project?.videoBps, channels: rx.channels, offers: tx.offers, transport: rx.transport,
    errors: [...errors, ...tx.errors, ...rx.errors] };
  const out = resolve(root, 'output/native-validation');
  await mkdir(out, { recursive: true });
  const path = resolve(out, 'nvenc-p2p-' + publisher + (localTurn ? '-local-turn' : '') + (denyViewerAv1 ? '-viewer-no-av1' : '') + (withAudio ? '-audio-' : '-') + Date.now() + '.json');
  await writeFile(path, JSON.stringify({ summary, intervals, samples }, null, 2));
  console.log(JSON.stringify({ path, ...summary }, null, 2));
  if (summary.errors.length || !expectedEncoder || summary.nativeEncoder !== expectedEncoder || summary.receiverEncoder !== expectedEncoder
    || rx.state !== expectedTransport || tx.state !== expectedTransport || (localTurn && [tx, rx].some(peer => peer.transport.candidate !== 'relay' || peer.transport.remoteCandidate !== 'relay')) || tx.offers.some(s => s.videoRtp) || !rx.channels.some(c => c.protocol === expectedEncoder)
    || !rx.channels.some(c => c.ordered === false && c.maxPacketLifeTime === 150) || rx.videoWidth !== 1920 || rx.videoHeight !== 1080
    || !(summary.decodedFps > 0 && summary.videoPresentedFps > 0 && summary.oneSecondFps.received.avg > 0)
    || (denyViewerAv1 && publisher === 'auto' && tx.advertisedCodecs.includes('av1') && !rx.channels.some(c => c.protocol === 'av1_nvenc'))
    || (withAudio && !(summary.receivedOpusPackets > 0 && summary.viewerAudioRms.median > 0.01 && summary.decodedToCanvasMs.samples > 0))) {
    throw new Error('Native transport verification failed');
  }
} finally {
  await Promise.allSettled([sender, viewer].filter(Boolean).map(page => page.evaluate(() => globalThis.shutdown?.())));
  await browser?.close();
  if (helper?.connected) { const exited = once(helper, 'exit'); helper.send('stop'); await exited; }
  if (relay?.connected) { const stopped = once(relay, 'exit'); relay.send('stop'); await stopped; }
  await vite?.close();
  if (bundle && dirname(bundle) === resolve(tmpdir()) && basename(bundle).startsWith('babagan-nvenc-e2e-')) {
    await rm(bundle, { recursive: true, force: true });
  }
}
