import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { request, type IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { NATIVE_RTP_PROTOCOL, type NativeCaptureGpuFormat, type NativeVideoCodec } from '@meeting/contracts';
import { createNativeCaptureServer, type NativeCaptureServer, type NativeCaptureServerOptions } from './server.js';
import type { createNvencEncoder } from './nvenc.js';
import type { NativeRtpRuntime } from './gstreamer-rtp.js';

const servers: NativeCaptureServer[] = [];
const clients: WebSocket[] = [];
const validStream = "process.stderr.write('[Parsed_showinfo_1 @ 1] n:0 pts:0 pts_time:0 pos:-1\\n');process.stdout.write('YUV4MPEG2 W4 H2 F60:1 Ip C420mpeg2\\nFRAME\\nabcdefghijkl');";
afterEach(async () => { clients.splice(0).forEach((client) => client.terminate()); await Promise.all(servers.splice(0).map((server) => server.close())); });
async function helper(options: NativeCaptureServerOptions = {}) {
  const server = await createNativeCaptureServer({ getActiveDisplayCount: async () => 1, probeNvenc: async () => false, ...options });
  servers.push(server); return server;
}
function headers(server: NativeCaptureServer, token = server.token) { return { Origin: server.origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }; }
async function call(server: NativeCaptureServer, options: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number | undefined; headers: IncomingMessage['headers']; body: Buffer }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: server.port, path: options.path ?? '/frames-http', method: options.method ?? 'POST', headers: options.headers ?? headers(server) }, (response) => {
      const chunks: Buffer[] = []; response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on('error', reject);
    });
    req.on('error', reject); req.end(options.body ?? '{"frameRate":60}');
  });
}
async function startStreaming(server: NativeCaptureServer, token = server.token,
  body = '{"frameRate":60}', path = '/frames-http'): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: server.port, path, method: 'POST', headers: headers(server, token) }, resolve);
    req.on('error', reject); req.end(body);
  });
}

async function readGpuLease(response: IncomingMessage): Promise<NativeCaptureGpuFormat> {
  expect(response.statusCode).toBe(200);
  const parts: Buffer[] = [];
  response.on('error', () => {});
  response.on('data', chunk => parts.push(chunk));
  return vi.waitFor(() => {
    const data = Buffer.concat(parts);
    expect(data.length).toBeGreaterThan(4);
    expect(data.length).toBe(4 + data.readUInt32BE());
    return JSON.parse(data.subarray(4).toString());
  });
}

function rawFrame(width: number, height: number): string {
  const header = `YUV4MPEG2 W${width} H${height} F60:1 Ip C420mpeg2\nFRAME\n`;
  const timestamp = '[Parsed_showinfo_1 @ 1] n:0 pts:0 pts_time:0 pos:-1\n';
  return `process.stderr.write(${JSON.stringify(timestamp)}); process.stdout.write(${JSON.stringify(header)});
    process.stdout.write(Buffer.alloc(${width * height * 3 / 2}, 73));`;
}

describe('desktop capture authorization', () => {
  const sessionId = '210b2be3-8836-4e1a-bdac-3cfc19937220';
  const otherSessionId = '39609ffd-3810-4480-874e-f92a2d03a409';
  const sourceStart = { frameRate: 60, sourcePolicy: 'single-active-monitor' } as const;
  const source = JSON.stringify(sourceStart);

  it.each([false, true])('keeps the D3D11 TURN control decision in the parent grant (personal: %s)', async allowRelayControl => {
    const spawnProcess = vi.fn(), probeNvenc = vi.fn(), video = vi.fn(), control = vi.fn();
    const stop = vi.fn();
    const runtime: NativeRtpRuntime = {
      probe: async () => ({ codecs: ['av1', 'h264'], gpuCodecs: ['av1'] }),
      start: vi.fn((_format, _options, onEvent) => {
        const { promise: done, resolve } = Promise.withResolvers<void>();
        queueMicrotask(() => onEvent({ type: 'offer', sdp: 'v=0\r\n' }));
        return { done, stop: () => { stop(); resolve(); }, video, audio: vi.fn(), control };
      })
    };
    const server = await helper({ requireDesktopGrant: true, gstreamerRtp: runtime, spawnProcess, probeNvenc,
      getGpuMonitor: async () => ({ handle: '65537', width: 2560, height: 1440 }) });
    const body = '{"frameRate":60,"sourcePolicy":"single-active-monitor","gpuRtp":true}';
    expect((await call(server, { body })).status).toBe(403);
    const token = server.grantCapture(sessionId, allowRelayControl)!;
    const lease = await startStreaming(server, token, body);
    const format = await readGpuLease(lease);
    expect(format).toMatchObject({ format: 'D3D11', width: 1920, height: 1080, frameRate: 60, nativeRtpCodecs: ['av1'] });
    expect(format).not.toHaveProperty('rawFrameRateControl');
    expect(format).not.toHaveProperty('maxVideoHeight');
    if (!allowRelayControl) {
      expect((await call(server, { path: `/capture-preview/${format.statsId}`, body: source,
        headers: headers(server, token) })).status).toBe(403);
    }
    const openRtp = () => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/rtp/${format.statsId}`,
        [NATIVE_RTP_PROTOCOL, `auth.${token}`], { origin: server.origin });
      clients.push(socket);
      return socket;
    };
    const start = { type: 'start', codec: 'av1', maxBitrate: 10_000_000, audio: false,
      remoteControl: true, iceServers: [], iceTransportPolicy: 'relay' };
    for (const fields of [{ allowRelayControl: true }, { maxVideoHeight: 2160 }]) {
      const forged = openRtp();
      await once(forged, 'open');
      const refusal = once(forged, 'message');
      forged.send(JSON.stringify({ ...start, ...fields }));
      expect(JSON.parse((await refusal)[0].toString()).type).toBe('error');
    }
    expect(runtime.start).not.toHaveBeenCalled();
    const socket = openRtp();
    await once(socket, 'open');
    const offer = once(socket, 'message');
    socket.send(JSON.stringify(start));
    expect(JSON.parse((await offer)[0].toString()).type).toBe('offer');
    expect(runtime.start).toHaveBeenCalledOnce();
    expect(runtime.start).toHaveBeenLastCalledWith(format, allowRelayControl ? { ...start, allowRelayControl: true } : start,
      expect.any(Function), { monitorHandle: '65537' });
    socket.send(JSON.stringify({ type: 'bitrate', maxBitrate: 4_000_000 }));
    await vi.waitFor(() => expect(control).toHaveBeenCalledWith({ type: 'bitrate', maxBitrate: 4_000_000 }));
    expect(runtime.start).toHaveBeenCalledOnce();
    expect(video).not.toHaveBeenCalled();
    expect(probeNvenc).not.toHaveBeenCalled();
    expect(spawnProcess).not.toHaveBeenCalled();
    const closed = once(socket, 'close');
    server.revokeCapture(sessionId);
    await closed;
    expect(stop).toHaveBeenCalledOnce();
  });

  it.each([
    { width: 3840, height: 2160, captureHeight: 2160, captureSize: [3840, 2160], previewSize: [1920, 1080] },
    { width: 3840, height: 2160, captureHeight: 1080, captureSize: [1920, 1080], previewSize: [1920, 1080] },
    { width: 1441, height: 2561, captureHeight: 2160, captureSize: [1440, 2560], previewSize: [1080, 1920] },
    { width: 5120, height: 1440, captureHeight: 2160, captureSize: [4096, 1152], previewSize: [3840, 1080] },
    { width: 4096, height: 2160, captureHeight: 2160, captureSize: [3964, 2090], previewSize: [2048, 1080] },
    { width: 1601, height: 901, captureHeight: 2160, captureSize: [1600, 900], previewSize: [1600, 900] }
  ])('bounds the personal D3D11 lease and each peer to its source ($width x $height, cap $captureHeight)', async fixture => {
    const runtime: NativeRtpRuntime = {
      probe: async () => ({ codecs: [], gpuCodecs: ['av1'] }),
      start: vi.fn((_format, _options, onEvent) => {
        const { promise: done, resolve } = Promise.withResolvers<void>();
        queueMicrotask(() => onEvent({ type: 'offer', sdp: 'v=0\r\n' }));
        return { done, stop: resolve, video() {}, audio() {}, control() {} };
      })
    };
    const server = await helper({ requireDesktopGrant: true, gstreamerRtp: runtime,
      getGpuMonitor: async () => ({ handle: '65537', width: fixture.width, height: fixture.height }) });
    const token = server.grantCapture(sessionId, true)!;
    const body = JSON.stringify({ ...sourceStart, gpuRtp: true, captureHeight: fixture.captureHeight });
    const lease = await startStreaming(server, token, body);
    const format = await readGpuLease(lease);
    expect(format).toMatchObject({ format: 'D3D11', width: fixture.captureSize[0], height: fixture.captureSize[1],
      maxVideoHeight: fixture.captureHeight });

    const start = { type: 'start', codec: 'av1', maxBitrate: 10_000_000, audio: false, remoteControl: true,
      iceServers: [], iceTransportPolicy: 'relay' };
    const sendStart = async (fields: Record<string, unknown>) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/rtp/${format.statsId}`,
        [NATIVE_RTP_PROTOCOL, `auth.${token}`], { origin: server.origin });
      clients.push(socket);
      await once(socket, 'open');
      const reply = once(socket, 'message');
      socket.send(JSON.stringify({ ...start, ...fields }));
      return JSON.parse((await reply)[0].toString());
    };
    expect(await sendStart({ maxVideoHeight: '2160' })).toMatchObject({ type: 'error' });
    expect(runtime.start).not.toHaveBeenCalled();
    expect(await sendStart({ maxVideoHeight: 1080 })).toMatchObject({ type: 'offer' });
    expect(runtime.start).toHaveBeenLastCalledWith({ ...format, width: fixture.previewSize[0], height: fixture.previewSize[1] },
      { ...start, allowRelayControl: true }, expect.any(Function), { monitorHandle: '65537' });
    expect(await sendStart({ maxVideoHeight: 2160 })).toMatchObject({ type: 'offer' });
    expect(await sendStart({})).toMatchObject({ type: 'offer' });
    for (const callIndex of [2, 3]) {
      expect(runtime.start).toHaveBeenNthCalledWith(callIndex, format, { ...start, allowRelayControl: true },
        expect.any(Function), { monitorHandle: '65537' });
    }
  });

  it.each([false, true])('rejects a resolution opt-in without a personal grant (GPU: %s)', async gpuRtp => {
    const getGpuMonitor = vi.fn();
    const server = await helper({ requireDesktopGrant: true, getGpuMonitor });
    const body = JSON.stringify({ ...sourceStart, ...(gpuRtp ? { gpuRtp: true } : {}), captureHeight: 2160 });
    expect((await call(server, { body })).status).toBe(403);
    const token = server.grantCapture(sessionId)!;
    expect((await call(server, { body, headers: headers(server, token) })).status).toBe(403);
    expect(getGpuMonitor).not.toHaveBeenCalled();
    const standalone = await helper({ getGpuMonitor });
    expect((await call(standalone, { body })).status).toBe(403);
  });

  it.each([1440, '2160', null])('rejects an invalid resolution tier %j without spending the grant', async captureHeight => {
    const runtime: NativeRtpRuntime = { probe: async () => ({ codecs: [], gpuCodecs: ['av1'] }), start: vi.fn() };
    const server = await helper({ requireDesktopGrant: true, gstreamerRtp: runtime,
      getGpuMonitor: async () => ({ handle: '65537', width: 3840, height: 2160 }) });
    const token = server.grantCapture(sessionId, true)!;
    const start = { ...sourceStart, gpuRtp: true };
    expect((await call(server, { headers: headers(server, token), body: JSON.stringify({ ...start, captureHeight }) })).status).toBe(400);
    const format = await readGpuLease(await startStreaming(server, token, JSON.stringify(start)));
    expect(format).toMatchObject({ width: 1920, height: 1080 });
    expect(format).not.toHaveProperty('maxVideoHeight');
    const path = `/capture-preview/${format.statsId}`;
    expect((await call(server, { path, headers: headers(server, token),
      body: JSON.stringify({ ...sourceStart, captureHeight: 2160 }) })).status).toBe(400);
  });

  it.each([
    { usePreview: false, captureHeight: 2160, width: 3840, height: 2160, bytes: 12_441_600 },
    { usePreview: true, captureHeight: 2160, width: 3840, height: 2160, bytes: 12_441_600 },
    { usePreview: true, captureHeight: 1080, width: 1920, height: 1080, bytes: 3_110_400 }
  ])('streams bounded I420 for a personal capture (cap $captureHeight, lazy preview: $usePreview)', async fixture => {
    const runtime: NativeRtpRuntime = { probe: async () => ({ codecs: [], gpuCodecs: ['av1'] }), start: vi.fn() };
    const capture = vi.fn((_executable: string, args: string[]) => {
      const scale = args[args.indexOf('-vf') + 1]!;
      const size = /pad=(\d+):(\d+):/.exec(scale);
      const output = size ? rawFrame(Number(size[1]), Number(size[2])) : validStream;
      return spawn(process.execPath, ['-e', output], { windowsHide: true });
    });
    const server = await helper({ requireDesktopGrant: true, gstreamerRtp: runtime, spawnProcess: capture,
      getGpuMonitor: async () => ({ handle: '65537', width: 3840, height: 2160 }) });
    const token = server.grantCapture(sessionId, true)!;
    const start = { ...sourceStart, captureHeight: fixture.captureHeight };
    let path = '/frames-http';
    if (fixture.usePreview) {
      const lease = await startStreaming(server, token, JSON.stringify({ ...sourceStart, captureHeight: 2160, gpuRtp: true }));
      const format = await readGpuLease(lease);
      path = `/capture-preview/${format.statsId}`;
      expect((await call(server, { path, headers: headers(server, 'invalid'), body: JSON.stringify(start) })).status).toBe(403);
      expect(capture).not.toHaveBeenCalled();
    }
    const raw = await call(server, { path, headers: headers(server, token), body: JSON.stringify(start) });
    expect(raw.status).toBe(200);
    const end = 4 + raw.body.readUInt32BE();
    expect(JSON.parse(raw.body.subarray(4, end).toString())).toMatchObject({ format: 'I420', width: fixture.width, height: fixture.height,
      source: { outputIndex: 0 }, maxVideoHeight: fixture.captureHeight });
    expect(raw.body.subarray(end + 16).length).toBe(fixture.bytes);
    expect(raw.body.at(-1)).toBe(73);
  });

  it('rejects I420 from an explicit personal capture if the producer changes the authorized dimensions', async () => {
    const server = await helper({ requireDesktopGrant: true,
      getGpuMonitor: async () => ({ handle: '65537', width: 3840, height: 2160 }),
      spawnProcess: () => spawn(process.execPath, ['-e', validStream], { windowsHide: true }) });
    const token = server.grantCapture(sessionId, true)!;
    const result = await call(server, { headers: headers(server, token),
      body: JSON.stringify({ ...sourceStart, captureHeight: 2160 }) });
    expect(result.status).toBe(502);
    expect(JSON.parse(result.body.toString())).toMatchObject({ type: 'error', code: 'capture_stream' });
  });

  it.each([false, true])('checks D3D11 NVENC again after an unsuccessful startup probe (personal: %s)', async personal => {
    const probe = vi.fn<NativeRtpRuntime['probe']>().mockResolvedValue({ codecs: ['h264'], gpuCodecs: ['h264'] });
    if (personal) probe.mockRejectedValueOnce(new Error('Could not enumerate the GPU'));
    else probe.mockResolvedValueOnce({ codecs: ['h264'], gpuCodecs: [] });
    const server = await helper({
      requireDesktopGrant: true,
      gstreamerRtp: { probe, start: vi.fn() },
      getGpuMonitor: async () => ({ handle: '65537', width: 1920, height: 1080 })
    });
    const body = JSON.stringify({ ...sourceStart, gpuRtp: true });
    expect((await call(server, { body })).status).toBe(403);
    expect(probe).toHaveBeenCalledTimes(1);

    const token = server.grantCapture(sessionId, personal)!;
    const format = await readGpuLease(await startStreaming(server, token, body));
    expect(format).toMatchObject({ format: 'D3D11', nativeRtpCodecs: ['h264'] });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('bounds failed D3D11 probes and retains the one-use grant for fallback', async () => {
    const probe = vi.fn<NativeRtpRuntime['probe']>().mockResolvedValue({ codecs: [], gpuCodecs: [] });
    const runtime: NativeRtpRuntime = { probe, start: vi.fn() };
    const server = await helper({ requireDesktopGrant: true, gstreamerRtp: runtime, getGpuMonitor: async () => undefined,
      spawnProcess: () => spawn(process.execPath, ['-e', validStream], { windowsHide: true }) });
    const token = server.grantCapture(sessionId)!;
    const gpu = { headers: headers(server, token), body: JSON.stringify({ ...sourceStart, gpuRtp: true }) };
    const [first, concurrent] = await Promise.all([call(server, gpu), call(server, gpu)]);
    expect([first.status, concurrent.status]).toEqual([503, 503]);
    expect((await call(server, gpu)).status).toBe(503);
    expect(probe).toHaveBeenCalledTimes(2);
    const raw = await startStreaming(server, token, source);
    expect(raw.statusCode).toBe(200);
    raw.resume();
    await once(raw, 'end');
    expect(runtime.start).not.toHaveBeenCalled();
  });

  it('starts a real I420 fallback only on demand and only for the current personal D3D11 capture', async () => {
    const runtime: NativeRtpRuntime = { probe: async () => ({ codecs: [], gpuCodecs: ['av1'] }), start: vi.fn() };
    const capture = vi.fn(() => spawn(process.execPath, ['-e', validStream + 'setInterval(()=>{},1000);'], { windowsHide: true }));
    const activity = vi.fn();
    const server = await helper({ requireDesktopGrant: true, gstreamerRtp: runtime, spawnProcess: capture,
      onActivity: activity, getGpuMonitor: async () => ({ handle: '65537', width: 1920, height: 1080 }) });
    const token = server.grantCapture(sessionId, true)!;
    const lease = await startStreaming(server, token, '{"frameRate":60,"sourcePolicy":"single-active-monitor","gpuRtp":true}');
    lease.on('error', () => {});
    const chunks: Buffer[] = [];
    lease.on('data', chunk => chunks.push(chunk));
    const id = await vi.waitFor(() => {
      const data = Buffer.concat(chunks);
      expect(data.length).toBeGreaterThan(4);
      expect(data.length).toBe(4 + data.readUInt32BE());
      return JSON.parse(data.subarray(4).toString()).statsId;
    });
    const path = `/capture-preview/${id}`;
    expect((await call(server, { path, body: source, headers: headers(server, 'invalid') })).status).toBe(403);
    expect(capture).not.toHaveBeenCalled();

    const preview = await startStreaming(server, token, source, path);
    expect(preview.statusCode).toBe(200);
    const previewChunks: Buffer[] = [];
    preview.on('error', () => {});
    preview.on('data', chunk => previewChunks.push(chunk));
    await vi.waitFor(() => {
      const data = Buffer.concat(previewChunks);
      expect(data.length).toBeGreaterThan(4);
      const end = 4 + data.readUInt32BE();
      expect(JSON.parse(data.subarray(4, end).toString())).toMatchObject({ format: 'I420', source: { outputIndex: 0 } });
      expect(data.subarray(end + 16).toString()).toBe('abcdefghijkl');
    });
    expect((await call(server, { path, body: source, headers: headers(server, token) })).status).toBe(409);
    expect(activity.mock.calls).toEqual([[true, sessionId]]);
    expect(runtime.start).not.toHaveBeenCalled();

    const exited = once(capture.mock.results[0].value, 'exit');
    server.revokeCapture(sessionId);
    await exited;
    expect((await call(server, { path, body: source, headers: headers(server, token) })).status).toBe(403);
    await vi.waitFor(() => expect(activity).toHaveBeenLastCalledWith(false, sessionId));
  });

  it.each([true, false])('keeps the authorized D3D11 lease independent of preview NVENC (available: %s)', async available => {
    const runtime: NativeRtpRuntime = { probe: async () => ({ codecs: [], gpuCodecs: ['h265', 'h264'] }), start: vi.fn() };
    const spawnProcess = vi.fn(() => spawn(process.execPath,
      ['-e', rawFrame(320, 180) + 'setInterval(()=>{},1000);'], { windowsHide: true }));
    const activity = vi.fn();
    const createEncoder: typeof createNvencEncoder = opts => {
      let stop!: () => void;
      const done = new Promise<void>(resolve => { stop = resolve; });
      return { done, stop, clearWaitingFrame() {}, push(frame) {
        expect(opts.codec).toBe('h265');
        opts.onFrame({ captureUs: frame.captureUs, index: frame.index, keyframe: true, data: Buffer.from([0, 0, 1, 0x26]),
          codecString: 'hev1.1.6.L120.B0' });
        return true;
      } };
    };
    const server = await helper({ requireDesktopGrant: true, gstreamerRtp: runtime, spawnProcess, createEncoder,
      probeNvenc: async (_path, _signal, codec) => available && codec === 'h265', onActivity: activity,
      getGpuMonitor: async () => ({ handle: '65537', width: 320, height: 180 }) });
    const token = server.grantCapture(sessionId, true)!;
    const start = JSON.stringify({ ...sourceStart, nvencPreview: true });
    expect((await call(server, { headers: headers(server, token), body: start })).status).toBe(400);
    const lease = await startStreaming(server, token, JSON.stringify({ ...sourceStart, gpuRtp: true }));
    const format = await readGpuLease(lease);
    expect(format).toMatchObject({ nvencPreview: true, nativeRtpCodecs: ['h265', 'h264'] });
    const path = `/capture-preview/${format.statsId}`;
    if (available) {
      const preview = await startStreaming(server, token, start, path);
      expect(await readGpuLease(preview)).toMatchObject({ format: 'I420', nativeCodecs: ['h265'], statsId: format.statsId });
      const encoded = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request({ hostname: '127.0.0.1', port: server.port, method: 'GET', headers: headers(server, token),
          path: `/nvenc/${format.statsId}?bitrate=5000000&codec=h265` }, resolve);
        req.on('error', reject); req.end();
      });
      expect(encoded.statusCode).toBe(200);
      expect(encoded.headers['x-native-video-codec']).toBe('hev1.1.6.L120.B0');
      encoded.on('error', () => {}); encoded.resume();
      preview.destroy();
    } else {
      expect((await call(server, { path, headers: headers(server, token), body: start })).status).toBe(503);
      expect(spawnProcess).not.toHaveBeenCalled();
    }
    expect(lease.destroyed).toBe(false);
    expect(activity.mock.calls).toEqual([[true, sessionId]]);
    server.revokeCapture(sessionId);
    await vi.waitFor(() => expect(activity).toHaveBeenLastCalledWith(false, sessionId));
  });

  it('does not open raw fallback on another sole monitor after D3D11 selection', async () => {
    let handle = '65537';
    const spawnProcess = vi.fn();
    const runtime: NativeRtpRuntime = { probe: async () => ({ codecs: [], gpuCodecs: ['av1'] }), start: vi.fn() };
    const server = await helper({ requireDesktopGrant: true, gstreamerRtp: runtime, spawnProcess,
      getGpuMonitor: async () => ({ handle, width: 1920, height: 1080 }) });
    const token = server.grantCapture(sessionId, true)!;
    const gpu = await startStreaming(server, token, '{"frameRate":60,"sourcePolicy":"single-active-monitor","gpuRtp":true}');
    gpu.on('error', () => {});
    const chunks: Buffer[] = [];
    gpu.on('data', chunk => chunks.push(chunk));
    const id = await vi.waitFor(() => {
      const bytes = Buffer.concat(chunks);
      expect(bytes.length).toBeGreaterThan(4);
      expect(bytes.length).toBe(4 + bytes.readUInt32BE());
      return JSON.parse(bytes.subarray(4).toString()).statsId;
    });
    handle = '65538';
    const preview = await call(server, { path: `/capture-preview/${id}`, body: source, headers: headers(server, token) });
    expect(preview.status).toBe(422);
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it.each([
    { sharingAudio: false, allowRelayControl: false },
    { sharingAudio: true, allowRelayControl: true }
  ])('gates legacy GStreamer RTP and preserves its wire budget (%o)', async ({ sharingAudio, allowRelayControl }) => {
    const video = vi.fn(), audio = vi.fn(), control = vi.fn(), stop = vi.fn();
    const initialVideoBps = sharingAudio ? 4_336_285 : 4_464_285;
    const congestedVideoBps = sharingAudio ? 2_996_999 : 3_124_999;
    const reducedCapVideoBps = sharingAudio ? 2_907_714 : 3_035_714;
    let sidecarEvent!: Parameters<NativeRtpRuntime['start']>[2];
    const runtime: NativeRtpRuntime = {
      probe: async () => ({ codecs: ['av1', 'h264'], gpuCodecs: [] }),
      start: vi.fn((format, options, onEvent) => {
        expect(format).toMatchObject({ width: 4, height: 2, frameRate: 60 });
        expect(options).toMatchObject({ codec: 'h264', maxBitrate: 5_000_000, audio: sharingAudio, remoteControl: true });
        expect(options.allowRelayControl).toBe(allowRelayControl ? true : undefined);
        const { promise: done, resolve } = Promise.withResolvers<void>();
        sidecarEvent = onEvent;
        queueMicrotask(() => onEvent({ type: 'offer', sdp: 'v=0\r\n' }));
        return { done, stop: () => { stop(); resolve(); }, video, audio, control };
      })
    };
    const data = Buffer.from([0, 0, 0, 1, 0x65, 0xa5]);
    let replacementCapture: { index: number; captureUs: number } | undefined;
    const encoder = vi.fn<typeof createNvencEncoder>(options => {
      const { promise: done, resolve } = Promise.withResolvers<void>();
      return { done, stop: resolve, clearWaitingFrame() {}, push(frame) {
        expect(frame.frame.toString()).toBe('abcdefghijkl');
        if (options.bitrate === initialVideoBps) options.onFrame({ index: frame.index, captureUs: frame.captureUs, keyframe: true, data });
        else replacementCapture = { index: frame.index, captureUs: frame.captureUs };
        return true;
      } };
    });
    const server = await helper({ requireDesktopGrant: true, gstreamerRtp: runtime, createEncoder: encoder,
      probeNvenc: async (_ffmpeg, _signal, codec) => codec === 'h264',
      spawnProcess: () => spawn(process.execPath, ['-e', validStream + 'setInterval(()=>{},1000);'], { windowsHide: true }) });
    const token = server.grantCapture(sessionId, allowRelayControl)!;
    const raw = await startStreaming(server, token, source);
    const rawParts: Buffer[] = [];
    raw.on('error', () => {}); raw.on('data', chunk => rawParts.push(chunk));
    const format = await vi.waitFor(() => {
      const buffer = Buffer.concat(rawParts);
      expect(buffer.length).toBeGreaterThan(4);
      const end = 4 + buffer.readUInt32BE(0);
      expect(buffer.length).toBeGreaterThanOrEqual(end + 28);
      return JSON.parse(buffer.subarray(4, end).toString());
    });
    expect(format.nativeRtpCodecs).toEqual(['h264']);
    const uri = `ws://127.0.0.1:${server.port}/rtp/${format.statsId}`;
    const openRtp = (url = uri, origin = server.origin, key = token) => {
      const socket = new WebSocket(url, [NATIVE_RTP_PROTOCOL, `auth.${key}`], { origin });
      clients.push(socket); return socket;
    };
    for (const [url, origin, key] of [[uri, 'https://other.example', token], [uri, server.origin, 'x'.repeat(43)],
      [uri.replace(format.statsId, 'a'.repeat(32)), server.origin, token]]) {
      const socket = openRtp(url, origin, key);
      expect((await once(socket, 'error'))[0]).toMatchObject({ message: 'Unexpected server response: 403' });
    }
    expect(runtime.start).not.toHaveBeenCalled();
    const options = { type: 'start', codec: 'h264', maxBitrate: 5_000_000, audio: sharingAudio,
      remoteControl: true, iceServers: [], iceTransportPolicy: 'all' };
    const tooLow = openRtp(); await once(tooLow, 'open');
    const invalid = once(tooLow, 'message');
    tooLow.send(JSON.stringify({ ...options, maxBitrate: 110_000 }));
    expect(JSON.parse((await invalid)[0].toString())).toMatchObject({ type: 'error' });
    expect(runtime.start).not.toHaveBeenCalled();

    const old = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: server.port, path: `/nvenc/${format.statsId}?bitrate=${initialVideoBps}`,
        method: 'GET', headers: headers(server, token) }, resolve);
      req.on('error', reject); req.end();
    });
    old.on('error', () => {}); old.resume();
    expect(old.statusCode).toBe(200);
    const socket = openRtp(); await once(socket, 'open');
    expect(socket.protocol).toBe(NATIVE_RTP_PROTOCOL);
    const offered = once(socket, 'message');
    socket.send(JSON.stringify(options));
    expect(JSON.parse((await offered)[0].toString())).toEqual({ type: 'offer', sdp: 'v=0\r\n' });
    expect(video).toHaveBeenCalledWith(expect.objectContaining({ index: 0, keyframe: true, data }));
    expect(encoder).toHaveBeenCalledOnce();
    sidecarEvent({ type: 'keyframe' });
    expect(video).toHaveBeenCalledTimes(2);
    expect(encoder).toHaveBeenCalledOnce();
    socket.send(JSON.stringify({ type: 'answer', sdp: 'v=0\r\n' }));
    socket.send(JSON.stringify({ type: 'candidate', candidate: { candidate: '', sdpMLineIndex: 0, sdpMid: 'video0' } }));
    socket.send(JSON.stringify({ type: 'candidate', candidate: null }));
    socket.send(JSON.stringify({ type: 'control', message: '{"type":"hello"}' }));
    if (sharingAudio) {
      const opus = Buffer.alloc(12); opus.writeBigUInt64BE(1234n); opus.set([1, 2, 3, 4], 8);
      socket.send(opus);
      await vi.waitFor(() => expect(audio).toHaveBeenCalledWith(Buffer.from([1, 2, 3, 4]), 1234));
    }
    await vi.waitFor(() => expect(control.mock.calls.map(([message]) => message.type)).toEqual(['answer', 'candidate', 'candidate', 'control']));
    expect(control).toHaveBeenCalledWith({ type: 'candidate', candidate: { candidate: '', sdpMLineIndex: 0, sdpMid: 'video0' } });
    expect(control).toHaveBeenCalledWith({ type: 'candidate', candidate: null });

    socket.send(JSON.stringify({ type: 'bitrate', maxBitrate: 4_000_000 }));
    sidecarEvent({ type: 'estimated-bitrate', bitsPerSecond: 3_500_000 });
    await vi.waitFor(() => expect(encoder.mock.calls.map(([options]) => options.bitrate)).toEqual([initialVideoBps, congestedVideoBps]));
    const delta = Buffer.from([0, 0, 0, 1, 0x41, 0xb7]);
    const firstEncoder = encoder.mock.calls[0][0], secondEncoder = encoder.mock.calls[1][0];
    expect(replacementCapture).toBeDefined();
    const currentCapture = { index: replacementCapture!.index + 1, captureUs: replacementCapture!.captureUs + 16_667 };
    firstEncoder.onFrame({ ...currentCapture, keyframe: false, data: delta });
    expect(video).toHaveBeenLastCalledWith(expect.objectContaining({ keyframe: false, data: delta }));
    secondEncoder.onFrame({ ...replacementCapture!, keyframe: true, data });
    expect(video).toHaveBeenCalledTimes(3);
    secondEncoder.onFrame({ ...currentCapture, keyframe: true, data });
    expect(video).toHaveBeenLastCalledWith(expect.objectContaining({ keyframe: true, data }));
    firstEncoder.onFrame({ ...currentCapture, keyframe: false, data: delta });
    expect(video).toHaveBeenCalledTimes(4);

    // Even a small cap reduction applies when it is below the current video target.
    socket.send(JSON.stringify({ type: 'bitrate', maxBitrate: 3_400_000 }));
    await vi.waitFor(() => expect(encoder.mock.calls.map(([options]) => options.bitrate)).toEqual([
      initialVideoBps, congestedVideoBps, reducedCapVideoBps
    ]));

    const closed = once(socket, 'close');
    server.revokeCapture(sessionId);
    await closed;
    expect(stop).toHaveBeenCalledOnce();
  });

  it('authenticates raw preview cadence control and preserves all NVENC inputs across rate changes', async () => {
    const fixture = validStream + `
      let index = 1;
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (frames) => {
        for (const pixel of frames) {
          const pts = (index / 60).toFixed(6);
          process.stderr.write('[Parsed_showinfo_1 @ 1] n:' + index + ' pts:' + index++ + ' pts_time:' + pts + '\\n');
          process.stdout.write('FRAME\\n' + pixel.repeat(12));
        }
      });
      setInterval(() => {}, 1000);`;
    let capture!: ChildProcessWithoutNullStreams;
    const encoded: Array<{ index: number; captureUs: number }> = [];
    const createEncoder: typeof createNvencEncoder = opts => {
      let complete!: () => void;
      const done = new Promise<void>(resolve => { complete = resolve; });
      return { done, stop: complete, clearWaitingFrame() {}, push(frame) {
        encoded.push({ index: frame.index, captureUs: frame.captureUs });
        opts.onFrame({ index: frame.index, captureUs: frame.captureUs, keyframe: true, data: Buffer.from([0, 0, 1, 0x65]) });
        return true;
      } };
    };
    const server = await helper({ requireDesktopGrant: true, probeNvenc: async () => true, createEncoder,
      spawnProcess: () => capture = spawn(process.execPath, ['-e', fixture], { windowsHide: true }) });
    const token = server.grantCapture(sessionId)!;
    const raw = await startStreaming(server, token, source);
    const chunks: Buffer[] = [];
    raw.on('error', () => {}); raw.on('data', chunk => chunks.push(chunk));
    const getRaw = () => {
      const buffer = Buffer.concat(chunks);
      expect(buffer.length).toBeGreaterThan(4);
      const end = 4 + buffer.readUInt32BE(0);
      expect(buffer.length).toBeGreaterThanOrEqual(end + 28);
      const format = JSON.parse(buffer.subarray(4, end).toString());
      const frames: typeof encoded = [];
      for (let offset = end; offset + 28 <= buffer.length; offset += 28) {
        frames.push({ index: buffer.readUInt32BE(offset + 4), captureUs: buffer.readDoubleBE(offset + 8) });
      }
      return { format, frames };
    };
    const { format } = await vi.waitFor(getRaw);
    expect(format).toMatchObject({ frameRate: 60, rawFrameRateControl: true });
    const authorized = headers(server, token);
    const rate = { method: 'PUT', path: `/capture-raw-rate/${format.statsId}?fps=15`, headers: authorized, body: '' };
    const preflight = await call(server, { ...rate, method: 'OPTIONS', headers: {
      Origin: server.origin, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'authorization'
    } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-headers']).toBe('authorization');
    expect((await call(server, { ...rate, headers: headers(server, 'incorrect') })).status).toBe(403);
    expect((await call(server, { ...rate, path: rate.path.replace(format.statsId, 'a'.repeat(32)) })).status).toBe(404);
    expect((await call(server, { ...rate, path: rate.path + '&fps=full' })).status).toBe(403);

    const nvenc = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: server.port, path: `/nvenc/${format.statsId}?bitrate=5000000`,
        method: 'GET', headers: authorized }, resolve);
      req.on('error', reject); req.end();
    });
    nvenc.on('error', () => {}); nvenc.resume();
    expect(nvenc.statusCode).toBe(200);
    expect((await call(server, rate)).status).toBe(204);
    capture.stdin.write('xyz');
    await vi.waitFor(() => expect(getRaw().frames.map(frame => frame.index)).toEqual([0, 1, 3]));
    expect(encoded.map(frame => frame.index)).toEqual([0, 1, 2, 3]);

    expect((await call(server, { ...rate, path: rate.path.replace('fps=15', 'fps=full') })).status).toBe(204);
    capture.stdin.write('uv');
    await vi.waitFor(() => expect(getRaw().frames.map(frame => frame.index)).toEqual([0, 1, 3, 4, 5]));
    expect(encoded.map(frame => frame.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(getRaw().frames).toEqual([encoded[0], encoded[1], encoded[3], encoded[4], encoded[5]]);
    server.revokeCapture(sessionId);
    expect((await call(server, rate)).status).toBe(403);
  });

  it('encodes only the current authorized frames and closes all delegated streams on revocation', async () => {
    const ffmpeg = 'custom-ffmpeg';
    const probe = vi.fn(async (executable: string, _signal: AbortSignal, codec?: NativeVideoCodec) => {
      if (codec === 'h265') throw new Error('HEVC is unavailable');
      return executable === ffmpeg;
    });
    const capture = vi.fn(() => spawn(process.execPath, ['-e', validStream + 'setInterval(()=>{},1000);'], { windowsHide: true }));
    const stopEncoder = vi.fn();
    const codecs: (NativeVideoCodec | undefined)[] = [];
    const encode: typeof createNvencEncoder = options => {
      expect(options).toMatchObject({ ffmpeg, width: 4, height: 2, frameRate: 60, bitrate: 5_000_000 });
      codecs.push(options.codec);
      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      return { done, clearWaitingFrame() {}, stop() { stopEncoder(); finish(); }, push(frame) {
        expect(frame.frame.toString()).toBe('abcdefghijkl');
        options.onFrame({ keyframe: true, captureUs: frame.captureUs, index: frame.index, data: Buffer.from([0, 0, 1, 0x65]),
          ...(options.codec === 'av1' ? { codecString: 'av01.0.09M.08' } : {}) });
        return true;
      } };
    };
    const server = await helper({ ffmpeg, requireDesktopGrant: true, spawnProcess: capture, probeNvenc: probe, createEncoder: encode });
    const token = server.grantCapture(sessionId)!;
    const raw = await startStreaming(server, token, source);
    const chunks: Buffer[] = [];
    raw.on('error', () => {}); raw.on('data', chunk => chunks.push(chunk));
    const { format, timestamp } = await vi.waitFor(() => {
      const buf = Buffer.concat(chunks);
      expect(buf.length).toBeGreaterThan(4);
      const end = 4 + buf.readUInt32BE(0);
      expect(buf.length).toBeGreaterThanOrEqual(end + 28);
      return { format: JSON.parse(buf.subarray(4, end).toString()), timestamp: buf.readDoubleBE(end + 8) };
    });
    expect(format.nativeEncoder).toBe('h264_nvenc');
    expect(format.nativeCodecs).toEqual(['av1', 'h264']);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(probe.mock.calls[0][0]).toBe(ffmpeg);
    const path = `/nvenc/${format.statsId}?bitrate=5000000`;
    const query = { method: 'GET', path, headers: headers(server, token), body: '' };
    expect((await call(server, { ...query, headers: headers(server, 'incorrect') })).status).toBe(403);
    expect((await call(server, { ...query, headers: { ...query.headers, Origin: 'https://other.example' } })).status).toBe(403);
    expect((await call(server, { ...query, path: '/nvenc/' + 'a'.repeat(32) + '?bitrate=5000000' })).status).toBe(404);
    expect((await call(server, { ...query, path: path + '&codec=h265' })).status).toBe(503);
    expect((await call(server, { ...query, path: path + '&codec=vp9' })).status).toBe(403);
    expect((await call(server, { ...query, path: path + '&codec=av1&codec=h264' })).status).toBe(403);
    for (const bad of ['0', '40000001', 'NaN', '5000000&bitrate=1']) {
      expect((await call(server, { ...query, path: path.replace('5000000', bad) })).status).toBeGreaterThanOrEqual(400);
    }
    expect((await call(server, { method: 'OPTIONS', path, body: '', headers: {
      Origin: server.origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization'
    } })).status).toBe(204);

    const open = (codec?: string) => new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: server.port, ...query, path: path + (codec ? '&codec=' + codec : '') }, resolve);
      req.on('error', reject); req.end();
    });
    const responses = await Promise.all([open(), open('av1'), open('h264'), open('av1')]);
    expect(codecs.toSorted()).toEqual(['av1', 'h264']);
    expect(responses[1].headers['x-native-video-codec']).toBe('av01.0.09M.08');
    expect(responses[1].headers['access-control-expose-headers']).toBe('X-Native-Video-Codec');
    for (const response of responses) {
      expect(response.statusCode).toBe(200);
      const parts: Buffer[] = [];
      response.on('error', () => {}); response.on('data', chunk => parts.push(chunk));
      await vi.waitFor(() => expect(Buffer.concat(parts)).toHaveLength(17));
      const record = Buffer.concat(parts);
      expect(record.readUInt32BE(0)).toBe(13);
      expect(record.readBigUInt64BE(4)).toBe(BigInt(timestamp));
      expect([...record.subarray(12)]).toEqual([1, 0, 0, 1, 0x65]);
    }
    expect((await call(server, query)).status).toBe(429);
    responses[0].destroy();
    const replacement = await vi.waitFor(async () => {
      const response = await open();
      if (response.statusCode === 429) { response.resume(); throw new Error('Previous viewer is disconnecting'); }
      return response;
    });
    expect(replacement.statusCode).toBe(200); replacement.on('error', () => {}); replacement.resume();
    expect(stopEncoder).not.toHaveBeenCalled(); expect(codecs).toHaveLength(2);
    server.revokeCapture(sessionId);
    await vi.waitFor(() => expect(stopEncoder).toHaveBeenCalledTimes(2));
    expect((await call(server, query)).status).toBe(403);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('rechecks the desktop grant after probing the encoder', async () => {
    let finish!: (available: boolean) => void;
    const probing = new Promise<boolean>(resolve => { finish = resolve; });
    const probe = vi.fn(() => probing);
    const capture = vi.fn(() => { throw new Error('Revoked capture started'); });
    const server = await helper({ requireDesktopGrant: true, probeNvenc: probe, spawnProcess: capture });
    const token = server.grantCapture(sessionId)!;
    const started = call(server, { body: source, headers: headers(server, token) });
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    server.revokeCapture(sessionId);
    finish(true);
    expect((await started).status).toBe(403);
    expect(capture).not.toHaveBeenCalled();
  });

  it('rejects legacy bearer and WebSocket start before a grant', async () => {
    const server = await helper({ requireDesktopGrant: true,
      spawnProcess: () => spawn(process.execPath, ['-e', validStream], { windowsHide: true }) });
    expect((await call(server, { body: source })).status).toBe(403);
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/frames`, ['babagan-native-v1', `auth.${server.token}`], { origin: server.origin });
    clients.push(ws);
    await expect(once(ws, 'open')).rejects.toThrow('Unexpected server response: 403');
    expect(new URL(server.launchUrl).hash === '').toBe(true);
  });

  it('allows one attested start and keeps its private statistics until the matching owner is revoked', async () => {
    const activity: [boolean, string | undefined][] = [];
    const children: ChildProcessWithoutNullStreams[] = [];
    const server = await helper({ requireDesktopGrant: true, onActivity: (active, owner) => { activity.push([active, owner]); }, spawnProcess: () => {
      const child = spawn(process.execPath, ['-e', validStream + 'setInterval(()=>{},1000);'], { windowsHide: true });
      children.push(child);
      return child;
    } });
    const token = server.grantCapture?.(sessionId);
    expect(/^[A-Za-z0-9_-]{43}$/.test(token ?? '')).toBe(true);
    expect(server.grantCapture(otherSessionId)).toBeUndefined();
    expect((await call(server, { body: source })).status).toBe(403);
    const authorized = headers(server, token!);
    expect((await call(server, { headers: authorized })).status).toBe(400);
    expect(children).toHaveLength(0);

    const response = await startStreaming(server, token, source);
    expect(response.statusCode).toBe(200);
    const chunks: Buffer[] = [];
    response.on('error', () => {});
    response.on('data', (chunk: Buffer) => chunks.push(chunk));
    const format = await vi.waitFor(() => {
      const data = Buffer.concat(chunks);
      expect(data.length).toBeGreaterThan(4);
      const length = data.readUInt32BE(0);
      expect(data.length).toBeGreaterThanOrEqual(4 + length);
      return JSON.parse(data.subarray(4, 4 + length).toString());
    });
    expect(format.source).toEqual({ kind: 'sole-active-monitor', activeDisplayCount: 1, outputIndex: 0 });
    const stats = { method: 'GET', path: `/capture-stats/${format.statsId}`, body: '' };
    expect((await call(server, { ...stats, headers: authorized })).status).toBe(200);
    expect((await call(server, stats)).status).toBe(403);
    expect((await call(server, { headers: authorized, body: source })).status).toBe(403);
    expect(server.grantCapture(otherSessionId)).toBeUndefined();
    server.revokeCapture(otherSessionId);
    expect((await call(server, { ...stats, headers: authorized })).status).toBe(200);

    const stopped = once(children[0], 'close');
    server.revokeCapture(sessionId);
    await stopped;
    expect((await call(server, { ...stats, headers: authorized })).status).toBe(403);
    expect((await call(server, { headers: authorized, body: source })).status).toBe(403);
    expect(activity).toEqual([[true, sessionId], [false, sessionId]]);
    expect(children).toHaveLength(1);
    expect(/^[A-Za-z0-9_-]{43}$/.test(server.grantCapture(otherSessionId) ?? '')).toBe(true);
  });

  it.each(['revoked', 'expired'])('rejects a grant %s while the HTTP start body is pending', async reason => {
    let spawned = false;
    const server = await helper({ requireDesktopGrant: true, startupTimeoutMs: 100,
      spawnProcess: () => { spawned = true; throw new Error('Must not capture'); } });
    const token = server.grantCapture?.(sessionId);
    expect(/^[A-Za-z0-9_-]{43}$/.test(token ?? '')).toBe(true);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: server.port, path: '/frames-http', method: 'POST',
        headers: { ...headers(server, token!), Expect: '100-continue' } }, (response) => {
        response.resume(); response.once('end', () => resolve(response.statusCode));
      });
      req.once('error', reject);
      req.once('continue', () => {
        if (reason === 'expired') { setTimeout(() => req.end(source), 125); return; }
        server.revokeCapture(sessionId);
        req.end(source);
      });
      req.flushHeaders();
    });
    expect(status).toBe(403);
    expect(spawned).toBe(false);
    expect(/^[A-Za-z0-9_-]{43}$/.test(server.grantCapture(otherSessionId) ?? '')).toBe(true);
  });
});

describe('authenticated HTTP native frame stream', () => {
  it('keeps raw I420 capture available and caches a failed encoder probe across sessions', async () => {
    const probe = vi.fn(async () => { throw new Error('No NVIDIA driver'); });
    const server = await helper({ probeNvenc: probe, spawnProcess: () =>
      spawn(process.execPath, ['-e', validStream], { windowsHide: true }) });
    for (let i = 0; i < 2; i++) {
      const result = await call(server);
      expect(result.status).toBe(200);
      const end = 4 + result.body.readUInt32BE(0);
      expect(JSON.parse(result.body.subarray(4, end).toString()).nativeEncoder).toBeUndefined();
      expect(result.body.subarray(end + 16).toString()).toBe('abcdefghijkl');
    }
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it('waits for a fresh frame when an encoder joins during desktop recovery', async () => {
    let available = false, attempts = 0, paused!: () => void, attached!: () => void;
    const reachedPause = new Promise<void>(resolve => { paused = resolve; });
    const reachedEncoder = new Promise<void>(resolve => { attached = resolve; });
    const push = vi.fn();
    const encode: typeof createNvencEncoder = options => {
      attached();
      let finish!: () => void;
      return { done: new Promise<void>(resolve => { finish = resolve; }), clearWaitingFrame() {}, stop: () => finish(), push(frame) {
        push(frame.frame.toString());
        options.onFrame({ index: frame.index, captureUs: frame.captureUs, keyframe: true, data: Buffer.from([0, 0, 1, 0x65]) });
        return true;
      } };
    };
    const server = await helper({ probeNvenc: async () => true, createEncoder: encode, getDesktopAvailability: async () => available,
      onDiagnostic: event => { if (event.event === 'paused') paused(); }, spawnProcess: () => {
        const fixture = attempts++ === 0 ? validStream + "setTimeout(()=>process.stderr.write('Desktop duplication access denied\\n'),100);"
          : validStream.replace('abcdefghijkl', 'mnopqrstuvwx');
        return spawn(process.execPath, ['-e', fixture + 'setInterval(()=>{},1000);'], { windowsHide: true });
      } });
    const raw = await startStreaming(server);
    const chunks: Buffer[] = []; raw.on('error', () => {}); raw.on('data', chunk => chunks.push(chunk));
    await reachedPause;
    const buf = Buffer.concat(chunks);
    const format = JSON.parse(buf.subarray(4, 4 + buf.readUInt32BE(0)).toString());
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: server.port, path: `/nvenc/${format.statsId}?bitrate=8000000`,
        method: 'GET', headers: headers(server) }, resolve);
      req.on('error', reject); req.end();
    });
    await reachedEncoder;
    expect(push).not.toHaveBeenCalled();
    available = true;
    const stream = await response;
    stream.on('error', () => {}); stream.resume();
    expect(push.mock.calls).toEqual([['mnopqrstuvwx']]);
    expect(attempts).toBe(2);
    stream.destroy();
  });
  it('does not spawn after an attested HTTP request is aborted during display inventory', async () => {
    let resolveCount!: (count: number) => void, checked!: () => void, stopped!: () => void, spawned = false;
    const inventory = new Promise<number>(resolve => { resolveCount = resolve; });
    const reachedInventory = new Promise<void>(resolve => { checked = resolve; });
    const reachedStop = new Promise<void>(resolve => { stopped = resolve; });
    const server = await helper({ getActiveDisplayCount: () => { checked(); return inventory; },
      onActivity: active => { if (!active) stopped(); },
      spawnProcess: () => { spawned = true; throw new Error('Must not capture'); } });
    const req = request({ hostname: '127.0.0.1', port: server.port, path: '/frames-http', method: 'POST', headers: headers(server) });
    req.on('error', () => {}); req.end('{"frameRate":60,"sourcePolicy":"single-active-monitor"}');
    await reachedInventory; req.destroy(); await reachedStop; resolveCount(1);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(spawned).toBe(false);
  });
  it('attests a single active monitor only after checking it before capture starts', async () => {
    let checked = false, spawned = false;
    const server = await helper({ getActiveDisplayCount: async () => { checked = true; return 1; },
      spawnProcess: () => { expect(checked).toBe(true); spawned = true; return spawn(process.execPath, ['-e', validStream], { windowsHide: true }); } });
    const result = await call(server, { body: '{"frameRate":60,"sourcePolicy":"single-active-monitor"}' });
    expect(result.status).toBe(200); expect(spawned).toBe(true);
    const length = result.body.readUInt32BE(0);
    expect(JSON.parse(result.body.subarray(4, 4 + length).toString()).source)
      .toEqual({ kind: 'sole-active-monitor', activeDisplayCount: 1, outputIndex: 0 });
  });
  it.each([0, 2])('refuses attested capture with %s active monitors before spawning', async count => {
    let spawned = false;
    const server = await helper({ getActiveDisplayCount: async () => count, spawnProcess: () => { spawned = true; throw new Error('Must not capture'); } });
    expect((await call(server, { body: '{"frameRate":60,"sourcePolicy":"single-active-monitor"}' })).status).toBe(422);
    expect(spawned).toBe(false);
  });
  it('does not accept requested source proof or an unknown policy as evidence', async () => {
    let spawned = false;
    const server = await helper({ spawnProcess: () => { spawned = true; throw new Error('Must not capture'); } });
    for (const body of ['{"frameRate":60,"sourcePolicy":"any-monitor"}', '{"frameRate":60,"source":{"activeDisplayCount":1}}',
      '{"frameRate":60,"sourcePolicy":"single-active-monitor","source":{"activeDisplayCount":1}}']) {
      expect((await call(server, { body })).status).toBe(400);
    }
    expect(spawned).toBe(false);
  });
  it('keeps the HTTP owner and headers while paused and cancels recovery on response abort', async () => {
    let paused!: () => void, stopped!: () => void, count = 0;
    const reachedPause = new Promise<void>(resolve => { paused = resolve; });
    const reachedStop = new Promise<void>(resolve => { stopped = resolve; });
    const server = await helper({ getDesktopAvailability: async () => false,
      onDiagnostic: event => { if (event.event === 'paused') paused(); },
      onActivity: active => { if (!active) stopped(); },
      spawnProcess: () => { count++; return spawn(process.execPath, ['-e', validStream
        + "setTimeout(()=>process.stderr.write('Desktop duplication access denied\\n'),100);setInterval(()=>{},1000);"], { windowsHide: true }); } });
    const response = await startStreaming(server); response.resume();
    await reachedPause;
    expect(response.complete).toBe(false); expect(response.statusCode).toBe(200);
    expect((await call(server)).status).toBe(409);
    response.destroy(); await reachedStop;
    expect(count).toBe(1);
  });
  it('keeps the same authorized HTTP stream alive after DXGI access loss without a second metadata header', async () => {
    let count = 0;
    const server = await helper({ getDesktopAvailability: async () => true, spawnProcess: () => spawn(process.execPath, ['-e', validStream +
      (count++ === 0 ? "process.stderr.write('AcquireNextFrame failed: 887a0026\\n');process.exitCode=1;" : '')], { windowsHide: true }) });
    const result = await call(server);
    const offset = 4 + result.body.readUInt32BE(0), packets = result.body.subarray(offset);
    expect(count).toBe(2); expect(packets.length).toBe(56);
    expect(packets.readUInt32BE(4)).toBe(0); expect(packets.readUInt32BE(32)).toBe(1);
    expect(packets.readDoubleBE(36)).toBeGreaterThan(packets.readDoubleBE(8));
  });
  it('allows only the exact POST preflight and never grants wildcard or credential CORS', async () => {
    const server = await helper();
    const preflight = { Origin: server.origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' };
    const valid = await call(server, { method: 'OPTIONS', headers: preflight, body: '' });
    expect(valid.status).toBe(204);
    expect(valid.headers['access-control-allow-origin']).toBe(server.origin);
    expect(valid.headers['access-control-allow-methods']).toBe('POST');
    expect(valid.headers['access-control-allow-headers']).toBe('authorization, content-type');
    expect(valid.headers['access-control-allow-credentials']).toBeUndefined();
    for (const change of [{ Origin: 'https://evil.example' }, { 'Access-Control-Request-Method': 'GET' }, { 'Access-Control-Request-Headers': 'authorization,content-type,x-extra' }]) {
      const invalid = await call(server, { method: 'OPTIONS', headers: { ...preflight, ...change }, body: '' });
      expect(invalid.status).toBe(403);
    }
  });

  it('requires origin and Bearer capability before any capture and rejects query/path aliases', async () => {
    let spawned = false;
    const server = await helper({ spawnProcess: () => { spawned = true; throw new Error('Should not run'); } });
    for (const options of [
      { headers: { ...headers(server), Origin: 'https://evil.example' } },
      { headers: { ...headers(server), Authorization: 'Bearer invalid' } },
      { headers: { Origin: server.origin, 'Content-Type': 'application/json' } },
      { path: `/frames-http?token=${server.token}` }
    ]) expect((await call(server, options)).status).toBe(403);
    expect(spawned).toBe(false);
  });

  it('reports separate capture and loopback counts only for the authorized live HTTP stream', async () => {
    const source = "process.stderr.write('[showinfo@capture_input @ 1] n:0 pts:0 pts_time:0\\n[showinfo@capture_input @ 1] n:1 pts:1 pts_time:0.008333\\n');";
    const server = await helper({ spawnProcess: () => spawn(process.execPath, ['-e', source + validStream +
      'setInterval(()=>{},1000);'], { windowsHide: true }) });
    const response = await startStreaming(server);
    const chunks: Buffer[] = [];
    response.on('data', chunk => chunks.push(chunk));
    let statsId: string | undefined;
    await vi.waitFor(() => {
      const data = Buffer.concat(chunks);
      expect(data.length).toBeGreaterThan(4);
      const length = data.readUInt32BE(0);
      expect(data.length).toBeGreaterThanOrEqual(4 + length);
      statsId = JSON.parse(data.subarray(4, 4 + length).toString()).statsId;
      expect(statsId).toMatch(/^[a-f0-9]{32}$/);
    });
    const query = { path: `/capture-stats/${statsId}`, method: 'GET', body: '' };
    await vi.waitFor(async () => {
      const result = await call(server, query);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body.toString())).toMatchObject({
        type: 'stats', at: expect.any(Number), dxgiFrames: 2, filteredFrames: 1, capturedFrames: 1, sentFrames: 1,
        droppedFrames: 0, contentChangedFrames: 1
      });
    });
    const preflight = await call(server, { ...query, method: 'OPTIONS', headers: {
      Origin: server.origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization'
    } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-methods']).toBe('GET');
    expect((await call(server, { ...query, headers: { Origin: server.origin } })).status).toBe(403);
    expect((await call(server, { ...query, path: '/capture-stats/' + 'a'.repeat(32) })).status).toBe(404);
    response.destroy();
    await vi.waitFor(async () => expect((await call(server, query)).status).toBe(404));
  });

  it('writes bounded format metadata followed by the existing timestamped I420 packet layout', async () => {
    const server = await helper({ spawnProcess: () => spawn(process.execPath, ['-e', validStream], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) });
    const result = await call(server);
    expect(result.status).toBe(200);
    expect(result.headers['content-type']).toBe('application/octet-stream');
    expect(result.headers['access-control-allow-origin']).toBe(server.origin);
    const length = result.body.readUInt32BE(0);
    expect(length).toBeLessThanOrEqual(4096);
    expect(JSON.parse(result.body.subarray(4, 4 + length).toString())).toMatchObject({
      type: 'format', format: 'I420', width: 4, height: 2, frameRate: 60, statsId: expect.stringMatching(/^[a-f0-9]{32}$/)
    });
    const packet = result.body.subarray(4 + length);
    expect(packet.length).toBe(28);
    expect(packet.readUInt32BE(0)).toBe(0x424e4331);
    expect(packet.readUInt32BE(4)).toBe(0);
    expect(Math.abs(packet.readDoubleBE(8) - Date.now() * 1000)).toBeLessThan(1_000_000);
    expect(packet.subarray(16).toString()).toBe('abcdefghijkl');
  });

  it('rejects oversized and invalid JSON before starting a process and remains usable', async () => {
    let spawned = false;
    const server = await helper({ spawnProcess: () => { spawned = true; throw new Error('Should not run'); } });
    for (const body of ['null', '{', '{"frameRate":120}', '{"frameRate":60,"extra":true}', '{}']) {
      expect((await call(server, { body })).status).toBe(400);
    }
    expect((await call(server, { body: 'x'.repeat(1025) })).status).toBe(413);
    expect((await call(server, { headers: { ...headers(server), 'Content-Type': 'text/plain' } })).status).toBe(415);
    expect(spawned).toBe(false);
  });

  it('shares ownership with WebSocket and kills its child on HTTP abort before permitting restart', async () => {
    const children: ChildProcessWithoutNullStreams[] = [];
    const server = await helper({ spawnProcess: () => {
      const child = spawn(process.execPath, ['-e', validStream + 'setInterval(()=>{},1000);'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      children.push(child); return child;
    } });
    const response = await startStreaming(server); response.resume();
    expect(response.statusCode).toBe(200);
    expect((await call(server)).status).toBe(409);
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/frames`, ['babagan-native-v1', `auth.${server.token}`], { origin: server.origin }); clients.push(ws);
    await once(ws, 'open');
    const busy = once(ws, 'message'); ws.send('{"type":"start","frameRate":60}');
    expect(JSON.parse((await busy)[0].toString()).code).toBe('capture_busy');
    const closed = once(children[0], 'close'); response.destroy(); await closed;
    const next = await startStreaming(server); next.resume(); expect(next.statusCode).toBe(200);
    expect(children).toHaveLength(2);
    const secondClosed = once(children[1], 'close'); next.destroy(); await secondClosed;
  });

  it('returns a structured failure before headers when display verification or startup fails', async () => {
    const unsupported = await helper({ getActiveDisplayCount: async () => 2 });
    const invalid = await call(unsupported);
    expect(invalid.status).toBe(422);
    expect(JSON.parse(invalid.body.toString()).code).toBe('UNSUPPORTED_SOURCE');
    const stalled = await helper({ startupTimeoutMs: 80, spawnProcess: () => spawn(process.execPath, ['-e', 'setInterval(()=>{},1000);'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) });
    const timeout = await call(stalled);
    expect(timeout.status).toBe(502);
    expect(JSON.parse(timeout.body.toString()).code).toBe('capture_timeout');
  });

  it('bounds chunked controls even when no Content-Length is supplied', async () => {
    const server = await helper();
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: server.port, path: '/frames-http', method: 'POST', headers: headers(server) }, (response) => {
        response.resume(); response.on('end', () => resolve(response.statusCode));
      });
      req.on('error', reject); req.write('x'.repeat(600)); req.end('x'.repeat(425));
    });
    expect(status).toBe(413);
  });

  it('stops an HTTP owner on helper shutdown without waiting for an open response to drain', async () => {
    let child: ChildProcessWithoutNullStreams | undefined;
    const server = await helper({ spawnProcess: () => child = spawn(process.execPath, ['-e', validStream + 'setInterval(()=>{},1000);'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) });
    const response = await startStreaming(server); response.on('error', () => {}); response.resume();
    await server.close();
    expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true);
  });

  it('cancels a pending display check when HTTP is aborted, without spawning afterward', async () => {
    let completeCheck!: (count: number) => void;
    let beganCheck!: () => void;
    let spawned = false;
    const began = new Promise<void>((resolve) => beganCheck = resolve);
    const check = new Promise<number>((resolve) => completeCheck = resolve);
    const server = await helper({ getActiveDisplayCount: () => { beganCheck(); return check; }, spawnProcess: () => { spawned = true; throw new Error('Should not run'); } });
    const req = request({ hostname: '127.0.0.1', port: server.port, path: '/frames-http', method: 'POST', headers: headers(server) });
    req.on('error', () => {}); req.end('{"frameRate":60}'); await began;
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    completeCheck(1); await server.close();
    expect(spawned).toBe(false);
  });
});
