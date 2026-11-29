/* global process, console, Buffer, URL */
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signRelease, signObject, verifyRelease, publicKeyPath, windowsPublicKeyPath } from './client-release-tools.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const windowsOnly = process.argv.slice(2).includes('--windows-only');
const args = process.argv.slice(2).filter(value => value !== '--windows-only'), values = new Map();
for (let i = 0; i < args.length; i += 2) {
  if (!['--windows','--android','--destination','--sequence'].includes(args[i]) || !args[i + 1]) throw new Error('Expected --windows, --android, --destination, or --sequence values');
  values.set(args[i], args[i + 1]);
}
const sequence = Number(values.get('--sequence') ?? 1);
if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error('Invalid release sequence');
const windowsRoot = resolve(root, values.get('--windows') ?? 'output/desktop-client');
const androidRoot = resolve(root, values.get('--android') ?? 'artifacts/android');
const destination = resolve(root, values.get('--destination') ?? 'apps/web/public/downloads/clients');
const metadataRoot = windowsOnly ? resolve(destination, 'windows-current') : destination;
const rel = relative(root, destination);
if (isAbsolute(rel) || rel.startsWith('..') || !(rel.replaceAll('\\','/').startsWith('output/') || rel.replaceAll('\\','/').startsWith('apps/web/public/downloads/'))) throw new Error('Release staging must be in this repository output/downloads directory');
const key = JSON.parse(await readFile(windowsOnly ? windowsPublicKeyPath : publicKeyPath, 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function artifact(from, metadata, target) {
  const bytes = await readFile(from);
  if (bytes.length !== metadata.bytes || hash(bytes) !== metadata.sha256) throw new Error(`Artifact changed: ${metadata.file}`);
  try { const old = await readFile(target); if (hash(old) !== metadata.sha256) throw new Error(`Refusing to overwrite immutable release artifact: ${target}`); return; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await mkdir(resolve(target, '..'), { recursive: true });
  await copyFile(from, target);
}
async function feed(platform, version, item) {
  const path = resolve(windowsOnly ? metadataRoot : resolve(destination, platform), 'stable.json');
  const release = { schema: 1, product: 'babagan-client', platform, channel: 'stable', sequence, version, releasedAt: new Date().toISOString(), minHostProtocol: 1,
    artifact: { url: `https://meet.babagan.cloud/downloads/clients/${platform}/${version}/${platform === 'windows' ? 'client.zip' : 'Babagan.apk'}`, sha256: item.sha256, bytes: item.bytes } };
  try {
    const priorEnvelope = JSON.parse(await readFile(path, 'utf8'));
    const prior = verifyRelease(priorEnvelope, key);
    if (sequence < prior.sequence) throw new Error('Refusing a release sequence rollback');
    if (sequence === prior.sequence) {
      if (prior.version !== version || prior.artifact.sha256 !== item.sha256 || prior.artifact.bytes !== item.bytes) throw new Error('Release sequence already identifies different content');
      return priorEnvelope;
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const signed = await signRelease(release, windowsOnly); verifyRelease(signed, key);
  await writeFile(path, JSON.stringify(signed, null, 2) + '\n');
  return signed;
}
const win = JSON.parse(await readFile(resolve(windowsRoot, 'release.json'), 'utf8'));
const android = windowsOnly ? undefined : JSON.parse(await readFile(resolve(androidRoot, 'release.json'), 'utf8'));
if (android) {
  const associations = JSON.parse(await readFile(resolve(root, 'apps/web/public/.well-known/assetlinks.json'), 'utf8'));
  const identity = associations.find(item => item.target?.package_name === 'cloud.babagan.meeting')?.target;
  const signer = typeof android.apkSignerSha256 === 'string' ? android.apkSignerSha256.toLowerCase() : '';
  if (!identity || android.applicationId !== identity.package_name || !identity.sha256_cert_fingerprints.some(value => value.replaceAll(':','').toLowerCase() === signer)
    || !Number.isSafeInteger(android.versionCode) || android.versionCode < 1) throw new Error('Android release is not signed with the established application identity');
  if (android.source?.dirty || android.product !== 'babagan-client') throw new Error('Build Android from a clean committed checkout before publishing');
  if (win.source !== android.source.commit) throw new Error('Client artifacts come from different source commits');
}
if (win.dirty || win.product !== 'babagan-client') throw new Error('Build Windows from a clean committed checkout before publishing');
if (win.sequence !== sequence) throw new Error('Windows payload sequence must match the signed feed');
if ((windowsOnly || win.updateKeyId) && win.updateKeyId !== key.keyId) throw new Error('Windows build uses a different update key');
for (const item of [win, android]) if (item && !/^\d+\.\d+\.\d+$/.test(item.version)) throw new Error('Invalid client version');
await mkdir(metadataRoot, { recursive: true });
await artifact(resolve(windowsRoot, win.zip.file), win.zip, resolve(destination, 'windows', win.version, 'client.zip'));
await artifact(resolve(windowsRoot, win.installer.file), win.installer, resolve(destination, 'windows', win.version, `BabaganClientSetup-${win.version}.exe`));
const feeds = { windows: await feed('windows', win.version, win.zip) };
const versions = { windows: win.version };
const catalog = { schema: 1, releases: {
  windows: { available: true, version: win.version, url: `/downloads/clients/windows/${win.version}/BabaganClientSetup-${win.version}.exe`, sha256: win.installer.sha256, bytes: win.installer.bytes }
} };
const manifest = { schema: 1, product: 'babagan-client-release', sequence, source: win.source, releases: {
  windows: { version: win.version, artifacts: [
    { path: `windows/${win.version}/client.zip`, sha256: win.zip.sha256, bytes: win.zip.bytes },
    { path: `windows/${win.version}/BabaganClientSetup-${win.version}.exe`, sha256: win.installer.sha256, bytes: win.installer.bytes }
  ] }
} };
if (android) {
  await artifact(resolve(androidRoot, android.artifact.file), android.artifact, resolve(destination, 'android', android.version, 'Babagan.apk'));
  feeds.android = await feed('android', android.version, android.artifact);
  versions.android = android.version;
  catalog.releases.android = { available: true, version: android.version, url: `/downloads/clients/android/${android.version}/Babagan.apk`, sha256: android.artifact.sha256, bytes: android.artifact.bytes };
  manifest.releases.android = { version: android.version, artifacts: [{ path: `android/${android.version}/Babagan.apk`, sha256: android.artifact.sha256, bytes: android.artifact.bytes }] };
}
await writeFile(resolve(metadataRoot, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n');
await writeFile(resolve(metadataRoot, 'release-manifest.json'), JSON.stringify(await signObject(manifest, windowsOnly), null, 2) + '\n');
const signedFeedSha256 = Object.fromEntries(Object.entries(feeds).map(([platform, signed]) => [platform, hash(Buffer.from(JSON.stringify(signed)))]));
await writeFile(resolve(metadataRoot, 'release-proof.json'), JSON.stringify({ source: win.source, keyId: key.keyId, sequence, versions, signedFeedSha256 }, null, 2) + '\n');
console.log(`Prepared signed client release sequence ${sequence}: Windows ${win.version}${android ? `, Android ${android.version}` : ''}.`);
