import { randomBytes, randomUUID } from 'node:crypto';

import type { AccountInvitation, PersonalAccount, PersonalDevice } from '@meeting/contracts';

import { domainError } from '../domain/errors.js';
import type { AccountSession, PersonalDeviceRecord, SqliteAccountRepository } from '../repositories/sqlite-account-repository.js';
import type { PasswordHasher } from '../security/password-hasher.js';
import { hashSessionToken } from '../security/session-token.js';
import type { Clock } from './meeting-service.js';

const accountSessionTtlMs = 14 * 24 * 60 * 60_000;
const invitationTtlMs = 24 * 60 * 60_000;

export interface AccountSignIn {
  rawToken: string;
  session: AccountSession;
}

export class AccountService {
  constructor(
    private readonly repository: SqliteAccountRepository,
    private readonly passwords: PasswordHasher,
    readonly clock: Clock
  ) {}

  bootstrapAdmin(passwordHash: string): void {
    this.repository.seedAdmin({
      id: '00000000-0000-4000-8000-000000000001', username: 'yzt', role: 'admin', passwordHash
    }, this.clock.now());
  }

  async login({ username, password }: { username: string; password: string }): Promise<AccountSignIn> {
    const record = this.repository.findAccountByUsername(username);
    const verified = await this.passwords.verify(record?.passwordHash ?? '', password);
    if (!record || !verified) throw domainError('ACCOUNT_AUTH_FAILED');

    const { id, username: canonicalUsername, role } = record;
    const now = this.clock.now();
    const result = this.newSession({ id, username: canonicalUsername, role }, now);
    this.repository.createSession(result.session, now);
    return result;
  }

  async register(input: { username: string; password: string; inviteCode: string }): Promise<AccountSignIn> {
    const codeHash = hashSessionToken(input.inviteCode);
    if (!this.repository.isInvitationUsable(codeHash, this.clock.now())) throw domainError('INVALID_INVITE_CODE');

    const account: PersonalAccount = { id: randomUUID(), username: input.username, role: 'member' };
    const passwordHash = await this.passwords.hash(input.password);
    const now = this.clock.now();
    const result = this.newSession(account, now);
    this.repository.createInvitedAccount({ ...account, passwordHash }, result.session, codeHash, now);
    return result;
  }

  authenticate(rawToken: string): AccountSession | undefined {
    return this.repository.findSession(hashSessionToken(rawToken), this.clock.now());
  }

  isSessionActive(session: AccountSession): boolean {
    return this.repository.findSession(session.tokenHash, this.clock.now())?.account.id === session.account.id;
  }

  revokeSession(rawToken: string): string {
    const tokenHash = hashSessionToken(rawToken);
    this.repository.deleteSession(tokenHash);
    return tokenHash;
  }

  createInvitation(account: PersonalAccount): AccountInvitation {
    if (account.role !== 'admin') throw domainError('SHARE_NOT_AUTHORIZED');
    const now = this.clock.now();
    const code = randomBytes(32).toString('base64url');
    const expiresAt = now + invitationTtlMs;
    this.repository.createInvitation(hashSessionToken(code), account.id, now, expiresAt);
    return { code, expiresAt };
  }

  listDevices(accountId: string): PersonalDeviceRecord[] {
    return this.repository.listDevices(accountId);
  }

  findDevice(accountId: string, deviceId: string): PersonalDeviceRecord | undefined {
    return this.repository.findDevice(accountId, deviceId);
  }

  registerDevice(accountId: string, input: { key: string; platform: PersonalDevice['platform']; label: string }): PersonalDeviceRecord {
    const label = input.label.trim();
    if (!label) throw domainError('UNSUPPORTED_CLIENT');
    return this.repository.registerDevice(accountId, hashSessionToken(input.key), {
      id: randomUUID(), platform: input.platform, label, lastSeenAt: this.clock.now()
    });
  }

  bindDevice(accountId: string, deviceId: string, rawKey: string): PersonalDeviceRecord | undefined {
    return this.repository.bindDevice(accountId, deviceId, hashSessionToken(rawKey), this.clock.now());
  }

  touchDevice(accountId: string, deviceId: string): void {
    this.repository.touchDevice(accountId, deviceId, this.clock.now());
  }

  revokeDevice(accountId: string, deviceId: string): void {
    this.repository.revokeDevice(accountId, deviceId, this.clock.now());
  }

  private newSession(account: PersonalAccount, now: number): AccountSignIn {
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = hashSessionToken(rawToken);
    return { rawToken, session: { account, tokenHash, expiresAt: now + accountSessionTtlMs } };
  }
}
