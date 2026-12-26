// A local transport fixture. Build the binary with -tags babagan_loopback_fixture.
// Arguments: adapter binary, optional direct|upgrade|fallback|ice-timeout|media-blackhole, optional TURN fixture binary.
/* global window, EventTarget, MessageEvent, RTCPeerConnection, navigator, setTimeout, console */
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const fixture = process.argv[2];
const scenario = process.argv[3] ?? 'direct';
const synchronize = scenario === 'upgrade';
const syncSteps = [];
const syncReports = new Map();
const started = new Map();
const peerSkewMs = 120;
const relayDelayMs = 150;
if (!fixture) throw new Error('Pass the path of the loopback-fixture build.');
if (!['direct', 'upgrade', 'fallback', 'ice-timeout', 'media-blackhole'].includes(scenario))
  throw new Error('Unexpected scenario.');
const addresses = Object.values(networkInterfaces()).flat();
const ip = addresses.find(
  (a) => a?.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)
)?.address;
if (!ip) throw new Error('This Chromium check requires a local IPv4 interface.');
const stun = createSocket('udp4');
const clients = new Map(),
  hosts = [],
  pages = new Map(),
  groups = new Map();
let server, browser, generation, turn, initialFrames;
const binding = { sessionId: randomUUID(), sharer: 'alice', viewer: 'bob' };
const secret = randomBytes(32).toString('base64url');
const runtimeErrors = [],
  wire = new Map();
const send = (id, message) => clients.get(id).send(JSON.stringify(message));
async function until(sample, acceptable, label) {
  const deadline = Date.now() + 20_000;
  let result;
  do {
    result = await sample();
    if (acceptable(result)) return result;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error(label + ': ' + JSON.stringify(result));
}

try {
  if (scenario !== 'direct') {
    if (!process.argv[4]) throw new Error('Pass the test TURN server binary for this scenario.');
    const child = spawn(resolve(process.argv[4]), ['-ip', ip], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'inherit']
    });
    hosts.push(child);
    const reader = createInterface({ input: child.stdout });
    const [line] = await Promise.race([
      once(reader, 'line'),
      once(child, 'exit').then(() => {
        throw new Error('TURN fixture exited before ready');
      })
    ]);
    const { url, username, credential } = JSON.parse(line);
    turn = { urls: [url], username, credential };
  }
  stun.on('message', (packet, source) => {
    if (
      source.address !== ip ||
      packet.length < 20 ||
      packet.readUInt16BE(0) !== 1 ||
      packet.readUInt32BE(4) !== 0x2112a442
    )
      return;
    const response = Buffer.alloc(32);
    packet.copy(response, 0, 0, 20);
    response.writeUInt16BE(0x0101);
    response.writeUInt16BE(12, 2);
    response.writeUInt16BE(0x20, 20);
    response.writeUInt16BE(8, 22);
    response[25] = 1;
    response.writeUInt16BE(source.port ^ 0x2112, 26);
    source.address.split('.').forEach((byte, i) => {
      response[28 + i] = Number(byte) ^ response[4 + i];
    });
    stun.send(response, source.port, source.address);
  });
  await new Promise((ok, fail) => {
    stun.once('error', fail);
    stun.bind(0, ip, ok);
  });
  server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, watch: null }
  });
  await server.listen();
  browser = await chromium.launch({
    channel: process.env.PUNCH_BROWSER ?? 'chrome',
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required'
    ]
  });
  for (const id of ['alice', 'bob']) {
    const page = await browser.newPage();
    pages.set(id, page);
    const host = spawn(resolve(fixture), [], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, BABAGAN_TEST_DROP_PREFLIGHT_SRTP: scenario === 'media-blackhole' ? '1' : '0' }
    });
    hosts.push(host);
    const reader = createInterface({ input: host.stdout });
    reader.on('line', (line) => {
      const data = JSON.parse(line);
      if (!started.has(id) && (data.event === 'probe-start' || data.event === 'probe-hit')) started.set(id, Date.now());
      if (data.event === 'media') wire.set([id, data.direction, data.kind].join('/'), data.packets);
      void page
        .evaluate((data) => window.nativeEvent({ v: 1, event: 'p2p.event', data }), data)
        .catch(() => undefined);
    });
    await page.exposeFunction('nativeCommand', (command) => {
      // Induce an ICE integrity failure after a real, authenticated socket hit.
      if (scenario === 'ice-timeout' && command.op === 'start') command.remotePwd = randomBytes(24).toString('hex');
      host.stdin.write(JSON.stringify(command) + '\n');
    });
    await page.addInitScript(() => {
      const bus = new EventTarget();
      window.nativeEvent = (data) => bus.dispatchEvent(new MessageEvent('message', { data }));
      Object.defineProperty((window.chrome ??= {}), 'webview', {
        value: {
          addEventListener: bus.addEventListener.bind(bus),
          removeEventListener: bus.removeEventListener.bind(bus),
          async postMessage(request) {
            if (request.method === 'p2p.command') await window.nativeCommand(request.params.command);
            const result =
              request.method === 'client.info'
                ? {
                    platform: 'windows',
                    protocol: 1,
                    screenCapture: true,
                    remoteControl: true,
                    p2pTransport: 1,
                    appVersion: '1.0.0'
                  }
                : { ok: true };
            window.nativeEvent({ v: 1, id: request.id, ok: true, result });
          }
        }
      });
    });
    await page.route('**/punch-check.html', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!DOCTYPE html><title>Babagan local transport check</title>'
      })
    );
    await page.routeWebSocket(/\/api\/v1\/meetings\/fixture\/p2p(?:\?.*)?$/, (socket) => {
      clients.set(id, socket);
      socket.onMessage((payload) => {
        const msg = JSON.parse(payload);
        const peer = id === 'alice' ? 'bob' : 'alice';
        switch (msg.type) {
          case 'hello':
            send(id, { type: 'welcome', peers: [], punch: true });
            break;
          case 'offer':
          case 'answer':
            assert.equal(msg.punch, true);
            if (synchronize) assert.match(msg.sdp, /^a=x-babagan-punch-sync:1\r?$/m);
            // Only the local TURN fixture and the adapters may carry media.
            send(peer, {
              ...msg,
              from: id,
              sdp: msg.sdp.replace(/^a=(candidate:.*|end-of-candidates)\r?\n/gm, '')
            });
            if (msg.type === 'answer') {
              generation = msg.generation;
              for (const who of clients.keys())
                send(who, {
                  ...binding,
                  generation,
                  type: 'punch-start',
                  secret,
                  stunUrls: ['stun:' + ip + ':' + stun.address().port]
                });
            }
            break;
          case 'punch-samples':
            groups.set(id, msg.groups);
            break;
          case 'punch-sync':
            assert(synchronize && msg.generation === generation && msg.sessionId === binding.sessionId && msg.to === peer);
            syncSteps.push([id, msg.step]);
            void delay(relayDelayMs).then(() => send(peer, { ...binding, generation, type: 'punch-sync', step: msg.step }));
            break;
          case 'punch-sync-result':
            assert(synchronize && msg.generation === generation && msg.sessionId === binding.sessionId && msg.to === peer);
            assert(!syncReports.has(id));
            syncReports.set(id,msg);
            break;
          case 'ice':
            if (turn && typeof msg.candidate === 'string' && / typ relay\b/.test(msg.candidate))
              send(peer, { ...msg, from: id });
            break;
          case 'media-ready':
            send(peer, { ...msg, from: id });
            break;
          case 'ping':
            send(id, { type: 'pong' });
            break;
        }
      });
    });
    page.on('pageerror', (e) => runtimeErrors.push(e.message));
    await page.goto(server.resolvedUrls.local[0] + 'punch-check.html');
    await page.evaluate(
      async ({ id, turn }) => {
        const { initializeClientHost, getClientSnapshot } = await import('/src/client/client-host.ts');
        initializeClientHost();
        for (let i = 0; i < 100 && !getClientSnapshot().info; i++) await new Promise((ok) => setTimeout(ok, 10));
        const { createP2pSignalingClient } = await import('/src/meeting/p2p-signaling.ts');
        const { createP2pShareController } = await import('/src/meeting/p2p-share-controller.ts');
        const { P2pViewerController } = await import('/src/meeting/p2p-viewer-controller.ts');
        let sharer, viewer;
        const noop = () => {};
        const signaling = createP2pSignalingClient('fixture', id, {
          onOffer: (...args) => void viewer?.acceptOffer(...args),
          onAnswer: (...args) => void sharer?.handleAnswer(...args),
          onMediaReady: (...args) => sharer?.handleMediaReady(...args),
          onIce: (...args) => void (sharer ?? viewer)?.handleIce(...args),
          onRetry: noop,
          onWelcome: noop,
          onPeerJoined: noop,
          onPeerLeft: noop,
          onBye: noop,
          onShareGone: noop,
          onError: noop
        });
        window.historyRows = () => signaling.punch.history();
        const pcFactory = () => (window.fixturePC = new RTCPeerConnection({ iceServers: turn ? [turn] : [] }));
        window.pathStats = async () => {
          const report = await window.fixturePC?.getStats();
          const video = report && [...report.values()].find((s) => s.type === 'inbound-rtp' && s.kind === 'video');
          const pair = report?.get(report?.get(video?.transportId)?.selectedCandidatePairId);
          return {
            frames: video?.framesDecoded ?? 0,
            relay:
              !!pair &&
              [pair.localCandidateId, pair.remoteCandidateId].some(
                (id) => report.get(id)?.candidateType === 'relay'
              )
          };
        };
        const attach = (channel) => {
          window.controlChannel = channel;
          channel.onmessage = (e) => {
            window.receivedControl = e.data;
          };
          return noop;
        };
        if (id === 'alice') {
          sharer = createP2pShareController({
            slug: 'fixture',
            signaling,
            createPeerConnection: pcFactory,
            fetchIceServers: async () => [],
            attachRemoteControl: (_viewer, ch) => attach(ch)
          });
          window.begin = async () => {
            const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
            const track = stream.getVideoTracks()[0],
              settings = track.getSettings.bind(track);
            track.getSettings = () => ({ ...settings(), displaySurface: 'monitor' });
            await sharer.start(
              stream,
              {
                nativeCapture: true,
                codec: 'h264',
                maxBitrate: 500000,
                frameRate: 15,
                degradationPreference: 'balanced'
              },
              [{ identity: 'bob', nickname: 'Bob' }]
            );
          };
        } else {
          viewer = new P2pViewerController(signaling, [], {
            createPeerConnection: pcFactory,
            attachRemoteControl: attach
          });
        }
        await signaling.connect();
      },
      { id, turn }
    );
  }
  await pages.get('alice').evaluate(() => window.begin());
  const viewer = pages.get('bob');
  const path = () => viewer.evaluate(() => window.pathStats());
  if (turn) {
    initialFrames = (await until(path, (s) => s.relay && s.frames >= 5, 'TURN did not decode video')).frames;
    for (const page of pages.values())
      await page.evaluate(() => {
        window.originalPeer = window.fixturePC;
      });
  }
  for (let i = 0; i < 150 && groups.size !== 2; i++) await delay(50);
  assert.equal(groups.size, 2, 'both native sessions sampled STUN');
  for (const who of ['alice', 'bob']) {
    if (synchronize && who === 'bob') await delay(peerSkewMs);
    if (scenario === 'fallback')
      send(who, { ...binding, generation, type: 'punch-stop', reason: 'no-verified-public-address' });
    else
      send(who, {
        ...binding,
        generation,
        type: 'punch-peer',
        ...(synchronize && {sync: 1, syncReport: 1}),
        groups: groups.get(who === 'alice' ? 'bob' : 'alice'),
        localIds: groups.get(who).map((g) => g.id)
      });
  }
  if (scenario === 'fallback' || scenario === 'ice-timeout' || scenario === 'media-blackhole') {
    if (scenario === 'media-blackhole') {
      await viewer.waitForFunction(
        () => window.historyRows().some((r) => r.detail === 'media-preflight-timeout'),
        {},
        { timeout: 15_000 }
      );
      const stages = await viewer.evaluate(() => window.historyRows().map((r) => r.stage));
      assert(stages.includes('hit') && !stages.includes('qualified') && !stages.includes('selected'));
    }
    if (scenario === 'ice-timeout') {
      await viewer.waitForFunction(
        () => window.historyRows().some((r) => r.detail === 'candidate-not-selected'),
        {},
        { timeout: 30_000 }
      );
      const stages = await viewer.evaluate(() => window.historyRows().map((r) => r.stage));
      assert(stages.includes('hit') && !stages.includes('selected') && !stages.includes('media'));
    }
    await until(path, (s) => s.relay && s.frames > initialFrames + 10, 'TURN stopped decoding after probe failure');
  } else {
    for (const page of pages.values()) {
      await page.waitForFunction(
        () => window.historyRows().some((row) => row.stage === 'control'),
        {},
        { timeout: 30_000 }
      );
    }
    await pages.get('bob').evaluate(() => window.controlChannel.send('fixture-control'));
    await pages.get('alice').waitForFunction(() => window.receivedControl === 'fixture-control');
    const after = await path();
    assert(
      !after.relay && after.frames > (initialFrames ?? 0),
      'direct path must deliver additional decoded video'
    );
  }
  const counts = await pages
    .get('bob')
    .evaluate(async () =>
      [...(await window.fixturePC.getStats()).values()]
        .filter((s) => s.type === 'inbound-rtp')
        .map((s) => ({ kind: s.kind, packets: s.packetsReceived, frames: s.framesDecoded }))
    );
  assert(counts.some((s) => s.kind === 'audio' && s.packets > 0));
  assert(counts.some((s) => s.kind === 'video' && s.frames > 0));
  assert.deepEqual(runtimeErrors, []);
  if (synchronize) {
    assert.deepEqual(syncSteps, [['alice', 'connect'], ['bob', 'accept'], ['alice', 'sync']]);
    assert.equal(syncReports.get('alice')?.outcome, 'initiator');
    assert.equal(syncReports.get('bob')?.outcome, 'responder');
    assert(syncReports.get('alice').rttMs >= relayDelayMs * 2 - 5);
    assert(syncReports.get('alice').delayMs >= relayDelayMs - 3);
    const history = await pages.get('alice').evaluate(() => window.historyRows());
    assert(history.some(r => r.stage === 'probing' && r.detail?.includes('DCUtR RTT')));
    assert.equal(started.size, 2);
    // Both child processes report to the same clock. Include IPC and
    // scheduling jitter in this bound, not just the browser timer delay.
    const skewMs = Math.abs(started.get('alice') - started.get('bob'));
    assert(skewMs < peerSkewMs, 'DCUtR did not reduce the fixture skew: ' + skewMs);
    console.log(JSON.stringify({peerSkewMs, relayDelayMs, skewMs}));
  }
  if (turn) {
    for (const page of pages.values()) {
      assert(
        await page.evaluate(
          () => window.originalPeer === window.fixturePC && window.originalPeer.connectionState === 'connected'
        )
      );
    }
  }
  console.log(
    JSON.stringify({
      sessionId: binding.sessionId,
      scenario,
      initialRelayFrames: initialFrames,
      counts,
      control: ['direct', 'upgrade'].includes(scenario) ? 'received' : undefined,
      events: (await viewer.evaluate(() => window.historyRows())).map((s) => s.stage)
    })
  );
} catch (error) {
  for (const [id, page] of pages)
    console.error(
      id,
      await page
        .evaluate(() => window.historyRows?.().map(({ stage, detail }) => ({ stage, detail })))
        .catch(() => undefined)
    );
  for (const [id, page] of pages)
    console.error(
      id,
      await page
        .evaluate(async () => ({
          connection: window.fixturePC?.connectionState,
          control: window.controlChannel?.readyState,
          stats: [...(await window.fixturePC.getStats()).values()]
            .filter((s) => s.type === 'outbound-rtp' || s.type === 'inbound-rtp')
            .map((s) => ({
              kind: s.kind,
              received: s.packetsReceived,
              sent: s.packetsSent,
              decoded: s.framesDecoded
            }))
        }))
        .catch(() => undefined)
    );
  console.error('wire counts', Object.fromEntries(wire), 'page errors', runtimeErrors);
  throw error;
} finally {
  await browser?.close();
  for (const host of hosts) host.stdin.end();
  await server?.close();
  stun.close();
}
