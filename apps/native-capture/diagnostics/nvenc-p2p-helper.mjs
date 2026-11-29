import { spawn } from 'node:child_process';
import console from 'node:console';
import process from 'node:process';
import { createNativeCaptureServer } from '../dist/server.js';

const helper = await createNativeCaptureServer({
  ffmpeg: process.env.BABAGAN_TEST_FFMPEG, origin: process.argv[2], preferredPort: 0, requireDesktopGrant: true,
  onDiagnostic: event => { if (event.event === 'failed') console.error(event); },
  getActiveDisplayCount: async () => 1, getDesktopAvailability: async () => true,
  spawnProcess: (exe, args) => {
    const input = args.indexOf('-i'), filter = args.indexOf('-vf');
    if (input < 0 || !args[input + 1].startsWith('ddagrab=') || filter < 0 || !args[filter + 1].includes('hwdownload,format=bgra,')) {
      throw new Error('Unexpected capture pipeline; synthetic source substitution failed');
    }
    const actual = [...args];
    actual[input + 1] = 'testsrc2=size=1920x1080:rate=60,scroll=h=0.003';
    // Pace at the filter output. Pacing lavfi reads allows FFmpeg to burst frames already queued by the demuxer.
    actual[filter + 1] = 'realtime=limit=0.05,' + actual[filter + 1].replace('hwdownload,format=bgra,', '');
    actual.splice(actual.indexOf('-fps_mode'), 0, '-threads:v', '1');
    return spawn(exe, actual, { windowsHide: true, shell: false });
  }
});
process.on('message', message => {
  if (message === 'stop') { void helper.close().then(() => process.exit()); return; }
  process.send({ port: helper.port, token: helper.grantCapture(message) });
});
process.once('disconnect', () => void helper.close().then(() => process.exit()));
