import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Argon2PasswordHasher } from './security/password-hasher.js';
import { startServer } from './server.js';

afterEach(() => vi.unstubAllEnvs());

it('starts the actual production composition with a trusted authenticated SFU gateway', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sfu-bootstrap-'));
  const env = {
    ...serverEnvironment(directory),
    CLOUDFLARE_SFU_APP_ID: '', CLOUDFLARE_SFU_APP_SECRET: '',
    CLOUDFLARE_SFU_GATEWAY_URL: 'https://p2p.babagan.cloud/api/sfu', CLOUDFLARE_SFU_GATEWAY_TOKEN: 'a'.repeat(64)
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    server = await startServer({ port: 0 });
    expect((await server.app.inject({ url: '/health/live' })).statusCode).toBe(200);
  } finally { await server?.shutdown(); rmSync(directory, { recursive: true, force: true }); }
});


it.each([true, false])('uses the configured account bootstrap hash when present (%s)', async useSeparateHash => {
  const directory = mkdtempSync(join(tmpdir(), 'account-bootstrap-'));
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const hasher = new Argon2PasswordHasher();
    const legacyPassword = randomBytes(24).toString('base64url');
    const accountPassword = useSeparateHash ? randomBytes(24).toString('base64url') : legacyPassword;
    const env = {
      ...serverEnvironment(directory),
      ADMIN_PASSWORD_HASH: await hasher.hash(legacyPassword),
      ACCOUNT_ADMIN_PASSWORD_HASH: useSeparateHash ? await hasher.hash(accountPassword) : undefined
    };
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    server = await startServer({ port: 0 });
    const login = (password: string) => server!.app.inject({
      method: 'POST', url: '/api/v1/account/login', headers: { origin: env.PUBLIC_BASE_URL },
      payload: { username: 'yzt', password }
    });
    if (useSeparateHash) expect((await login(legacyPassword)).statusCode).toBe(401);
    const authorized = await login(accountPassword);
    expect(authorized.statusCode, authorized.body).toBe(200);
    expect(authorized.json()).toEqual({
      account: { id: '00000000-0000-4000-8000-000000000001', username: 'yzt', role: 'admin' }
    });
  } finally { await server?.shutdown(); rmSync(directory, { recursive: true, force: true }); }
}, 15_000);

function serverEnvironment(directory: string) {
  return {
    NODE_ENV: 'test', PUBLIC_BASE_URL: 'https://meet.example.test', LIVEKIT_URL: 'wss://rtc.example.test',
    LIVEKIT_INTERNAL_URL: 'ws://127.0.0.1:7880', LIVEKIT_API_KEY: 'key', LIVEKIT_API_SECRET: 'private',
    ADMIN_PASSWORD_HASH: 'unused-hash', COOKIE_SECRET: 'c'.repeat(32), DATABASE_PATH: join(directory, 'test.sqlite'),
    P2P_STUN_URLS: 'stun:stun.example.test:3478', P2P_TURN_URLS: 'turn:turn.example.test:3478',
    P2P_TURN_SECRET: 't'.repeat(32), P2P_TURN_TTL_SECONDS: '600', P2P_TURN_PROVIDER: 'coturn'
  };
}
