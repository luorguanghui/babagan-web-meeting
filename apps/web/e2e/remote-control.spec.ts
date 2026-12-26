import { expect, test, type BrowserContext, type Locator, type Page, type WebSocketRoute } from '@playwright/test';

import { createMeeting, e2eOrigin, localE2eMode, requireE2EConfiguration } from './helpers.js';

interface NativeTestRequest { v: number; id: string; method: string; params?: Record<string, unknown>; }
interface NativeTestState {
  pending?: NativeTestRequest;
  pickerPending: boolean;
  captureStarts: number;
  lastRequestedAt: number;
  inputs: Record<string, unknown>[];
  clipboard: string;
  stops: number;
  enrolled?: boolean;
  privateCaptures?: number;
  privateGrants?: number;
  privateGpuAttempts?: number;
  privateReleases?: number;
  failedPersonalPulses?: number;
  decide(allow: boolean): void;
  allowCapture(): void;
  stopCapture(): void;
  revoke(): void;
}
type HostPage = Window & { remoteControlTest: NativeTestState };

// Substitute the two native boundaries. The meeting, ICE, frame pacing,
// WebRTC data channel, and the controlling UI all run as they do in the app.
async function installWindowsHost(context: BrowserContext, personal = false, failFirstPersonalPulse = false) {
  await context.addInitScript(({ enablePersonal, failFirstPersonalPulse }) => {
    const target = window as unknown as HostPage;
    const token = 'A'.repeat(43);
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { configurable: true, value: async () => {
      throw new Error('Windows should use the client wrapper for the original picker');
    } });

    const channel = new EventTarget();
    let sessionId: unknown, captureId: string | undefined;
    let personalCaptureId: string | undefined;
    let pendingPicker: { id: string; resolve: (stream: MediaStream) => void } | undefined;
    let chooserVideo: MediaStreamTrack | undefined;
    const respond = (id: string, result: unknown) => channel.dispatchEvent(new MessageEvent('message', { data: { v: 1, id, ok: true, result } }));
    const state: NativeTestState = {
      lastRequestedAt: 0, inputs: [], clipboard: '', stops: 0, pickerPending: false, captureStarts: 0,
      allowCapture() {
        const pending = pendingPicker;
        if (!pending) throw new Error('No original picker approval pending');
        pendingPicker = undefined;
        state.pickerPending = false;
        const canvas = document.createElement('canvas');
        canvas.width = 320; canvas.height = 180;
        const stream = canvas.captureStream(1);
        [chooserVideo] = stream.getVideoTracks();
        chooserVideo.getSettings = () => ({ displaySurface: 'monitor', deviceId: 'screen:fixture', width: 320, height: 180 });
        captureId = pending.id;
        pending.resolve(stream);
      },
      stopCapture() {
        if (!captureId) throw new Error('No screen sharing grant');
        const former = captureId;
        captureId = undefined;
        chooserVideo?.dispatchEvent(new Event('ended'));
        channel.dispatchEvent(new MessageEvent('message', { data: { v: 1, event: 'capture.ended', sessionId: former } }));
      },
      decide(allow) {
        if (!state.pending) throw new Error('No pending request');
        const pending = state.pending;
        state.pending = undefined;
        if (allow) sessionId = pending.params?.sessionId;
        respond(pending.id, { allowed: allow, clipboard: allow });
      },
      revoke() {
        if (!sessionId) throw new Error('No native grant');
        const former = sessionId;
        sessionId = undefined;
        channel.dispatchEvent(new MessageEvent('message', { data: { v: 1, event: 'remoteControl.stopped', sessionId: former } }));
      }
    };
    target.remoteControlTest = state;
    Object.defineProperty(target, '__babaganPickDisplay', { value: (_options: DisplayMediaStreamOptions, id: string) => new Promise<MediaStream>(resolve => {
      if (pendingPicker) throw new Error('Picker opened more than once for the same share');
      state.pickerPending = true;
      pendingPicker = { id, resolve };
    }) });
    const chrome = (window as unknown as { chrome?: object }).chrome ?? {};
    Object.defineProperty(chrome, 'webview', { value: Object.assign(channel, { postMessage: (request: NativeTestRequest) => {
      queueMicrotask(() => {
        const id = request.params?.sessionId;
        if (request.method === 'client.info') respond(request.id, { protocol: 1, platform: 'windows', appVersion: '0.1.9', screenCapture: true, nativeDisplayPicker: true, remoteControl: true,
          ...(enablePersonal ? { personalDevices: true, deviceName: 'Office Windows' } : {}) });
        else if (request.method === 'personal.enroll' || request.method === 'personal.status') {
          if (request.method === 'personal.enroll') state.enrolled = true;
          respond(request.id, { enrolled: !!state.enrolled, ready: !!state.enrolled, privileged: !!state.enrolled });
        } else if (request.method === 'personal.capture' && enablePersonal && state.enrolled && typeof id === 'string') {
          void fetch('/api/v1/personal/verify-host', { method: 'POST', credentials: 'omit',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request.params) }).then(response => {
            if (!response.ok) { respond(request.id, { sessionId: id, mode: 'cancel' }); return; }
            captureId = id;
            personalCaptureId = id;
            state.privateCaptures = (state.privateCaptures ?? 0) + 1;
            respond(request.id, { sessionId: id, mode: 'native', port: 65431, token, personalGpuPreview: true });
          });
        } else if (request.method === 'personal.request' && enablePersonal) {
          const allowed = !!captureId && captureId === request.params?.personalSessionId;
          if (allowed) { sessionId = id; state.privateGrants = (state.privateGrants ?? 0) + 1; }
          respond(request.id, { allowed, clipboard: allowed });
        } else if (request.method === 'personal.releaseControl' && enablePersonal) {
          const ok = !!sessionId && id === sessionId && request.params?.personalSessionId === personalCaptureId;
          if (ok) { sessionId = undefined; state.privateReleases = (state.privateReleases ?? 0) + 1; }
          respond(request.id, { ok });
        } else if (request.method === 'personal.stop' && enablePersonal) {
          if (captureId === id) captureId = undefined;
          if (personalCaptureId === id) personalCaptureId = undefined;
          respond(request.id, { ok: true });
        }
        else if (request.method === 'capture.start') {
          state.captureStarts++;
          if (id && id === captureId && chooserVideo?.readyState === 'live') respond(request.id, { sessionId: id, mode: 'native', port: 65431, token });
          else respond(request.id, { sessionId: id, mode: 'browser' });
        }
        else if (request.method === 'remoteControl.request') {
          state.lastRequestedAt = Date.now();
          state.pending = request;
        } else if (request.method === 'remoteControl.input') {
          if (id && id === sessionId) state.inputs.push(request.params?.event as Record<string, unknown>);
          respond(request.id, { ok: Boolean(id && id === sessionId) });
        } else if (request.method === 'remoteControl.pulse') {
          const active = Boolean(id && id === sessionId);
          if (active && personalCaptureId && failFirstPersonalPulse && !state.failedPersonalPulses) {
            state.failedPersonalPulses = 1;
            respond(request.id, { ok: false });
          } else respond(request.id, { ok: active });
        }
        else if (request.method === 'remoteControl.clipboardWrite') {
          const text = request.params?.text;
          const ok = Boolean(id && id === sessionId && typeof text === 'string');
          if (ok && typeof text === 'string') state.clipboard = text;
          respond(request.id, { ok });
        } else if (request.method === 'remoteControl.clipboardRead') {
          respond(request.id, { ok: Boolean(id && id === sessionId), text: state.clipboard });
        }
        else if (request.method === 'remoteControl.stop') {
          if (id === sessionId) { sessionId = undefined; state.stops++; }
          if (state.pending?.params?.sessionId === id) state.decide(false);
          respond(request.id, { ok: true });
        } else respond(request.id, {});
      });
    } }) });
    if (!(window as unknown as { chrome?: object }).chrome) Object.defineProperty(window, 'chrome', { value: chrome });

    const realFetch = window.fetch.bind(window);
    window.fetch = async (url, options) => {
      if (url !== 'http://127.0.0.1:65431/frames-http') return realFetch(url, options);
      if (!captureId || new Headers(options?.headers).get('authorization') !== `Bearer ${token}`) {
        throw new Error('Native frames were requested without individual screen consent');
      }
      const { frameRate, gpuRtp } = JSON.parse(String(options?.body));
      // This fixture supplies raw monitor frames. The real picker falls back after a rejected GPU lease.
      if (gpuRtp) {
        if (captureId === personalCaptureId) state.privateGpuAttempts = (state.privateGpuAttempts ?? 0) + 1;
        return new Response(null, { status: 422 });
      }
      const metadata = new TextEncoder().encode(JSON.stringify({ type: 'format', format: 'I420', width: 320, height: 180, frameRate,
        source: { kind: 'sole-active-monitor', activeDisplayCount: 1, outputIndex: 0 } }));
      let timer: ReturnType<typeof setInterval>;
      const source = new ReadableStream({ type: 'bytes', start(controller) {
        const prefix = new Uint8Array(4 + metadata.length);
        new DataView(prefix.buffer).setUint32(0, metadata.length);
        prefix.set(metadata, 4);
        controller.enqueue(prefix);
        let sequence = 0;
        timer = setInterval(() => {
          const frame = new Uint8Array(16 + 320 * 180 * 3 / 2);
          frame.fill(126 + (sequence % 4), 16);
          const header = new DataView(frame.buffer);
          header.setUint32(0, 0x424e4331); header.setUint32(4, sequence++); header.setFloat64(8, Date.now() * 1000);
          controller.enqueue(frame);
        }, 1000 / frameRate);
      }, cancel() { clearInterval(timer); } });
      return new Response(source);
    };
  }, { enablePersonal: personal, failFirstPersonalPulse });
}

type TouchPage = Window & { impairedQualitySince?: number; sentMotion?: number };

async function installAndroidViewer(context: BrowserContext, hideSelectedPair = false) {
  await context.addInitScript(omitIceReport => {
    const target = window as TouchPage;
    const bridge = { onmessage: undefined as ((event: { data: string }) => void) | undefined, postMessage(body: string) {
      const { id, method } = JSON.parse(body) as { id: string; method: string };
      const result = method === 'client.info'
        ? { protocol: 1, platform: 'android', appVersion: '0.1.6', screenCapture: true }
        : {};
      queueMicrotask(() => bridge.onmessage?.({ data: JSON.stringify({ v: 1, id, ok: true, result }) }));
    } };
    Object.assign(target, { BabaganAndroid: bridge });
    const Peer = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Peer {
      private lossSamples = 0;
      override createDataChannel(label: string, options?: RTCDataChannelInit) {
        const channel = super.createDataChannel(label, options);
        if (label === 'babagan-remote-motion-v1') {
          const send = channel.send.bind(channel);
          Object.defineProperty(channel, 'send', { value: (data: string) => {
            target.sentMotion = (target.sentMotion ?? 0) + 1;
            send(data);
          } });
        }
        return channel;
      }
      override async getStats(selector?: MediaStreamTrack | null) {
        const report = await super.getStats(selector);
        if (omitIceReport) {
          const entries = [...report].filter(([, item]) => item.type !== 'candidate-pair' && item.type !== 'transport');
          return new Map(entries) as unknown as RTCStatsReport;
        }
        if (target.impairedQualitySince === undefined) return report;
        const rows = new Map<string, RTCStats>();
        for (const [key, row] of report) {
          const media = row as RTCInboundRtpStreamStats;
          if (media.type === 'inbound-rtp' && media.kind === 'video') {
            const sample = ++this.lossSamples;
            rows.set(key, { ...media, packetsReceived: sample * 100, packetsLost: sample * 30, freezeCount: sample });
          } else rows.set(key, row);
        }
        return rows as unknown as RTCStatsReport;
      }
    };
  }, hideSelectedPair);
}

async function recordPersonalIce(context: BrowserContext) {
  await context.addInitScript(() => {
    const log: string[] = [];
    const controlChannels: RTCDataChannel[] = [];
    Object.assign(window, { personalIceTest: log, closePersonalTestControl: () => {
      const active = controlChannels.find(channel => channel.readyState === 'open');
      active?.close();
      return active !== undefined;
    } });
    const Peer = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Peer {
      constructor(configuration?: RTCConfiguration) {
        super(configuration);
        log.push(`policy ${configuration?.iceTransportPolicy ?? 'all'}`);
        this.addEventListener('icecandidateerror', event => {
          log.push(`ICE error ${event.url} ${event.errorCode} ${event.errorText}`);
        });
        this.addEventListener('iceconnectionstatechange', () => log.push(`connection ${this.iceConnectionState}`));
        this.addEventListener('icegatheringstatechange', () => log.push(`gathering ${this.iceGatheringState}`));
      }
      override createDataChannel(label: string, options?: RTCDataChannelInit): RTCDataChannel {
        const channel = super.createDataChannel(label, options);
        if (label === 'babagan-remote-control-v1') controlChannels.push(channel);
        return channel;
      }
    };
  });
}

async function join(page: Page, url: string, nickname: string) {
  await page.goto(url);
  await page.getByLabel('Nickname').fill(nickname);
  await page.getByRole('button', { name: 'Join muted' }).click();
  await expect(page.getByRole('region', { name: 'Shared screen stage' })).toBeVisible();
}

async function sharingAction(page: Page, name: string) {
  // The local harness has no LiveKit SFU, so the room's normal media gate
  // leaves the action disabled. Invoke its real handler after checking the UI.
  const button = page.getByRole('button', { name, exact: true });
  await expect(button).toBeVisible();
  await button.evaluate(element => {
    const key = Object.keys(element).find(property => property.startsWith('__reactProps'));
    if (!key) throw new Error('Cannot invoke the share action');
    (element as unknown as Record<string, { onClick: () => void }>)[key].onClick();
  });
}

const readNativeInputs = (host: Page) => host.evaluate(() => (window as unknown as HostPage).remoteControlTest.inputs);

const remoteTools = (stage: Locator) => stage.getByRole('button', { name: /Remote control tools$/ });

async function openRemoteTools(stage: Locator): Promise<Locator> {
  const tools = remoteTools(stage);
  if (await tools.getAttribute('aria-expanded') === 'false') await tools.tap();
  const panel = stage.getByRole('group', { name: 'Remote control tools' });
  await expect(panel).toBeVisible();
  return panel;
}

async function expectPersonalScreenLayout(viewer: Page, touch: boolean) {
  const stage = viewer.getByRole('region', { name: 'Shared screen stage' });
  const video = stage.locator('video');
  await expect(video).toBeVisible();
  await expect(video).toHaveCSS('object-fit', 'contain');
  await expect.poll(() => video.evaluate(element => element.videoWidth, undefined, { timeout: 2_000 })).toBeGreaterThan(0);
  const geometry = await video.evaluate(element => {
    const stageBox = element.closest('section')!.getBoundingClientRect();
    const videoBox = element.getBoundingClientRect();
    const sourceAspect = element.videoWidth / element.videoHeight;
    return {
      displayedHeight: Math.min(videoBox.height, videoBox.width / sourceAspect),
      availableHeight: Math.min(stageBox.width / sourceAspect, window.innerHeight * .55),
      overflow: document.documentElement.scrollWidth - window.innerWidth
    };
  }, undefined, { timeout: 2_000 });
  expect(geometry.displayedHeight, 'visible frame fills the available space').toBeGreaterThan(geometry.availableHeight * .9);
  expect(geometry.overflow, 'page fits the viewport horizontally').toBeLessThanOrEqual(1);
  const stop = stage.getByRole('button', { name: 'Stop remote control', exact: true });

  if (touch) {
    const touchpad = stage.getByRole('application', { name: 'Touchpad' });
    const viewport = viewer.viewportSize()!;
    const landscape = viewport.width > viewport.height;
    if (landscape) {
      // Put the shared layout in view before checking both side-by-side surfaces.
      await stage.evaluate(element => element.scrollIntoView({ block: 'start', behavior: 'instant' }));
    } else await touchpad.scrollIntoViewIfNeeded();
    await expect(touchpad).toBeInViewport({ ratio: .95 });
    const touchpadBox = (await touchpad.boundingBox())!;
    const videoBox = (await video.boundingBox())!;
    const belowVideo = touchpadBox.y >= videoBox.y + videoBox.height - 1;
    const besideVideo = touchpadBox.x >= videoBox.x + videoBox.width - 1;
    expect(belowVideo || besideVideo, 'touchpad is clear of the screen').toBe(true);
    if (landscape) await expect(video).toBeInViewport({ ratio: .9 });
    const wheel = stage.getByRole('button', { name: /Middle mouse scrolling/ });
    await expect(wheel.locator('.lucide-mouse')).toBeVisible();
    for (const button of [wheel, stage.getByRole('button', { name: 'Keyboard', exact: true })]) {
      await button.tap({ trial: true });
      expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    const panel = await openRemoteTools(stage);
    for (const button of [panel.getByRole('button', { name: 'Clipboard', exact: true }), stop]) {
      await button.tap({ trial: true });
      expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    await stop.tap();
    await panel.getByRole('button', { name: 'Keep controlling' }).tap();
    await expect(stop).toBeVisible();
    await remoteTools(stage).tap();
    await expect(stop).toHaveCount(0);
  } else {
    await expect(stop).toHaveCount(1);
    await expect(stage.getByRole('application', { name: 'Touchpad' })).toHaveCount(0);
    await expect(stop).toBeInViewport({ ratio: .95 });
  }
}

for (const [name, scenario] of [
  ['invite-only account can control its enrolled Windows device', 'default'],
  ['personal input resumes on the same TURN peer after host signaling reconnects', 'host-reconnect'],
  ['personal viewer switches a live direct connection to TURN', 'manual-turn']
] as const) test(name, async ({ browser, page }) => {
  test.skip(!localE2eMode || process.env.E2E_ACCOUNTS !== '1', 'Requires the account-enabled local API and simulated clients.');
  test.setTimeout(85_000);
  const hasTurn = !!process.env.E2E_TURN_URL;
  test.skip(scenario !== 'default' && !hasTurn, 'Requires a local TURN fixture.');
  const forceRelay = hasTurn && scenario !== 'manual-turn';
  const hideSelectedPair = process.env.E2E_HIDE_PERSONAL_PAIR === '1';
  const desktopController = process.env.E2E_PERSONAL_PC === '1';
  const failFirstPersonalPulse = process.env.E2E_FIRST_PERSONAL_PULSE === '1';
  const desktopContext = await browser.newContext({ baseURL: e2eOrigin });
  const viewerContext = await browser.newContext(desktopController ? { baseURL: e2eOrigin }
    : { baseURL: e2eOrigin, hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  await installWindowsHost(desktopContext, true, failFirstPersonalPulse);
  await recordPersonalIce(desktopContext);
  await recordPersonalIce(viewerContext);
  if (desktopController) await installWindowsHost(viewerContext);
  else await installAndroidViewer(viewerContext, hideSelectedPair);
  const desktop = await desktopContext.newPage();
  const viewer = await viewerContext.newPage();
  let hostSignal: WebSocketRoute | undefined;
  if (scenario === 'host-reconnect') await desktop.routeWebSocket('**/api/v1/personal/signal?**', socket => {
    socket.connectToServer();
    hostSignal = socket;
  });
  const diagnostic: string[] = [];
  for (const [name, client] of [['host', desktop], ['viewer', viewer]] as const) {
    client.on('websocket', socket => {
      if (!socket.url().endsWith('/personal/signal')) return;
      const observe = (direction: string) => ({ payload }: { payload: string | Buffer }) => {
        let signal: { type?: string; candidate?: string; code?: string; iceServers?: { urls: string[] }[] };
        try { signal = JSON.parse(payload.toString()); } catch { return; }
        const detail = signal.type === 'ice' ? signal.candidate?.match(/\btyp (host|srflx|prflx|relay)/)?.[1] ?? 'end'
          : signal.type === 'session' ? signal.iceServers?.flatMap(server => server.urls).join(', ') : signal.code;
        diagnostic.push([name, direction, signal.type, detail].filter(Boolean).join(' '));
      };
      socket.on('framesent', observe('sent'));
      socket.on('framereceived', observe('received'));
    });
  }
  const username = `owner-${Date.now()}`;
  const password = 'local-owner-test-password';
  const origin = new URL(e2eOrigin).origin;
  try {
    await desktop.goto('/create');
    await expect(desktop.getByText('Sign in to create a meeting.')).toBeVisible();
    expect((await page.request.post('/api/v1/account/login', {
      headers: { origin }, data: { username: 'yzt', password: requireE2EConfiguration() }
    })).ok()).toBe(true);
    await page.goto('/account');
    await page.getByRole('button', { name: 'Generate a single-use invite' }).click();
    const invite = await page.getByLabel('Invitation code').innerText();

    await desktop.goto('/account');
    await desktop.getByRole('group', { name: 'Account' }).getByRole('button', { name: 'Register', exact: true }).click();
    await desktop.getByLabel('Username').fill(username);
    await desktop.getByLabel('Password', { exact: true }).fill(password);
    await desktop.getByLabel('Invitation code').fill(invite);
    await desktop.getByRole('form', { name: 'Register with an invite' }).getByRole('button', { name: 'Register with an invite' }).click();
    await expect(desktop.getByRole('heading', { name: username })).toBeVisible();
    await desktop.getByRole('main').getByRole('link', { name: /^Create meeting/ }).click();
    await desktop.getByLabel('Meeting name').fill('Account-hosted meeting');
    await expect(desktop.getByRole('form', { name: 'Create meeting' }).getByLabel('Admin password', { exact: true })).toHaveCount(0);
    await desktop.getByRole('button', { name: 'Create meeting' }).click();
    await expect(desktop.getByRole('link', { name: 'Enter as host' })).toBeVisible();
    await desktop.getByRole('link', { name: 'My devices', exact: true }).click();
    await expect(desktop.getByRole('article', { name: 'Office Windows' }).getByText('Online')).toBeVisible();
    await expect(desktop.getByText('This Windows computer can receive remote control. Elevated control is ready.')).toBeVisible();

    const reused = await page.request.post('/api/v1/account/register', {
      headers: { origin }, data: { username: `${username}-other`, password, inviteCode: invite }
    });
    expect(reused.status()).toBe(400);
    expect((await reused.json()).error.code).toBe('INVALID_INVITE_CODE');

    await viewer.goto('/account');
    await viewer.getByLabel('Username').fill(username);
    await viewer.getByLabel('Password', { exact: true }).fill(password);
    await viewer.getByRole('form', { name: 'Sign in', exact: true }).getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(viewer.getByRole('heading', { name: username })).toBeVisible();
    await viewer.getByRole('banner').getByRole('link', { name: 'My devices' }).click();
    const hostCard = viewer.getByRole('article', { name: 'Office Windows' });
    await expect(viewer.getByRole('article', { name: desktopController ? 'Windows' : 'Android', exact: true }).getByText('Online')).toBeVisible();
    if (forceRelay) await viewer.getByLabel('Use TURN relay').check();
    await hostCard.getByRole('button', { name: 'Connect' }).click();
    const expectedPath = forceRelay ? 'Connected through TURN' : hideSelectedPair ? 'Connected' : 'Connected directly';
    const grantCounts = () => desktop.evaluate(() => {
      const state = (window as unknown as HostPage).remoteControlTest;
      return { captures: state.privateCaptures, grants: state.privateGrants,
        releases: state.privateReleases ?? 0, failedPulses: state.failedPersonalPulses ?? 0 };
    });
    const initialGrants = failFirstPersonalPulse ? 2 : 1;
    const initialReleases = initialGrants - 1;
    await expect.poll(grantCounts, { timeout: 25_000 }).toEqual({
      captures: 1, grants: initialGrants, releases: initialReleases, failedPulses: initialReleases
    });
    await expect(viewer.getByText(expectedPath, { exact: true })).toBeVisible({ timeout: 22_000 });
    expect(await desktop.evaluate(() => (window as unknown as HostPage).remoteControlTest.privateGpuAttempts)).toBe(1);
    expect(await desktop.evaluate(() => (window as unknown as HostPage).remoteControlTest.lastRequestedAt)).toBe(0);
    await test.step('sends the first click to the Windows input bridge', async () => {
      const before = (await readNativeInputs(desktop)).length;
      if (desktopController) await viewer.getByRole('application', { name: /^Remote desktop/ }).click({ timeout: 5_000 });
      else await viewer.getByRole('application', { name: 'Touchpad' }).tap({ timeout: 5_000 });
      await expect.poll(async () => (await readNativeInputs(desktop)).slice(before)).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'button', button: 0, down: true }),
        expect.objectContaining({ kind: 'button', button: 0, down: false })
      ]));
    });
    if (scenario === 'host-reconnect') {
      const previousSocket = hostSignal;
      if (!previousSocket) throw new Error('The host signaling socket is missing');
      const receivedOffers = () => diagnostic.filter(line => line === 'viewer received offer').length;
      const originalOffers = receivedOffers();
      const before = (await readNativeInputs(desktop)).length;
      await previousSocket.close({ code: 1012, reason: 'test signaling interruption' });
      await expect.poll(() => Boolean(hostSignal && hostSignal !== previousSocket)).toBe(true);
      await expect.poll(grantCounts, { timeout: 10_000 }).toEqual({
        captures: 1, grants: initialGrants + 1, releases: initialReleases + 1, failedPulses: initialReleases
      });
      await expect(viewer.getByText(expectedPath, { exact: true })).toBeVisible();
      if (desktopController) await viewer.getByRole('application', { name: /^Remote desktop/ }).click({ timeout: 5_000 });
      else await viewer.getByRole('application', { name: 'Touchpad' }).tap({ timeout: 5_000 });
      await expect.poll(async () => (await readNativeInputs(desktop)).length).toBeGreaterThan(before);
      expect(receivedOffers()).toBe(originalOffers);
      return;
    }
    if (scenario === 'manual-turn') {
      if (!desktopController) await viewer.getByRole('button', { name: 'Remote control tools' }).tap();
      await viewer.getByRole('button', { name: 'Video quality and connection' }).click();
      const panel = viewer.getByRole('dialog', { name: 'Video quality and connection' });
      await panel.getByRole('button', { name: 'Switch to TURN relay' }).click();
      await expect(panel.getByText('Using TURN relay for this session.')).toBeVisible();
      await panel.getByRole('button', { name: 'Close panel' }).click();
      await expect(viewer.getByText('Connected through TURN', { exact: true })).toBeVisible();
      await expect.poll(grantCounts).toEqual({
        captures: 1, grants: initialGrants + 1, releases: initialReleases + 1, failedPulses: initialReleases
      });
      const before = (await readNativeInputs(desktop)).length;
      if (desktopController) await viewer.getByRole('application', { name: /^Remote desktop/ }).click();
      else await viewer.getByRole('application', { name: 'Touchpad' }).tap();
      await expect.poll(async () => (await readNativeInputs(desktop)).length).toBeGreaterThan(before);
      return;
    }
    await test.step('reports the decoder output and the actual fallback encoder', async () => {
      if (!desktopController) {
        await viewer.getByRole('button', { name: 'Remote control tools' }).tap({ timeout: 5_000 });
        await expect(viewer.getByRole('button', { name: 'Touchpad' })).toHaveAttribute('aria-pressed', 'true');
      }
      await viewer.getByRole('button', { name: 'Video quality and connection' }).click({ timeout: 5_000 });
      const settings = viewer.getByRole('dialog', { name: 'Video quality and connection' });
      await expect(settings.getByText('Browser encoding', { exact: true })).toBeVisible();
      await expect(settings.getByText('320×180', { exact: true })).toBeVisible();
      await expect(settings.getByLabel('Remote resolution')).toHaveValue('1080');
      await expect(settings.getByLabel('Remote resolution')).toBeDisabled();
      await settings.getByRole('button', { name: 'Close panel' }).click();
    });
    await test.step('fits the remote screen and exposes its controls across viewports', async () => {
      await expectPersonalScreenLayout(viewer, !desktopController);
      if (desktopController) {
        const desktopStage = viewer.getByRole('region', { name: 'Shared screen stage' });
        const remoteSurface = desktopStage.getByRole('application', { name: /^Remote desktop/ });
        const enter = desktopStage.getByRole('button', { name: 'View shared screen fullscreen' });
        await enter.click();
        await expect(desktopStage).toHaveAttribute('data-fullscreen', 'true');
        await expect(desktopStage.getByRole('button')).toHaveCount(0);
        await expect(remoteSurface).toBeFocused();
        await viewer.keyboard.press('Escape');
        await expect(enter).toBeVisible();
        await expect(desktopStage.getByRole('button', { name: 'Stop remote control' })).toBeVisible();
        return;
      }

      await viewer.setViewportSize({ width: 320, height: 640 });
      await expectPersonalScreenLayout(viewer, true);
      await viewer.setViewportSize({ width: 844, height: 390 });
      await expectPersonalScreenLayout(viewer, true);

      const stage = viewer.getByRole('region', { name: 'Shared screen stage' });
      const fullscreen = stage.getByRole('button', { name: 'View shared screen fullscreen' });
      const exit = stage.getByRole('button', { name: 'Exit full screen' });
      const expectFullscreenVideo = async () => {
        await expect(stage).toHaveAttribute('data-fullscreen', 'true');
        await expect(exit).toBeVisible();
        await expect(stage.getByRole('application', { name: 'Touchpad' })).toHaveCount(0);
        const video = (await stage.locator('video').boundingBox())!;
        const wheel = (await stage.getByRole('button', { name: /Middle mouse scrolling/ }).boundingBox())!;
        const viewport = viewer.viewportSize()!;
        if (viewport.width > viewport.height) {
          expect(video.x + video.width).toBeLessThanOrEqual(wheel.x);
          expect(video.height).toBeGreaterThanOrEqual(viewport.height - 1);
        } else {
          expect(video.y + video.height).toBeLessThanOrEqual(wheel.y);
          expect(video.width).toBeGreaterThanOrEqual(viewport.width - 1);
        }
      };
      await fullscreen.tap();
      await expectFullscreenVideo();
      const session = await viewerContext.newCDPSession(viewer);
      const video = stage.locator('video');
      const before = (await readNativeInputs(desktop)).length;
      const initial = (await video.boundingBox())!;
      const finger = (id: number, x: number) => ({ id, x, y: 160 });
      const gesture = (type: 'touchStart' | 'touchMove' | 'touchEnd', ...touchPoints: ReturnType<typeof finger>[]) =>
        session.send('Input.dispatchTouchEvent', { type, touchPoints });
      await gesture('touchStart', finger(1, 250), finger(2, 390));
      await gesture('touchMove', finger(1, 180), finger(2, 460));
      await gesture('touchEnd');
      const zoomed = (await video.boundingBox())!;
      expect(zoomed.width / initial.width).toBeCloseTo(2, 1);
      await gesture('touchStart', finger(1, 340));
      await gesture('touchMove', finger(1, 280));
      await gesture('touchEnd');
      const panned = (await video.boundingBox())!;
      expect(panned.x - zoomed.x).toBeCloseTo(-60, 0);
      await gesture('touchStart', finger(1, 280), finger(2, 350));
      await gesture('touchEnd');
      await expect.poll(async () => (await readNativeInputs(desktop)).slice(before)).toEqual([
        expect.objectContaining({ kind: 'button', button: 2, down: true }),
        expect.objectContaining({ kind: 'button', button: 2, down: false })
      ]);
      const wheel = stage.getByRole('button', { name: /Middle mouse scrolling/ });
      const beforeScroll = (await readNativeInputs(desktop)).length;
      await wheel.tap();
      await expect(wheel).toHaveAttribute('aria-pressed', 'true');
      await gesture('touchStart', finger(1, 340));
      await gesture('touchMove', { id: 1, x: 340, y: 200 });
      await gesture('touchEnd');
      await expect.poll(async () => (await readNativeInputs(desktop)).slice(beforeScroll)).toEqual([
        expect.objectContaining({ kind: 'wheel', dx: 0, dy: 120 })
      ]);
      expect(await video.boundingBox()).toEqual(panned);
      await wheel.tap();
      await expect(wheel).toHaveAttribute('aria-pressed', 'false');
      await gesture('touchStart', finger(1, 340));
      await gesture('touchMove', finger(1, 380));
      await gesture('touchEnd');
      await session.detach();
      expect((await video.boundingBox())!.x - panned.x).toBeCloseTo(40, 0);
      await (await openRemoteTools(stage)).getByRole('button', { name: 'Fit screen' }).tap();
      await expectFullscreenVideo();
      const panel = await openRemoteTools(stage);
      await expect(panel.getByRole('button', { name: 'Touchpad' })).toHaveAttribute('aria-pressed', 'true');
      await expect(panel.getByRole('button', { name: 'Stop remote control' })).toBeVisible();
      await panel.getByRole('button', { name: 'Video quality and connection' }).tap();
      const settings = stage.getByRole('dialog', { name: 'Video quality and connection' });
      await expect(settings).toBeInViewport();
      await settings.getByRole('button', { name: 'Close panel' }).tap();
      await openRemoteTools(stage);
      await exit.tap();
      await viewer.setViewportSize({ width: 390, height: 844 });
      await stage.evaluate(element => Object.defineProperty(element, 'requestFullscreen', { value: undefined, configurable: true }));
      await fullscreen.tap();
      await expect(stage).toHaveAttribute('data-viewport-fullscreen', 'true');
      await expectFullscreenVideo();
      await openRemoteTools(stage);
      await exit.tap();
      await expect(stage.getByRole('application', { name: 'Touchpad' })).toBeVisible();
    });
    if (desktopController) await viewer.getByRole('application', { name: /Remote desktop/ }).click();
    else await viewer.getByRole('application', { name: 'Touchpad' }).tap();
    await expect.poll(async () => (await readNativeInputs(desktop)).length).toBeGreaterThan(0);

    if (process.env.E2E_RECONNECT_PERSONAL === '1') {
      expect(await viewer.evaluate(() => (window as unknown as { closePersonalTestControl(): boolean }).closePersonalTestControl())).toBe(true);
      await expect.poll(grantCounts, { timeout: 20_000 }).toEqual({
        captures: 1, grants: initialGrants + 1, releases: initialReleases + 1, failedPulses: initialReleases
      });
      await expect(viewer.getByText(expectedPath, { exact: true })).toBeVisible();
      const lastInputCount = (await readNativeInputs(desktop)).length;
      if (desktopController) await viewer.getByRole('application', { name: /Remote desktop/ }).click();
      else await viewer.getByRole('application', { name: 'Touchpad' }).tap();
      await expect.poll(async () => (await readNativeInputs(desktop)).length).toBeGreaterThan(lastInputCount);
    }

    const status = await viewer.evaluate(async () => {
      const response = await fetch('/api/v1/personal/devices');
      if (!response.ok) return response.status;
      const data = await response.json() as { devices: Array<{ id: string; label: string }> };
      const host = data.devices.find(device => device.label === 'Office Windows');
      if (!host) throw new Error('Missing the enrolled device');
      return (await fetch(`/api/v1/personal/devices/${host.id}`, { method: 'DELETE' })).status;
    });
    expect(status).toBe(204);
    await expect(viewer.getByRole('application', { name: /Remote desktop/ })).toHaveCount(0);
    await expect(desktop.getByText('This device was removed from your account.')).toBeVisible();

    let failSignOut = true;
    await viewer.route('**/api/v1/account/logout', route => failSignOut ? route.abort() : route.continue());
    await viewer.getByRole('banner').getByRole('link', { name: 'Account' }).click();
    await viewer.getByRole('button', { name: 'Sign out' }).click();
    await expect(viewer.getByText('Waiting for the server to complete sign-out.')).toBeVisible();
    await viewer.reload();
    await expect(viewer.getByText('Waiting for the server to complete sign-out.')).toBeVisible();
    failSignOut = false;
    await viewer.getByRole('button', { name: 'Sign out' }).click();
    await expect(viewer.getByRole('form', { name: 'Sign in' })).toBeVisible();
  } catch (error) {
    for (const client of [desktop, viewer]) {
      const events = await client.evaluate(() => (window as unknown as { personalIceTest?: string[] }).personalIceTest ?? [])
        .catch(() => []);
      diagnostic.push(...events);
    }
    await test.info().attach('personal signaling summary', { body: diagnostic.join('\n'), contentType: 'text/plain' });
    throw error;
  } finally {
    await Promise.all([desktopContext.close(), viewerContext.close()]);
  }
});

async function emulateLegacyViewer(context: BrowserContext) {
  await context.addInitScript(() => {
    const receivedChannels: string[] = [];
    Object.assign(window, { receivedChannels });
    const NativePeerConnection = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePeerConnection {
      constructor(options?: RTCConfiguration) {
        super(options);
        this.addEventListener('datachannel', event => receivedChannels.push(event.channel.label));
      }
      override createDataChannel(label: string, options?: RTCDataChannelInit): RTCDataChannel {
        if (label === 'babagan-remote-control-v1') throw new Error('Legacy viewer does not negotiate remote input');
        return super.createDataChannel(label, options);
      }
    };
  });
}

test('meeting recovers a closed direct control channel and requests fresh local approval', async ({ browser, page }) => {
  test.skip(!localE2eMode, 'The test substitutes the local native host and its screen capture.');
  await installWindowsHost(page.context());
  const meeting = await createMeeting(page);
  const slug = new URL(meeting).pathname.split('/').pop();
  const context = await browser.newContext({ baseURL: e2eOrigin });
  type ViewerPage = Window & { meetingControlTest: { channels: RTCDataChannel[] } };
  await context.addInitScript(() => {
    const probe = { channels: [] as RTCDataChannel[] };
    (window as ViewerPage).meetingControlTest = probe;
    const create = RTCPeerConnection.prototype.createDataChannel;
    RTCPeerConnection.prototype.createDataChannel = function (label, options) {
      const channel = create.call(this, label, options);
      if (label === 'babagan-remote-control-v1') probe.channels.push(channel);
      return channel;
    };
  });
  const viewer = await context.newPage();
  const request = viewer.getByRole('button', { name: 'Request remote control' });
  const surface = viewer.getByRole('application', { name: /Remote desktop/ });
  const pending = () => page.evaluate(() => (window as HostPage).remoteControlTest.pending?.params?.sessionId ?? null);
  try {
    await join(page, meeting, 'Windows Host');
    await join(viewer, meeting, 'Desk Viewer');
    await sharingAction(page, 'Share screen');
    await expect.poll(() => page.evaluate(() => (window as HostPage).remoteControlTest.pickerPending)).toBe(true);
    await page.evaluate(() => (window as HostPage).remoteControlTest.allowCapture());
    await viewer.bringToFront();
    await request.click();
    await expect.poll(pending).not.toBeNull();
    const oldGrant = await pending();
    await page.evaluate(() => (window as HostPage).remoteControlTest.decide(true));
    await expect(surface).toBeVisible();

    const peers = await viewer.evaluate(() => {
      const { channels } = (window as ViewerPage).meetingControlTest;
      channels.at(-1)!.close();
      return channels.length;
    });
    await expect(surface).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => (window as HostPage).remoteControlTest.stops)).toBe(1);
    await expect.poll(() => viewer.evaluate(() => (window as ViewerPage).meetingControlTest.channels.length)).toBeGreaterThan(peers);
    await expect(request).toBeEnabled();
    await expect.poll(pending).toBeNull();
    await expect(surface).toHaveCount(0);

    await page.waitForFunction(() => Date.now() - (window as HostPage).remoteControlTest.lastRequestedAt >= 5_000);
    await request.click();
    await expect.poll(pending).not.toBeNull();
    expect(await pending()).not.toBe(oldGrant);
    await expect(surface).toHaveCount(0);
    await page.evaluate(() => (window as HostPage).remoteControlTest.decide(true));
    await expect(surface).toBeVisible();
    await surface.click();
    await expect.poll(() => readNativeInputs(page)).toContainEqual(expect.objectContaining({ kind: 'button', button: 0 }));
  } finally {
    await page.request.post(`/api/v1/meetings/${slug}/admin-end`, {
      headers: { origin: e2eOrigin }, data: { adminPassword: requireE2EConfiguration() }
    }).catch(() => undefined);
    await context.close();
  }
});

test('VPN-style signaling reconnect preserves meeting video and revokes the old input grant', async ({ browser, page }) => {
  test.skip(!localE2eMode, 'The test substitutes the local native host and its screen capture.');
  await installWindowsHost(page.context());
  const meeting = await createMeeting(page);
  const slug = new URL(meeting).pathname.split('/').pop();
  const context = await browser.newContext({ baseURL: e2eOrigin });
  type ViewerPage = Window & { interruptedMeeting: { sockets: WebSocket[]; video?: HTMLVideoElement['srcObject'] } };
  await context.addInitScript(() => {
    const probe = { sockets: [] as WebSocket[] };
    (window as ViewerPage).interruptedMeeting = probe;
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (/\/api\/v1\/meetings\/[^/]+\/p2p$/.test(new URL(String(url), location.href).pathname)) {
          probe.sockets.push(this);
        }
      }
    };
  });
  const viewer = await context.newPage();
  const request = viewer.getByRole('button', { name: 'Request remote control' });
  const surface = viewer.getByRole('application', { name: /Remote desktop/ });
  const video = viewer.locator('.screen-stage video');
  const pending = () => page.evaluate(() => (window as HostPage).remoteControlTest.pending?.params?.sessionId ?? null);
  try {
    await join(page, meeting, 'Windows Host');
    await join(viewer, meeting, 'Desk Viewer');
    await sharingAction(page, 'Share screen');
    await expect.poll(() => page.evaluate(() => (window as HostPage).remoteControlTest.pickerPending)).toBe(true);
    await page.evaluate(() => (window as HostPage).remoteControlTest.allowCapture());
    await viewer.bringToFront();
    await request.click();
    await expect.poll(pending).not.toBeNull();
    const oldGrant = await pending();
    await page.evaluate(() => (window as HostPage).remoteControlTest.decide(true));
    await expect(surface).toBeVisible();

    const time = await video.evaluate((element: HTMLVideoElement) => {
      const probe = (window as ViewerPage).interruptedMeeting;
      probe.video = element.srcObject;
      probe.sockets.at(-1)!.close();
      return element.currentTime;
    });
    await expect.poll(() => page.evaluate(() => (window as HostPage).remoteControlTest.stops)).toBe(1);
    await expect(surface).toHaveCount(0);
    await expect.poll(() => viewer.evaluate(() => (window as ViewerPage).interruptedMeeting.sockets.length)).toBe(2);
    await expect(request).toBeEnabled();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement, before: number) => ({
      sameStream: element.srcObject === (window as ViewerPage).interruptedMeeting.video,
      advancing: element.currentTime > before
    }), time)).toEqual({ sameStream: true, advancing: true });
    expect(await pending()).toBeNull();

    await page.waitForFunction(() => Date.now() - (window as HostPage).remoteControlTest.lastRequestedAt >= 5_000);
    await request.click();
    await expect.poll(pending).not.toBeNull();
    expect(await pending()).not.toBe(oldGrant);
    await page.evaluate(() => (window as HostPage).remoteControlTest.decide(true));
    await expect(surface).toBeVisible();
  } finally {
    await page.request.post(`/api/v1/meetings/${slug}/admin-end`, {
      headers: { origin: e2eOrigin }, data: { adminPassword: requireE2EConfiguration() }
    }).catch(() => undefined);
    await context.close();
  }
});

test('Windows approval gates desktop and touch control over the real P2P screen connection', async ({ browser, page }) => {
  test.skip(!localE2eMode, 'The test substitutes the local native host and its screen capture.');
  test.setTimeout(65_000);
  await installWindowsHost(page.context());
  const meeting = await createMeeting(page);
  const slug = new URL(meeting).pathname.split('/').pop();
  const desktopContext = await browser.newContext({ baseURL: e2eOrigin, hasTouch: true });
  const legacyContext = await browser.newContext({ baseURL: e2eOrigin });
  const touchContext = await browser.newContext({ baseURL: e2eOrigin, hasTouch: true, isMobile: true,
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  await emulateLegacyViewer(legacyContext);
  await installAndroidViewer(touchContext);
  const desktop = await desktopContext.newPage();
  const touch = await touchContext.newPage();
  const legacy = await legacyContext.newPage();
  try {
    await join(page, meeting, 'Windows Host');
    await join(desktop, meeting, 'Desk Viewer');
    await join(touch, meeting, 'Touch Viewer');
    await join(legacy, meeting, 'Legacy Viewer');
    await sharingAction(page, 'Share screen');
    await expect.poll(() => page.evaluate(() => (window as unknown as HostPage).remoteControlTest.pickerPending)).toBe(true);
    expect(await page.evaluate(() => (window as unknown as HostPage).remoteControlTest.captureStarts)).toBe(0);
    await page.evaluate(() => (window as unknown as HostPage).remoteControlTest.allowCapture());
    const request = (viewer: Page) => viewer.getByRole('button', { name: 'Request remote control' });
    const surface = (viewer: Page) => viewer.getByRole('application', { name: /Remote desktop/ });
    const pending = () => page.evaluate(() => (window as unknown as HostPage).remoteControlTest.pending?.params?.nickname);
    const waitForRequestCooldown = () => page.waitForFunction(() => Date.now() - (window as unknown as HostPage).remoteControlTest.lastRequestedAt >= 5_000,
      undefined, { polling: 100 });
    await expect(request(desktop)).toBeEnabled();
    await expect(request(touch)).toBeEnabled();
    await expect.poll(() => legacy.locator('.screen-stage video').evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0);
    await expect(request(legacy)).toHaveCount(0);
    expect(await legacy.evaluate(() => (window as unknown as { receivedChannels: string[] }).receivedChannels)).toEqual([]);

    await test.step('requires local consent and handles decline before approval', async () => {
      await desktop.bringToFront();
      await request(desktop).click();
      await expect.poll(pending).toBe('Desk Viewer');
      await expect(surface(desktop)).toHaveCount(0);
      expect(await readNativeInputs(page)).toEqual([]);
      await page.evaluate(() => (window as unknown as HostPage).remoteControlTest.decide(false));
      await expect(desktop.getByText(/declined or expired/)).toBeVisible();
      await expect(surface(desktop)).toHaveCount(0);
      await waitForRequestCooldown();
      await desktop.bringToFront();
      await request(desktop).click();
      await expect.poll(pending).toBe('Desk Viewer');
      await expect.poll(() => desktop.evaluate(() => document.visibilityState)).toBe('visible');
      await page.evaluate(() => (window as unknown as HostPage).remoteControlTest.decide(true));
      await expect(surface(desktop)).toBeVisible();
      await expect(desktop.getByRole('application', { name: 'Touchpad' })).toHaveCount(0);
      await expect(desktop.getByRole('button', { name: 'Right click' })).toHaveCount(0);
      await expect(surface(touch)).toHaveCount(0);
    });

    await test.step('forwards desktop mouse buttons and keys and honors local revocation', async () => {
      const video = desktop.locator('.screen-stage video');
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThan(1);
      await surface(desktop).click();
      await desktop.keyboard.press('A');
      await surface(desktop).click({ button: 'right' });
      await expect.poll(() => readNativeInputs(page)).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'button', button: 0, down: true }),
        expect.objectContaining({ kind: 'button', button: 0, down: false }),
        { kind: 'key', code: 'KeyA', down: true }, { kind: 'key', code: 'KeyA', down: false },
        expect.objectContaining({ kind: 'button', button: 2, down: true })
      ]));
      await page.evaluate(() => (window as unknown as HostPage).remoteControlTest.revoke());
      await expect(desktop.getByText('Remote control ended.')).toBeVisible();
      await expect(surface(desktop)).toHaveCount(0);
      await expect(video).toBeVisible();
    });

    await test.step('keeps fullscreen viewing clear and uses relative touch control', async () => {
      await waitForRequestCooldown();
      await touch.bringToFront();
      const stage = touch.getByRole('region', { name: 'Shared screen stage' });
      const fullscreen = touch.getByRole('button', { name: 'View shared screen fullscreen' });
      const exit = touch.getByRole('button', { name: 'Exit full screen' });
      await touch.setViewportSize({ width: 844, height: 390 });
      await fullscreen.tap();
      await expect(exit).toBeVisible();
      const viewingVideo = await stage.locator('video').boundingBox();
      const viewingStage = await stage.boundingBox();
      expect(viewingVideo!.height).toBeGreaterThan(viewingStage!.height - 4);
      expect((await request(touch).boundingBox())?.width).toBe(44);
      await request(touch).tap();
      await expect.poll(pending).toBe('Touch Viewer');
      await page.evaluate(() => (window as unknown as HostPage).remoteControlTest.decide(true));
      await expect(surface(touch)).toBeVisible();
      const tools = remoteTools(stage);
      await expect(tools).toHaveAttribute('aria-expanded', 'false');
      const stop = stage.getByRole('button', { name: 'Stop remote control' });
      await expect(stop).toHaveCount(0);
      await expect(exit).toBeVisible();
      const toolButton = await tools.boundingBox();
      const stageBox = await stage.boundingBox();
      if (!toolButton || !stageBox) throw new Error('The fullscreen tools trigger is missing');
      expect(toolButton.width).toBe(44);
      expect(stageBox.x + stageBox.width - toolButton.x - toolButton.width).toBeCloseTo(6);
      await openRemoteTools(stage);
      await expect(stop).toBeVisible();
      await expect(exit).toBeVisible();
      await tools.tap();
      await expect(stop).toHaveCount(0);
      await openRemoteTools(stage);
      await exit.tap();
      await touch.setViewportSize({ width: 390, height: 844 });
      const touchpad = touch.getByRole('application', { name: 'Touchpad' });
      await expect(touchpad).toBeVisible();
      const inputCount = (await readNativeInputs(page)).length;
      await touchpad.tap();
      const client = await touchContext.newCDPSession(touch);
      const pad = (await touchpad.boundingBox())!;
      const y = pad.y + pad.height / 2;
      await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
        { id: 1, x: pad.x + 60, y }, { id: 2, x: pad.x + 120, y }
      ] });
      await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await stage.getByRole('button', { name: 'Keyboard' }).tap();
      await stage.getByLabel('Text for the remote computer').fill('你好🙂', { timeout: 5_000 });
      await stage.getByRole('button', { name: 'Close panel', exact: true }).tap();
      await expect.poll(async () => (await readNativeInputs(page)).slice(inputCount)).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'button', button: 0, down: true }),
        expect.objectContaining({ kind: 'button', button: 2, down: true }),
        { kind: 'text', text: '你好🙂' }
      ]));

      await (await openRemoteTools(stage)).getByRole('button', { name: 'Clipboard', exact: true }).tap();
      const clipboard = stage.getByRole('dialog', { name: 'Clipboard' });
      const clipboardField = clipboard.getByLabel('Clipboard text');
      const copyToHost = '会议资料🙂'.repeat(340);
      await clipboardField.fill(copyToHost);
      await clipboard.getByRole('button', { name: 'Send to computer' }).tap();
      await expect(clipboard.getByText('Saved to the computer clipboard.')).toBeVisible();
      expect(await page.evaluate(() => (window as unknown as HostPage).remoteControlTest.clipboard)).toBe(copyToHost);
      await page.evaluate(() => { (window as unknown as HostPage).remoteControlTest.clipboard = '来自 Windows 的内容'; });
      await clipboard.getByRole('button', { name: 'Get from computer' }).tap();
      await expect(clipboardField).toHaveValue('来自 Windows 的内容');
      await clipboard.getByRole('button', { name: 'Close panel' }).tap();

      const bounds = await touchpad.boundingBox();
      if (!bounds) throw new Error('The touchpad is not displayed');
      const point = { x: bounds.x + bounds.width / 3, y: bounds.y + bounds.height / 2 };
      const start = (at = point) => client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
      const move = (dx: number, dy: number, from = point) => client.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ x: from.x + dx, y: from.y + dy }]
      });
      const end = () => client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const eventsAfter = async (count: number) => (await readNativeInputs(page)).slice(count);

      const beforeMove = (await readNativeInputs(page)).length;
      await start(); await move(35, 10);
      await expect.poll(() => eventsAfter(beforeMove)).toContainEqual(expect.objectContaining({ kind: 'move' }));
      expect(await touch.evaluate(() => (window as TouchPage).sentMotion ?? 0)).toBeGreaterThan(0);
      await end();
      const movement = await eventsAfter(beforeMove);
      expect(movement.every(event => event.kind === 'move')).toBe(true);
      const cursor = movement.at(-1)!;
      expect(cursor.x).toBeGreaterThan(32_768);
      const beforeClicks = (await readNativeInputs(page)).length;
      await start(); await end(); await start(); await end();
      const clickAtCursor = (down: boolean) => ({ kind: 'button', button: 0, down, x: cursor.x, y: cursor.y });
      await expect.poll(() => eventsAfter(beforeClicks)).toEqual([
        clickAtCursor(true), clickAtCursor(false), clickAtCursor(true), clickAtCursor(false)
      ]);

      const beforeHold = (await readNativeInputs(page)).length;
      await start();
      await expect.poll(() => eventsAfter(beforeHold)).toEqual([clickAtCursor(true)]);
      await move(22, 0);
      await expect.poll(() => eventsAfter(beforeHold)).toContainEqual(expect.objectContaining({ kind: 'move' }));
      await end();
      await expect.poll(() => eventsAfter(beforeHold)).toContainEqual(expect.objectContaining({ kind: 'button', button: 0, down: false }));

      const wheel = stage.getByRole('button', { name: /Middle mouse scrolling/ });
      const beforeScroll = (await readNativeInputs(page)).length;
      await wheel.tap();
      await expect(wheel).toHaveAttribute('aria-pressed', 'true');
      await start(); await move(0, 40); await end();
      await start(); await move(0, -40); await end();
      await expect.poll(() => eventsAfter(beforeScroll)).toEqual([
        expect.objectContaining({ kind: 'wheel', dx: 0, dy: 120 }),
        expect.objectContaining({ kind: 'wheel', dx: 0, dy: -120 })
      ]);
      await wheel.tap();
      await expect(wheel).toHaveAttribute('aria-pressed', 'false');

      await touch.setViewportSize({ width: 844, height: 390 });
      await fullscreen.click();
      await expect(stage).toHaveAttribute('data-fullscreen', 'true');
      await expect(exit).toBeVisible();
      await expect(touchpad).toHaveCount(0);
      await expect.poll(() => stage.evaluate(element => document.fullscreenElement === element)).toBe(true);

      await expect(tools).toHaveAttribute('aria-expanded', 'false');

      const fullscreenVideo = await stage.locator('video').boundingBox();
      if (!fullscreenVideo) throw new Error('The fullscreen video is not displayed');
      const imageWidth = Math.min(fullscreenVideo.width, fullscreenVideo.height * 16 / 9);
      const fullscreenPoint = { x: fullscreenVideo.x + fullscreenVideo.width / 2 - imageWidth / 4, y: fullscreenVideo.y + fullscreenVideo.height / 2 };
      const beforeDirect = (await readNativeInputs(page)).length;
      await start(fullscreenPoint); await end();
      await expect.poll(() => eventsAfter(beforeDirect)).toContainEqual(expect.objectContaining({ kind: 'button', button: 0, down: false }));
      const previousInputs = await readNativeInputs(page);
      const lastPosition = previousInputs.findLast(input => input.kind === 'button')!;
      expect(Number(lastPosition.x)).toBeCloseTo(65_535 / 4, -2);
      await (await openRemoteTools(stage)).getByRole('button', { name: 'Touchpad' }).tap();
      const beforeFullscreenClicks = previousInputs.length;
      await start(fullscreenPoint); await end();
      await start({ x: fullscreenPoint.x + imageWidth / 3, y: fullscreenPoint.y + 13 }); await end();
      await expect.poll(() => eventsAfter(beforeFullscreenClicks)).toHaveLength(4);
      const fullscreenClicks = await eventsAfter(beforeFullscreenClicks);
      expect(fullscreenClicks.map(event => [event.button, event.down, event.x, event.y])).toEqual(
        [true, false, true, false].map(down => [0, down, lastPosition.x, lastPosition.y]));

      const beforeFullscreenHold = (await readNativeInputs(page)).length;
      await start(fullscreenPoint);
      await expect.poll(() => eventsAfter(beforeFullscreenHold)).toContainEqual(expect.objectContaining({ kind: 'button', button: 0, down: true }));
      await move(26, 0, fullscreenPoint); await end();
      await expect.poll(async () => {
        const released = (await eventsAfter(beforeFullscreenHold)).find(input => input.kind === 'button' && input.down === false);
        return Number(released?.x);
      }).toBeCloseTo(Number(lastPosition.x) + 26 * 65_535 / imageWidth, -1);
      await openRemoteTools(stage);
      await exit.click();
      await expect(touchpad).toBeVisible();

      await touch.setViewportSize({ width: 390, height: 844 });
      await stage.evaluate(element => Object.defineProperty(element, 'requestFullscreen', { value: undefined, configurable: true }));
      await fullscreen.click();
      await expect(stage).toHaveAttribute('data-viewport-fullscreen', 'true');
      await expect(touchpad).toHaveCount(0);
      expect(await stage.evaluate(element => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return element.matches(':popover-open') && x === 0 && y === 0 && width === innerWidth && height === innerHeight;
      })).toBe(true);
      const fallbackVideo = await stage.locator('video').boundingBox();
      if (!fallbackVideo) throw new Error('The viewport fullscreen video is not displayed');
      const beforeFallback = (await readNativeInputs(page)).length;
      await start({ x: fallbackVideo.x + fallbackVideo.width / 2, y: fallbackVideo.y + fallbackVideo.height / 2 }); await end();
      await expect.poll(() => eventsAfter(beforeFallback)).toContainEqual(expect.objectContaining({ kind: 'button', button: 0, down: true }));
      await openRemoteTools(stage);
      await exit.click();
      await expect(touchpad).toBeVisible();
      await client.detach();

      await touch.evaluate(() => { (window as TouchPage).impairedQualitySince = performance.now(); });
      await expect.poll(() => touch.evaluate(() => performance.now() - ((window as TouchPage).impairedQualitySince ?? 0)),
        { timeout: 13_000, intervals: [1_000] }).toBeGreaterThan(9_000);
      await expect(surface(touch)).toBeVisible();
      const beforeQualityCheck = (await readNativeInputs(page)).length;
      await touchpad.tap();
      await expect.poll(() => eventsAfter(beforeQualityCheck)).toContainEqual(expect.objectContaining({ kind: 'button', down: true }));

      await page.evaluate(() => (window as unknown as HostPage).remoteControlTest.stopCapture());
      await expect(surface(touch)).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => (window as unknown as HostPage).remoteControlTest.stops)).toBe(1);
    });
  } finally {
    await page.request.post(`/api/v1/meetings/${slug}/admin-end`, {
      headers: { origin: e2eOrigin }, data: { adminPassword: requireE2EConfiguration() }
    }).catch(() => undefined);
    await Promise.all([desktopContext.close(), touchContext.close(), legacyContext.close()]);
  }
});
