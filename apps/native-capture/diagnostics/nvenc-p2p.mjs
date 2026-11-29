// Run after building @meeting/native-capture. Only the FFmpeg acquisition input and signaling are synthetic.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import console from 'node:console';
import process from 'node:process';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { createServer as viteServer } from '../../web/node_modules/vite/dist/node/index.js';
import { edgeLaunchArguments } from '../dist/cli.js';


const ffmpeg = process.env.BABAGAN_TEST_FFMPEG;
if (!ffmpeg) throw new Error('Set BABAGAN_TEST_FFMPEG to the bundled FFmpeg executable');
const seconds = Number(process.argv[2] ?? 30), bitrate = Number(process.argv[3] ?? 10_000_000);
if (!Number.isInteger(seconds) || seconds < 5 || seconds > 600 || !Number.isInteger(bitrate) || bitrate < 1e6 || bitrate > 40e6) {
  throw new Error('Usage: node nvenc-p2p.mjs [5–600 seconds] [1000000–40000000 bps]');
}
const root = fileURLToPath(new URL('../../../', import.meta.url));
const vite = await viteServer({ root, configFile: false, resolve: { alias: { '@meeting/contracts': resolve(root, 'packages/contracts/src/index.ts') } },
  server: { host: '127.0.0.1', port: 0, hmr: false, headers: {
    'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp'
  } } });
let helper, browser, sender, viewer;
const errors = [], samples = [], session = randomUUID();
try {
  await vite.listen();
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  helper = fork(fileURLToPath(new URL('./nvenc-p2p-helper.mjs', import.meta.url)), [origin], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true
  });
  const args = edgeLaunchArguments('', origin).filter(flag => !flag.startsWith('--user-data-dir=') && !flag.startsWith('--app='));
  browser = await chromium.launch({ channel: 'msedge', headless: true, args });
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  [sender, viewer] = await Promise.all([context.newPage(), context.newPage()]);
  const url = origin + '/apps/native-capture/diagnostics/nvenc-p2p.html?session=' + session;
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
  }
  const grant = once(helper, 'message');
  helper.send(session);
  const [{ port, token }] = await grant;
  await sender.evaluate(config => globalThis.start(config), { port, token, bitrate });
  const snapshot = async () => {
    const [tx, rx] = await Promise.all([sender, viewer].map(page => page.evaluate(() => globalThis.snapshot())));
    return { tx, rx };
  };
  // Allow initial negotiation, decoder start and the pacer to warm up before measuring steady output.
  const deadline = Date.now() + 20_000;
  let row;
  do {
    row = await snapshot();
    if (row.tx.offers.some(offer => offer.videoRtp) || row.tx.errors.length || row.rx.errors.length || errors.length) break;
    if (row.rx.presentedFrames >= 60 && row.rx.state === 'p2p') break;
    await sleep(150);
  } while (Date.now() < deadline);
  if (row.rx.presentedFrames < 60 || row.rx.project?.implementation !== 'h264_nvenc') {
    throw new Error('Native P2P playback unavailable: ' + JSON.stringify({ ...row, errors }));
  }
  samples.push(row);
  await viewer.evaluate(() => globalThis.measure());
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
  const ages = samples.slice(1).flatMap(s => s.rx.drawAges).sort((a, b) => a - b);
  const ageAt = percentile => Number(ages[Math.floor((ages.length - 1) * percentile)]?.toFixed(1));
  const summary = { browser: browser.version(), source: '1920x1080p60 testsrc2 horizontal scroll', requestedBitrate: bitrate,
    measureSeconds: Number((rxMs / 1000).toFixed(2)), nativeEncoder: tx.project?.implementation, receiverEncoder: rx.project?.implementation,
    width: rx.videoWidth, height: rx.videoHeight, senderState: tx.state, receiverState: rx.state,
    encodedFps: rate(tx.project?.encodedFrames, first.tx.project?.encodedFrames, txMs),
    decodedFps: rate(rx.project?.decodedFrames, first.rx.project?.decodedFrames, rxMs),
    canvasRenderedFps: rate(rx.project?.renderedFrames, first.rx.project?.renderedFrames, rxMs),
    videoPresentedFps: rate(rx.presentedFrames, first.rx.presentedFrames, rxMs),
    oneSecondFps: { intervals: intervals.length, received: intervalRate('received'), presented: intervalRate('presented') },
    syntheticTimestampToCanvasMs: { p50: ageAt(.5), p95: ageAt(.95), p99: ageAt(.99), samples: ages.length },
    encodedMbps: rate(tx.project?.encodedBytes * 8e-6, first.tx.project?.encodedBytes * 8e-6, txMs),
    receivedMediaMbps: rate(rx.project?.receivedBytes * 8e-6, first.rx.project?.receivedBytes * 8e-6, rxMs),
    encoderTargetBps: tx.project?.videoBps, channels: rx.channels, offers: tx.offers, transport: rx.transport,
    errors: [...errors, ...tx.errors, ...rx.errors] };
  const out = resolve(root, 'output/native-validation');
  await mkdir(out, { recursive: true });
  const path = resolve(out, 'nvenc-p2p-' + Date.now() + '.json');
  await writeFile(path, JSON.stringify({ summary, intervals, samples }, null, 2));
  console.log(JSON.stringify({ path, ...summary }, null, 2));
  if (summary.errors.length || !tx.nvencAdvertised || summary.nativeEncoder !== 'h264_nvenc' || summary.receiverEncoder !== 'h264_nvenc'
    || rx.state !== 'p2p' || tx.state !== 'p2p' || tx.offers.some(s => s.videoRtp) || !rx.channels.some(c => c.protocol === 'h264_nvenc')
    || !rx.channels.some(c => c.ordered === false && c.maxRetransmits === 0) || rx.videoWidth !== 1920 || rx.videoHeight !== 1080
    || !(summary.decodedFps > 0 && summary.videoPresentedFps > 0 && summary.oneSecondFps.received.avg > 0)) {
    throw new Error('Native transport verification failed');
  }
} finally {
  await Promise.allSettled([sender, viewer].filter(Boolean).map(page => page.evaluate(() => globalThis.shutdown?.())));
  await browser?.close();
  if (helper?.connected) { const exited = once(helper, 'exit'); helper.send('stop'); await exited; }
  await vite.close();
}
