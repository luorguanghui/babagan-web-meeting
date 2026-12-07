import { afterEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_CAPTURE_PACKET_MAGIC, NATIVE_RTP_PROTOCOL } from '@meeting/contracts';
import type { ClientHost } from '../client/host-bridge.js';
import { initializeNativeCaptureConnection, readNativeCaptureConnection, openNativeVideoTrack, captureNativeScreen, capturePersonalWindowsScreen, captureWindowsScreen, captureWindowsPickerScreen, getNativePacingStats, readNativeDeliveryCounters, NativeCaptureError, canUseNativeNvenc, getNativeNvencSource, getNativeRtpSource, registerNativeCaptureTrack } from './native-capture.js';
import { createScreenShareController } from './screen-share.js';

const token = 'a'.repeat(43);
const connection = { port: 25191, token };
afterEach(() => { sessionStorage.clear(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('native helper capability handoff', () => {
  it('consumes only a validated fragment and removes the capability from the visible URL', () => {
    const replace = vi.fn();
    initializeNativeCaptureConnection({ href: `https://meet.babagan.cloud/room?x=1#nativeCapture=1.25191.${token}&anchor=notes`, storage: sessionStorage, replace });
    expect(readNativeCaptureConnection(sessionStorage)).toEqual(connection);
    expect(replace).toHaveBeenCalledWith('/room?x=1#anchor=notes');
    expect(sessionStorage.getItem('babagan.native-capture')).not.toContain('https:');
  });
  it.each(['1.80.short', `1.70000.${token}`, `2.25191.${token}`, `1.25191.${token}@evil.test`])('rejects malformed handoff %s', fragment => {
    initializeNativeCaptureConnection({ href: `https://meet.babagan.cloud/#nativeCapture=${fragment}`, storage: sessionStorage, replace: vi.fn() });
    expect(readNativeCaptureConnection(sessionStorage)).toBeUndefined();
  });
});

class Socket extends EventTarget {
  binaryType = ''; readyState = 0; send = vi.fn(); close = vi.fn(() => { this.readyState = 3; });
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  message(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data })); }
}
class FakeVideoFrame {
  readonly close = vi.fn();
  constructor(readonly timestamp: number) {}
  clone() { return new FakeVideoFrame(this.timestamp); }
}
function nativeHarness() {
  const socket = new Socket();
  const stop = vi.fn();
  const track = Object.assign(new EventTarget(), { stop, kind: 'video', readyState: 'live',
    applyConstraints: vi.fn(async () => {}), getSettings: () => ({ width: 4, height: 2 }) });
  const writes: Array<{ timestamp: number; close: () => void }> = [];
  const writer = { write: vi.fn(async (frame: { timestamp: number; close: () => void }) => { writes.push(frame); }), close: vi.fn(async () => {}) };
  const createSocket = vi.fn(() => socket as unknown as WebSocket);
  const frames: Array<{ timestamp: number; close: ReturnType<typeof vi.fn> }> = [];
  const createFrame = vi.fn((_bytes: Uint8Array, init: VideoFrameBufferInit) => {
    const frame = new FakeVideoFrame(init.timestamp); frames.push(frame); return frame as unknown as VideoFrame;
  });
  return { socket, track, stop, writer, writes, frames, createSocket, createFrame,
    deps: { createSocket, createFrame, createTrackWriter: () => ({ track: track as unknown as MediaStreamTrack, writer }), timeOrigin: 1_000_000 } };
}
function packet(sequence: number, timestamp = 1_000_001_000) {
  const data = new ArrayBuffer(16 + 12);
  const view = new DataView(data); view.setUint32(0, NATIVE_CAPTURE_PACKET_MAGIC); view.setUint32(4, sequence); view.setFloat64(8, timestamp);
  return data;
}
const format = JSON.stringify({ type: 'format', format: 'I420', width: 4, height: 2, frameRate: 60 });
const sourceProof = { kind: 'sole-active-monitor', activeDisplayCount: 1, outputIndex: 0 };
const attestedFormat = JSON.stringify({ ...JSON.parse(format), source: sourceProof });

describe('standalone Windows screen consent', () => {
  const start = (mode: 'native' | 'browser' | 'cancel') => {
    let sessionId: string | undefined;
    const permission = Promise.withResolvers<{ sessionId: string; mode: string; port?: number; token?: string }>();
    const requests = vi.fn((method: string, params?: Record<string, unknown>) => {
      if (method !== 'capture.start') return Promise.resolve();
      sessionId = params?.sessionId as string;
      return permission.promise;
    });
    const events = new EventTarget();
    const host: ClientHost = { platform: 'windows', request: requests as ClientHost['request'], subscribe(listener) {
      const forward = (event: Event) => listener((event as CustomEvent).detail);
      events.addEventListener('host', forward);
      return () => events.removeEventListener('host', forward);
    } };
    const h = nativeHarness();
    const open = vi.fn<typeof openNativeVideoTrack>((config, rate, deps) => openNativeVideoTrack(config, rate, { ...h.deps, ...deps }));
    const createStream = (track: MediaStreamTrack) => ({ getVideoTracks: () => [track] }) as MediaStream;
    return { ...h, host, requests, open, createStream, id: () => sessionId, approve: () => {
      permission.resolve({ sessionId: sessionId!, mode, ...(mode === 'native' ? connection : {}) });
    }, stopFromHost(id?: string) {
      events.dispatchEvent(new CustomEvent('host', { detail: { v: 1, event: 'capture.ended', sessionId: id ?? sessionId } }));
    } };
  };

  it('opens only the individually approved monitor and ends it on native Stop', async () => {
    const h = start('native');
    const pending = captureWindowsScreen(h.host, { video: { frameRate: 60 } }, h);
    expect(h.open).not.toHaveBeenCalled();
    expect(h.id()).toBeDefined();
    h.approve();
    await vi.waitFor(() => expect(h.createSocket).toHaveBeenCalledOnce());
    expect(h.open).toHaveBeenCalledWith(connection, 60, expect.objectContaining({ sourcePolicy: 'single-active-monitor' }));
    h.socket.open(); h.socket.message(attestedFormat); h.socket.message(packet(1));
    const stream = await pending;
    const track = stream?.getVideoTracks()[0];
    expect(track?.getSettings().displaySurface).toBe('monitor');
    const ended = vi.fn();
    track?.addEventListener('ended', ended);
    h.stopFromHost(crypto.randomUUID());
    expect(ended).not.toHaveBeenCalled();
    h.stopFromHost();
    expect(ended).toHaveBeenCalledOnce();
    expect(h.socket.close).toHaveBeenCalledOnce();
    expect(h.requests).toHaveBeenLastCalledWith('capture.stop', { sessionId: h.id() }, expect.any(Object));
  });

  it('cancels native consent before frames can be opened, even if approval replies late', async () => {
    const h = start('native');
    const abort = new AbortController();
    const pending = captureWindowsScreen(h.host, { video: true }, { ...h, signal: abort.signal });
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    h.approve();
    expect(h.open).not.toHaveBeenCalled();
    expect(h.requests).toHaveBeenLastCalledWith('capture.stop', { sessionId: h.id() }, expect.any(Object));
  });

  it.each(['browser', 'cancel'] as const)('separates explicit browser fallback from local refusal (%s)', async mode => {
    const h = start(mode);
    const pending = captureWindowsScreen(h.host, { video: true }, h);
    h.approve();
    if (mode === 'browser') await expect(pending).resolves.toBeUndefined();
    else await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(h.open).not.toHaveBeenCalled();
  });

  it('opens the original picker once and keeps its system audio alongside the approved native screen', async () => {
    const h = start('native');
    const selected = selectedScreen(true, 'screen:document-specific');
    const picker = Promise.withResolvers<MediaStream>();
    const pick = vi.fn<(options: DisplayMediaStreamOptions, sessionId: string) => Promise<MediaStream>>(() => picker.promise);
    const pending = captureWindowsPickerScreen(h.host, { video: { frameRate: 60 }, audio: true }, { ...h, pick });
    expect(pick).toHaveBeenCalledExactlyOnceWith({ video: { frameRate: 60 }, audio: true }, expect.any(String));
    expect(h.requests).not.toHaveBeenCalled();
    picker.resolve(selected.stream);
    await vi.waitFor(() => expect(h.id()).toBeDefined());
    expect(h.id()).toBe(pick.mock.calls[0][1]);
    h.approve();
    await vi.waitFor(() => expect(h.createSocket).toHaveBeenCalledOnce());
    h.socket.open(); h.socket.message(attestedFormat); h.socket.message(packet(1));
    const stream = await pending;
    expect(stream).toBe(selected.stream);
    expect(stream.getAudioTracks()).toEqual([selected.audio]);
    expect(stream.getVideoTracks()[0]).toBe(h.track);
    expect(selected.video.stop).not.toHaveBeenCalled();
    selected.video.dispatchEvent(new Event('ended'));
    expect(h.socket.close).toHaveBeenCalledOnce();
    expect(h.requests).toHaveBeenLastCalledWith('capture.stop', { sessionId: h.id() }, expect.any(Object));
  });

  it('binds a metadata-only D3D11 lease to the original browser track and restores fallback cadence', async () => {
    const h = start('native');
    const selected = selectedScreen(true);
    const stop = selected.video.stop;
    const statsId = 'c'.repeat(32);
    const metadata = new TextEncoder().encode(JSON.stringify({ type: 'format', format: 'D3D11', width: 1920, height: 1080,
      frameRate: 60, source: sourceProof, statsId, nativeRtpCodecs: ['av1'] }));
    const bytes = new Uint8Array(4 + metadata.length);
    new DataView(bytes.buffer).setUint32(0, metadata.length);
    bytes.set(metadata, 4);
    const source = httpStream([bytes]);
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(source.response);
    vi.stubGlobal('fetch', request);
    const pending = captureWindowsPickerScreen(h.host, { video: { frameRate: 60 }, audio: true },
      { pick: async () => selected.stream });
    await vi.waitFor(() => expect(h.id()).toBeDefined());
    h.approve();
    const stream = await pending;
    const track = stream.getVideoTracks()[0]!;
    const binding = getNativeRtpSource(track)!;
    expect(track).toBe(selected.video);
    expect(stream.getAudioTracks()).toEqual([selected.audio]);
    expect(binding.codecs).toEqual(['av1']);
    expect(canUseNativeNvenc(track)).toBe(false);
    expect(request).toHaveBeenCalledExactlyOnceWith(`http://127.0.0.1:${connection.port}/frames-http`, expect.objectContaining({
      body: '{"frameRate":60,"sourcePolicy":"single-active-monitor","gpuRtp":true}'
    }));
    await binding.setRawFrameRate?.(15);
    expect(selected.video.applyConstraints).toHaveBeenLastCalledWith({ frameRate: { ideal: 15, max: 15 } });
    await binding.setRawFrameRate?.('full');
    expect(selected.video.applyConstraints).toHaveBeenLastCalledWith({});
    h.stopFromHost();
    expect(binding.signal.aborted).toBe(true);
    expect(source.cancel).toHaveBeenCalledOnce();
    expect(getNativeRtpSource(track)).toBeUndefined();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('shares the selected window and audio without starting native monitor capture', async () => {
    const h = start('native');
    const selected = selectedScreen(true);
    vi.spyOn(selected.video, 'getSettings').mockReturnValue({ displaySurface: 'window' });
    const pick = vi.fn(async () => selected.stream);
    const stream = await captureWindowsPickerScreen(h.host, { video: true, audio: true }, { ...h, pick });
    expect(pick).toHaveBeenCalledOnce();
    expect(stream.getTracks()).toEqual([selected.video, selected.audio]);
    expect(h.requests).not.toHaveBeenCalled();
  });

  it('reuses the authorized browser screen if the native helper cannot capture the selected display', async () => {
    const h = start('browser');
    const selected = selectedScreen(true);
    const pick = vi.fn(async () => selected.stream);
    const pending = captureWindowsPickerScreen(h.host, { video: true, audio: true }, { ...h, pick });
    await vi.waitFor(() => expect(h.id()).toBeDefined());
    h.approve();
    expect(await pending).toBe(selected.stream);
    expect(pick).toHaveBeenCalledOnce();
    expect(h.open).not.toHaveBeenCalled();
    expect(selected.video.applyConstraints).toHaveBeenLastCalledWith({});
    expect(selected.video.stop).not.toHaveBeenCalled();
  });

  it('reuses the authorized browser screen and audio if the native connection fails before the first frame', async () => {
    const h = start('native');
    const selected = selectedScreen(true);
    const pending = captureWindowsPickerScreen(h.host, { video: true, audio: true }, { ...h, pick: async () => selected.stream });
    await vi.waitFor(() => expect(h.id()).toBeDefined());
    h.approve();
    await vi.waitFor(() => expect(h.createSocket).toHaveBeenCalledOnce());
    h.socket.dispatchEvent(new Event('error'));
    expect(await pending).toBe(selected.stream);
    expect(selected.video.stop).not.toHaveBeenCalled();
    expect(selected.audio?.stop).not.toHaveBeenCalled();
    expect(selected.video.applyConstraints).toHaveBeenLastCalledWith({});
    expect(h.requests).toHaveBeenLastCalledWith('capture.stop', { sessionId: h.id() }, expect.any(Object));
  });

  it('ends the whole selection if browser permission is revoked while native capture starts', async () => {
    const h = start('native');
    const selected = selectedScreen(true);
    const pending = captureWindowsPickerScreen(h.host, { video: true, audio: true }, { ...h, pick: async () => selected.stream });
    await vi.waitFor(() => expect(h.id()).toBeDefined());
    h.stopFromHost();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    h.approve();
    expect(h.open).not.toHaveBeenCalled();
    expect(selected.video.stop).toHaveBeenCalledOnce();
    expect(selected.audio?.stop).toHaveBeenCalledOnce();
  });

  it('does not start the helper if the original picker is cancelled', async () => {
    const h = start('native');
    const pick = vi.fn(async () => { throw new DOMException('Picker cancelled', 'NotAllowedError'); });
    await expect(captureWindowsPickerScreen(h.host, { video: true }, { ...h, pick })).rejects.toMatchObject({ name: 'NotAllowedError' });
    expect(h.requests).not.toHaveBeenCalled();
  });
});

function httpStream(parts: Uint8Array[]) {
  const cancel = vi.fn(); let index = 0;
  let source!: ReadableByteStreamController;
  const stream = new ReadableStream({ type: 'bytes',
    start(controller: ReadableByteStreamController) { source = controller; },
    pull(controller: ReadableByteStreamController) {
      if (index < parts.length) controller.enqueue(parts[index++].slice());
    }, cancel });
  return { response: new Response(stream), cancel, end: () => {
    source.close();
    source.byobRequest?.respond(0);
  } };
}
describe('personal Windows capture', () => {
  it.each([
    { hevcDataChannel: undefined, nvencPreview: undefined, encoderAvailable: false },
    { hevcDataChannel: true, nvencPreview: undefined, encoderAvailable: false },
    { hevcDataChannel: true, nvencPreview: true, encoderAvailable: false },
    { hevcDataChannel: true, nvencPreview: true, encoderAvailable: true }
  ] as const)('preserves the D3D11 lease with H.265 settings %j', async ({ hevcDataChannel, nvencPreview, encoderAvailable }) => {
    const carrier = nativeHarness();
    const raw = nativeHarness();
    const next = nativeHarness();
    const generate = vi.fn()
      .mockImplementationOnce(() => carrier.track)
      .mockImplementationOnce(() => Object.assign(raw.track, { writable: { getWriter: () => raw.writer } }))
      .mockImplementationOnce(() => Object.assign(next.track, { writable: { getWriter: () => next.writer } }));
    vi.stubGlobal('MediaStreamTrackGenerator', function () { return generate(); });
    vi.stubGlobal('MediaStream', class { constructor(private tracks: MediaStreamTrack[]) {} getVideoTracks() { return this.tracks; } });
    vi.stubGlobal('VideoFrame', class extends FakeVideoFrame {
      constructor(_bytes: BufferSource, init: VideoFrameBufferInit) { super(init.timestamp); }
    });
    function metadata(value: object): Uint8Array {
      const json = new TextEncoder().encode(JSON.stringify(value));
      const bytes = new Uint8Array(4 + json.length);
      new DataView(bytes.buffer).setUint32(0, json.length);
      bytes.set(json, 4);
      return bytes;
    }
    const statsId = 'b'.repeat(32);
    const gpu = httpStream([metadata({ ...JSON.parse(attestedFormat), format: 'D3D11',
      width: 1920, height: 1080, statsId, nvencPreview, nativeRtpCodecs: ['av1', 'h265', 'h264'] })]);
    const openPreview = () => httpStream([metadata(JSON.parse(attestedFormat)),
      new Uint8Array(packet(1, Math.floor(Date.now() * 1_000)))]);
    const preview = openPreview();
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(gpu.response);
    if (nvencPreview) {
      request.mockResolvedValueOnce(encoderAvailable ? httpStream([metadata({ ...JSON.parse(attestedFormat),
        width: 1920, height: 1080, statsId, nativeCodecs: ['h265'] })]).response : new Response(null, { status: 503 }));
    }
    request.mockResolvedValueOnce(preview.response).mockImplementationOnce(async () => openPreview().response);
    vi.stubGlobal('fetch', request);
    const grant = { accountId: 'account', deviceId: 'device', ticket: token, sessionId: 'personal' };
    const call = vi.fn(async () => ({ ...connection, mode: 'native', sessionId: grant.sessionId, personalGpuPreview: true }));
    const host = { platform: 'windows', request: call, subscribe: () => () => {} } as unknown as ClientHost;
    const abort = new AbortController();
    const stream = await capturePersonalWindowsScreen(host, grant, { video: { frameRate: 60 } }, abort.signal, hevcDataChannel);
    const track = stream.getVideoTracks()[0];
    try {
      const binding = getNativeRtpSource(track)!;
      expect(binding.codecs).toEqual(['av1', 'h265', 'h264']);
      expect(track.getSettings()).toMatchObject({ width: 1920, height: 1080, frameRate: 60, displaySurface: 'monitor' });
      expect(request).toHaveBeenCalledTimes(nvencPreview ? 2 : 1);
      expect(request).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:25191/frames-http', expect.objectContaining({
        body: '{"frameRate":60,"sourcePolicy":"single-active-monitor","gpuRtp":true}'
      }));
      if (nvencPreview) {
        expect(request).toHaveBeenNthCalledWith(2, `http://127.0.0.1:25191/capture-preview/${statsId}`, expect.objectContaining({
          body: '{"frameRate":60,"sourcePolicy":"single-active-monitor","nvencPreview":true}'
        }));
      }
      const nativeEncoder = getNativeNvencSource(track);
      expect(nativeEncoder?.codecs).toEqual(encoderAvailable ? ['h265'] : undefined);
      binding.releaseHevcDataChannel?.();
      if (nativeEncoder) expect(nativeEncoder.signal.aborted).toBe(true);
      expect(getNativeNvencSource(track)).toBeUndefined();
      expect(binding.signal.aborted).toBe(false);
      const fallback = binding.openBrowserVideo?.();
      expect(binding.openBrowserVideo?.()).toBe(fallback);
      expect(await fallback).toBe(raw.track);
      expect(raw.writer.write).toHaveBeenCalledOnce();
      expect(request).toHaveBeenLastCalledWith(`http://127.0.0.1:25191/capture-preview/${statsId}`, expect.objectContaining({
        body: '{"frameRate":60,"sourcePolicy":"single-active-monitor"}'
      }));
      // Chromium may discard a frame written before the browser sender is connected.
      await vi.waitFor(() => expect(raw.writer.write).toHaveBeenCalledTimes(2), { timeout: 3000 });
      preview.end();
      await vi.waitFor(() => expect(raw.stop).toHaveBeenCalledOnce());
      expect(getNativeRtpSource(track)).toBe(binding);
      expect(binding.signal.aborted).toBe(false);
      expect(call).not.toHaveBeenCalledWith('personal.stop', expect.anything(), expect.anything());
      expect(await binding.openBrowserVideo?.()).toBe(next.track);
    } finally { track.stop(); }
    expect(next.stop).toHaveBeenCalledOnce();
    expect(call).toHaveBeenLastCalledWith('personal.stop', { sessionId: 'personal' }, expect.any(Object));
  });
});

describe('native HTTP frame channel', () => {
  it('binds native RTP to the authenticated live capture capability', async () => {
    const h = nativeHarness(), statsId = '8'.repeat(32);
    const createRtpSocket = vi.fn(() => Object.assign(new EventTarget(), {
      readyState: 0, protocol: '', bufferedAmount: 0, send: vi.fn(), close: vi.fn()
    }));
    const pending = openNativeVideoTrack(connection, 60, { ...h.deps, createRtpSocket });
    h.socket.open();
    h.socket.message(JSON.stringify({ ...JSON.parse(format),
      statsId, nativeRtpCodecs: ['h264', 'av1', 'unsupported', 'av1'] }));
    h.socket.message(packet(1));
    const track = await pending;
    const binding = getNativeRtpSource(track)!;
    expect(binding.codecs).toEqual(['av1', 'h264']);
    expect(createRtpSocket).not.toHaveBeenCalled();
    binding.open();
    expect(createRtpSocket).toHaveBeenCalledWith(`ws://127.0.0.1:25191/rtp/${statsId}`, [NATIVE_RTP_PROTOCOL, `auth.${token}`]);
    track.stop();
    expect(binding.signal.aborted).toBe(true);
    expect(getNativeRtpSource(track)).toBeUndefined();
  });
  it('serializes authenticated raw rate changes for this capture and skips repeated requests', async () => {
    const h = nativeHarness(), statsId = 'c'.repeat(32);
    const metadata = new TextEncoder().encode(JSON.stringify({ ...JSON.parse(format), width: 16, height: 16,
      statsId, nativeCodecs: ['av1'], rawFrameRateControl: true }));
    const bytes = new Uint8Array(4 + metadata.length + 16 + 384);
    new DataView(bytes.buffer).setUint32(0, metadata.length);
    bytes.set(metadata, 4);
    bytes.set(new Uint8Array(packet(1)), metadata.length + 4);
    const source = httpStream([bytes]);
    let replyPreview!: (value: Response) => void;
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(source.response)
      .mockResolvedValueOnce(Response.json({}))
      .mockImplementationOnce(() => new Promise(resolve => { replyPreview = resolve; }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValue(new Response(null, { status: 204 }));
    const track = await openNativeVideoTrack(connection, 60, { ...h.deps, createSocket: undefined, fetch: request });
    const binding = getNativeNvencSource(track)!;
    try {
      const preview = binding.setRawFrameRate?.(15);
      await Promise.resolve();
      expect(binding.setRawFrameRate?.(15)).toBe(preview);
      expect(binding.setRawFrameRate?.(15)).toBe(preview);
      const full = binding.setRawFrameRate?.('full');
      const endpoint = `http://127.0.0.1:25191/capture-raw-rate/${statsId}?fps=`;
      expect(request).toHaveBeenLastCalledWith(endpoint + '15', expect.objectContaining({
        method: 'PUT', credentials: 'omit', redirect: 'error', headers: { Authorization: `Bearer ${token}` }
      }));
      replyPreview(new Response(null, { status: 204 }));
      await Promise.all([preview, full]);
      expect(request).toHaveBeenCalledTimes(5);
      await binding.setRawFrameRate?.('full');
      expect(request).toHaveBeenLastCalledWith(endpoint + 'full', expect.objectContaining({ method: 'PUT' }));
      expect(request).toHaveBeenCalledTimes(5);
    } finally { track.stop(); }
  });
  it('renews preview mode while it is wanted and cancels renewal on full-rate demand', async () => {
    const h = nativeHarness(), statsId = 'd'.repeat(32);
    const metadata = new TextEncoder().encode(JSON.stringify({ ...JSON.parse(format), width: 16, height: 16,
      statsId, nativeCodecs: ['av1'], rawFrameRateControl: true }));
    const bytes = new Uint8Array(4 + metadata.length + 16 + 384);
    new DataView(bytes.buffer).setUint32(0, metadata.length);
    bytes.set(metadata, 4);
    bytes.set(new Uint8Array(packet(1)), metadata.length + 4);
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(httpStream([bytes]).response)
      .mockResolvedValueOnce(Response.json({})).mockResolvedValue(new Response(null, { status: 204 }));
    const track = await openNativeVideoTrack(connection, 60, { ...h.deps, createSocket: undefined, fetch: request });
    const binding = getNativeNvencSource(track)!;
    vi.useFakeTimers();
    try {
      await binding.setRawFrameRate?.(15);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(request.mock.calls.filter(([url]) => String(url).endsWith('?fps=15'))).toHaveLength(2);
      await binding.setRawFrameRate?.('full');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(request.mock.calls.filter(([url]) => String(url).endsWith('?fps=15'))).toHaveLength(2);
    } finally { track.stop(); vi.useRealTimers(); }
  });
  it.each([
    { metadataFields: { nativeEncoder: 'h264_nvenc' }, expected: ['h264'], codec: 'h264' as const, query: '' },
    { metadataFields: { nativeEncoder: 'h264_nvenc', nativeCodecs: ['h264', 'av1'] },
      expected: ['av1', 'h264'], codec: 'av1' as const, query: '&codec=av1' },
    { metadataFields: { nativeCodecs: ['h265', 'future-codec', 'h265'] },
      expected: ['h265'], codec: 'h265' as const, query: '&codec=h265' }
  ])('binds the advertised $codec encoder to its live capture', async ({ metadataFields, expected, codec, query }) => {
    const h = nativeHarness(), statsId = 'a'.repeat(32);
    const metadata = new TextEncoder().encode(JSON.stringify({ ...JSON.parse(format), width: 16, height: 16,
      ...metadataFields, statsId }));
    const bytes = new Uint8Array(4 + metadata.length + 16 + 384);
    new DataView(bytes.buffer).setUint32(0, metadata.length);
    bytes.set(metadata, 4);
    bytes.set(new Uint8Array(packet(1)), metadata.length + 4);
    const source = httpStream([bytes]);
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(source.response)
      .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(new Response());
    const track = await openNativeVideoTrack(connection, 60, { ...h.deps, createSocket: undefined, fetch: request });
    expect(canUseNativeNvenc(track)).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    const binding = getNativeNvencSource(track)!;
    expect(binding.codecs).toEqual(expected);
    const absentCodec = expected.includes('h265') ? 'h264' : 'h265';
    await expect(binding.open(2_000_000, new AbortController().signal, absentCodec)).rejects.toThrow();
    await binding.open(2_000_000, new AbortController().signal, codec);
    expect(request).toHaveBeenLastCalledWith(`http://127.0.0.1:25191/nvenc/${statsId}?bitrate=2000000${query}`,
      expect.objectContaining({ method: 'GET', credentials: 'omit', redirect: 'error', headers: { Authorization: `Bearer ${token}` } }));
    track.stop();
    expect(binding.signal.aborted).toBe(true);
    expect(canUseNativeNvenc(track)).toBe(false);
  });
  it.each([{ statsId: 'broken', nativeEncoder: 'h264_nvenc' }, { statsId: 'a'.repeat(32), nativeEncoder: 'vp8' },
    { statsId: 'a'.repeat(32), nativeCodecs: 'av1' }, { statsId: 'a'.repeat(32), nativeCodecs: ['av01', {}] },
    { statsId: 'a'.repeat(32) }])('ignores unadvertised or malformed NVENC capabilities %j', async fields => {
    const h = nativeHarness(), pending = openNativeVideoTrack(connection, 60, h.deps);
    h.socket.open(); h.socket.message(JSON.stringify({ ...JSON.parse(format), width: 16, height: 16, ...fields }));
    const frame = new Uint8Array(16 + 384);
    frame.set(new Uint8Array(packet(1))); h.socket.message(frame.buffer);
    const track = await pending;
    registerNativeCaptureTrack(track);
    expect(canUseNativeNvenc(track)).toBe(false);
    track.stop();
  });
  it('invokes the browser fetch with its Window receiver', async () => {
    const encoded = new TextEncoder().encode(format); const bytes = new Uint8Array(4 + encoded.length + 28);
    new DataView(bytes.buffer).setUint32(0, encoded.length); bytes.set(encoded, 4); bytes.set(new Uint8Array(packet(1)), 4 + encoded.length);
    const source = httpStream([bytes]); const h = nativeHarness();
    const fetch = vi.fn(function(this: unknown) { expect(this).toBe(globalThis); return Promise.resolve(source.response); });
    vi.stubGlobal('fetch', fetch);
    const track = await openNativeVideoTrack(connection, 60, { ...h.deps, createSocket: undefined });
    track.stop(); expect(fetch).toHaveBeenCalledOnce();
  });
  it('authenticates a bounded streaming POST and assembles fragmented frames without losing their timestamps', async () => {
    const encoded = new TextEncoder().encode(format); const bytes = new Uint8Array(4 + encoded.length + 28);
    new DataView(bytes.buffer).setUint32(0, encoded.length); bytes.set(encoded, 4); bytes.set(new Uint8Array(packet(1)), 4 + encoded.length);
    const source = httpStream(Array.from({ length: Math.ceil(bytes.length / 7) }, (_, i) => bytes.slice(i * 7, i * 7 + 7)));
    const h = nativeHarness(); const request = vi.fn(async () => source.response);
    const track = await openNativeVideoTrack(connection, 60, { ...h.deps, createSocket: undefined, fetch: request });
    expect(request).toHaveBeenCalledWith('http://127.0.0.1:25191/frames-http', expect.objectContaining({
      method: 'POST', credentials: 'omit', body: '{"frameRate":60}',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    }));
    expect(h.writes[0].timestamp).toBe(1000); track.stop();
    expect(source.cancel).toHaveBeenCalledOnce();
  });
  it('reads counters with the stream capability when the helper advertises diagnostics', async () => {
    const statsId = 'b'.repeat(32);
    const encoded = new TextEncoder().encode(JSON.stringify({ ...JSON.parse(format), statsId }));
    const bytes = new Uint8Array(4 + encoded.length + 28);
    new DataView(bytes.buffer).setUint32(0, encoded.length);
    bytes.set(encoded, 4); bytes.set(new Uint8Array(packet(1)), 4 + encoded.length);
    const source = httpStream([bytes]); const h = nativeHarness();
    const counters = { type: 'stats', dxgiFrames: 120, filteredFrames: 60, capturedFrames: 60,
      sentFrames: 58, droppedFrames: 2, contentChangedFrames: 55 };
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(source.response).mockResolvedValueOnce(Response.json({ ...counters, at: 1234, ignored: token }));
    const track = await openNativeVideoTrack(connection, 60, { ...h.deps, createSocket: undefined, fetch: request });
    expect(request).toHaveBeenCalledWith(`http://127.0.0.1:25191/capture-stats/${statsId}`, expect.objectContaining({
      method: 'GET', credentials: 'omit', headers: { Authorization: `Bearer ${token}` }
    }));
    expect(getNativePacingStats(track)?.pipeline).toEqual({ at: 1234, counters });
    expect(request).toHaveBeenCalledTimes(2);
    const now = vi.spyOn(performance, 'now');
    let resolve!: (value: Response) => void;
    try {
      const start = performance.now() + 1000;
      now.mockReturnValue(start);
      request.mockReturnValueOnce(new Promise<Response>(r => { resolve = r; }));
      const first = readNativeDeliveryCounters(track);
      const second = readNativeDeliveryCounters(track);
      expect(first).toBe(second);
      resolve(Response.json({ ...counters, at: 2234 }));
      now.mockReturnValue(start + 250);
      expect(await first).toBeUndefined();
      expect(getNativePacingStats(track)?.pipeline?.at).toBe(2234);
      request.mockResolvedValueOnce(Response.json({ ...counters, at: 2500 }));
      expect((await readNativeDeliveryCounters(track))?.at).toBe(2500);
    } finally { now.mockRestore(); }
    track.stop();
    expect(source.cancel).toHaveBeenCalledOnce();
  });
  it('rejects oversized metadata before allocating a frame buffer', async () => {
    const prefix = new Uint8Array(4); new DataView(prefix.buffer).setUint32(0, 0xffffffff);
    const source = httpStream([prefix]); const h = nativeHarness();
    await expect(openNativeVideoTrack(connection, 60, { ...h.deps, createSocket: undefined, fetch: async () => source.response })).rejects.toBeInstanceOf(Error);
    expect(h.createFrame).not.toHaveBeenCalled(); expect(source.cancel).toHaveBeenCalledOnce();
  });
  it('reports unsupported source instead of telling the user to change network permissions', async () => {
    const h = nativeHarness();
    await expect(openNativeVideoTrack(connection, 60, { ...h.deps, createSocket: undefined, fetch: async () => new Response(null, { status: 422 }) }))
      .rejects.toMatchObject({ code: 'unsupported-source' });
  });
});

describe('native video track lifetime', () => {
  it('transfers the generator writable and waits for worker delivery before becoming ready', async () => {
    const h = nativeHarness(), worker = new FakeFrameWorker();
    const writable = { getWriter: vi.fn(() => h.writer) };
    vi.stubGlobal('crossOriginIsolated', true); vi.stubGlobal('Worker', function () { return worker; });
    vi.stubGlobal('MediaStreamTrackGenerator', function () { return Object.assign(h.track, { writable }); });
    let ready = false;
    const pending = openNativeVideoTrack(connection, 60, { ...h.deps, createTrackWriter: undefined }).then(track => { ready = true; return track; });
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'init', writable, frameRate: 60 }), [writable]));
    worker.message({ type: 'ready' });
    await vi.waitFor(() => expect(h.createSocket).toHaveBeenCalledOnce());
    h.socket.open(); h.socket.message(format); h.socket.message(packet(1));
    const sent = worker.postMessage.mock.calls.find(([message]) => message.type === 'frame')![0];
    worker.message({ type: 'ack', id: sent.id, stats: { queuedFrames: 1, submittedFrames: 0, droppedFrames: 0 } });
    await Promise.resolve(); expect(ready).toBe(false); expect(writable.getWriter).not.toHaveBeenCalled();
    worker.message({ type: 'delivered', stats: { queuedFrames: 0, submittedFrames: 1, droppedFrames: 0 } });
    const track = await pending;
    expect(getNativePacingStats(track)).toMatchObject({ mode: 'worker', submittedFrames: 1 });
    track.stop(); worker.message({ type: 'stopped' });
    expect(worker.terminate).toHaveBeenCalledOnce(); expect(h.stop).toHaveBeenCalledOnce();
  });

  it('falls back to a fresh local generator if worker initialization fails after transfer', async () => {
    const h = nativeHarness(), worker = new FakeFrameWorker(), abandonedStop = vi.fn();
    const abandoned = Object.assign(new EventTarget(), { stop: abandonedStop, writable: { getWriter: vi.fn() } });
    const createGenerator = vi.fn().mockReturnValueOnce(abandoned).mockReturnValueOnce(Object.assign(h.track, { writable: { getWriter: () => h.writer } }));
    vi.stubGlobal('crossOriginIsolated', true); vi.stubGlobal('Worker', function () { return worker; });
    vi.stubGlobal('MediaStreamTrackGenerator', function () { return createGenerator(); });
    const pending = openNativeVideoTrack(connection, 60, { ...h.deps, createTrackWriter: undefined });
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalled());
    worker.message({ type: 'error', message: 'cannot acquire transferred writer' });
    await vi.waitFor(() => expect(h.createSocket).toHaveBeenCalledOnce());
    h.socket.open(); h.socket.message(format); h.socket.message(packet(1)); const track = await pending;
    expect(abandonedStop).toHaveBeenCalledOnce(); expect(createGenerator).toHaveBeenCalledTimes(2);
    expect(getNativePacingStats(track)).toMatchObject({ mode: 'local', fallbackReason: expect.stringContaining('cannot acquire') });
    track.stop(); worker.message({ type: 'stopped' });
  });

  it('aborts worker startup before opening native capture and never creates a fallback after cancellation', async () => {
    vi.useFakeTimers(); const h = nativeHarness(), worker = new FakeFrameWorker(), abort = new AbortController();
    const writable = { getWriter: vi.fn(() => h.writer) };
    const createGenerator = vi.fn(() => Object.assign(h.track, { writable }));
    vi.stubGlobal('crossOriginIsolated', true); vi.stubGlobal('Worker', function () { return worker; });
    vi.stubGlobal('MediaStreamTrackGenerator', function () { return createGenerator(); });
    const pending = openNativeVideoTrack(connection, 60, { ...h.deps, createTrackWriter: undefined, signal: abort.signal }).catch(error => error);
    expect(worker.postMessage).toHaveBeenCalled(); abort.abort();
    expect(await pending).toMatchObject({ name: 'AbortError' });
    worker.message({ type: 'ready' }); await vi.advanceTimersByTimeAsync(250);
    expect(worker.terminate).toHaveBeenCalledOnce(); expect(createGenerator).toHaveBeenCalledOnce();
    expect(h.stop).toHaveBeenCalledOnce(); expect(h.createSocket).not.toHaveBeenCalled(); expect(writable.getWriter).not.toHaveBeenCalled();
  });

  it('uses explicit local fallback when shared memory is not isolated', async () => {
    const h = nativeHarness(); const createWorker = vi.fn();
    vi.stubGlobal('crossOriginIsolated', false); vi.stubGlobal('Worker', createWorker);
    vi.stubGlobal('MediaStreamTrackGenerator', function () { return Object.assign(h.track, { writable: { getWriter: () => h.writer } }); });
    const pending = openNativeVideoTrack(connection, 60, { ...h.deps, createTrackWriter: undefined });
    h.socket.open(); h.socket.message(format); h.socket.message(packet(1)); const track = await pending;
    expect(createWorker).not.toHaveBeenCalled();
    expect(getNativePacingStats(track)).toMatchObject({ mode: 'local', scheduler: 'timer', fallbackReason: expect.stringContaining('unavailable') });
    track.stop(); expect(h.writer.close).toHaveBeenCalledOnce();
  });

  it('does not impose browser minimum-frame refresh on native source frames', async () => {
    const h = nativeHarness(); const pending = openNativeVideoTrack(connection, 60, h.deps);
    h.socket.open(); h.socket.message(format); h.socket.message(packet(1)); const track = await pending;
    const stream = { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] } as unknown as MediaStream;
    const controller = createScreenShareController({ requestGrant: async () => {}, releaseGrant: async () => {},
      getDisplayMedia: async () => stream, publisher: { publish: async () => {}, release: async () => {} } });
    await controller.start('h264', 20_000_000, 'motion');
    expect(h.track.applyConstraints).not.toHaveBeenCalledWith(expect.objectContaining({ frameRate: expect.anything() }));
    await controller.stop();
  });
  it('authenticates loopback, waits for a real frame, and stops capture when the track is stopped', async () => {
    const h = nativeHarness();
    let ready = false;
    const pending = openNativeVideoTrack(connection, 60, h.deps).then(track => { ready = true; return track; });
    expect(h.createSocket).toHaveBeenCalledWith('ws://127.0.0.1:25191/frames', ['babagan-native-v1', `auth.${token}`]);
    h.socket.open(); expect(h.socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'start', frameRate: 60 }));
    h.socket.message(format); await Promise.resolve(); expect(ready).toBe(false);
    h.socket.message(packet(1)); const track = await pending;
    expect(h.writes[0].timestamp).toBe(1000);
    expect(h.frames[0].close).toHaveBeenCalledOnce();
    track.stop(); track.stop();
    expect(h.socket.close).toHaveBeenCalledOnce();
    expect(h.writer.close).toHaveBeenCalledOnce();
  });
  it('rejects invalid dimensions before creating frames', async () => {
    const h = nativeHarness();
    const pending = openNativeVideoTrack(connection, 60, h.deps).catch(error => error);
    h.socket.open(); h.socket.message(JSON.stringify({ type: 'format', format: 'I420', width: 999999, height: 1080, frameRate: 60 }));
    expect(await pending).toBeInstanceOf(Error); expect(h.createFrame).not.toHaveBeenCalled(); expect(h.socket.close).toHaveBeenCalledOnce();
  });
  it('rejects malformed payloads and stale timestamps instead of publishing corrupt frames', async () => {
    const h = nativeHarness(); const pending = openNativeVideoTrack(connection, 60, h.deps).catch(error => error);
    h.socket.open(); h.socket.message(format); h.socket.message(new ArrayBuffer(20));
    expect(await pending).toBeInstanceOf(Error); expect(h.createFrame).not.toHaveBeenCalled();
  });
  it('releases resources when helper startup times out', async () => {
    vi.useFakeTimers(); const h = nativeHarness(); const pending = openNativeVideoTrack(connection, 60, h.deps).catch(error => error);
    h.socket.open(); await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toBeInstanceOf(Error); expect(h.socket.close).toHaveBeenCalledOnce(); expect(h.stop).toHaveBeenCalledOnce();
  });
  it('signals ended if the helper disconnects during publication', async () => {
    const h = nativeHarness(); const pending = openNativeVideoTrack(connection, 60, h.deps);
    h.socket.open(); h.socket.message(format); h.socket.message(packet(1)); const track = await pending;
    const ended = vi.fn(); track.addEventListener('ended', ended); h.socket.dispatchEvent(new Event('close'));
    expect(ended).toHaveBeenCalledOnce(); expect(h.stop).toHaveBeenCalledOnce();
  });
});

class FakeFrameWorker extends EventTarget {
  postMessage = vi.fn<(message: { type: string; id?: number; [key: string]: unknown }, transfers?: unknown[]) => void>();
  terminate = vi.fn();
  message(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data })); }
}

describe('native source selection', () => {
  it.each(['window', 'browser', undefined])('rejects non-monitor picker sources before contacting the helper: %s', async displaySurface => {
    const selected = selectedScreen(false, 'screen:4:0');
    selected.video.getSettings = () => ({ displaySurface, deviceId: 'screen:4:0' });
    const open = vi.fn();
    await expect(captureNativeScreen(connection, { video: true }, { capture: async () => selected.stream, open })).rejects.toBeInstanceOf(Error);
    expect(open).not.toHaveBeenCalled(); expect(selected.video.stop).toHaveBeenCalledOnce();
  });
  it('keeps the authorized browser video and audio when the local assistant is offline', async () => {
    const selected = selectedScreen(true);
    const originalConstraints = { frameRate: { ideal: 60 }, width: { max: 1920 } };
    Object.assign(selected.video, { getConstraints: () => originalConstraints });
    const onBrowserFallback = vi.fn();
    const open = vi.fn(async () => { throw new NativeCaptureError('unavailable', 'Connection refused.'); });

    const stream = await captureNativeScreen(connection, { video: { frameRate: 60 }, audio: true }, {
      capture: async () => selected.stream, open, onBrowserFallback
    });

    expect(stream).toBe(selected.stream);
    expect(stream.getVideoTracks()).toEqual([selected.video]);
    expect(stream.getAudioTracks()).toEqual([selected.audio]);
    expect(selected.video.applyConstraints).toHaveBeenNthCalledWith(1, { frameRate: { ideal: 1, max: 1 } });
    expect(selected.video.applyConstraints).toHaveBeenNthCalledWith(2, originalConstraints);
    expect(selected.video.stop).not.toHaveBeenCalled();
    expect(selected.audio?.stop).not.toHaveBeenCalled();
    expect(onBrowserFallback).toHaveBeenCalledOnce();
  });

  it.each([false, true])('honors stopping at browser capture restoration (restoration settled: %s)', async settled => {
    const selected = selectedScreen(true);
    const abort = new AbortController();
    const restoring = Promise.withResolvers<void>();
    const onBrowserFallback = vi.fn();
    selected.video.applyConstraints.mockResolvedValueOnce(undefined).mockReturnValueOnce(restoring.promise);
    const pending = captureNativeScreen(connection, { video: true }, {
      capture: async () => selected.stream, signal: abort.signal, onBrowserFallback,
      open: async () => { throw new NativeCaptureError('unavailable', 'Connection refused.'); }
    }).catch(error => error);

    await vi.waitFor(() => expect(selected.video.applyConstraints).toHaveBeenCalledTimes(2), { timeout: 400 });
    if (settled) {
      restoring.resolve();
      // Abort after the restoration promise settles and before the fallback continues.
      queueMicrotask(() => queueMicrotask(() => abort.abort()));
    } else {
      abort.abort();
    }
    expect(await pending).toMatchObject({ name: 'AbortError' });
    expect(selected.video.stop).toHaveBeenCalledOnce();
    expect(selected.audio?.stop).toHaveBeenCalledOnce();
    expect(onBrowserFallback).not.toHaveBeenCalled();
    restoring.resolve();
  });

  it.each(['protocol', 'unsupported-source'] as const)('preserves the %s error even when fallback is enabled', async code => {
    const selected = selectedScreen(true);
    const onBrowserFallback = vi.fn();
    await expect(captureNativeScreen(connection, { video: true }, {
      capture: async () => selected.stream, onBrowserFallback,
      open: async () => { throw new NativeCaptureError(code, 'Invalid native capture.'); }
    })).rejects.toMatchObject({ code });
    expect(onBrowserFallback).not.toHaveBeenCalled();
    expect(selected.video.stop).toHaveBeenCalledOnce();
    expect(selected.audio?.stop).toHaveBeenCalledOnce();
  });

  it('does not reuse provenance from a closed native session', async () => {
    const h = nativeHarness();
    const first = openNativeVideoTrack(connection, 60, { ...h.deps, sourcePolicy: 'single-active-monitor' });
    h.socket.open(); h.socket.message(attestedFormat); h.socket.message(packet(1));
    const track = await first; track.stop();
    const selected = selectedScreen(false, 'screen:4:0');
    await expect(captureNativeScreen(connection, { video: true }, { capture: async () => selected.stream, open: async () => track }))
      .rejects.toBeInstanceOf(Error);
    expect(selected.video.stop).toHaveBeenCalledOnce();
  });
  it('cancels an opaque-monitor request while its provenance is pending and ignores late frames', async () => {
    const selected = selectedScreen(false, 'screen:4:0'), h = nativeHarness();
    const pending = captureNativeScreen(connection, { video: { frameRate: 60 } }, { capture: async () => selected.stream,
      open: (config, rate, deps) => openNativeVideoTrack(config, rate, { ...h.deps, ...deps }) }).catch(error => error);
    await vi.waitFor(() => expect(h.createSocket).toHaveBeenCalledOnce()); h.socket.open();
    selected.video.dispatchEvent(new Event('ended'));
    h.socket.message(attestedFormat); h.socket.message(packet(1));
    expect(await pending).toMatchObject({ name: 'AbortError' });
    expect(h.createFrame).not.toHaveBeenCalled(); expect(h.stop).toHaveBeenCalledOnce(); expect(h.socket.close).toHaveBeenCalledOnce();
  });
  it.each(['http', 'websocket'])('replaces a document-specific monitor ID only with authenticated provenance (%s)', async transport => {
    const selected = selectedScreen(true, 'screen:4:0'); const h = nativeHarness();
    const encoded = new TextEncoder().encode(attestedFormat), bytes = new Uint8Array(4 + encoded.length + 28);
    new DataView(bytes.buffer).setUint32(0, encoded.length); bytes.set(encoded, 4); bytes.set(new Uint8Array(packet(1)), 4 + encoded.length);
    const source = httpStream([bytes]); const request = vi.fn(async () => source.response);
    const pending = captureNativeScreen(connection, { video: { frameRate: 60 } }, {
      capture: async () => selected.stream,
      open: (config, rate, deps) => openNativeVideoTrack(config, rate, { ...h.deps, ...deps,
        ...(transport === 'http' ? { createSocket: undefined, fetch: request } : {}) })
    }).catch(error => error);
    if (transport === 'websocket') {
      await vi.waitFor(() => expect(h.createSocket).toHaveBeenCalledOnce());
      h.socket.open(); expect(h.socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'start', frameRate: 60, sourcePolicy: 'single-active-monitor' }));
      h.socket.message(attestedFormat); h.socket.message(packet(1));
    }
    const stream = await pending as MediaStream;
    expect(stream).toBe(selected.stream);
    if (transport === 'http') expect(request).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ body: '{"frameRate":60,"sourcePolicy":"single-active-monitor"}' }));
    expect(stream.getVideoTracks()[0].getSettings()).toMatchObject({ displaySurface: 'monitor', deviceId: 'screen:4:0' });
    selected.video.dispatchEvent(new Event('ended'));
    expect(h.stop).toHaveBeenCalledOnce(); expect(selected.video.stop).toHaveBeenCalledOnce();
  });
  it.each([undefined, { ...sourceProof, activeDisplayCount: 2 }, { ...sourceProof, outputIndex: 1 }, { ...sourceProof, kind: 'window' }])('stops before allocating or publishing a frame when required provenance is missing or invalid: %j', async source => {
      const selected = selectedScreen(false, 'document-opaque-id'); const h = nativeHarness();
      const pending = captureNativeScreen(connection, { video: { frameRate: 60 } }, { capture: async () => selected.stream,
        open: (config, rate, deps) => openNativeVideoTrack(config, rate, { ...h.deps, ...deps }) }).catch(error => error);
      await vi.waitFor(() => expect(h.createSocket).toHaveBeenCalledOnce()); h.socket.open();
      h.socket.message(JSON.stringify({ ...JSON.parse(format), ...(source ? { source } : {}) })); h.socket.message(packet(1));
      expect(await pending).toBeInstanceOf(Error); expect(h.createFrame).not.toHaveBeenCalled(); expect(h.stop).toHaveBeenCalledOnce(); expect(selected.video.stop).toHaveBeenCalledOnce();
    });
  it.each([undefined, { ...sourceProof, activeDisplayCount: 2 }])('also rejects missing or invalid provenance in the HTTP metadata header: %j', async proof => {
    const selected = selectedScreen(false, 'screen:4:0'), h = nativeHarness();
    const encoded = new TextEncoder().encode(JSON.stringify({ ...JSON.parse(format), source: proof }));
    const bytes = new Uint8Array(4 + encoded.length + 28);
    new DataView(bytes.buffer).setUint32(0, encoded.length); bytes.set(encoded, 4); bytes.set(new Uint8Array(packet(1)), 4 + encoded.length);
    const response = httpStream([bytes]);
    await expect(captureNativeScreen(connection, { video: { frameRate: 60 } }, { capture: async () => selected.stream,
      open: (config, rate, deps) => openNativeVideoTrack(config, rate, { ...h.deps, ...deps, createSocket: undefined, fetch: async () => response.response }) }))
      .rejects.toBeInstanceOf(Error);
    expect(h.createFrame).not.toHaveBeenCalled(); expect(h.stop).toHaveBeenCalledOnce(); expect(response.cancel).toHaveBeenCalledOnce();
    expect(selected.video.stop).toHaveBeenCalledOnce();
  });
  it('does not retry an old helper rejection with a less restrictive legacy request', async () => {
    const selected = selectedScreen(false, 'document-opaque-id'), h = nativeHarness();
    const request = vi.fn<typeof fetch>(async () => new Response(null, { status: 400 }));
    await expect(captureNativeScreen(connection, { video: { frameRate: 60 } }, { capture: async () => selected.stream,
      open: (config, rate, deps) => openNativeVideoTrack(config, rate, { ...h.deps, ...deps, createSocket: undefined, fetch: request }) })).rejects.toBeInstanceOf(Error);
    expect(request).toHaveBeenCalledOnce(); expect(JSON.parse(request.mock.calls[0][1]!.body as string).sourcePolicy).toBe('single-active-monitor');
    expect(h.createFrame).not.toHaveBeenCalled(); expect(h.stop).toHaveBeenCalledOnce(); expect(selected.video.stop).toHaveBeenCalledOnce();
  });
  it('reports an old WebSocket helper policy rejection without retrying legacy capture', async () => {
    const selected = selectedScreen(false, 'screen:4:0'), h = nativeHarness();
    const pending = captureNativeScreen(connection, { video: { frameRate: 60 } }, { capture: async () => selected.stream,
      open: (config, rate, deps) => openNativeVideoTrack(config, rate, { ...h.deps, ...deps }) }).catch(error => error);
    await vi.waitFor(() => expect(h.createSocket).toHaveBeenCalledOnce()); h.socket.open();
    h.socket.message(JSON.stringify({ type: 'error', code: 'invalid_control' }));
    expect(await pending).toMatchObject({ code: 'unsupported-source' });
    expect(h.socket.send.mock.calls.map(([value]) => JSON.parse(value).type)).toEqual(['start', 'stop']);
    expect(h.createFrame).not.toHaveBeenCalled(); expect(selected.video.stop).toHaveBeenCalledOnce();
  });
  it('replaces only a verified primary screen video and preserves selected computer audio', async () => {
    const video = Object.assign(new EventTarget(), { kind: 'video', stop: vi.fn(), getSettings: () => ({ displaySurface: 'monitor', deviceId: 'screen:0:0', width: 2560, height: 1440 }) });
    const audio = { kind: 'audio', stop: vi.fn() }; const native = Object.assign(new EventTarget(), { kind: 'video', stop: vi.fn(), getSettings: () => ({ width: 1920, height: 1080 }) });
    const tracks: unknown[] = [video, audio]; const stream = { getVideoTracks: () => [video], getTracks: () => tracks,
      removeTrack: (t: unknown) => tracks.splice(tracks.indexOf(t), 1), addTrack: (t: unknown) => tracks.push(t) } as unknown as MediaStream;
    const open = vi.fn(async () => native as unknown as MediaStreamTrack);
    const result = await captureNativeScreen(connection, { video: { frameRate: { ideal: 60 } }, audio: true }, { capture: async () => stream, open });
    expect(result).toBe(stream); expect(tracks).toEqual([audio, native]); expect(video.stop).not.toHaveBeenCalled(); expect(audio.stop).not.toHaveBeenCalled();
    expect(native.getSettings()).toMatchObject({ displaySurface: 'monitor', deviceId: 'screen:0:0', width: 1920, height: 1080 });
  });
  it('never trusts copied getSettings fields as proof for a different source identifier', async () => {
    const video = Object.assign(new EventTarget(), { stop: vi.fn(), getSettings: () => ({ displaySurface: 'monitor', deviceId: 'screen:1:0' }) });
    const stream = { getVideoTracks: () => [video], getTracks: () => [video] } as unknown as MediaStream;
    const native = Object.assign(new EventTarget(), { stop: vi.fn(), getSettings: () => ({ ...sourceProof, displaySurface: 'monitor' }) });
    const open = vi.fn(async () => native as unknown as MediaStreamTrack);
    await expect(captureNativeScreen(connection, { video: true }, { capture: async () => stream, open })).rejects.toThrow();
    expect(open).toHaveBeenCalledOnce(); expect(native.stop).toHaveBeenCalledOnce(); expect(video.stop).toHaveBeenCalledOnce();
  });

  it.each([false, true])('keeps browser revocation connected after native replacement (audio: %s)', async withAudio => {
    const selected = selectedScreen(withAudio); const h = nativeHarness();
    const pending = captureNativeScreen(connection, { video: { frameRate: 60 } }, {
      capture: async () => selected.stream,
      open: (config, rate, deps) => openNativeVideoTrack(config, rate, { ...h.deps, ...deps })
    });
    await vi.waitFor(() => expect(h.createSocket).toHaveBeenCalledOnce());
    h.socket.open(); h.socket.message(format); h.socket.message(packet(1));
    const stream = await pending; const native = stream.getVideoTracks()[0]; const ended = vi.fn(); native.addEventListener('ended', ended);
    expect(selected.video.stop).not.toHaveBeenCalled();
    expect(selected.video.applyConstraints).toHaveBeenCalledWith({ frameRate: { ideal: 1, max: 1 } });
    expect(stream.getVideoTracks()).toEqual([native]);
    expect(stream.getTracks()).not.toContain(selected.video);
    selected.video.dispatchEvent(new Event('ended'));
    expect(ended).toHaveBeenCalledOnce(); expect(h.socket.close).toHaveBeenCalledOnce();
    native.stop(); native.stop();
    expect(selected.video.stop).toHaveBeenCalledOnce(); expect(h.stop).toHaveBeenCalledOnce();
  });

  it('stops and detaches the permission sentinel when native capture ends', async () => {
    const selected = selectedScreen(false); const h = nativeHarness();
    const pending = captureNativeScreen(connection, { video: { frameRate: 60 } }, {
      capture: async () => selected.stream, open: (config, rate, deps) => openNativeVideoTrack(config, rate, { ...h.deps, ...deps })
    });
    await vi.waitFor(() => expect(h.createSocket).toHaveBeenCalledOnce());
    h.socket.open(); h.socket.message(format); h.socket.message(packet(1));
    const stream = await pending;
    h.socket.dispatchEvent(new Event('close'));
    stream.getVideoTracks()[0].stop();
    selected.video.dispatchEvent(new Event('ended'));
    expect(selected.video.stop).toHaveBeenCalledOnce(); expect(h.stop).toHaveBeenCalledOnce();
  });

  it('rejects a browser source that already ended before starting native capture', async () => {
    const selected = selectedScreen(true); selected.video.readyState = 'ended'; const open = vi.fn();
    await expect(captureNativeScreen(connection, { video: true }, { capture: async () => selected.stream, open })).rejects.toMatchObject({ name: 'AbortError' });
    expect(open).not.toHaveBeenCalled(); expect(selected.audio?.stop).toHaveBeenCalledOnce();
  });
});

function selectedScreen(withAudio: boolean, deviceId = 'screen:0:0') {
  const video = Object.assign(new EventTarget(), { kind: 'video', readyState: 'live', stop: vi.fn(),
    applyConstraints: vi.fn(async () => {}), getSettings: (): MediaTrackSettings => ({ displaySurface: 'monitor', deviceId }) });
  const audio = withAudio ? { kind: 'audio', stop: vi.fn() } : undefined;
  const tracks = [video, ...(audio ? [audio] : [])] as unknown as MediaStreamTrack[];
  const stream = { getTracks: () => tracks, getVideoTracks: () => tracks.filter(t => t.kind === 'video'),
    getAudioTracks: () => tracks.filter(t => t.kind === 'audio'),
    removeTrack: (track: MediaStreamTrack) => tracks.splice(tracks.indexOf(track), 1), addTrack: (track: MediaStreamTrack) => tracks.push(track) } as unknown as MediaStream;
  return { stream, video, audio };
}
