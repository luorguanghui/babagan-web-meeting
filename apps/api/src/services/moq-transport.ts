import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { WebSocket } from '@fastify/websocket';

export const moqSubprotocol = 'qmux-02.moqt-18';
const executable = fileURLToPath(new URL('../moq-transport', import.meta.url));
const relay = /^https:\/\/draft-18\.cloudflare\.mediaoverquic\.com\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,3999})$/;
const maxRecord = 16_382;
const highWater = 512 * 1024;

// The helper has no HTTP listener on the server. stdin starts with the
// authorized short-lived token, then both pipes carry uint16-BE-sized records.
// Never inherit API keys, log upstream errors or put credentials on argv.
export function bridgeMoq(socket: WebSocket, url: string, signal: AbortSignal): void {
  const token = relay.exec(url)?.[1];
  if (!token || signal.aborted || socket.protocol !== moqSubprotocol) {
    socket.terminate();
    return;
  }
  const worker = spawn(executable, [], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    env: { GOMAXPROCS: '2', GOMEMLIMIT: '48MiB' }
  });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener('abort', stop);
    worker.stdin.destroy();
    worker.stdout.destroy();
    worker.kill();
    socket.terminate();
  };
  signal.addEventListener('abort', stop, { once: true });
  socket.once('close', stop);
  socket.once('error', stop);
  worker.once('error', stop);
  worker.once('exit', stop);
  worker.stdin.once('error', stop);
  worker.stdout.once('error', stop);
  worker.stdin.write(token + '\n');
  socket.on('message', (data, binary) => {
    if (stopped) return;
    if (!binary || !Buffer.isBuffer(data) || !data.length || data.length > maxRecord
        || worker.stdin.writableLength > highWater) { stop(); return; }
    const frame = Buffer.allocUnsafe(2 + data.length);
    frame.writeUInt16BE(data.length);
    data.copy(frame, 2);
    if (!worker.stdin.write(frame)) socket.pause();
  });
  worker.stdin.on('drain', () => { if (!stopped) socket.resume(); });
  let pending = Buffer.alloc(0);
  worker.stdout.on('data', (chunk: Buffer) => {
    if (stopped) return;
    const batch: Buffer = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let offset = 0;
    while (offset + 2 <= batch.length) {
      const size = batch.readUInt16BE(offset);
      if (!size || size > maxRecord) { stop(); return; }
      if (offset + 2 + size > batch.length) break;
      socket.send(batch.subarray(offset + 2, offset + 2 + size), { binary: true }, error => {
        if (error) stop();
        else if (!stopped && socket.bufferedAmount < highWater / 2) worker.stdout.resume();
      });
      offset += size + 2;
    }
    pending = Buffer.from(batch.subarray(offset));
    if (socket.bufferedAmount >= highWater) worker.stdout.pause();
  });
}
