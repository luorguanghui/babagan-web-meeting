/** Verify H.264 NVENC can consume D3D11 textures using synthetic pixels only. */
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import process from 'node:process';

const ffmpeg = process.argv[2];
if (!ffmpeg) throw new Error('Pass the installed FFmpeg executable path');
const run = (args, input) => execFileSync(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', ...args], {
  input, windowsHide: true, timeout: 30_000, maxBuffer: 24 * 1024 * 1024
});

const stream = run([
  '-init_hw_device', 'd3d11va=gpu', '-filter_hw_device', 'gpu',
  '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=60:duration=6',
  '-vf', 'format=nv12,hwupload', '-c:v', 'h264_nvenc', '-preset', 'p3', '-tune', 'ull',
  '-rc', 'cbr', '-b:v', '10M', '-maxrate', '10M', '-bufsize', '334k',
  '-bf', '0', '-rc-lookahead', '0', '-zerolatency', '1', '-f', 'h264', 'pipe:1'
]);
const decoded = run(['-f', 'h264', '-i', 'pipe:0', '-fps_mode', 'passthrough', '-f', 'framemd5', 'pipe:1'], stream).toString();
const frames = decoded.split(/\r?\n/).filter(line => /^\d+,/.test(line)).length;
if (frames !== 360 || !/^#dimensions 0: 1920x1080/m.test(decoded)) throw new Error('Unexpected decoded geometry or frame count');
console.log(JSON.stringify({ encoder: 'h264_nvenc', input: 'D3D11 NV12 synthetic', frames, width: 1920, height: 1080,
  mediaSeconds: 6, encodedMbps: stream.byteLength * 8 / 6e6 }));
