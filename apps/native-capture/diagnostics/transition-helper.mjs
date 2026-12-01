import { spawn } from 'node:child_process';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { i420Coverage } from './transition-observer.mjs';

const { createNativeCaptureServer } = await import(pathToFileURL(join(process.argv[3], 'server.js')).href);
const { FrameSender } = await import(pathToFileURL(join(process.argv[3], 'frame-sender.js')).href);
const { createNvencEncoder } = await import(pathToFileURL(join(process.argv[3], 'nvenc.js')).href);
const benchmark = process.env.BABAGAN_TEST_DWM_BENCHMARK === '1';
const samples = [], inputPts = [], encoded = [], admitted = [];
const rtpPeers = [], rtpSubmitted = [], rtpEstimates = [], gpuStats = [];
let encoderInstances = 0;
let rtp;
if (benchmark) {
  const { createGstreamerRtpRuntime, createNativeRtpRuntime } = await import(pathToFileURL(join(process.argv[3], 'gstreamer-rtp.js')).href);
  const runtime = process.env.BABAGAN_TEST_RTP_ENGINE ? createNativeRtpRuntime?.() : createGstreamerRtpRuntime();
  if (!runtime) throw new Error('A verified GStreamer runtime is required for this benchmark');
  rtp = { ...runtime, start(format, options, onEvent, gpu) {
    const peer = rtpPeers.length + 1;
    const report = { peer, at: Date.now(), format: format.format, width: format.width, height: format.height,
      codec: options.codec, maxBitrate: options.maxBitrate };
    rtpPeers.push(report);
    const endpoint = runtime.start(format, options, event => {
      if (event.type === 'gpu-stats') gpuStats.push({ at: Date.now(), peer, ...event });
      if (event.type === 'estimated-bitrate') rtpEstimates.push([Date.now(), peer, event.bitsPerSecond]);
      if (event.type === 'offer') report.engine = event.sdp.split(/\r?\n/).includes('a=x-babagan-native-libwebrtc:1')
        ? 'libwebrtc' : 'gstreamer';
      onEvent(event);
    }, gpu);
    return { ...endpoint, video(frame) {
      rtpSubmitted.push([Date.now(), frame.index, frame.captureUs, frame.keyframe, frame.data.length, peer]);
      endpoint.video(frame);
    } };
  } };
}
let armed = false, capture;
const send = FrameSender.prototype.send;
FrameSender.prototype.send = function(frame) {
  if (!armed) return;
  if (frame.frame.length !== 1920 * 1080 * 3 / 2) throw new Error('Test requires 1920x1080 capture output');
  samples.push([Date.now(), benchmark ? undefined : i420Coverage(frame.frame, 1920, 1080), frame.captureUs / 1000, frame.index]);
  return send.call(this, frame);
};
const server = await createNativeCaptureServer({
  ffmpeg: process.env.BABAGAN_TEST_FFMPEG, origin: process.argv[2], preferredPort: 0, requireDesktopGrant: true,
  ...(rtp ? { gstreamerRtp: rtp } : {}),
  onDiagnostic: event => process.send({ event: 'capture', detail: event }),
  createEncoder(options) {
    const instance = ++encoderInstances;
    const encoder = createNvencEncoder({ ...options, onFrame(frame) {
      encoded.push([Date.now(), frame.index, frame.data.length, Number(frame.keyframe), frame.captureUs, instance, options.bitrate]);
      options.onFrame(frame);
    } });
    return { ...encoder, push(frame) {
      const accepted = encoder.push(frame); admitted.push([Date.now(), frame.index, accepted, frame.captureUs, instance]); return accepted;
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
  else if (m.action === 'report') process.send({ event:'report', samples, inputPts, encoded, admitted, rtpPeers, rtpSubmitted, rtpEstimates, gpuStats, encoderInstances });
  else if (m.action === 'stop') { armed=false; capture?.kill('SIGKILL'); await server.close(); process.exit(); }
});
process.once('disconnect', () => { armed=false; capture?.kill('SIGKILL'); void server.close().then(() => process.exit()); });
process.send({ event:'ready' });
