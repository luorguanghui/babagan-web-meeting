// Controlled native publisher check. All traffic and the generated media stay on this machine.
// Arguments: packaged Python, FFmpeg, loopback-tagged transport worker, local TURN/STUN fixture.
/* global window, document, RTCPeerConnection, MediaStream */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createSocket } from 'node:dgram';
import { createRequire } from 'node:module';
import { networkInterfaces } from 'node:os';
import { dirname, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import console from 'node:console';
import { setInterval, clearInterval } from 'node:timers';
import process from 'node:process';
import { Buffer } from 'node:buffer';

const requireWeb = createRequire(new URL('../../web/package.json', import.meta.url));
const { chromium } = requireWeb('@playwright/test');
const args = process.argv.slice(2, 6);
const scenario = process.argv[6] ?? 'direct';
if (args.length !== 4 || !['direct', 'upgrade', 'fallback', 'blackhole'].includes(scenario))
  throw new Error(
    'Expected: GSTREAMER_PYTHON FFMPEG PUNCH_FIXTURE TURN_FIXTURE [direct|upgrade|fallback|blackhole]'
  );
const [python, ffmpeg, transport, turn] = args.map((p) => resolve(p));
const packagedSender = resolve(dirname(python), '../../apps/native-capture/gstreamer/sender.py');
const senderFile = existsSync(packagedSender)
  ? packagedSender
  : fileURLToPath(new URL('../gstreamer/sender.py', import.meta.url));
const addresses = Object.values(networkInterfaces()).flat();
const ip = addresses.find(
  (a) => a?.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)
)?.address;
if (!ip) throw new Error('Need a local IPv4 interface accessible by libnice and Chromium');
const children = [],
  sockets = [],
  logs = [];
let browser, timer;
let droppedSrtp = 0;
// Model two endpoint-dependent mappings on this device. Only the two exact
// native UDP endpoints participate. Ordinary Binding and DTLS records pass.
async function pathWithRtpLoss(groups) {
  const actual = groups.map((gg) => gg[0].samples[0]);
  const localAddresses = new Set(addresses.map((a) => a?.address));
  assert(actual.every((a) => localAddresses.has(a.ip)));
  const face = actual.map((a) => createSocket(a.ip.includes(':') ? 'udp6' : 'udp4'));
  sockets.push(...face);
  for (let i = 0; i < 2; i++) {
    const ready = once(face[i], 'listening');
    face[i].bind(0, actual[i].ip);
    await ready;
    face[i].on('message', (data, src) => {
      if (src.address !== actual[i].ip || src.port !== actual[i].port) return;
      if ((data[0] & 0xc0) === 0x80) {
        droppedSrtp++;
        return;
      }
      face[1 - i].send(data, actual[1 - i].port, actual[1 - i].ip);
    });
  }
  return face.map((sock, i) => [
    {
      family: groups[1 - i][0].family,
      id: groups[1 - i][0].id,
      samples: [{ server: 0, ip: actual[i].ip, port: sock.address().port }]
    }
  ]);
}
function child(exe, argv, options = {}) {
  const child = spawn(exe, argv, { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'], ...options });
  child.stdin.on('error', () => {});
  children.push(child);
  return child;
}
function output(proc) {
  const rows = [];
  createInterface({ input: proc.stdout }).on('line', (line) => {
    if (process.env.NICE_DEBUG && !line.startsWith('{')) {
      console.error(line);
      return;
    }
    const row = JSON.parse(line);
    rows.push(row);
    if (process.env.PUNCH_TRACE && (row.type === 'state' || ['hit', 'ice-check', 'media'].includes(row.event)))
      console.error(row);
    if (row.type === 'error' || (row.event === 'closed' && scenario !== 'blackhole'))
      logs.push(row.message ?? row.reason);
  });
  return rows;
}
async function wait(label, get) {
  const start = Date.now();
  while (Date.now() - start < 15000) {
    const data = await get();
    if (data) return data;
    if (logs.length) throw new Error(label + ' ' + logs.join(', '));
    await delay(40);
  }
  throw new Error(label + ' timed out');
}
const js = (proc, value) => proc.stdin.write(JSON.stringify(value) + '\n');
function writeRecord(proc, tag, body) {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(1 + body.length);
  header.write(tag, 4, 1, 'ascii');
  proc.stdin.write(Buffer.concat([header, body]));
}
const gstCommand = (proc, value) => writeRecord(proc, 'J', Buffer.from(JSON.stringify(value)));
const credential = (sdp, field) => new RegExp('^a=' + field + ':([^\\r\\n]+)', 'm').exec(sdp)?.[1];
function candidate(hit) {
  return {
    candidate: 'candidate:baba1 1 udp 1677721599 ' + hit.ip + ' ' + hit.port + ' typ host',
    sdpMLineIndex: 0
  };
}
try {
  const testFrame = execFileSync(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=30',
      '-frames:v',
      '1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-profile:v',
      'baseline',
      '-tune',
      'zerolatency',
      '-f',
      'h264',
      'pipe:1'
    ],
    { windowsHide: true }
  );
  const stun = child(turn, ['-ip', ip]);
  const [line] = await once(createInterface({ input: stun.stdout }), 'line');
  const turnConfig = JSON.parse(line);
  const iceServers =
    scenario === 'direct'
      ? []
      : [{ urls: [turnConfig.url], username: turnConfig.username, credential: turnConfig.credential }];
  const stunUrl = turnConfig.url.replace(/^turn:/, 'stun:').split('?')[0];
  const gst = child(python, ['-I', '-B', senderFile]);
  const state = output(gst);
  gstCommand(gst, {
    type: 'start',
    codec: 'h264',
    width: 320,
    height: 180,
    frameRate: 30,
    maxBitrate: 500000,
    audio: true,
    remoteControl: true,
    iceTransportPolicy: 'all',
    iceServers
  });
  const offered = await wait('GStreamer offer', () => state.find((m) => m.type === 'offer'));
  const offer = offered.sdp.replace(/^a=(candidate:.*|end-of-candidates)\r?\n/gm, '');
  browser = await chromium.launch({
    channel: process.env.PUNCH_BROWSER ?? 'chrome',
    args: ['--autoplay-policy=no-user-gesture-required']
  });
  const page = await browser.newPage();
  const answer = await page.evaluate(
    async ({ offer, iceServers }) => {
      const pc = (window.pc = new RTCPeerConnection({ iceServers }));
      window.relays = [];
      pc.onicecandidate = (e) => {
        if (e.candidate?.type === 'relay') window.relays.push(e.candidate.toJSON());
      };
      window.channel = pc.createDataChannel('babagan-remote-control-v1', {
        id: 24,
        negotiated: true,
        ordered: true
      });
      window.channel.onmessage = (e) => {
        window.received = e.data;
      };
      pc.ontrack = (e) => {
        const el = document.createElement(e.track.kind === 'video' ? 'video' : 'audio');
        el.muted = true;
        el.autoplay = true;
        el.srcObject = new MediaStream([e.track]);
        document.body.append(el);
      };
      await pc.setRemoteDescription({ type: 'offer', sdp: offer });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      return answer.sdp.replace(/^a=(candidate:.*|end-of-candidates)\r?\n/gm, '');
    },
    { offer, iceServers }
  );
  gstCommand(gst, { type: 'answer', sdp: answer });
  const ts = Buffer.alloc(8);
  timer = setInterval(() => {
    ts.writeBigUInt64BE(BigInt(Date.now()) * 1000n);
    writeRecord(gst, 'K', Buffer.concat([ts, testFrame]));
    writeRecord(gst, 'A', Buffer.concat([ts, Buffer.from([0xf8, 0xff, 0xfe])]));
  }, 33);
  let initialFrames = 0,
    initialFamily;
  if (scenario !== 'direct') {
    const gstRelay = await wait(
      'libnice TURN allocation',
      () => state.find((m) => m.type === 'candidate' && m.candidate?.candidate.includes(' typ relay '))?.candidate
    );
    const chromeRelay = await wait('Chrome TURN allocation', () => page.evaluate(() => window.relays[0]));
    gstCommand(gst, { type: 'candidate', candidate: chromeRelay });
    await page.evaluate((c) => window.pc.addIceCandidate(c), gstRelay);
    const initialPath = await wait('libnice selected TURN', () =>
      state.find(
        (m) => m.type === 'state' && (m.localCandidateType === 'relay' || m.remoteCandidateType === 'relay')
      )
    );
    initialFamily = initialPath.selectedAddressFamily;
    initialFrames = await wait('visible video over TURN', () =>
      page.evaluate(async () => {
        const report = await window.pc.getStats(),
          stats = [...report.values()];
        const pair = report.get(stats.find((s) => s.type === 'transport')?.selectedCandidatePairId);
        const types =
          pair && [pair.localCandidateId, pair.remoteCandidateId].map((id) => report.get(id)?.candidateType);
        const frames = stats.find((s) => s.type === 'inbound-rtp' && s.kind === 'video')?.framesDecoded;
        return types?.includes('relay') && frames >= 5 && frames;
      })
    );
  }
  const host = [child(transport, []), child(transport, [])];
  const events = host.map(output);
  const key = randomBytes(32).toString('base64url'),
    id = randomUUID();
  for (let i = 0; i < 2; i++) {
    const [local, remote] = i === 0 ? [offer, answer] : [answer, offer];
    js(host[i], {
      op: 'start',
      id,
      key,
      role: i === 0 ? 'sharer' : 'viewer',
      stun: [stunUrl],
      localUfrag: credential(local, 'ice-ufrag'),
      remoteUfrag: credential(remote, 'ice-ufrag'),
      remotePwd: credential(remote, 'ice-pwd')
    });
  }
  const groups = await Promise.all(
    events.map((ch) => wait('STUN sample', () => ch.find((m) => m.event === 'samples')?.groups))
  );
  if (process.env.PUNCH_GLOBAL_HOST === '1') {
    // The production worker rejects private peer addresses. Exercise the host
    // path using only one global IPv6 address assigned to this test device.
    const onDevice = new Set(
      addresses
        .filter((a) => a?.family === 'IPv6' && !a.internal && /^[23]/.test(a.address))
        .map((a) => new URL('http://[' + a.address + ']').hostname)
    );
    const common = groups[0].find(
      (g) =>
        g.host &&
        onDevice.has('[' + g.samples[0].ip + ']') &&
        groups[1].some((r) => r.host && r.samples[0].ip === g.samples[0].ip)
    );
    assert(common, 'requires a globally addressed physical IPv6 interface');
    for (let i = 0; i < 2; i++)
      groups[i] = groups[i].filter((g) => g.host && g.samples[0].ip === common.samples[0].ip);
  }
  if (scenario === 'fallback' || scenario === 'blackhole') {
    if (scenario === 'fallback') {
      for (const h of host) js(h, { op: 'stop', id });
    } else {
      const filtered = await pathWithRtpLoss(groups);
      for (let i = 0; i < 2; i++)
        js(host[i], { op: 'peer', id, localIds: groups[i].map((g) => g.id), groups: filtered[i] });
      await Promise.all(
        events.map((ch) =>
          wait('media path rejection', () =>
            ch.some((m) => m.event === 'closed' && m.reason === 'media-preflight-timeout')
          )
        )
      );
      assert(events.every((ch) => ch.some((m) => m.event === 'probe-hit') && !ch.some((m) => m.event === 'hit')));
      assert(droppedSrtp > 0);
    }
    const finalFrames = await wait('continued decoding on the original TURN path', () =>
      page.evaluate(async (initial) => {
        const report = await window.pc.getStats();
        const stats = [...report.values()];
        const pair = report.get(stats.find((s) => s.type === 'transport')?.selectedCandidatePairId);
        const isRelay =
          pair &&
          [pair.localCandidateId, pair.remoteCandidateId].some((k) => report.get(k)?.candidateType === 'relay');
        const frames = stats.find((s) => s.type === 'inbound-rtp' && s.kind === 'video')?.framesDecoded;
        return isRelay && frames > initial + 10 && frames;
      }, initialFrames)
    );
    console.log(
      JSON.stringify({ scenario, initialFamily, initialFrames, finalFrames, droppedSrtp, turnStillDecoding: true })
    );
  } else {
    for (let i = 0; i < 2; i++)
      js(host[i], { op: 'peer', id, localIds: groups[i].map((g) => g.id), groups: groups[1 - i] });
    const hits = await Promise.all(
      events.map((ch) => wait('authenticated socket hit', () => ch.find((m) => m.event === 'hit')))
    );
    gstCommand(gst, { type: 'candidate', candidate: candidate(hits[0]), punchAdapter: true });
    await page.evaluate((c) => window.pc.addIceCandidate(c), candidate(hits[1]));
    const direct = await wait('libnice selected adapter', () =>
      state.find(
        (m) =>
          m.type === 'state' &&
          m.selectedRemoteIp === hits[0].ip &&
          m.selectedRemotePort === hits[0].port &&
          m.direct
      )
    );
    await wait('GStreamer direct control channel', () =>
      state.find((m) => m.type === 'control-state' && m.state === 'open')
    );
    await page.waitForFunction(() => window.channel.readyState === 'open');
    await page.evaluate(() => window.channel.send('viewer-to-publisher'));
    await wait('control at GStreamer', () =>
      state.find((m) => m.type === 'control' && m.message === 'viewer-to-publisher')
    );
    gstCommand(gst, { type: 'control', message: 'publisher-to-viewer' });
    await page.waitForFunction(() => window.received === 'publisher-to-viewer');
    const report = await wait('decoded video and received audio', async () => {
      const { frames, audio, remote } = await page.evaluate(async () => {
        const stats = await window.pc.getStats();
        const all = [...stats.values()];
        const pick = all.find((s) => s.type === 'transport' && s.selectedCandidatePairId);
        const pair = pick && stats.get(pick.selectedCandidatePairId);
        const remote = pair && stats.get(pair.remoteCandidateId);
        return {
          frames: all.find((s) => s.type === 'inbound-rtp' && s.kind === 'video')?.framesDecoded,
          audio: all.find((s) => s.type === 'inbound-rtp' && s.kind === 'audio')?.packetsReceived,
          remote: remote && [remote.address, remote.port]
        };
      });
      return frames >= initialFrames + 5 && audio > 0 && { frames, audio, remote };
    });
    assert.deepEqual(report.remote, [hits[1].ip, hits[1].port]);
    await wait(
      'native video payloader progress',
      () => state.filter((m) => m.type === 'video-progress' && m.runningTimeUs > 0).length >= 2
    );
    assert(events.every((ch) => ch.some((m) => m.event === 'ice-check')));
    assert(events[0].some((m) => m.event === 'media' && m.direction === 'out' && m.kind === 'rtp'));
    assert(events[1].some((m) => m.event === 'media' && m.direction === 'in' && m.kind === 'rtp'));
    console.log(
      JSON.stringify({
        scenario,
        initialFamily,
        family: direct.selectedAddressFamily,
        initialFrames,
        gstreamerPair: [direct.localCandidateType, direct.remoteCandidateType],
        gstreamerSelectedInjectedPort: true,
        chromeSelectedInjectedPort: true,
        decodedVideoFrames: report.frames,
        audioPackets: report.audio,
        controlRoundTrip: true
      })
    );
  }
} finally {
  clearInterval(timer);
  for (const socket of sockets) socket.close();
  await browser?.close();
  for (const proc of children) {
    proc.stdin.end();
    if (proc.exitCode === null) proc.kill();
  }
}
