import type { Readable, Writable } from 'node:stream';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidSecureCaptureConfig, type SecureCaptureConfig } from './capture.js';
import { parseCliArgs, verifyFfmpeg } from './cli-config.js';
import { createNativeCaptureServer, isDesktopCaptureSessionId, PREFERRED_NATIVE_CAPTURE_PORT, type NativeCaptureServer } from './server.js';

/** Stdout is a private parent-owned pipe. It carries one-use capture tokens only in grant replies. */
export async function runDesktopHost(args: string[], deps: {
  input?: Readable; output?: Writable;
  verify?: typeof verifyFfmpeg; createServer?: typeof createNativeCaptureServer;
} = {}): Promise<void> {
  const options = parseCliArgs([...args, '--no-open']);
  if (options.statusFile || options.edge || options.help) throw new Error('Unsupported desktop-host argument.');
  const input = deps.input ?? process.stdin, output = deps.output ?? process.stdout;
  let helper: NativeCaptureServer | undefined, ended = false, pending = '';
  let pendingSecureConfig: SecureCaptureConfig | undefined;
  const stop = () => { ended = true; void helper?.close(); };
  const emit = (value: object) => { if (!output.destroyed) output.write(JSON.stringify({ v: 1, ...value }) + '\n'); };
  const onData = (chunk: Buffer | string) => {
    pending += chunk.toString();
    if (pending.length > 4096) { stop(); return; }
    let newline: number;
    while (!ended && (newline = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, newline).trim(); pending = pending.slice(newline + 1);
      if (line === 'stop') { stop(); continue; }
      try {
        const message = JSON.parse(line) as { v?: number; type?: string; sessionId?: unknown; pipe?: unknown; token?: unknown; allowRelayControl?: unknown };
        if (message.v !== 1) continue;
        if (message.type === 'stop') { stop(); continue; }
        if (message.type === 'secure-capture-config' && Object.keys(message).length === 4) {
          const next = message.pipe === null && message.token === null ? undefined
            : isValidSecureCaptureConfig({ pipe: message.pipe, token: message.token })
              ? { pipe: message.pipe as string, token: message.token as string }
              : undefined;
          pendingSecureConfig = next;
          helper?.setSecureCaptureConfig?.(next);
          continue;
        }
        const { type, sessionId } = message;
        if (!helper || !isDesktopCaptureSessionId(sessionId)) continue;
        const fields = Object.keys(message).length;
        const allowRelayControl = fields === 4 && message.allowRelayControl === true;
        if (type === 'capture-revoke' && fields === 3) helper.revokeCapture(sessionId);
        if (type === 'capture-grant' && (fields === 3 || allowRelayControl)) {
          const token = helper.grantCapture(sessionId, allowRelayControl);
          emit({ type, sessionId, ...(token ? { port: helper.port, token } : {}) });
        }
      } catch { stop(); }
    }
  };
  input.on('data', onData); input.once('end', stop); input.once('error', stop); output.once('error', stop);
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  try {
    await (deps.verify ?? verifyFfmpeg)(options.ffmpeg);
    if (ended || input.readableEnded || input.destroyed) return;
    helper = await (deps.createServer ?? createNativeCaptureServer)({ ffmpeg: options.ffmpeg, origin: options.origin,
      preferredPort: PREFERRED_NATIVE_CAPTURE_PORT, requireDesktopGrant: true,
      onActivity: (captureActive, sessionId) => emit({ type: 'activity', captureActive, sessionId }),
      onDiagnostic: event => emit({ type: 'diagnostic', ...event }) });
    if (pendingSecureConfig) helper.setSecureCaptureConfig?.(pendingSecureConfig);
    if (ended) { await helper.close(); return; }
    emit({ type: 'ready', launchUrl: helper.launchUrl, port: helper.port });
    await helper.closed;
    emit({ type: 'stopped' });
  } finally {
    await helper?.close();
    input.off('data', onData); input.off('end', stop); input.off('error', stop); output.off('error', stop); input.pause();
    process.off('SIGTERM', stop); process.off('SIGINT', stop);
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runDesktopHost(process.argv.slice(2)).catch(() => {
    process.stderr.write('Desktop capture helper could not start. Check the installed runtime.\n'); process.exitCode = 1;
  });
}
