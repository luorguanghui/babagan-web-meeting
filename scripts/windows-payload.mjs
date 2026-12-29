/* global process, console */
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const helper = ['package.json', 'LICENSE-typebox.txt', 'LICENSE-ws.txt'];
const desktop = [...helper, 'release.json', 'LICENSE-P2pTransport.txt', 'LICENSE-WebView2.txt',
  'NOTICE-WebView2.txt', 'THIRD-PARTY-NOTICES.txt', 'Microsoft.Web.WebView2.Core.dll',
  'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll', 'Babagan.exe', 'Babagan.Uninstall.exe',
  'Babagan.Client.exe', 'Babagan.Agent.exe', 'Babagan.P2pTransport.exe', 'Babagan.SecureCapture.exe',
  'Babagan.MoqTransport.exe', 'LICENSE-MoqTransport.txt',
  'Babagan.Service.exe', 'apps/native-capture/dist/desktop-host.js',
  ...['sender', 'receiver', 'receiver_window', 'gpu_video', 'cursor_bitmap', 'hevc_data_channel', 'rs_fec']
    .map(name => 'apps/native-capture/gstreamer/' + name + '.py')];
const media = ['apps/native-capture/gstreamer/gstbabaganadapterbridge.dll',
  'licenses/libnice/COPYING', 'licenses/libnice/COPYING.LGPL', 'licenses/libnice/COPYING.MPL',
  'licenses/gst-rtp/LICENSE-MPL-2.0'];
const native = [...helper, 'BabaganLauncher.exe', 'apps/native-capture/dist/cli.js'];

async function listFiles(root, prefix = '') {
  const folder = join(root, prefix);
  const info = await lstat(folder);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid package directory: ' + folder);
  const result = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = prefix + entry.name;
    if (entry.isDirectory()) result.push(...await listFiles(root, path + '/'));
    else if (entry.isFile()) result.push(path);
    else throw new Error('Link or special file in package: ' + path);
  }
  return result;
}

// Python and the five pinned GStreamer wheels also contain packaging tools,
// development headers, validation suites and generated interpreter caches.
export function runtimeFile(path) {
  if (!path.includes('/')) return /^(?:[^/]+\.(?:dll|pyd)|python(?:\.exe|\.cat|312\.(?:zip|_pth))|LICENSE\.txt)$/.test(path);
  if (!path.startsWith('Lib/site-packages/gstreamer_')) return false;
  if (/(?:^|\/)(?:__pycache__|include|tests?|gst-validate-launcher|validate|gst-env)(?:\/|$)/i.test(path)) return false;
  if (/\.dist-info\//.test(path)) return /\/(?:licenses\/.+|LICENSE[^/]*|COPYING[^/]*)$/i.test(path);
  // gstnle.dll imports gstvalidate-1.0-0.dll even outside the validation suite.
  if (/\/(?:gst-shell|README|orc-test-[^/]+)$|\.gschema\.xml$|\.dtd$/i.test(path)) return false;
  if (/\.(?:pyc|pyi|typed|h|md|rst|scenario|html|ps1|cmd|bat|patch)$|\/GIMarshallingTests\.py$/i.test(path)) return false;
  if (path.endsWith('.exe')) return /\/(?:gspawn-win64-helper(?:-console)?|gst-plugin-scanner|gst-ptp-helper)\.exe$/.test(path);
  return true;
}

// Fingerprint the reviewed relative paths, including DLLs. Upgrading the
// wheels requires reviewing the inventory again. Content is pinned on download.
function checkRuntime(names) {
  const digest = createHash('sha256').update(names.slice().sort().join('\n')).digest('hex');
  if (digest !== '3e38b3492912eb018665c934c4341b0b35de9472eeb486d6e57c4ee35fbc3246')
    throw new Error('Unexpected GStreamer 1.28.9 runtime inventory (' + names.length + ' files, ' + digest + ')');
}

export function verifyFiles(kind, files) {
  const runtime = 'runtime/gstreamer/';
  const expected = new Set(kind === 'native' ? native : kind === 'desktop' ? desktop : [...desktop, ...media]);
  const deps = [];
  for (const file of files) {
    if (kind === 'desktop-media' && file.startsWith(runtime) && runtimeFile(file.slice(runtime.length)))
      deps.push(file.slice(runtime.length));
    else if (!expected.delete(file)) throw new Error('Unexpected client payload file: ' + file);
  }
  if (expected.size) throw new Error('Missing client payload files: ' + [...expected].join(', '));
  if (kind === 'desktop-media') checkRuntime(deps);
}

if (import.meta.main) {
  const [kind, root, target] = process.argv.slice(2);
  const files = await listFiles(root);
  if (kind === 'runtime') {
    const selected = files.filter(runtimeFile);
    checkRuntime(selected);
    for (const name of selected) {
      await mkdir(dirname(join(target, name)), { recursive: true });
      await copyFile(join(root, name), join(target, name));
    }
    console.log('Included ' + selected.length + ' of ' + files.length + ' runtime files.');
  } else {
    if (!['desktop', 'desktop-media', 'native'].includes(kind)) throw new Error('Unknown Windows package kind');
    verifyFiles(kind, files);
    console.log('Verified ' + files.length + ' files in ' + kind + ' payload.');
  }
}
