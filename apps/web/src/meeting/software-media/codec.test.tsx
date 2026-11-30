import { afterEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { loadLibav } from './codec.js';
afterEach(() => vi.unstubAllGlobals());
it('fails clearly when audio codec resources are missing', async () => {
  vi.stubGlobal('fetch', async () => new Response('', { status: 404 }));
  await expect(loadLibav(1)).rejects.toThrow('unavailable');
});
it('rejects modified module bytes before executing downloaded code', async () => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('fetch', async (url: string) => url.includes('manifest.json')
    ? new Response(JSON.stringify({ releaseReady: true, artifacts: {
      'libav-6.10.9.0-vp8-opus.wasm.mjs': { sha256: '0'.repeat(64), bytes: 4 },
      'libav-6.10.9.0-vp8-opus.wasm.wasm': { sha256: '0'.repeat(64), bytes: 4 }
    } })) : new Response(new Uint8Array([1, 2, 3, 4])));
  await expect(loadLibav(1)).rejects.toThrow('hash mismatch');
});
