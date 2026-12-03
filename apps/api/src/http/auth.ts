import type {} from '@fastify/cookie';
import type { FastifyRequest } from 'fastify';

import { domainError } from '../domain/errors.js';
import type { AccountSession } from '../repositories/sqlite-account-repository.js';
import type { AccountService } from '../services/account-service.js';
import type { HostSession, ParticipantSession } from '../repositories/models.js';
import { accountCookie, hashSessionToken, hostCookie, participantCookie, readMeetingSessionCookie, readSignedSessionCookie, type SessionCookieKind } from '../security/session-token.js';

export interface SessionRepository {
  findHostSessionByTokenHash(tokenHash: string, now: number): HostSession | null;
  findParticipantSessionByTokenHash(tokenHash: string, now: number): ParticipantSession | null;
}

export class SessionAuthenticationError extends Error {
  readonly statusCode = 401;

  constructor() {
    super('Unauthorized session');
    this.name = 'SessionAuthenticationError';
  }
}

export function readAccountSession(request: FastifyRequest, accounts: AccountService): AccountSession | undefined {
  const token = readSignedSessionCookie(request, accountCookie);
  return token ? accounts.authenticate(token) : undefined;
}

export function requireAccountSession(request: FastifyRequest, accounts: AccountService): AccountSession {
  const session = readAccountSession(request, accounts);
  if (!session) throw domainError('ACCOUNT_AUTH_FAILED');
  return session;
}

export function requireHostSession(
  request: FastifyRequest,
  repository: SessionRepository,
  now: number,
  meetingId: string,
  meetingSlug: string
): HostSession {
  const token = requireSignedToken(request, hostCookie, meetingSlug);
  const session = repository.findHostSessionByTokenHash(hashSessionToken(token), now);
  if (!session || session.meetingId !== meetingId) throw new SessionAuthenticationError();
  return session;
}

export function requireParticipantSession(
  request: FastifyRequest,
  repository: SessionRepository,
  now: number,
  meetingId: string,
  meetingSlug: string
): ParticipantSession {
  const token = requireSignedToken(request, participantCookie, meetingSlug);
  const session = repository.findParticipantSessionByTokenHash(hashSessionToken(token), now);
  if (!session || session.meetingId !== meetingId) throw new SessionAuthenticationError();
  return session;
}

function requireSignedToken(request: FastifyRequest, cookieName: SessionCookieKind, meetingSlug: string): string {
  const token = readMeetingSessionCookie(request, cookieName, meetingSlug);
  if (!token) throw new SessionAuthenticationError();
  return token;
}
