export interface LibavModule {
  ff_init_encoder(name: string, options: unknown): Promise<[number, number, number, number, number]>;
  ff_encode_multi(ctx: number, frame: number, packet: number, inputs: unknown[]): Promise<Array<{ data: Uint8Array; flags: number }>>;
  ff_free_encoder(ctx: number, frame: number, packet: number): Promise<void>;
  AV_SAMPLE_FMT_FLT: number;
  PThread?: { terminateAllThreads(): void };
  terminate(): void;
}
interface Manifest { releaseReady: boolean; artifacts: Record<string, { sha256: string; bytes: number }>; }
async function verified(url: string, sha: string): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url, { cache: 'no-cache' });
  if (!response.ok) throw new Error('Project codec resource is unavailable');
  const bytes = await response.arrayBuffer();
  const actual = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
  if (actual !== sha) throw new Error('Project codec resource hash mismatch');
  return new Uint8Array(bytes);
}
async function resources(packageName: string, script: string, wasm: string): Promise<{ url: string; scriptBytes: Uint8Array<ArrayBuffer>; bytes: Uint8Array<ArrayBuffer> }> {
  const base = '/screen-codecs/' + packageName + '/';
  const response = await fetch(base + 'manifest.json', { cache: 'no-cache' });
  if (!response.ok) throw new Error('Project codec manifest is unavailable');
  const manifest = await response.json() as Manifest;
  const jsRecord = manifest.artifacts?.[script], wasmRecord = manifest.artifacts?.[wasm];
  if (!manifest.releaseReady || !jsRecord || !wasmRecord) throw new Error('Project codec package is not ready');
  const url = base + script + '?sha=' + jsRecord.sha256;
  const scriptBytes = await verified(url, jsRecord.sha256);
  return { url, scriptBytes, bytes: await verified(base + wasm + '?sha=' + wasmRecord.sha256, wasmRecord.sha256) };
}
async function importVerified(files: { url: string; scriptBytes: Uint8Array<ArrayBuffer> }): Promise<unknown> {
  const original = new URL(files.url, globalThis.location.href).href;
  const source = new TextDecoder().decode(files.scriptBytes).replaceAll('import.meta.url', JSON.stringify(original));
  const blob = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  try { return await import(/* @vite-ignore */ blob); } finally { URL.revokeObjectURL(blob); }
}
export async function loadLibav(threads: number): Promise<LibavModule> {
  const prefix = 'libav-6.10.9.0-vp8-opus', mode = threads > 1 && crossOriginIsolated ? 'thr' : 'wasm';
  const target = await resources('libav-6.10.9', `${prefix}.${mode}.mjs`, `${prefix}.${mode}.wasm`);
  const wrapper = await resources('libav-6.10.9', `${prefix}.mjs`, `${prefix}.${mode}.wasm`);
  const factory = await importVerified(target) as { default: (options: unknown) => Promise<unknown> };
  const library = await importVerified(wrapper) as { LibAV: (options: unknown) => Promise<LibavModule> };
  return library.LibAV({ noworker: true, yesthreads: mode === 'thr', nothreads: mode !== 'thr',
    factory: (options: Record<string, unknown>) => factory.default({ ...options, wasmBinary: target.bytes }) });
}
