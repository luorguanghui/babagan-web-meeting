import { describe, expect, it } from 'vitest';

import { loadConfig } from './config.js';

const validEnv = (overrides: Record<string, string | undefined> = {}) => ({
  NODE_ENV: 'test',
  PUBLIC_BASE_URL: 'https://meet.example.test',
  LIVEKIT_URL: 'wss://rtc.example.test',
  LIVEKIT_INTERNAL_URL: 'ws://livekit:7880',
  LIVEKIT_API_KEY: 'development-api-key',
  LIVEKIT_API_SECRET: 'development-api-secret',
  ADMIN_PASSWORD_HASH: '$argon2id$v=19$m=65536,t=3,p=4$salt$hash',
  COOKIE_SECRET: 'a-very-long-development-cookie-secret',
  DATABASE_PATH: './data/meetings.sqlite',
  P2P_STUN_URLS: 'stun:stun1.example.test:3478',
  P2P_TURN_URLS: 'turn:turn.example.test:3478?transport=udp,turns:turn.example.test:5349?transport=tcp',
  P2P_TURN_SECRET: '0123456789abcdef0123456789abcdef',
  P2P_TURN_TTL_SECONDS: '600',
  ...overrides
});

describe('loadConfig', () => {
  it('enables authenticated punch only with a configured UDP witness or an explicitly direct WS listener', () => {
    expect(loadConfig(validEnv()).p2pPunch).toBeUndefined();
    expect(loadConfig(validEnv({ P2P_PUNCH_WITNESS_URL: 'stun:[2400::1]:3479' })).p2pPunch)
      .toEqual({ witnessUrl: 'stun:[2400::1]:3479', directSocket: false });
    expect(loadConfig(validEnv({ P2P_PUNCH_DIRECT_SOCKET: 'true' })).p2pPunch?.directSocket).toBe(true);
    const custom = ['stun:stun2.test:3478', 'stun:[2400::1]:19302', 'stun:stun3.test:3480'];
    const enabled = { P2P_PUNCH_WITNESS_URL: 'stun:turn.test:3479' };
    const settings = loadConfig(validEnv({ ...enabled, P2P_PUNCH_STUN_URLS: custom.join(',') }));
    expect(settings.p2pPunch?.stunUrls).toEqual(custom);
    expect(settings.p2pStunUrls).toEqual(['stun:stun1.example.test:3478']);
    for (const urls of ['stun:x', 'turn:x:3478', 'stuns:x:5349', 'stun:x:70000', 'stun:x:3478,stun:x:3478',
      Array.from({ length: 9 }, (_, i) => 'stun:s' + i + ':3478').join(',')]) {
      expect(() => loadConfig(validEnv({ ...enabled, P2P_PUNCH_STUN_URLS: urls }))).toThrow(/P2P_PUNCH_STUN_URLS/);
    }
    for (const url of ['https://test', 'turn:x:3478', 'stuns:x', 'stun:x:0', 'stun:user@server']) {
      expect(() => loadConfig(validEnv({ P2P_PUNCH_WITNESS_URL: url }))).toThrow(/P2P_PUNCH_WITNESS_URL/);
    }
    expect(() => loadConfig(validEnv({ P2P_PUNCH_DIRECT_SOCKET: 'yes' }))).toThrow(/P2P_PUNCH_DIRECT_SOCKET/);
  });
  it('requires a distinct alternate UDP witness and its shared verification key', () => {
    const env = { P2P_PUNCH_WITNESS_URL: 'stun:primary.test:3479', P2P_PUNCH_ALTERNATE_WITNESS_URL: 'stun:alternate.test:3479',
      P2P_PUNCH_ALTERNATE_WITNESS_KEY: '19'.repeat(32) };
    expect(loadConfig(validEnv(env)).p2pPunch?.alternateWitness).toEqual({ url: 'stun:alternate.test:3479', key: Buffer.alloc(32, 0x19) });
    for (const override of [{ P2P_PUNCH_WITNESS_URL: '' }, { P2P_PUNCH_ALTERNATE_WITNESS_KEY: 'too-short' },
      { P2P_PUNCH_ALTERNATE_WITNESS_URL: env.P2P_PUNCH_WITNESS_URL }]) {
      expect(() => loadConfig(validEnv({ ...env, ...override }))).toThrow(/P2P_PUNCH_ALTERNATE_WITNESS_URL/);
    }
  });
  it('requires PUBLIC_BASE_URL in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/PUBLIC_BASE_URL/);
  });

  it('rejects cookie secrets shorter than thirty-two characters', () => {
    expect(() => loadConfig(validEnv({ COOKIE_SECRET: 'short' }))).toThrow(/32/);
  });

  it('counts cookie-secret length in UTF-8 bytes rather than Unicode code points', () => {
    expect(() => loadConfig(validEnv({ COOKIE_SECRET: '🔐'.repeat(8) }))).not.toThrow();
  });

  it('rejects a non-WSS public LiveKit URL', () => {
    expect(() => loadConfig(validEnv({ LIVEKIT_URL: 'ws://rtc.example.test' }))).toThrow(/wss/i);
  });

  it('uses the fixed meeting limits', () => {
    const config = loadConfig(validEnv({
      MAX_PARTICIPANTS: '99',
      MEETING_TTL_SECONDS: '1',
      EMPTY_GRACE_SECONDS: '1',
      RECONNECT_GRACE_SECONDS: '1'
    }));

    expect(config.maxParticipants).toBe(5);
    expect(config.meetingTtlMs).toBe(86_400_000);
    expect(config.emptyGraceMs).toBe(600_000);
    expect(config.reconnectGraceMs).toBe(30_000);
    expect(config.reservationTtlMs).toBe(60_000);
  });

  it('does not supply production credential defaults', () => {
    expect(() => loadConfig({
      ...validEnv(),
      NODE_ENV: 'production',
      LIVEKIT_API_SECRET: undefined
    })).toThrow(/LIVEKIT_API_SECRET/);
  });

  it('parses configured STUN URLs and rejects non-STUN protocols', () => {
    expect(loadConfig(validEnv({
      P2P_STUN_URLS: ' stun:stun1.example.test:3478,stuns:stun2.example.test:5349 '
    })).p2pStunUrls).toEqual([
      'stun:stun1.example.test:3478',
      'stuns:stun2.example.test:5349'
    ]);

    expect(() => loadConfig(validEnv({ P2P_STUN_URLS: 'turn:relay.example.test:3478' })))
      .toThrow('P2P_STUN_URLS must contain only stun: or stuns: URLs');
  });

  it('parses TURN URLs, secret and credential lifetime', () => {
    const config = loadConfig(validEnv());
    expect(config.p2pTurnUrls).toEqual([
      'turn:turn.example.test:3478?transport=udp',
      'turns:turn.example.test:5349?transport=tcp'
    ]);
    expect(config.p2pTurnSecret).toBe('0123456789abcdef0123456789abcdef');
    expect(config.p2pTurnTtlSeconds).toBe(600);
  });

  it('adds the configured IPv6 coturn UDP endpoint while preserving IPv4 and TLS addresses', () => {
    const config = loadConfig(validEnv({
      TURN_EXTERNAL_IPV6: '2001:db8::20',
      P2P_STUN_URLS: 'stun:[2001:db8::10]:3478,stun:stun1.example.test:3478'
    }));
    expect(config.p2pTurnUrls).toEqual([
      'turn:turn.example.test:3478?transport=udp',
      'turns:turn.example.test:5349?transport=tcp',
      'turn:[2001:db8::20]:3478?transport=udp'
    ]);
    expect(config.p2pStunUrls).toEqual(['stun:[2001:db8::10]:3478', 'stun:stun1.example.test:3478']);
  });

  it.each(['2001:db8::1:3478', '[2001:db8::1::2]:3478', '[fe80::1%25eth0]:3478', '[2001:db8::1]:65536'])(
    'rejects invalid IPv6 ICE authorities %s before serving credentials', authority => {
      expect(() => loadConfig(validEnv({ P2P_STUN_URLS: `stun:${authority}` }))).toThrow(/P2P_STUN_URLS/);
      expect(() => loadConfig(validEnv({ P2P_TURN_URLS: `turn:${authority}?transport=udp` }))).toThrow(/P2P_TURN_URLS/);
    }
  );

  it.each(['[2001:db8::1]', 'fe80::1', '::ffff:192.0.2.5', '2001:2::10'])(
    'rejects a malformed or non-public IPv6 coturn endpoint %s', address => {
      expect(() => loadConfig(validEnv({ TURN_EXTERNAL_IPV6: address }))).toThrow(/TURN_EXTERNAL_IPV6/);
    }
  );

  it('loads paired server SFU credentials', () => {
    expect(loadConfig(validEnv({ CLOUDFLARE_SFU_APP_ID: 'app', CLOUDFLARE_SFU_APP_SECRET: 'secret' }))).toMatchObject({ cloudflareSfuAppId: 'app', cloudflareSfuAppSecret: 'secret', p2pTurnProvider: 'coturn' });
  });
  it('rejects partial SFU credentials', () => {
    expect(() => loadConfig(validEnv({ CLOUDFLARE_SFU_APP_ID: 'app' }))).toThrow(/both/);
  });
  it.each([
    'https://p2p.babagan.cloud/api/sfu',
    'https://babagan-p2p.1312479965.workers.dev/api/sfu'
  ])('loads the explicitly configured trusted SFU gateway %s', (gatewayUrl) => {
    expect(loadConfig(validEnv({ CLOUDFLARE_SFU_GATEWAY_URL: gatewayUrl, CLOUDFLARE_SFU_GATEWAY_TOKEN: 'a'.repeat(64) })))
      .toMatchObject({ cloudflareSfuGatewayUrl: gatewayUrl });
  });
  it('keeps direct SFU access as the default and still rejects partial credentials in gateway mode', () => {
    expect(loadConfig(validEnv()).cloudflareSfuGatewayUrl).toBeUndefined();
    expect(() => loadConfig(validEnv({ CLOUDFLARE_SFU_APP_ID: 'app', CLOUDFLARE_SFU_GATEWAY_URL: 'https://p2p.babagan.cloud/api/sfu' }))).toThrow(/both/);
  });
  it('fails closed for missing, weak or orphaned gateway credentials', () => {
    for (const token of ['', 'short', 'a'.repeat(42), 'a'.repeat(64) + '\nheader: value']) {
      expect(() => loadConfig(validEnv({ CLOUDFLARE_SFU_GATEWAY_URL: 'https://p2p.babagan.cloud/api/sfu', CLOUDFLARE_SFU_GATEWAY_TOKEN: token }))).toThrow(/CLOUDFLARE_SFU_GATEWAY_TOKEN/);
    }
    expect(() => loadConfig(validEnv({ CLOUDFLARE_SFU_GATEWAY_TOKEN: 'a'.repeat(64) }))).toThrow(/CLOUDFLARE_SFU_GATEWAY_URL/);
  });
  it.each([
    'http://p2p.babagan.cloud/api/sfu',
    'https://untrusted.example/api/sfu',
    'https://p2p.babagan.cloud.evil.example/api/sfu',
    'https://user:password@p2p.babagan.cloud/api/sfu',
    'https://p2p.babagan.cloud:8443/api/sfu',
    'https://p2p.babagan.cloud/api/sfu?destination=other',
    'https://p2p.babagan.cloud/api/sfu#fragment',
    'https://p2p.babagan.cloud/api/sfu/v1/apps/other',
    'https://p2p.babagan.cloud/api/sfu/../meeting-sfu',
    'https://p2p.babagan.cloud/api/sfu/',
    'https://p2p.babagan.cloud/api/meeting-sfu'
  ])('rejects unsafe or non-fixed SFU gateway URL %s', (gatewayUrl) => {
    expect(() => loadConfig(validEnv({ CLOUDFLARE_SFU_APP_ID: 'app', CLOUDFLARE_SFU_APP_SECRET: 'secret', CLOUDFLARE_SFU_GATEWAY_URL: gatewayUrl }))).toThrow(/CLOUDFLARE_SFU_GATEWAY_URL/);
  });
  it('rejects the retired Cloudflare TURN provider and ignores retired credentials', () => {
    expect(() => loadConfig(validEnv({ P2P_TURN_PROVIDER: 'cloudflare' }))).toThrow(/coturn/);
    expect(loadConfig(validEnv({ CLOUDFLARE_TURN_KEY_ID: 'old', CLOUDFLARE_TURN_API_TOKEN: 'old' }))).not.toHaveProperty('cloudflareTurnApiToken');
  });
  it('rejects unsafe TURN configuration', () => {
    expect(() => loadConfig(validEnv({ P2P_TURN_URLS: 'stun:turn.example.test:3478' })))
      .toThrow('P2P_TURN_URLS must contain only turn: or turns: URLs');
    expect(() => loadConfig(validEnv({ P2P_TURN_SECRET: 'short' }))).toThrow(/32/);
    expect(() => loadConfig(validEnv({ P2P_TURN_TTL_SECONDS: '59' }))).toThrow(/60/);
    expect(() => loadConfig(validEnv({ P2P_TURN_TTL_SECONDS: '3601' }))).toThrow(/3600/);
    expect(() => loadConfig(validEnv({ P2P_TURN_TTL_SECONDS: '600.5' }))).toThrow(/integer/);
  });
});

describe('Cloudflare MoQ configuration', () => {
  it('enables MoQ only with both server credentials', () => {
    expect(loadConfig(validEnv()).cloudflareMoqAccountId).toBeUndefined();
    expect(loadConfig(validEnv({
      CLOUDFLARE_MOQ_ACCOUNT_ID: 'account-id',
      CLOUDFLARE_MOQ_API_TOKEN: 'management-secret'
    }))).toMatchObject({ cloudflareMoqAccountId: 'account-id', cloudflareMoqApiToken: 'management-secret' });
    expect(() => loadConfig(validEnv({ CLOUDFLARE_MOQ_API_TOKEN: 'management-secret' }))).toThrow(/both/);
  });
});
