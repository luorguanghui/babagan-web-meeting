/* global process, console, Buffer, URL */
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signRelease, signObject, verifyRelease, publicKeyPath, windowsPublicKeyPath, androidPublicKeyPath } from './client-release-tools.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const flags = ['--windows-only', '--android-only'];
const args = process.argv.slice(2).filter(value => !flags.includes(value)), values = new Map();
const modes = process.argv.slice(2).filter(value => flags.includes(value));
if (modes.length > 1) throw new Error('Choose exactly one platform to prepare independently');
const channel = modes[0]?.slice(2, -5) ?? 'legacy';
for (let i = 0; i < args.length; i += 2) {
  if (!['--windows','--android','--destination','--sequence'].includes(args[i]) || !args[i + 1]) throw new Error('Expected --windows, --android, --destination, or --sequence values');
  values.set(args[i], args[i + 1]);
}
const sequence = Number(values.get('--sequence') ?? 1);
if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error('Invalid release sequence');
const windowsRoot = resolve(root, values.get('--windows') ?? 'output/desktop-client');
const androidRoot = resolve(root, values.get('--android') ?? 'artifacts/android');
const destination = resolve(root, values.get('--destination') ?? 'apps/web/public/downloads/clients');
const metadataRoot = channel === 'legacy' ? destination : resolve(destination, `${channel}-current`);
const rel = relative(root, destination);
if (isAbsolute(rel) || rel.startsWith('..') || !(rel.replaceAll('\\','/').startsWith('output/') || rel.replaceAll('\\','/').startsWith('apps/web/public/downloads/'))) throw new Error('Release staging must be in this repository output/downloads directory');
const keyPaths = { legacy: publicKeyPath, windows: windowsPublicKeyPath, android: androidPublicKeyPath };
const key = JSON.parse(await readFile(keyPaths[channel], 'utf8'));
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
  const path = resolve(channel === 'legacy' ? resolve(destination, platform) : metadataRoot, 'stable.json');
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
  const signed = await signRelease(release, channel); verifyRelease(signed, key);
  await writeFile(path, JSON.stringify(signed, null, 2) + '\n');
  return signed;
}
const win = channel === 'android' ? undefined : JSON.parse(await readFile(resolve(windowsRoot, 'release.json'), 'utf8'));
const android = channel === 'windows' ? undefined : JSON.parse(await readFile(resolve(androidRoot, 'release.json'), 'utf8'));
if (android) {
  const associations = JSON.parse(await readFile(resolve(root, 'apps/web/public/.well-known/assetlinks.json'), 'utf8'));
  const identity = associations.find(item => item.target?.package_name === 'cloud.babagan.meeting')?.target;
  const signer = typeof android.apkSignerSha256 === 'string' ? android.apkSignerSha256.toLowerCase() : '';
  const expectedSigner = channel === 'android'
    ? '7b84351eb4df219a3630d89c594787862dcf9683cc44646bf6f9864cecd829ef'
    : 'a1599a0e3f0bccdbfcf203738e23648b3e443bdab0c09b223aee12e292191f8b';
  if (!identity || android.applicationId !== identity.package_name || signer !== expectedSigner
    || !identity.sha256_cert_fingerprints.some(value => value.replaceAll(':','').toLowerCase() === signer)
    || !Number.isSafeInteger(android.versionCode) || android.versionCode < 1) throw new Error('Android APK signer does not match this release channel and its app links');
  if (android.source?.dirty !== false || android.product !== 'babagan-client'
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(android.source.commit)) throw new Error('Build Android from a clean committed checkout before publishing');
  if (win && win.source !== android.source.commit) throw new Error('Client artifacts come from different source commits');
  if ((channel === 'android' || android.updateKeyId) && android.updateKeyId !== key.keyId) throw new Error('Android build uses a different update key');
}
if (win) {
  if (win.dirty || win.product !== 'babagan-client') throw new Error('Build Windows from a clean committed checkout before publishing');
  if (win.sequence !== sequence) throw new Error('Windows payload sequence must match the signed feed');
  const [major, minor, patch] = win.version.split('.').map(Number);
  if ((major > 0 || minor > 1 || (minor === 1 && patch >= 108)) && win.sources?.file !== 'third-party-sources.zip')
    throw new Error('Build Windows with the matching media source archive before publishing');
  if ((channel === 'windows' || win.updateKeyId) && win.updateKeyId !== key.keyId) throw new Error('Windows build uses a different update key');
}
for (const item of [win, android]) if (item && !/^\d+\.\d+\.\d+$/.test(item.version)) throw new Error('Invalid client version');
await mkdir(metadataRoot, { recursive: true });
const source = win?.source ?? android.source.commit;
const feeds = {};
const versions = {};
const catalog = { schema: 1, releases: {} };
const manifest = { schema: 1, product: 'babagan-client-release', sequence, source, releases: {} };
if (win) {
  if (win.sources) await artifact(resolve(windowsRoot, 'third-party-sources.zip'), win.sources, resolve(destination, 'windows', win.version, 'third-party-sources.zip'));
  await artifact(resolve(windowsRoot, win.zip.file), win.zip, resolve(destination, 'windows', win.version, 'client.zip'));
  await artifact(resolve(windowsRoot, win.installer.file), win.installer, resolve(destination, 'windows', win.version, `BabaganClientSetup-${win.version}.exe`));
  feeds.windows = await feed('windows', win.version, win.zip);
  versions.windows = win.version;
  catalog.releases.windows = { available: true, version: win.version, url: `/downloads/clients/windows/${win.version}/BabaganClientSetup-${win.version}.exe`, sha256: win.installer.sha256, bytes: win.installer.bytes };
  manifest.releases.windows = { version: win.version, artifacts: [
    { path: `windows/${win.version}/client.zip`, sha256: win.zip.sha256, bytes: win.zip.bytes },
    ...(win.sources ? [{ path: `windows/${win.version}/third-party-sources.zip`, sha256: win.sources.sha256, bytes: win.sources.bytes }] : []),
    { path: `windows/${win.version}/BabaganClientSetup-${win.version}.exe`, sha256: win.installer.sha256, bytes: win.installer.bytes }
  ] };
}
if (android) {
  await artifact(resolve(androidRoot, android.artifact.file), android.artifact, resolve(destination, 'android', android.version, 'Babagan.apk'));
  feeds.android = await feed('android', android.version, android.artifact);
  versions.android = android.version;
  catalog.releases.android = { available: true, version: android.version, url: `/downloads/clients/android/${android.version}/Babagan.apk`, sha256: android.artifact.sha256, bytes: android.artifact.bytes };
  manifest.releases.android = { version: android.version, artifacts: [{ path: `android/${android.version}/Babagan.apk`, sha256: android.artifact.sha256, bytes: android.artifact.bytes }] };
}
await writeFile(resolve(metadataRoot, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n');
await writeFile(resolve(metadataRoot, 'release-manifest.json'), JSON.stringify(await signObject(manifest, channel), null, 2) + '\n');
const signedFeedSha256 = Object.fromEntries(Object.entries(feeds).map(([platform, signed]) => [platform, hash(Buffer.from(JSON.stringify(signed)))]));
await writeFile(resolve(metadataRoot, 'release-proof.json'), JSON.stringify({ source, keyId: key.keyId, sequence, versions, signedFeedSha256 }, null, 2) + '\n');
console.log(`Prepared signed client release sequence ${sequence}: ${[win && `Windows ${win.version}`, android && `Android ${android.version}`].filter(Boolean).join(', ')}.`);
