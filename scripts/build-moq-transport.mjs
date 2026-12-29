/* global process, console */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cwd = resolve(root, 'apps/moq-transport');
const go = process.env.BABAGAN_GO || 'go';
const arch = process.argv[2] ?? 'amd64';
if (!['amd64', 'arm64'].includes(arch) || process.argv.length > 3) throw new Error('Expected amd64 or arm64');
const output = resolve(root, 'apps/api/dist');
const binary = resolve(output, 'moq-transport');
if (!existsSync(resolve(output, 'server.js'))) throw new Error('Build @meeting/api first');
mkdirSync(output, { recursive: true });
execFileSync(go, ['build', '-mod=readonly', '-trimpath', '-buildvcs=false', '-ldflags=-s -w', '-o', binary, '.'], {
  cwd, stdio: 'inherit', env: { ...process.env, CGO_ENABLED: '0', GOOS: 'linux', GOARCH: arch }
});
chmodSync(binary, 0o755);
execFileSync(go, ['run', resolve(root, 'scripts/transport-notices.go'), go,
  resolve(output, 'LICENSE-MoqTransport.txt'), binary], { cwd, stdio: 'inherit' });
console.log('Built the Linux/' + arch + ' MoQ helper and notices in apps/api/dist.');
