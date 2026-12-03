import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { runDesktopHost } from './desktop-host.js';
import { createNativeCaptureServer } from './server.js';

it('grants and revokes desktop capture over the parent pipe and reports its session until EOF', async () => {
  const input = new PassThrough(), output = new PassThrough();
  let text = '';
  const messages = () => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const activity = () => messages().filter(message => message.type === 'activity');
  const sessionId = 'dd23d8fc-5a41-43b3-8fc9-c45bb4a2e22a';
  const otherSessionId = '39609ffd-3810-4480-874e-f92a2d03a409';
  const origin = 'https://meet.babagan.cloud';
  function send(type: 'capture-grant' | 'capture-revoke', id: string) {
    input.write(JSON.stringify({ v: 1, type, sessionId: id }) + '\n');
  }
  output.on('data', chunk => { text += chunk; });
  const run = runDesktopHost([], { input, output, verify: async () => {}, createServer: options => createNativeCaptureServer({
    ...options, preferredPort: 0, probeNvenc: async () => false, getActiveDisplayCount: () => new Promise<number>(() => {}),
    spawnProcess: () => { throw new Error('The test stops capture while display inventory is pending.'); }
  }) });
  try {
    await vi.waitFor(() => {
      const { launchUrl, ...ready } = messages()[0] ?? {};
      expect(ready).toEqual({ v: 1, type: 'ready', port: expect.any(Number) });
      expect(launchUrl === `${origin}/`).toBe(true);
    });
    send('capture-grant', sessionId.toUpperCase());
    send('capture-grant', sessionId);
    const grant = await vi.waitFor(() => {
      const { token, ...grant } = messages()[1] ?? {};
      expect(grant).toEqual({ v: 1, type: 'capture-grant', sessionId, port: messages()[0].port });
      expect(/^[A-Za-z0-9_-]{43}$/.test(token ?? '')).toBe(true);
      return { ...grant, token };
    });
    const capture = fetch(`http://127.0.0.1:${grant.port}/frames-http`, { method: 'POST',
      headers: { Origin: origin, Authorization: `Bearer ${grant.token}`, 'Content-Type': 'application/json' },
      body: '{"frameRate":60,"sourcePolicy":"single-active-monitor"}' }).catch(() => undefined);
    await vi.waitFor(() => expect(activity()).toContainEqual({ v: 1, type: 'activity', captureActive: true, sessionId }));
    send('capture-grant', otherSessionId);
    await vi.waitFor(() => {
      const refusal = messages().find(message => message.sessionId === otherSessionId);
      expect(refusal?.type).toBe('capture-grant');
      expect(Object.keys(refusal).sort()).toEqual(['sessionId', 'type', 'v']);
    });
    send('capture-revoke', sessionId);
    await vi.waitFor(() => expect(activity()).toContainEqual({ v: 1, type: 'activity', captureActive: false, sessionId }));
    expect(await capture).toBeUndefined();
    expect(text.split(grant.token)).toHaveLength(2);
  } finally {
    input.end(); await run;
  }
  expect(messages().at(-1)).toEqual({ v: 1, type: 'stopped' });
});
it('passes a relay-control grant only when the parent explicitly opts in', async () => {
  const input = new PassThrough(), output = new PassThrough();
  let text = '';
  output.on('data', chunk => { text += chunk; });
  const sessionId = 'dd23d8fc-5a41-43b3-8fc9-c45bb4a2e22a';
  const grantCapture = vi.fn(() => 'A'.repeat(43));
  const { promise: closed, resolve } = Promise.withResolvers<void>();
  const run = runDesktopHost([], { input, output, verify: async () => {},
    createServer: async () => ({ port: 6851, origin: 'https://meet.babagan.cloud', launchUrl: 'https://meet.babagan.cloud/',
      closed, close: async () => resolve(), grantCapture, revokeCapture: vi.fn(), setSecureCaptureConfig: vi.fn() })
  });
  try {
    await vi.waitFor(() => expect(text).toContain('"type":"ready"'));
    const message = { v: 1, type: 'capture-grant', sessionId };
    for (const value of [
      { ...message, allowRelayControl: 'true' }, { ...message, allowRelayControl: true, unknown: true },
      { ...message, allowRelayControl: true }, message
    ]) input.write(JSON.stringify(value) + '\n');
    await vi.waitFor(() => {
      expect(grantCapture.mock.calls).toEqual([[sessionId, true], [sessionId, false]]);
    });
  } finally {
    input.end(); await run;
  }
});

it('does not create a helper if the parent closes during executable validation', async () => {
  const input = new PassThrough(), output = new PassThrough(); let verified!: () => void;
  const gate = new Promise<void>(resolve => { verified = resolve; }), createServer = vi.fn();
  const run = runDesktopHost([], { input, output, verify: () => gate, createServer });
  input.end(); await new Promise(resolve => setImmediate(resolve)); verified(); await run;
  expect(createServer).not.toHaveBeenCalled();
});
it('applies and clears validated secure-capture-config messages over the parent pipe', async () => {
  const input = new PassThrough(), output = new PassThrough();
  const configs: Array<unknown> = [];
  let text = '';
  output.on('data', chunk => { text += chunk; });
  let resolveClosed!: () => void;
  const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
  const run = runDesktopHost([], {
    input, output, verify: async () => {},
    createServer: async () => ({
      port: 6851, origin: 'https://meet.babagan.cloud', launchUrl: 'https://meet.babagan.cloud/',
      closed, close: async () => resolveClosed(),
      grantCapture: () => undefined, revokeCapture: () => {},
      setSecureCaptureConfig: cfg => { configs.push(cfg); }
    })
  });
  await vi.waitFor(() => expect(text).toContain('"type":"ready"'));
  const validPipe = 'BabaganCapture.' + 'a'.repeat(32);
  const validToken = 'b'.repeat(64);
  input.write(JSON.stringify({ v: 1, type: 'secure-capture-config', pipe: validPipe, token: validToken }) + '\n');
  input.write(JSON.stringify({ v: 1, type: 'secure-capture-config', pipe: '../bad', token: validToken }) + '\n');
  input.write(JSON.stringify({ v: 1, type: 'secure-capture-config', pipe: null, token: null }) + '\n');
  await vi.waitFor(() => expect(configs.length).toBeGreaterThanOrEqual(3));
  expect(configs[0]).toEqual({ pipe: validPipe, token: validToken });
  expect(configs[1]).toBeUndefined();
  expect(configs[2]).toBeUndefined();
  input.end();
  await run;
});
