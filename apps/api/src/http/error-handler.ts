import { randomUUID } from 'node:crypto';

import type { ApiErrorCode, ApiErrorResponse } from '@meeting/contracts';
import type { FastifyError, FastifyInstance } from 'fastify';

import { DomainError, SfuCleanupPendingError } from '../domain/errors.js';
import { InvalidLiveKitWebhookError } from '../livekit/webhook-handler.js';
import { SessionAuthenticationError } from './auth.js';
import { OriginValidationError } from './origin.js';
import { RateLimitError } from './rate-limit.js';

const publicErrors: Record<ApiErrorCode, { statusCode: number; message: string }> = {
  MEETING_NOT_FOUND: { statusCode: 404, message: 'Meeting not found' },
  MEETING_EXPIRED: { statusCode: 410, message: 'Meeting has ended' },
  MEETING_FULL: { statusCode: 409, message: 'Meeting is full' },
  MEETING_LIMIT_REACHED: { statusCode: 409, message: 'The limit of three open meetings has been reached' },
  INVALID_MEETING_PASSWORD: { statusCode: 401, message: 'Meeting password is invalid' },
  ADMIN_AUTH_FAILED: { statusCode: 401, message: 'Authentication failed' },
  ACCOUNT_AUTH_FAILED: { statusCode: 401, message: 'Sign in with a valid username and password' },
  INVALID_INVITE_CODE: { statusCode: 400, message: 'Invitation is invalid, expired or already used. Ask an administrator for a new invitation.' },
  ACCOUNT_USERNAME_TAKEN: { statusCode: 409, message: 'Username is already taken' },
  PERSONAL_DEVICE_NOT_FOUND: { statusCode: 404, message: 'Personal device not found' },
  PERSONAL_DEVICE_REVOKED: { statusCode: 410, message: 'This installation was removed. Enroll it again from the device.' },
  PERSONAL_HOST_TICKET_INVALID: { statusCode: 403, message: 'Host authorization expired or is unavailable. Start a new control session.' },
  SHARE_ALREADY_ACTIVE: { statusCode: 409, message: 'Screen sharing is already active' },
  SHARE_NOT_AUTHORIZED: { statusCode: 403, message: 'Operation is not authorized' },
  HOST_TRANSFER_UNAVAILABLE: { statusCode: 409, message: 'Choose another connected participant in this meeting.' },
  UNSUPPORTED_CLIENT: { statusCode: 400, message: 'Request is invalid' },
  RATE_LIMITED: { statusCode: 429, message: 'Too many attempts; try again later' },
  MEDIA_SERVICE_UNAVAILABLE: { statusCode: 503, message: 'Media service is unavailable' },
  P2P_FORBIDDEN: { statusCode: 403, message: 'P2P signaling is not permitted' },
  P2P_PEER_NOT_FOUND: { statusCode: 404, message: 'P2P peer is not online' }
};

export interface ApiErrorDetails {
  statusCode: number;
  body: ApiErrorResponse;
}

export function apiErrorDetails(error: unknown, correlationId: string): ApiErrorDetails {
  if (error instanceof SfuCleanupPendingError) {
    return details('MEDIA_SERVICE_UNAVAILABLE', 503, 'Cloudflare SFU cleanup is in progress; try again shortly', correlationId);
  }
  if (error instanceof DomainError) {
    if (error.code === 'MEETING_ALREADY_ACTIVE') {
      return details('MEETING_FULL', 409, 'An active meeting already exists', correlationId);
    }
    const mapped = publicErrors[error.code];
    return details(error.code, mapped.statusCode, mapped.message, correlationId);
  }
  if (error instanceof RateLimitError) {
    return details('RATE_LIMITED', error.statusCode, publicErrors.RATE_LIMITED.message, correlationId);
  }
  if (error instanceof SessionAuthenticationError) {
    return details('ADMIN_AUTH_FAILED', 401, 'Authentication failed', correlationId);
  }
  if (error instanceof OriginValidationError || error instanceof InvalidLiveKitWebhookError) {
    return details('SHARE_NOT_AUTHORIZED', 403, 'Operation is not authorized', correlationId);
  }
  if (isValidationError(error)) {
    return details('UNSUPPORTED_CLIENT', 400, 'Request validation failed', correlationId);
  }
  if (isFastifyContentTypeError(error)) {
    // Fastify rejects malformed request bodies (e.g. `Content-Type:
    // application/json` with an empty body) with `FST_ERR_CTP_*` errors that
    // carry their own 4xx status. These are client request-format problems and
    // must not surface as 500s.
    return details('UNSUPPORTED_CLIENT', error.statusCode ?? 400, 'Request body is invalid', correlationId);
  }
  return details('MEDIA_SERVICE_UNAVAILABLE', 500, 'Internal server error', correlationId);
}

export function registerErrorHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    const mapped = apiErrorDetails(new DomainError('MEETING_NOT_FOUND'), request.id || randomUUID());
    reply.status(mapped.statusCode).send(mapped.body);
  });
  app.setErrorHandler((error, request, reply) => {
    const correlationId = request.id || randomUUID();
    const mapped = apiErrorDetails(error, correlationId);
    if (error instanceof SfuCleanupPendingError) reply.header('Retry-After', '5');
    if (mapped.statusCode >= 500) {
      request.log.error({ correlationId }, 'Unhandled API error');
    }
    reply.status(mapped.statusCode).send(mapped.body);
  });
}

function details(
  code: ApiErrorCode,
  statusCode: number,
  message: string,
  correlationId: string
): ApiErrorDetails {
  return { statusCode, body: { error: { code, message, correlationId } } };
}

function isValidationError(error: unknown): error is FastifyError {
  return error instanceof Error && 'validation' in error;
}

/**
 * Fastify content-type parser errors (`FST_ERR_CTP_*`) that describe a
 * client-side request-body problem. Only 4xx variants are recognized; parser
 * plugin-configuration errors (500) are left to the unhandled-error fallback.
 */
function isFastifyContentTypeError(error: unknown): error is FastifyError {
  if (!(error instanceof Error)) return false;
  const candidate = error as Error & { code?: unknown; statusCode?: unknown };
  return typeof candidate.code === 'string'
    && candidate.code.startsWith('FST_ERR_CTP_')
    && typeof candidate.statusCode === 'number'
    && candidate.statusCode >= 400
    && candidate.statusCode < 500;
}
