import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { test } from 'node:test';

async function fixture(callback) {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-codec-artifact-test-'));
  try {
    const data = new Uint8Array([0, 97, 115, 109]);
    const manifest = { package: '@libav.js/variant-vp8-opus', version: '6.10.9', releaseReady: false,
      artifacts: { 'encoder.wasm': { bytes: 4, sha256: createHash('sha256').update(data).digest('hex') } } };
    await writeFile(join(directory, 'encoder.wasm'), data);
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
    await callback(directory, manifest);
  } finally {
    await removeFixture(directory);
  }
}

async function removeFixture(directory) {
  if (!resolve(directory).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe temporary directory cleanup');
  await rm(directory, { recursive: true });
}

test('identifies exact manifest and rejects replaced module bytes', async () => {
  const { verifyCodecArtifacts } = await import('../media/codec-artifacts.mjs');
  await fixture(async directory => {
    const verified = await verifyCodecArtifacts(directory);
    assert.match(verified.digest, /^[0-9a-f]{64}$/);
    await writeFile(join(directory, 'encoder.wasm'), new Uint8Array([0, 97, 115, 110]));
    await assert.rejects(verifyCodecArtifacts(directory), /artifact hash mismatch/);
  });
});

test('rejects traversal filenames before reading outside artifact directory', async () => {
  const { verifyCodecArtifacts } = await import('../media/codec-artifacts.mjs');
  await fixture(async (directory, manifest) => {
    manifest.artifacts['../outside.wasm'] = manifest.artifacts['encoder.wasm'];
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
    await assert.rejects(verifyCodecArtifacts(directory), /invalid artifact filename/);
  });
});

test('rejects packages other than the pinned shared audio build', async () => {
  const { verifyCodecArtifacts } = await import('../media/codec-artifacts.mjs');
  await fixture(async (directory, manifest) => {
    for (const change of [{ package: 'other' }, { version: '6.10.8' }]) {
      await writeFile(join(directory, 'manifest.json'), JSON.stringify({ ...manifest, ...change }));
      await assert.rejects(verifyCodecArtifacts(directory), /unsupported codec package/);
    }
  });
});

test('checks the actual deployed Opus modules and corresponding source files', async () => {
  const { verifyCodecArtifacts } = await import('../media/codec-artifacts.mjs');
  const root = fileURLToPath(new URL('../apps/web/public/screen-codecs/libav-6.10.9/', import.meta.url));
  const { manifest, files } = await verifyCodecArtifacts(root);
  assert.equal(manifest.releaseReady, true);
  assert.ok(files.has(join(root, 'libav-6.10.9.0-vp8-opus.wasm.wasm')));
  assert.ok(files.has(join(root, 'sources/opus-1.6.1.tar.gz')));
});

test('rejects a distributable package without its corresponding sources', async () => {
  const { verifyCodecArtifacts } = await import('../media/codec-artifacts.mjs');
  await fixture(async (directory, manifest) => {
    manifest.releaseReady = true;
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
    await assert.rejects(verifyCodecArtifacts(directory), /corresponding sources/);
  });
});
