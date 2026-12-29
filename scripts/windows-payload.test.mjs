import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runtimeFile, verifyFiles } from './windows-payload.mjs';

test('runtime selection excludes Python build tools, tests and caches', () => {
  const site = 'Lib/site-packages/';
  for (const path of ['setuptools/build_meta.py', 'pkg_resources/tests/test.py', '_distutils_hack/__init__.py',
    'gstreamer_libs/share/gstreamer-1.0/validate/check.scenario', 'gstreamer_libs/lib/gst-validate-launcher/python/tool.py',
    'gstreamer_python/__pycache__/__init__.pyc', 'gstreamer_libs/bin/gst-shell', 'gstreamer_plugins/docs/install.md'])
    assert.equal(runtimeFile(site + path), false, path);
  for (const path of ['python.exe', 'python312.zip', 'LICENSE.txt', site + 'gstreamer_libs/__init__.py',
    site + 'gstreamer_libs/bin/gstvalidate-1.0-0.dll', site + 'gstreamer_plugins_libs/bin/nice-10.dll',
    site + 'gstreamer_plugins/lib/gstreamer-1.0/gstrsrtp.dll'])
    assert.equal(runtimeFile(path), true, path);
});

test('installer inventories reject development files and unreviewed additions', () => {
  const native = ['package.json', 'LICENSE-ws.txt', 'LICENSE-typebox.txt', 'BabaganLauncher.exe', 'apps/native-capture/dist/cli.js'];
  verifyFiles('native', native);
  for (const kind of ['native', 'desktop', 'desktop-media']) {
    for (const file of ['使用说明.md', 'scripts/start-native-meeting.cmd', 'sources/libnice/patch', 'client.log',
      'signing/private.pem', 'runtime/gstreamer/Lib/site-packages/setuptools/cli.exe', 'DesktopTrayTests.exe'])
      assert.throws(() => verifyFiles(kind, [file]), /Unexpected/);
  }
  assert.throws(() => verifyFiles('native', native.slice(1)), /Missing/);
  assert.throws(() => verifyFiles('desktop', []), /Babagan\.Uninstall\.exe/);
});
