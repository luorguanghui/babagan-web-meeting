// Two personal device directories, with synthetic enrollment, capture and input sinks.
// The WebRTC controllers and UDP workers are the product implementations.
// Usage: node apps/web/e2e/personal-punch-media.mjs PUNCH_FIXTURE TURN_FIXTURE [direct|upgrade|relay-only|blackhole|opening-turn|ipv6-recovery|third-round|quality-upgrade|quality-keep|quality-delay]
/* global window, document, RTCPeerConnection */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as httpServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setInterval, clearInterval } from 'node:timers';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import console from 'node:console';
import { Buffer } from 'node:buffer';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const [workerPath, turnPath, scenario = 'direct'] = process.argv.slice(2);
assert(
  workerPath && turnPath && ['direct', 'upgrade', 'relay-only', 'blackhole', 'opening-turn', 'ipv6-recovery', 'third-round',
    'quality-upgrade', 'quality-keep', 'quality-delay'].includes(scenario),
  'Provide the two fixture binaries and a valid scenario'
);
const ip = Object.values(networkInterfaces())
  .flat()
  .find(
    (a) => a?.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)
  )?.address;
assert(ip, 'Requires a local private IPv4 interface');
const sessionId = randomUUID();
const punchIds = new Map();
const key = () => randomBytes(32).toString('base64url');
const secret = key(),
  captureToken = key(),
  captureTicket = key();
const account = { id: randomUUID(), username: 'local-test', role: 'member' };
const devices = ['host', 'viewer'].map((name, i) => ({
  id: randomUUID(),
  label: name,
  platform: i ? 'android' : 'windows',
  acceptsControl: !i,
  online: true,
  lastSeenAt: Date.now()
}));
const tickets = [key(), key()];
const handovers = [];
const pages = [],
  children = [],
  pipes = [],
  sockets = [],
  groups = [],
  events = [[], []],
  calls = [[], []],
  errors = [];
let browser,
  server,
  turn,
  origin,
  generation,
  baseGeneration,
  alternateGeneration,
  relayGeneration,
  screenRequests = 0;
const relayOnly = scenario === 'relay-only';
const thirdRound = scenario === 'third-round';
const syncSteps = [];
const syncReports = new Map();
const openingTurn = scenario === 'opening-turn' || thirdRound;
const qualityDelay = scenario === 'quality-delay';
const qualityKeep = scenario === 'quality-keep' || qualityDelay;
const quality = scenario === 'quality-upgrade' || qualityKeep;
const ipv6Recovery = scenario === 'ipv6-recovery' || quality;
const handoverEnabled = openingTurn || ipv6Recovery;
const binding = () => ({ sessionId: punchIds.get(generation), generation, sharer: devices[0].id, viewer: devices[1].id });
function spawnLocal(file, args, env = process.env) {
  const child = spawn(resolve(file), args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.on('error', () => {});
  children.push(child);
  return child;
}
async function wait(label, fn, timeout = 25000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    if (errors.length) throw Error(errors.join('\n'));
    last = await fn();
    if (last) return last;
    await sleep(80);
  }
  throw Error(label + ' timed out: ' + JSON.stringify(last));
}
function signal(i, msg) {
  sockets[i].send(JSON.stringify(msg));
}
const capture = httpServer((req, res) => {
  if (!origin || req.headers.origin !== origin) {
    res.writeHead(403);
    res.end();
    return;
  }
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (
    req.method !== 'POST' ||
    req.url !== '/frames-http' ||
    req.headers.authorization !== 'Bearer ' + captureToken
  ) {
    res.writeHead(403);
    res.end();
    return;
  }
  const fragments = [];
  req.on('data', (b) => fragments.push(b));
  req.on('end', () => {
    const request = JSON.parse(Buffer.concat(fragments).toString());
    assert.equal(request.sourcePolicy, 'single-active-monitor');
    screenRequests++;
    const width = 320,
      height = 180;
    const meta = Buffer.from(
      JSON.stringify({
        type: 'format',
        format: 'I420',
        width,
        height,
        frameRate: request.frameRate,
        source: { kind: 'sole-active-monitor', activeDisplayCount: 1, outputIndex: 0 }
      })
    );
    const header = Buffer.alloc(4);
    header.writeUInt32BE(meta.length);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.write(Buffer.concat([header, meta]));
    let seq = 0;
    const timer = setInterval(() => {
      if (res.writableNeedDrain || res.destroyed) return;
      const data = Buffer.alloc(16 + (width * height * 3) / 2, 128);
      data.writeUInt32BE(0x424e4331);
      data.writeUInt32BE(++seq, 4);
      data.writeDoubleBE(Date.now() * 1000, 8);
      data.fill(32 + (seq % 170), 16, 16 + width * height);
      res.write(data);
    }, 33);
    res.once('close', () => clearInterval(timer));
  });
});
function onSignal(i, msg) {
  switch (msg.type) {
    case 'hello':
      assert.equal(msg.deviceId, devices[i].id);
      signal(i, { type: 'ready' });
      return;
    case 'connect':
      assert.equal(i, 1);
      assert.equal(msg.targetId, devices[0].id);
      assert.equal(msg.relayOnly, relayOnly);
      for (const k of [1, 0])
        signal(k, {
          type: 'session',
          role: k ? 'viewer' : 'host',
          sessionId,
          peer: devices[1 - k],
          relayOnly,
          iceServers: scenario === 'direct' ? [] : [turn],
          ...(!k && { ticket: captureTicket }),
          ...(handoverEnabled && { routeHandover: true }),
          ...(quality && { qualityHandover: true }),
          ...(!relayOnly && { punch: true })
        });
      return;
    case 'offer':
    case 'answer': {
      assert.equal(msg.sessionId, sessionId);
      if (msg.type === 'offer' && handoverEnabled && /^a=x-babagan-handover-from:/m.test(msg.sdp)) {
        alternateGeneration = msg.generation;
        if (/^a=x-babagan-ice-route:turn/m.test(msg.sdp)) relayGeneration = msg.generation;
      }
      if (msg.type === 'offer' && !alternateGeneration) baseGeneration = msg.generation;
      const initialRecoveryPeer = ipv6Recovery && msg.generation === baseGeneration;
      assert.equal(!!msg.punch, !relayOnly && (!openingTurn || msg.generation !== relayGeneration)
        && (!initialRecoveryPeer || msg.type === 'offer'));
      if (thirdRound && msg.punch) assert.match(msg.sdp, /^a=x-babagan-punch-sync:1\r?$/m);
      signal(1 - i, { ...msg, ...(initialRecoveryPeer && { punch: undefined }),
        sdp: msg.sdp.replace(/^a=(candidate:.*|end-of-candidates)\r?\n/gm, '') });
      if (msg.type === 'answer' && msg.punch) {
        generation = msg.generation;
        assert(generation);
        punchIds.set(generation, randomUUID());
        groups.length = 0;
        for (const k of [0, 1])
          signal(k, {
            type: 'punch',
            sessionId,
            transportTicket: tickets[k],
            message: {
              type: 'punch-start',
              ...binding(),
              secret,
              stunUrls: [turn.urls[0].replace(/^turn:/, 'stun:').split('?')[0]]
            }
          });
      }
      return;
    }
    case 'punch':
      assert(!relayOnly);
      assert.equal(msg.sessionId, sessionId);
      assert.equal(msg.message.sessionId, punchIds.get(msg.message.generation));
      assert.equal(msg.message.to, devices[1 - i].id);
      if (msg.message.type === 'punch-samples' && msg.message.generation === generation) groups[i] = msg.message.groups;
      if (msg.message.type === 'punch-sync') {
        assert(thirdRound && msg.message.generation === generation);
        syncSteps.push([i, msg.message.step]);
        signal(1 - i, { type: 'punch', sessionId, message: { type: 'punch-sync', ...binding(), step: msg.message.step } });
      }
      if (msg.message.type === 'punch-sync-result') {
        assert(thirdRound && msg.message.generation === generation && !syncReports.has(i));
        syncReports.set(i, msg.message);
      }
      return;
    case 'ice':
      if (scenario !== 'direct' && (!openingTurn || msg.generation === relayGeneration)
        && (!ipv6Recovery || msg.generation === baseGeneration)
        && typeof msg.candidate === 'string' && / typ relay\b/.test(msg.candidate))
        signal(1 - i, msg);
      return;
    case 'route-handover':
      assert(handoverEnabled && i === 1);
      handovers.push(msg);
      signal(1 - i, msg);
      return;
    case 'media-ready':
    case 'video-resolution':
    case 'video-resolution-state':
    case 'retry':
      signal(1 - i, msg);
      return;
    case 'ice-servers':
      signal(i, { type: 'ice-servers', sessionId, iceServers: [turn] });
      return;
    case 'end':
      signal(1 - i, { type: 'ended', sessionId, reason: msg.reason });
      return;
  }
}
try {
  capture.listen(0, '127.0.0.1');
  await once(capture, 'listening');
  const turnProc = spawnLocal(turnPath, ['-ip', ip]);
  const [ready] = await once(createInterface({ input: turnProc.stdout }), 'line');
  const auth = JSON.parse(ready);
  turn = { urls: [auth.url], username: auth.username, credential: auth.credential };
  server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, watch: null }
  });
  await server.listen();
  origin = new URL(server.resolvedUrls.local[0]).origin;
  browser = await chromium.launch({
    channel: process.env.PUNCH_BROWSER ?? 'chrome',
    args: ['--autoplay-policy=no-user-gesture-required']
  });
  for (const i of [0, 1]) {
    const page = await browser.newPage();
    pages.push(page);
    if (!i) await page.context().grantPermissions(['local-network-access'], { origin });
    if (process.env.PUNCH_TRACE) {
      page.on('console', (m) => console.error(i, m.type(), m.text()));
      page.on('requestfailed', (r) => console.error(i, 'request failed', new URL(r.url()).pathname, r.failure()));
    }
    const worker = spawnLocal(workerPath, [], {
      ...process.env,
      BABAGAN_TEST_DROP_PREFLIGHT_SRTP: scenario === 'blackhole' && i === 1 ? '1' : '0'
    });
    pipes.push(worker);
    createInterface({ input: worker.stdout }).on('line', (line) => {
      const data = JSON.parse(line);
      events[i].push(data);
      void page.evaluate((data) => window.workerEvent(data), data).catch(() => {});
    });
    await page.exposeFunction('fixtureNative', async (method, params) => {
      calls[i].push({ method, params });
      switch (method) {
        case 'personal.status':
          return { enrolled: true, ready: true, privileged: true };
        case 'personal.capture':
          assert.equal(i, 0);
          assert.equal(params.ticket, captureTicket);
          assert.equal(params.sessionId, sessionId);
          assert.equal(params.accountId, account.id);
          assert.equal(params.deviceId, devices[0].id);
          return { sessionId, mode: 'native', port: capture.address().port, token: captureToken };
        case 'personal.transport':
          assert(!relayOnly);
          assert.equal(params.ticket, tickets[i]);
          assert.equal(params.sessionId, sessionId);
          assert.equal(params.deviceId, devices[i].id);
          assert([...punchIds.values()].includes(params.command.id));
          worker.stdin.write(JSON.stringify(params.command) + '\n');
          return { ok: true };
        case 'personal.request':
          assert.equal(i, 0);
          assert.equal(params.personalSessionId, sessionId);
          return { allowed: true };
        case 'remoteControl.input':
        case 'remoteControl.pulse':
        case 'remoteControl.stop':
        case 'personal.stop':
        case 'personal.releaseControl':
          return { ok: true };
        default:
          throw Error('Unexpected native method ' + method);
      }
    });
    await page.route('**/fixture.html', (r) =>
      r.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><title>Personal remote synthetic media</title>'
      })
    );
    await page.route('**/api/v1/personal/devices/current', (r) => r.fulfill({ json: { device: devices[i] } }));
    await page.route('**/api/v1/personal/devices', (r) => r.fulfill({ json: { devices } }));
    await page.routeWebSocket(/\/api\/v1\/personal\/signal(?:\?.*)?$/, (route) => {
      assert.equal(new URL(route.url()).searchParams.get('punch'), '1');
      sockets[i] = route;
      route.onMessage((frame) => {
        try {
          onSignal(i, JSON.parse(frame));
        } catch (e) {
          errors.push(e.message);
        }
      });
    });
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(origin + '/fixture.html');
    await page.evaluate(
      async ({ account, device, i, quality, qualityKeep, qualityDelay, trace }) => {
        if (quality && trace && i === 1) {
          const { DirectMediaQualityComparison } = await import('/src/meeting/p2p-direct-quality.ts');
          const compare = DirectMediaQualityComparison.prototype.observe;
          DirectMediaQualityComparison.prototype.observe = function (...samples) {
            const result = compare.apply(this, samples);
            console.log('quality-window', JSON.stringify(result));
            return result;
          };
        }
        const PCs = [];
        let degraded = false;
        let received = 0, lost = 0, alternateReceived = 0, alternateLost = 0;
        window.degradeInitial = () => { degraded = true; };
        const Original = RTCPeerConnection;
        window.RTCPeerConnection = class extends Original {
          constructor(cfg) {
            super(cfg);
            PCs.push(this);
          }
          async getStats(...args) {
            const report = await super.getStats(...args);
            if (!degraded) return report;
            if (quality && this === PCs[1]) {
              const loss = qualityKeep && !qualityDelay ? 12 : 5;
              alternateReceived += 100 - loss;
              alternateLost += loss;
              return new Map([...report].map(([id, stat]) => [id,
                stat.type === 'inbound-rtp' && stat.kind === 'video'
                  ? { ...stat, packetsReceived: alternateReceived, packetsLost: alternateLost }
                  : qualityDelay && stat.type === 'candidate-pair' ? { ...stat, currentRoundTripTime: .085 } : stat]));
            }
            if (this !== PCs[0]) return report;
            // Keep real RTP playing on the initial peer. Inject the stats a
            // lossy IPv6 route would report to exercise the recovery policy.
            received += quality ? 90 : 100;
            lost += quality ? 10 : 40;
            return new Map([...report].map(([id, stat]) => {
              if (qualityDelay && stat.type === 'candidate-pair') return [id, { ...stat, currentRoundTripTime: .050 }];
              if (stat.type === 'local-candidate' || stat.type === 'remote-candidate') {
                return [id, { ...stat, address: '2001:db8::7', candidateType: 'host' }];
              }
              if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
                return [id, { ...stat, packetsReceived: received, packetsLost: lost }];
              }
              return [id, stat];
            }));
          }
        };
        const listeners = new Set();
        const host = {
          platform: device.platform,
          request: (method, params) => window.fixtureNative(method, params),
          subscribe(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
          }
        };
        window.workerEvent = (data) => {
          for (const fn of listeners) fn({ event: 'p2p.event', data });
        };
        const { PersonalDeviceDirectory } = await import('/src/personal/personal-device-directory.ts');
        const dir = (window.directory = new PersonalDeviceDirectory(account, device.platform, {
          nativeHost: i ? undefined : host,
          transportHost: host,
          expired() {
            throw Error('Unexpected expiry');
          }
        }));
        const video = document.createElement('video');
        video.autoplay = true;
        video.muted = true;
        document.body.append(video);
        dir.subscribe(() => {
          const view = dir.getSnapshot().active?.viewer;
          if (view?.stream && video.srcObject !== view.stream) {
            const stream = view.stream;
            video.srcObject = stream;
            video.requestVideoFrameCallback(() => dir.getSnapshot().active?.viewer?.confirmPlayback(stream));
          }
        });
        window.stats = async () => {
          const v = dir.getSnapshot().active?.viewer;
          const track = v?.stream?.getVideoTracks()[0];
          const pc = PCs.find(peer => track && peer.getReceivers().some(receiver => receiver.track === track)) ?? PCs.at(-1);
          const stats = pc && (await pc.getStats()),
            all = stats && [...stats.values()];
          const vid = all?.find((s) => s.type === 'inbound-rtp' && s.kind === 'video');
          const pair = vid && stats.get(stats.get(vid.transportId)?.selectedCandidatePairId);
          const path =
            pair && [pair.localCandidateId, pair.remoteCandidateId].map((k) => stats.get(k)?.candidateType);
          return {
            frames: vid?.framesDecoded ?? 0,
            path,
            pcCount: PCs.length,
            visiblePeer: PCs.indexOf(pc),
            livePeers: PCs.filter(peer => peer.connectionState !== 'closed').length,
            improvingRoute: v?.improvingRoute,
            control: v?.control?.phase,
            inputTiming: v?.control?.inputTiming,
            events: v?.punch?.history().map((r) => ({ stage: r.stage, detail: r.detail })) ?? [],
            error: dir.getSnapshot().error
          };
        };
        dir.start();
      },
      { account, device: devices[i], i, quality, qualityKeep, qualityDelay, trace: !!process.env.PUNCH_TRACE }
    );
  }
  await wait(
    'device lists',
    async () =>
      await pages[1].evaluate(
        () => window.directory.getSnapshot().online && window.directory.getSnapshot().devices.length === 2
      )
  );
  await pages[1].evaluate(({ target, relayOnly }) => window.directory.connect(target, relayOnly), {
    target: devices[0].id,
    relayOnly
  });
  const stats = () => pages[1].evaluate(() => window.stats());
  const snapshot = async (predicate) => {
    const s = await stats();
    return predicate(s) && s;
  };
  let before;
  if (scenario !== 'direct')
    before = await wait('decoded video over TURN', () =>
      snapshot((s) => s.path?.includes('relay') && s.frames >= 5 && (!handoverEnabled || s.control === 'active'))
    );
  if (ipv6Recovery) {
    await pages[1].evaluate(() => window.degradeInitial());
    const during = await wait('old media playing while IPv4 negotiates', () =>
      snapshot(s => s.improvingRoute && s.livePeers === 2 && s.visiblePeer === 0 && s.frames > before.frames + 10 && s.control === 'active')
    );
    assert(during.frames > before.frames);
    assert(handovers.some(msg => msg.action === 'prepare' && msg.route === 'ipv4-direct' && msg.generation === baseGeneration));
    if (quality) assert(handovers.some(msg => msg.action === 'prepare' && msg.qualityProbe === true));
  }
  if (openingTurn) {
    assert.equal(before.livePeers, 2);
    assert.equal(before.improvingRoute, true);
    assert(handovers.some(msg => msg.action === 'prepare' && msg.route === 'turn' && msg.generation === generation));
    assert(handovers.some(msg => msg.action === 'select' && msg.generation === alternateGeneration && msg.keepProbing === true));
    await pages[1].evaluate(() => {
      if (!window.directory.getSnapshot().active.viewer.controller.sendInput({ kind: 'move', x: 123, y: 456 }))
        throw Error('temporary relay control rejected');
    });
    await wait('control while TURN plays', () => calls[0].some(c => c.method === 'remoteControl.input' && c.params.event?.x === 123));
  }
  if (!relayOnly) {
    await wait('two device-scoped STUN samples', () => groups[0]?.length && groups[1]?.length);
    if (thirdRound) {
      for (let count = 2; count <= 3; count++) {
        for (const i of [0, 1]) signal(i, {
          type: 'punch', sessionId, message: { type: 'punch-stop', ...binding(), reason: 'fixture-samples-expired' }
        });
        await wait(`fresh attempt ${count} gathers independent samples`, () =>
          punchIds.size === count && groups[0]?.length && groups[1]?.length);
        await wait('original TURN keeps decoding during retry', () => snapshot(s =>
          s.visiblePeer === 1 && s.path?.includes('relay') && s.frames > before.frames + 10 && s.improvingRoute));
      }
      assert.equal(punchIds.size, 3);
      const retries = handovers.filter(msg => msg.action === 'prepare' && msg.generation === relayGeneration);
      assert.equal(retries.length, 2);
      assert(retries[0].attemptId && retries[1].attemptId && retries[0].attemptId !== retries[1].attemptId);
    }
    for (const i of [0, 1])
      signal(i, {
        type: 'punch',
        sessionId,
        message: {
          type: 'punch-peer',
          ...(thirdRound && { sync: 1, syncReport: 1 }),
          ...binding(),
          groups: groups[1 - i],
          localIds: groups[i].map((g) => g.id)
        }
      });
  }
  const result = await wait('decoded personal screen and authorized control', () =>
    snapshot((s) => {
      if (s.control !== 'active' || s.frames < (before?.frames ?? 0) + 5) return false;
      if (relayOnly) return s.path?.includes('relay') && s.events.length === 0;
      if (qualityDelay) return s.visiblePeer === 0 && !s.improvingRoute
        && s.events.some(r => r.stage === 'quality-keep' && r.detail?.includes('control')
          && r.detail.includes('10.0% → 5.0%') && r.detail.includes('50 → 85 ms'));
      if (qualityKeep) return s.visiblePeer === 0 && !s.improvingRoute
        && s.events.some(r => r.stage === 'quality-keep' && r.detail?.includes('10.0% → 12.0%'));
      if (scenario === 'blackhole')
        return s.path?.includes('relay') && s.events.some((r) => r.detail === 'media-preflight-timeout');
      // A background candidate can decode before the visible peer switches.
      return (!handoverEnabled || !s.improvingRoute) && s.path && !s.path.includes('relay')
        && s.events.some((r) => r.stage === 'media')
        && (!quality || s.events.some(r => r.stage === 'quality-switch' && r.detail?.includes('10.0% → 5.0%')));
    })
  );
  assert.equal(result.pcCount, thirdRound ? 4 : handoverEnabled ? 2 : 1);
  assert.equal(result.livePeers, 1);
  if (thirdRound) {
    assert.deepEqual(syncSteps, [[0, 'connect'], [1, 'accept'], [0, 'sync']]);
    assert.equal(syncReports.get(0)?.outcome, 'initiator');
    assert.equal(syncReports.get(1)?.outcome, 'responder');
    assert(result.events.some(r => r.stage === 'probing' && r.detail?.includes('DCUtR sync')));
  }
  if (handoverEnabled) {
    assert.equal(result.improvingRoute, false);
    assert(handovers.some(msg => msg.action === 'select' && msg.generation === (qualityKeep ? baseGeneration : generation) && !msg.keepProbing));
    assert.equal(result.visiblePeer, thirdRound ? 3 : openingTurn || qualityKeep ? 0 : 1);
  }
  assert.equal(screenRequests, 1);
  await pages[1].evaluate(() => {
    if (!window.directory.getSnapshot().active.viewer.controller.sendInput({ kind: 'move', x: 321, y: 432 }))
      throw Error('control rejected');
  });
  await wait('synthetic control delivered', () =>
    calls[0].some((c) => c.method === 'remoteControl.input' && c.params.event?.x === 321)
  );
  if (scenario === 'direct') {
    await wait('native control heartbeat', () => calls[0].some(c => c.method === 'remoteControl.pulse'));
    // The optional timing handshake follows the first heartbeat and can
    // cross the first input on a new grant.
    for (let n = 0; n < 5 && !(await stats()).inputTiming; n++) {
      await pages[1].evaluate(() => {
        const controller = window.directory.getSnapshot().active.viewer.controller;
        if (!controller.sendInput({ kind: 'key', code: 'KeyA', down: true })
          || !controller.sendInput({ kind: 'key', code: 'KeyA', down: false })) throw Error('synthetic key rejected');
      });
      await sleep(300);
    }
    assert((await stats()).inputTiming?.samples > 0, 'Expected an applied input acknowledgement');
  }
  if (relayOnly) assert(calls.every((rows) => !rows.some((c) => c.method === 'personal.transport')));
  if (scenario === 'blackhole')
    assert(
      events.every((rows) => rows.some((e) => e.event === 'probe-hit') && !rows.some((e) => e.event === 'hit'))
    );
  await pages[1].evaluate(() => window.directory.stop());
  await wait('host session released', () => pages[0].evaluate(() => !window.directory.getSnapshot().active));
  const reports = await Promise.all(pages.map(page => page.evaluate(() => window.directory.getSnapshot().lastRemoteLog)));
  for (const [i, json] of reports.entries()) {
    assert(json && !json.includes(captureToken) && !json.includes('a=ice-pwd:'));
    const report = JSON.parse(json);
    assert.equal(report.sessionId, sessionId);
    assert.equal(report.role, i === 0 ? 'host' : 'viewer');
    assert(report.events.some(event => event.event === 'control-state' && event.phase === 'active'));
    assert.equal(report.events.at(-1).event, 'session-ended');
  }
  if (!relayOnly && scenario !== 'blackhole')
    await wait('native workers released', () => events.every((rows) => rows.some((e) => e.event === 'closed')));
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      scenario,
      initialFrames: before?.frames,
      finalFrames: result.frames,
      selected: result.path,
      control: 'synthetic input received',
      events: result.events.map((e) => e.stage)
    })
  );
} catch (e) {
  const details = await Promise.all(pages.map((p) => p.evaluate(() => window.stats?.()).catch(() => null)));
  console.error(
    JSON.stringify({
      details,
      screenRequests,
      types: events.map((rows) => rows.map((e) => e.event)),
      nativeMethods: calls.map((rows) => [...new Set(rows.map((c) => c.method))])
    })
  );
  throw e;
} finally {
  await Promise.all(pages.map((p) => p.evaluate(() => window.directory?.close()).catch(() => {})));
  await browser?.close();
  for (const child of children) {
    child.stdin.end();
    if (child.exitCode === null) child.kill();
  }
  capture.closeAllConnections();
  capture.close();
  await server?.close();
}
