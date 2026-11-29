import { spawn } from 'node:child_process';
import console from 'node:console';
import process from 'node:process';
import { pathToFileURL, URL } from 'node:url';
const base = process.argv[4] ? pathToFileURL(process.argv[4] + '/').href : new URL('../dist/', import.meta.url).href;
const { createNativeCaptureServer } = await import(new URL('server.js', base).href);
const { probeNvenc } = await import(new URL('nvenc-http.js', base).href);
const { createNvencEncoder } = await import(new URL('nvenc.js', base).href);
const encoded = [];
let encoderNumber = 0;

const availability = { auto: ['av1', 'h265', 'h264'], h265: ['h265', 'h264'], h264: ['h264'] }[process.argv[3]];
if (!availability) throw new Error('Invalid synthetic publisher capabilities');
const ages = { input: [], encoded: [] };
const helper = await createNativeCaptureServer({
  ffmpeg: process.env.BABAGAN_TEST_FFMPEG, origin: process.argv[2], preferredPort: 0, requireDesktopGrant: true,
  onDiagnostic: event => { if (event.event === 'failed') console.error(event); },
  getActiveDisplayCount: async () => 1, getDesktopAvailability: async () => true,
  probeNvenc: async (exe, signal, codec) => {
    const supported = await probeNvenc(exe, signal, codec);
    return supported && availability.includes(codec);
  },
  createEncoder(options) {
    const instance = ++encoderNumber;
    const encoder = createNvencEncoder({ ...options, onFrame(frame) {
      if (process.env.BABAGAN_COLD_TRACE) encoded.push([Date.now(), options.codec, options.bitrate, frame.index, frame.captureUs, frame.keyframe, frame.data.length, instance]);
      ages.encoded.push(Date.now() - frame.captureUs / 1000);
      options.onFrame(frame);
    } });
    return { ...encoder, push(frame) {
      ages.input.push(Date.now() - frame.captureUs / 1000);
      return encoder.push(frame);
    } };
  },
  spawnProcess: (exe, args) => {
    const input = args.indexOf('-i'), filter = args.indexOf('-vf');
    if (input < 0 || !args[input + 1].startsWith('ddagrab=') || filter < 0 || !args[filter + 1].includes('hwdownload,format=bgra,')) {
      throw new Error('Unexpected capture pipeline; synthetic source substitution failed');
    }
    const actual = [...args];
    // The 60 fps capture path samples DXGI at 120 Hz before its deadline-based selection.
    actual[input + 1] = 'testsrc2=size=1920x1080:rate=120,scroll=h=0.0015';
    // Pace at the filter output. Pacing lavfi reads allows FFmpeg to burst frames already queued by the demuxer.
    // A testsrc2 frame counter cannot represent time lost during a CPU stall. Stamp each paced
    // acquisition with the actual time, as DXGI does, to keep the synthetic video and real audio clocks aligned.
    actual[filter + 1] = 'realtime=limit=0.05,settb=1/1000000,setpts=RTCTIME-RTCSTART,' + actual[filter + 1].replace('hwdownload,format=bgra,', '');
    actual.splice(actual.indexOf('-fps_mode'), 0, '-threads:v', '1', '-thread_queue_size', '1');
    return spawn(exe, actual, { windowsHide: true, shell: false });
  }
});
process.on('message', message => {
  if (message === 'encoded') { process.send(encoded); return; }
  if (message === 'timings') {
    process.send(Object.fromEntries(Object.entries(ages).map(([key, values]) => {
      const sorted = [...values].sort((a, b) => a - b);
      return [key, { count: values.length, first: values[0], last: values.at(-1), p95: sorted[Math.floor((sorted.length - 1) * .95)] }];
    })));
    return;
  }
  if (message === 'stop') { void helper.close().then(() => process.exit()); return; }
  process.send({ port: helper.port, token: helper.grantCapture(message) });
});
process.once('disconnect', () => void helper.close().then(() => process.exit()));
