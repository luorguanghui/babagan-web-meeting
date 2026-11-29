import { spawn } from 'node:child_process';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { i420Coverage } from './transition-observer.mjs';

const { createNativeCaptureServer } = await import(pathToFileURL(join(process.argv[3], 'server.js')).href);
const { FrameSender } = await import(pathToFileURL(join(process.argv[3], 'frame-sender.js')).href);
const { createNvencEncoder } = await import(pathToFileURL(join(process.argv[3], 'nvenc.js')).href);
const samples = [], inputPts = [], encoded = [], admitted = [];
let armed = false, capture;
const send = FrameSender.prototype.send;
FrameSender.prototype.send = function(frame) {
  if (!armed) return;
  if (frame.frame.length !== 1920 * 1080 * 3 / 2) throw new Error('Test requires 1920x1080 capture output');
  samples.push([Date.now(), i420Coverage(frame.frame, 1920, 1080), frame.captureUs / 1000, frame.index]);
  return send.call(this, frame);
};
const server = await createNativeCaptureServer({
  ffmpeg: process.env.BABAGAN_TEST_FFMPEG, origin: process.argv[2], preferredPort: 0, requireDesktopGrant: true,
  onDiagnostic: event => process.send({ event: 'capture', detail: event }),
  createEncoder(options) {
    const encoder = createNvencEncoder({ ...options, onFrame(frame) {
      encoded.push([Date.now(), frame.index, frame.data.length, Number(frame.keyframe)]);
      options.onFrame(frame);
    } });
    return { ...encoder, push(frame) {
      const accepted = encoder.push(frame); admitted.push([Date.now(), frame.index, accepted]); return accepted;
    } };
  },
  spawnProcess(exe, args) {
    if (!armed || !args.some(s => s.startsWith('ddagrab='))) throw new Error('Capture was not armed by the backdrop guard');
    capture = spawn(exe, args, { windowsHide: true, shell: false });
    let pending = '';
    capture.stderr.on('data', bytes => {
      const lines = (pending + bytes.toString()).split('\n'); pending = lines.pop();
      for (const line of lines) {
        const match = /\[showinfo@capture_input[^\]]*\]\s+n:\s*\d+\s+pts:\s*\d+\s+pts_time:([-+\deE.]+)/.exec(line);
        if (match) inputPts.push([Date.now(), Number(match[1])]);
      }
    });
    return capture;
  }
});
process.on('message', async m => {
  if (m.action === 'arm') { armed=true; process.send({ event:'grant', port:server.port, token:server.grantCapture(m.session) }); }
  else if (m.action === 'report') process.send({ event:'report', samples, inputPts, encoded, admitted });
  else if (m.action === 'stop') { armed=false; capture?.kill('SIGKILL'); await server.close(); process.exit(); }
});
process.once('disconnect', () => { armed=false; capture?.kill('SIGKILL'); void server.close().then(() => process.exit()); });
process.send({ event:'ready' });
