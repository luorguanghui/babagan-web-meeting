import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { NATIVE_CAPTURE_PROTOCOL, NATIVE_RTP_PROTOCOL, P2P_MESSAGE_MAX_BYTES,
  type NativeCaptureGpuFormat, type NativeVideoCodec } from '@meeting/contracts';
import { isValidSecureCaptureConfig, type CaptureSession, type CaptureSpawner, type SecureCaptureConfig } from './capture.js';
import { createRecoveringCaptureSession as createCaptureSession, type CaptureDiagnostic } from './capture-recovery.js';
import { FrameSender } from './frame-sender.js';
import { sendControl as send } from './control-sender.js';
import { HttpCaptureError, httpFrameTransport, readHttpStart, writeHttpError, writeHttpFormat } from './http-stream.js';
import { CaptureNvencStreams, probeNvencCodecs, type probeNvenc } from './nvenc-http.js';
import type { createNvencEncoder } from './nvenc.js';
import { CaptureGstreamerRtpSessions, createGstreamerRtpRuntime, type NativeRtpRuntime } from './gstreamer-rtp.js';
import { captureOutputSize, getWindowsGpuMonitor, type GpuMonitor } from './gpu-capture.js';

export const PREFERRED_NATIVE_CAPTURE_PORT = 6851;

export interface NativeCaptureServerOptions {
  ffmpeg?: string;
  origin?: string;
  preferredPort?: number;
  requireDesktopGrant?: boolean;
  spawnProcess?: CaptureSpawner;
  probeNvenc?: typeof probeNvenc;
  createEncoder?: typeof createNvencEncoder;
  gstreamerRtp?: NativeRtpRuntime;
  startupTimeoutMs?: number;
  statsIntervalMs?: number;
  getActiveDisplayCount?: () => Promise<number>;
  getGpuMonitor?: () => Promise<GpuMonitor | undefined>;
  getDesktopAvailability?: () => Promise<boolean>;
  onDiagnostic?: (event: CaptureDiagnostic) => void;
  onActivity?: (captureActive: boolean, sessionId?: string) => void;
}
export interface NativeCaptureServer {
  port: number;
  token?: string;
  origin: string;
  launchUrl: string;
  closed: Promise<void>;
  close(): Promise<void>;
  grantCapture(sessionId: string, allowRelayControl?: boolean): string | undefined;
  revokeCapture(sessionId: string): void;
  setSecureCaptureConfig(config: SecureCaptureConfig | undefined): void;
}
export function validateOrigin(origin: string): string {
  let parsed: URL;
  try { parsed = new URL(origin); }
  catch { throw new Error('Invalid native capture origin'); }
  const localHttp = parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
  if (parsed.origin !== origin || parsed.username || parsed.password || (parsed.protocol !== 'https:' && !localHttp)) {
    throw new Error('Native capture origin must be an exact HTTPS origin or a local HTTP origin');
  }
  return origin;
}

export function isDesktopCaptureSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

function matchesCapability(supplied: Buffer, expected: Buffer | undefined): boolean {
  return expected !== undefined && supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

interface DesktopCaptureAuthorization { sessionId: string; bearer: Buffer }
interface PendingDesktopGrant extends DesktopCaptureAuthorization {
  allowRelayControl: boolean;
  deadline: number;
  expiry: ReturnType<typeof setTimeout>;
  retriedRtpProbe?: boolean;
}

export async function createNativeCaptureServer(options: NativeCaptureServerOptions = {}): Promise<NativeCaptureServer> {
  const origin = validateOrigin(options.origin ?? 'https://meet.babagan.cloud');
  for (const value of [options.startupTimeoutMs, options.statsIntervalMs]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647)) throw new Error('Invalid native capture timeout');
  }
  const ffmpeg = options.ffmpeg ?? process.env.BABAGAN_FFMPEG ?? 'ffmpeg';
  if (!ffmpeg || ffmpeg.includes('\0')) throw new Error('Invalid FFmpeg executable');
  const requireDesktopGrant = options.requireDesktopGrant === true;
  const token = requireDesktopGrant ? undefined : randomBytes(32).toString('base64url');
  const capability = token ? Buffer.from(`auth.${token}`) : undefined;
  const legacyBearer = token ? Buffer.from(`Bearer ${token}`) : undefined;
  const probeController = new AbortController();
  const gstreamer = requireDesktopGrant ? options.gstreamerRtp ?? createGstreamerRtpRuntime() : undefined;
  const getGpuMonitor = options.getGpuMonitor ?? getWindowsGpuMonitor;
  const countSelectedMonitor = async (monitor: GpuMonitor) => {
    const current = await getGpuMonitor();
    return current?.handle === monitor.handle && current.width === monitor.width && current.height === monitor.height ? 1 : 0;
  };
  let rtpProbeNeedsRefresh = false;
  const probeRtp = () => {
    rtpProbeNeedsRefresh = false;
    return Promise.resolve().then(() => gstreamer?.probe(probeController.signal)).catch(() => undefined).then(codecs => {
      rtpProbeNeedsRefresh = gstreamer !== undefined && !codecs?.gpuCodecs.length;
      return codecs;
    });
  };
  let rtpCapability = probeRtp();
  let nvencCapability: Promise<NativeVideoCodec[]> | undefined;
  let pendingDesktopGrant: PendingDesktopGrant | undefined;
  let secureCaptureConfig: SecureCaptureConfig | undefined;
  const setSecureCaptureConfig = (config: SecureCaptureConfig | undefined) => {
    secureCaptureConfig = isValidSecureCaptureConfig(config) ? { pipe: config.pipe, token: config.token } : undefined;
  };
  const clearGrant = () => {
    clearTimeout(pendingDesktopGrant?.expiry);
    pendingDesktopGrant = undefined;
  };
  const currentGrant = () => {
    if (pendingDesktopGrant && performance.now() >= pendingDesktopGrant.deadline) clearGrant();
    return pendingDesktopGrant;
  };
  const http = createServer({ maxHeaderSize: 8192 }, (request, response) => {
    const rejectRequest = (status: number, code: string, message: string) => {
      response.once('finish', () => request.destroy());
      writeHttpError(response, status, code, message);
    };
    const statsId = /^\/capture-stats\/([a-f0-9]{32})$/.exec(request.url ?? '')?.[1];
    const nvenc = /^\/nvenc\/([a-f0-9]{32})\?bitrate=([0-9]{1,8})(?:&codec=(av1|h265|h264))?$/.exec(request.url ?? '');
    const rawRate = /^\/capture-raw-rate\/([a-f0-9]{32})\?fps=(15|full)$/.exec(request.url ?? '');
    const previewId = /^\/capture-preview\/([a-f0-9]{32})$/.exec(request.url ?? '')?.[1];
    const captureId = statsId ?? nvenc?.[1] ?? rawRate?.[1] ?? previewId;
    if (closing || (request.url !== '/frames-http' && !captureId) || request.headers.origin !== origin) {
      rejectRequest(403, 'unauthorized', 'Native capture request is not authorized.'); return;
    }
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
    const method = rawRate ? 'PUT' : captureId && !previewId ? 'GET' : 'POST';
    const allowedHeaders = method === 'POST' ? 'authorization,content-type' : 'authorization';
    if (request.method === 'OPTIONS') {
      const headers = (request.headers['access-control-request-headers'] ?? '').toLowerCase().split(',').map((header) => header.trim()).sort();
      if (request.headers['access-control-request-method'] !== method || headers.join(',') !== allowedHeaders) {
        rejectRequest(403, 'unauthorized', 'Native capture preflight is not allowed.'); return;
      }
      response.writeHead(204, { 'Access-Control-Allow-Methods': method, 'Access-Control-Allow-Headers': headers.join(', '),
        'Vary': 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers', 'Cache-Control': 'no-store' });
      response.end(); return;
    }
    const supplied = Buffer.from(request.headers.authorization ?? '');
    const grant = captureId ? undefined : currentGrant();
    const bearer = captureId ? owner?.desktopAuthorization?.bearer ?? legacyBearer : grant?.bearer ?? legacyBearer;
    if (request.method !== method || !matchesCapability(supplied, bearer)) {
      rejectRequest(403, 'unauthorized', 'Native capture request is not authorized.'); return;
    }
    if (method === 'POST' && !/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '')) {
      rejectRequest(415, 'invalid_control', 'Native capture requires application/json.'); return;
    }
    if (captureId) {
      const stats = owner?.httpStats;
      if (stats?.id !== captureId || stats.response.destroyed || stats.response.writableEnded) {
        writeHttpError(response, 404, 'capture_inactive', 'Native capture is no longer available.'); return;
      }
      if (previewId) {
        if (owner?.openPreview) void owner.openPreview(request, response);
        else rejectRequest(403, 'unauthorized', 'This capture does not authorize a fallback preview.');
        return;
      }
      if (nvenc) {
        const bitrate = Number(nvenc[2]);
        if (bitrate < 100_000 || bitrate > 40_000_000) {
          writeHttpError(response, 400, 'invalid_bitrate', 'Requested encoder bitrate is outside the supported range.'); return;
        }
        if (!stats.encoders) { writeHttpError(response, 503, 'encoder_unavailable', 'Native video encoding is unavailable.'); return; }
        stats.encoders.open(response, bitrate, (nvenc[3] ?? 'h264') as NativeVideoCodec); return;
      }
      if (!stats.sender) {
        writeHttpError(response, 404, 'raw_capture_inactive', 'This capture does not expose raw video.'); return;
      }
      if (rawRate) {
        if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) !== 0) {
          rejectRequest(400, 'invalid_control', 'Raw frame rate controls do not accept a request body.'); return;
        }
        stats.sender.setRawFrameRate(rawRate[2] === '15' ? 15 : 'full');
        response.writeHead(204, { 'Cache-Control': 'no-store' }); response.end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ ...stats.sender.stats(), captureCadence: stats.encoders?.captureCadence(), at: performance.now() }));
      return;
    }
    void (async () => {
      try {
        const { frameRate, sourcePolicy, gpuRtp, captureHeight, nvencPreview } = await readHttpStart(request);
        if (response.destroyed || closing) return;
        if (nvencPreview) {
          rejectRequest(400, 'invalid_control', 'An NVENC preview requires an active personal GPU lease.'); return;
        }
        if (captureHeight !== undefined && !grant?.allowRelayControl) {
          rejectRequest(403, 'unauthorized', 'Only a personal capture can select its resolution.'); return;
        }
        // Startup can probe before the NVIDIA adapter is available. Retry a
        // failed probe once for the current authorized GPU capture.
        if (gpuRtp && grant && rtpProbeNeedsRefresh && !grant.retriedRtpProbe
          && sourcePolicy === 'single-active-monitor' && grant === currentGrant()) {
          grant.retriedRtpProbe = true;
          rtpCapability = probeRtp();
        }
        // Concurrent starts share one bounded synthetic probe. Check the grant
        // again below because revocation and expiry can occur during the probe.
        if (!gpuRtp) nvencCapability ??= probeNvencCodecs(ffmpeg, probeController.signal, options.probeNvenc);
        const [nativeCodecs, rtpCodecs, monitor] = await Promise.all([
          gpuRtp ? [] as NativeVideoCodec[] : nvencCapability!,
          rtpCapability,
          grant && (captureHeight !== undefined || gpuRtp && gstreamer) ? getGpuMonitor() : undefined
        ]);
        if (response.destroyed || closing) return;
        if (requireDesktopGrant) {
          // The parent can revoke or expire authorization while the HTTP body arrives.
          if (!grant || grant !== currentGrant()) {
            rejectRequest(403, 'unauthorized', 'Native capture request is not authorized.'); return;
          }
          if (sourcePolicy !== 'single-active-monitor') {
            rejectRequest(400, 'invalid_control', 'Desktop capture requires verified single-monitor selection.'); return;
          }
        }
        if (owner) { rejectRequest(409, 'capture_busy', 'A capture is already active. Stop it before starting another.'); return; }
        const id = randomBytes(16).toString('hex');
        const outputSize = monitor && captureOutputSize(monitor, captureHeight);
        const videoCapability = captureHeight === undefined ? {} : { maxVideoHeight: captureHeight };
        if (gpuRtp) {
          const nativeRtpCodecs = rtpCodecs?.gpuCodecs.slice();
          if (!grant || !gstreamer || !nativeRtpCodecs?.length) {
            rejectRequest(503, 'gpu_rtp_unavailable', 'D3D11 NVENC RTP is unavailable.'); return;
          }
          if (!monitor || !outputSize) {
            rejectRequest(422, 'UNSUPPORTED_SOURCE', 'D3D11 capture requires one active primary display.'); return;
          }
          clearGrant();
          const format: NativeCaptureGpuFormat = { type: 'format', format: 'D3D11', ...outputSize, frameRate, statsId: id,
            source: { kind: 'sole-active-monitor', activeDisplayCount: 1, outputIndex: 0 }, nativeRtpCodecs, ...videoCapability,
            ...(grant.allowRelayControl && { nvencPreview: true }) };
          const rtp = new CaptureGstreamerRtpSessions(gstreamer, format, nativeRtpCodecs, {
            monitorHandle: monitor.handle,
            getSecureCapture: () => secureCaptureConfig,
            allowRelayControl: grant.allowRelayControl
          });
          const { promise: done, resolve } = Promise.withResolvers<void>();
          const httpStats = { id, response, rtp, encoders: undefined as CaptureNvencStreams | undefined };
          let preview: { capture: CaptureSession; connection: ServerResponse; encoders?: CaptureNvencStreams } | undefined;
          let pendingPreview: ServerResponse | undefined;
          let stopping = false;
          const session: CaptureSession = { done, stop: () => {
            if (stopping) return;
            stopping = true;
            pendingPreview?.destroy();
            preview?.connection.destroy();
            preview?.capture.stop();
            const teardown = Promise.allSettled([rtp.stop(), preview?.capture.done, preview?.encoders?.stop()]);
            response.destroy();
            void teardown.then(() => resolve());
          } };
          response.once('close', session.stop);
          owner = { connection: response, session, httpStats, desktopAuthorization: grant,
            // Only an already authenticated personal capture can open a secondary
            // frame reader. The parent capability and monitor proof remain required.
            ...(grant.allowRelayControl ? { openPreview: async (incoming: IncomingMessage, output: ServerResponse) => {
              try {
                const requested = await readHttpStart(incoming);
                if (output.destroyed) return;
                if (closing || response.destroyed || owner?.session !== session || owner.desktopAuthorization !== grant) {
                  writeHttpError(output, 403, 'unauthorized', 'The personal capture has ended.'); return;
                }
                if (preview || pendingPreview) { writeHttpError(output, 409, 'capture_busy', 'A fallback preview is already active.'); return; }
                const previewHeight = requested.captureHeight;
                if (requested.gpuRtp || requested.sourcePolicy !== 'single-active-monitor' || requested.frameRate !== frameRate
                  || (previewHeight !== undefined && previewHeight > (captureHeight ?? 1080))) {
                  writeHttpError(output, 400, 'invalid_control', 'Fallback preview must use the authorized screen format.'); return;
                }
                let encoders: CaptureNvencStreams | undefined;
                if (requested.nvencPreview) {
                  pendingPreview = output;
                  try {
                    nvencCapability ??= probeNvencCodecs(ffmpeg, probeController.signal, options.probeNvenc);
                    const codecs = await nvencCapability;
                    if (output.destroyed || stopping) return;
                    if (!codecs.includes('h265')) {
                      writeHttpError(output, 503, 'encoder_unavailable', 'The H.265 NVENC preview is unavailable.'); return;
                    }
                    encoders = new CaptureNvencStreams(ffmpeg, ['h265'], options.createEncoder);
                  } finally { pendingPreview = undefined; }
                }
                const sender = requested.nvencPreview ? undefined : new FrameSender(httpFrameTransport(output));
                const raw = createCaptureSession({ ffmpeg, frameRate, sourcePolicy, secureCapture: secureCaptureConfig,
                  outputSize: requested.nvencPreview ? captureOutputSize(format, 1080)
                    : previewHeight === undefined ? undefined : captureOutputSize(format, previewHeight),
                  spawnProcess: options.spawnProcess, startupTimeoutMs: options.startupTimeoutMs,
                  getActiveDisplayCount: () => countSelectedMonitor(monitor),
                  getDesktopAvailability: options.getDesktopAvailability,
                  onDiagnostic: options.onDiagnostic, onInterrupted: () => { sender?.discardPending(); encoders?.clearLatest(); },
                  onFormat: format => {
                    if (encoders) { encoders.format = format; httpStats.encoders = encoders; }
                    writeHttpFormat(output, { ...format,
                      ...(previewHeight === undefined ? {} : { maxVideoHeight: previewHeight }),
                      ...(encoders ? { statsId: id, nativeCodecs: ['h265'] } : {}) });
                  },
                  onCaptureFrame: stage => sender?.observeCaptureFrame(stage),
                  onFrame: frame => { sender?.send(frame); encoders?.push(frame); },
                  onError: (code, message) => writeHttpError(output, code === 'UNSUPPORTED_SOURCE' ? 422 : 502, code, message)
                });
                preview = { capture: raw, connection: output, encoders };
                const stopPreview = () => { sender?.discardPending(); raw.stop(); };
                output.once('close', stopPreview);
                output.once('error', stopPreview);
                await raw.done;
                sender?.discardPending();
                if (encoders && httpStats.encoders === encoders) httpStats.encoders = undefined;
                await encoders?.stop();
                if (preview?.capture === raw) preview = undefined;
                if (!output.destroyed && !output.writableEnded) output.end();
              } catch (error) {
                if (error instanceof HttpCaptureError) writeHttpError(output, error.status, error.code, error.message);
                else writeHttpError(output, 502, 'capture_unavailable', 'Fallback capture could not start.');
              }
            } } : {}) };
          void done.then(() => {
            if (owner?.session === session) { owner = undefined; options.onActivity?.(false, grant.sessionId); }
          });
          options.onActivity?.(true, grant.sessionId);
          writeHttpFormat(response, format);
          return;
        }
        if (captureHeight !== undefined && !outputSize) {
          rejectRequest(422, 'UNSUPPORTED_SOURCE', 'Personal capture resolution requires one active primary display.'); return;
        }
        if (grant) clearGrant();
        const sender = new FrameSender(httpFrameTransport(response));
        const encoders = nativeCodecs.length ? new CaptureNvencStreams(ffmpeg, nativeCodecs, options.createEncoder) : undefined;
        const nativeRtpCodecs = nativeCodecs.filter(codec => rtpCodecs?.codecs.includes(codec));
        const httpStats = { id, response, sender, encoders, rtp: undefined as CaptureGstreamerRtpSessions | undefined };
        const session = createCaptureSession({ ffmpeg, frameRate, sourcePolicy, spawnProcess: options.spawnProcess,
          secureCapture: secureCaptureConfig, outputSize,
          startupTimeoutMs: options.startupTimeoutMs,
          getActiveDisplayCount: monitor ? () => countSelectedMonitor(monitor) : options.getActiveDisplayCount,
          getDesktopAvailability: options.getDesktopAvailability, onDiagnostic: options.onDiagnostic,
          onInterrupted: () => { sender.discardPending(); encoders?.clearLatest(); },
          onFormat: (format) => {
            if (encoders) encoders.format = format;
            if (grant && format.source && gstreamer && encoders && nativeRtpCodecs.length) {
              httpStats.rtp = new CaptureGstreamerRtpSessions(gstreamer, format, nativeRtpCodecs, { encoders, allowRelayControl: grant.allowRelayControl });
            }
            writeHttpFormat(response, { ...format, ...videoCapability, statsId: id, rawFrameRateControl: true, ...(encoders ? { nativeCodecs } : {}),
              ...(httpStats.rtp ? { nativeRtpCodecs } : {}),
              ...(nativeCodecs.includes('h264') ? { nativeEncoder: 'h264_nvenc' } : {}) });
          },
          onCaptureFrame: (stage) => sender.observeCaptureFrame(stage),
          onFrame: (frame) => { sender.send(frame); encoders?.push(frame); },
          onError: (code, message) => writeHttpError(response, code === 'UNSUPPORTED_SOURCE' ? 422 : 502, code, message)
        });
        const sessionId = grant?.sessionId;
        owner = { connection: response, session, httpStats,
          desktopAuthorization: grant && { sessionId: grant.sessionId, bearer: grant.bearer } };
        options.onActivity?.(true, sessionId);
        const stop = () => { sender.discardPending(); session.stop(); void httpStats.rtp?.stop(); void encoders?.stop(); };
        response.once('close', stop);
        response.once('error', stop);
        void session.done.then(async () => {
          sender.discardPending();
          if (!response.destroyed && !response.writableEnded) response.end();
          await Promise.all([httpStats.rtp?.stop(), encoders?.stop()]);
          if (owner?.session === session) { owner = undefined; options.onActivity?.(false, sessionId); }
        });
      } catch (error) {
        if (error instanceof HttpCaptureError) rejectRequest(error.status, error.code, error.message);
        else rejectRequest(400, 'invalid_control', 'Invalid native capture request.');
      }
    })();
  });
  http.headersTimeout = 5000;
  http.requestTimeout = 5000;
  http.keepAliveTimeout = 1000;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false,
    handleProtocols: () => NATIVE_CAPTURE_PROTOCOL });
  const rtpWss = new WebSocketServer({ noServer: true, maxPayload: P2P_MESSAGE_MAX_BYTES, perMessageDeflate: false,
    handleProtocols: () => NATIVE_RTP_PROTOCOL });
  let owner: { connection: WebSocket | ServerResponse; session: CaptureSession; desktopAuthorization?: DesktopCaptureAuthorization;
    openPreview?(request: IncomingMessage, response: ServerResponse): Promise<void>;
    httpStats?: { id: string; response: ServerResponse; sender?: FrameSender; encoders?: CaptureNvencStreams; rtp?: CaptureGstreamerRtpSessions } } | undefined;
  let closing = false;
  const grantCapture = (sessionId: string, allowRelayControl = false): string | undefined => {
    if (!requireDesktopGrant || closing || owner || currentGrant() || !isDesktopCaptureSessionId(sessionId)) return;
    const token = randomBytes(32).toString('base64url');
    const timeoutMs = options.startupTimeoutMs ?? 15_000;
    const expiry = setTimeout(clearGrant, timeoutMs);
    expiry.unref();
    pendingDesktopGrant = { sessionId, allowRelayControl: allowRelayControl === true, bearer: Buffer.from(`Bearer ${token}`), deadline: performance.now() + timeoutMs, expiry };
    return token;
  };
  const revokeCapture = (sessionId: string) => {
    if (pendingDesktopGrant?.sessionId === sessionId) clearGrant();
    if (!owner || owner.desktopAuthorization?.sessionId !== sessionId) return;
    owner.desktopAuthorization = undefined;
    owner.httpStats?.sender?.discardPending();
    owner.session.stop();
    void owner.httpStats?.rtp?.stop();
    void owner.httpStats?.encoders?.stop();
    owner.httpStats?.response.destroy();
  };
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => resolveClosed = resolve);
  const close = async () => {
    if (closing) return closed;
    closing = true;
    probeController.abort();
    clearGrant();
    const pendingCapture = owner?.session;
    pendingCapture?.stop();
    http.closeAllConnections();
    for (const client of wss.clients) client.terminate();
    for (const client of rtpWss.clients) client.terminate();
    await Promise.all([
      owner?.httpStats?.rtp?.stop(),
      owner?.httpStats?.encoders?.stop(),
      pendingCapture?.done,
      new Promise<void>((resolve) => wss.close(() => resolve())),
      new Promise<void>((resolve) => rtpWss.close(() => resolve())),
      new Promise<void>((resolve) => http.close(() => resolve()))
    ]);
    resolveClosed();
  };
  http.on('upgrade', (request, socket, head) => {
    const protocols = (request.headers['sec-websocket-protocol'] ?? '').split(',').map((part) => part.trim());
    const rtpId = /^\/rtp\/([a-f0-9]{32})$/.exec(request.url ?? '')?.[1];
    if (rtpId) {
      const capture = owner?.httpStats;
      const token = /^auth\.([A-Za-z0-9_-]{43})$/.exec(protocols.find(protocol => protocol.startsWith('auth.')) ?? '')?.[1];
      const bearer = owner?.desktopAuthorization?.bearer;
      if (closing || request.headers.origin !== origin || protocols.length !== 2 || !protocols.includes(NATIVE_RTP_PROTOCOL)
        || !token || !matchesCapability(Buffer.from(`Bearer ${token}`), bearer) || capture?.id !== rtpId
        || capture.response.destroyed || capture.response.writableEnded || !capture.rtp) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const rtp = capture.rtp;
      if (!rtp.hasRoom) { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
      rtpWss.handleUpgrade(request, socket, head, client => rtp.accept(client));
      return;
    }
    const auth = Buffer.from(protocols.find((protocol) => protocol.startsWith('auth.')) ?? '');
    if (closing || request.url !== '/frames' || request.headers.origin !== origin || protocols.length !== 2
      || !protocols.includes(NATIVE_CAPTURE_PROTOCOL) || !matchesCapability(auth, capability)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    if (wss.clients.size >= 4) { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
    wss.handleUpgrade(request, socket, head, (client) => wss.emit('connection', client));
  });
  wss.on('connection', (socket: WebSocket) => {
    socket.on('error', () => { if (owner?.connection === socket) owner.session.stop(); });
    socket.on('close', () => { if (owner?.connection === socket) owner.session.stop(); });
    socket.on('message', (data, binary) => {
      let message: unknown;
      try { if (binary) throw new Error('Binary control'); message = JSON.parse(data.toString()); }
      catch { send(socket, { type: 'error', code: 'invalid_control', message: 'Expected a small JSON start or stop message.' }); return; }
      if (typeof message !== 'object' || message === null || Array.isArray(message)) {
        send(socket, { type: 'error', code: 'invalid_control', message: 'Expected a start or stop message.' }); return;
      }
      const control = message as Record<string, unknown>;
      if (control.type === 'stop' && Object.keys(control).length === 1) {
        if (owner?.connection === socket) owner.session.stop();
        else send(socket, { type: 'stopped' });
        return;
      }
      const hasSourcePolicy = 'sourcePolicy' in control;
      if (control.type !== 'start' || ![30, 60].includes(control.frameRate as number)
        || Object.keys(control).length !== (hasSourcePolicy ? 3 : 2)
        || (hasSourcePolicy && control.sourcePolicy !== 'single-active-monitor')) {
        send(socket, { type: 'error', code: 'invalid_control', message: 'Start requires frameRate 30 or 60.' }); return;
      }
      if (owner) { send(socket, { type: 'error', code: 'capture_busy', message: 'A capture is already active. Stop it before starting another.' }); return; }
      const sender = new FrameSender(socket);
      const session = createCaptureSession({ ffmpeg, frameRate: control.frameRate as 30 | 60,
        ...(hasSourcePolicy ? { sourcePolicy: 'single-active-monitor' } : {}),
        spawnProcess: options.spawnProcess, startupTimeoutMs: options.startupTimeoutMs, getActiveDisplayCount: options.getActiveDisplayCount,
        getDesktopAvailability: options.getDesktopAvailability, onDiagnostic: options.onDiagnostic,
        onFormat: (format) => send(socket, format),
        onCaptureFrame: (stage) => sender.observeCaptureFrame(stage), onFrame: (frame) => sender.send(frame),
        onError: (code, message) => send(socket, { type: 'error', code, message })
      });
      owner = { connection: socket, session };
      options.onActivity?.(true);
      const statsTimer = setInterval(() => send(socket, sender.stats()), options.statsIntervalMs ?? 1000);
      void session.done.then(() => {
        clearInterval(statsTimer);
        send(socket, sender.stats());
        send(socket, { type: 'stopped' });
        if (owner?.session === session) { owner = undefined; options.onActivity?.(false); }
      });
    });
  });
  const listen = (port: number) => new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => { http.off('listening', onListening); reject(error); };
    const onListening = () => { http.off('error', onError); resolve(); };
    http.listen(port, '127.0.0.1');
    http.once('error', onError);
    http.once('listening', onListening);
  });
  const preferredPort = options.preferredPort ?? 0;
  try {
    await listen(preferredPort);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!preferredPort || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw error;
    await listen(0);
  }
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Unable to bind loopback capture server');
  const launchUrl = token ? `${origin}/#nativeCapture=1.${address.port}.${token}` : `${origin}/`;
  return { port: address.port, token, origin, launchUrl, closed, close, grantCapture, revokeCapture, setSecureCaptureConfig };
}
