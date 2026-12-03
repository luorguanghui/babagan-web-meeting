import type { PersonalAccount, PersonalDevice } from '@meeting/contracts';
import type Database from 'better-sqlite3';

import { domainError } from '../domain/errors.js';

export interface AccountRecord extends PersonalAccount {
  passwordHash: string;
}

export interface AccountSession {
  account: PersonalAccount;
  tokenHash: string;
  expiresAt: number;
}

export type PersonalDeviceRecord = Pick<PersonalDevice, 'id' | 'platform' | 'label' | 'lastSeenAt'>;

const deviceFields = 'id, platform, label, last_seen_at AS lastSeenAt';

export class SqliteAccountRepository {
  constructor(private readonly db: Database.Database) {}

  seedAdmin(account: AccountRecord, now: number): void {
    this.db.transaction(() => {
      this.insertAccount(account, now);
      const updated = this.db.prepare(`
        UPDATE accounts SET password_hash = ?
        WHERE id = ? AND role = 'admin' AND password_hash <> ?
      `).run(account.passwordHash, account.id, account.passwordHash);
      if (updated.changes) this.db.prepare('DELETE FROM account_sessions WHERE account_id = ?').run(account.id);
    }).immediate();
  }

  findAccountByUsername(username: string): AccountRecord | undefined {
    return this.db.prepare<[string], AccountRecord>(`
      SELECT id, username, role, password_hash AS passwordHash FROM accounts WHERE username = ?
    `).get(username);
  }

  findSession(tokenHash: string, now: number): AccountSession | undefined {
    const row = this.db.prepare<[string, number], PersonalAccount & { expiresAt: number }>(`
      SELECT a.id, a.username, a.role, s.expires_at AS expiresAt
      FROM account_sessions s JOIN accounts a ON a.id = s.account_id
      WHERE s.token_hash = ? AND s.expires_at > ?
    `).get(tokenHash, now);
    if (!row) return undefined;
    const { expiresAt, ...account } = row;
    return { account, tokenHash, expiresAt };
  }

  createSession(session: AccountSession, now: number): void {
    this.db.prepare('DELETE FROM account_sessions WHERE expires_at <= ?').run(now);
    this.db.prepare(`
      INSERT INTO account_sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)
    `).run(session.tokenHash, session.account.id, now, session.expiresAt);
  }

  deleteSession(tokenHash: string): void {
    this.db.prepare('DELETE FROM account_sessions WHERE token_hash = ?').run(tokenHash);
  }

  createInvitation(codeHash: string, adminId: string, now: number, expiresAt: number): void {
    this.db.prepare(`
      INSERT INTO account_invitations (code_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)
    `).run(codeHash, adminId, now, expiresAt);
  }

  isInvitationUsable(codeHash: string, now: number): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM account_invitations WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
    `).get(codeHash, now));
  }

  createInvitedAccount(account: AccountRecord, session: AccountSession, codeHash: string, now: number): void {
    this.db.transaction(() => {
      const claim = this.db.prepare(`
        UPDATE account_invitations SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
      `).run(now, codeHash, now);
      if (!claim.changes) throw domainError('INVALID_INVITE_CODE');
      if (!this.insertAccount(account, now)) throw domainError('ACCOUNT_USERNAME_TAKEN');
      this.createSession(session, now);
    }).immediate();
  }

  listDevices(accountId: string): PersonalDeviceRecord[] {
    return this.db.prepare<[string], PersonalDeviceRecord>(`
      SELECT ${deviceFields} FROM personal_devices WHERE account_id = ? AND revoked_at IS NULL
      ORDER BY last_seen_at DESC, id
    `).all(accountId);
  }

  findDevice(accountId: string, deviceId: string): PersonalDeviceRecord | undefined {
    return this.db.prepare<[string, string], PersonalDeviceRecord>(`
      SELECT ${deviceFields} FROM personal_devices WHERE account_id = ? AND id = ? AND revoked_at IS NULL
    `).get(accountId, deviceId);
  }

  bindDevice(accountId: string, deviceId: string, keyHash: string, now: number): PersonalDeviceRecord | undefined {
    return this.db.prepare<[number, string, string, string], PersonalDeviceRecord>(`
      UPDATE personal_devices SET last_seen_at = MAX(last_seen_at, ?)
      WHERE account_id = ? AND id = ? AND key_hash = ? AND revoked_at IS NULL RETURNING ${deviceFields}
    `).get(now, accountId, deviceId, keyHash);
  }

  registerDevice(accountId: string, keyHash: string, device: PersonalDeviceRecord): PersonalDeviceRecord {
    const saved = this.db.prepare<[string, string, string, string, string, number], PersonalDeviceRecord>(`
      INSERT INTO personal_devices (id, account_id, key_hash, platform, label, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (account_id, key_hash) DO UPDATE SET
        label = excluded.label, last_seen_at = MAX(personal_devices.last_seen_at, excluded.last_seen_at)
      WHERE personal_devices.revoked_at IS NULL RETURNING ${deviceFields}
    `).get(device.id, accountId, keyHash, device.platform, device.label, device.lastSeenAt);
    if (!saved) throw domainError('PERSONAL_DEVICE_REVOKED');
    return saved;
  }

  touchDevice(accountId: string, deviceId: string, now: number): void {
    this.db.prepare(`
      UPDATE personal_devices SET last_seen_at = MAX(last_seen_at, ?)
      WHERE account_id = ? AND id = ? AND revoked_at IS NULL
    `).run(now, accountId, deviceId);
  }

  revokeDevice(accountId: string, deviceId: string, now: number): void {
    const result = this.db.prepare(`
      UPDATE personal_devices SET revoked_at = COALESCE(revoked_at, ?) WHERE account_id = ? AND id = ?
    `).run(now, accountId, deviceId);
    if (!result.changes) throw domainError('PERSONAL_DEVICE_NOT_FOUND');
  }

  private insertAccount(account: AccountRecord, now: number): boolean {
    const result = this.db.prepare(`
      INSERT INTO accounts (id, username, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (username) DO NOTHING
    `).run(account.id, account.username, account.role, account.passwordHash, now);
    return result.changes === 1;
  }
}
