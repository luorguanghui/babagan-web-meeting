export type DomainErrorCode =
  | 'ADMIN_AUTH_FAILED'
  | 'ACCOUNT_AUTH_FAILED'
  | 'INVALID_INVITE_CODE'
  | 'ACCOUNT_USERNAME_TAKEN'
  | 'PERSONAL_DEVICE_NOT_FOUND'
  | 'PERSONAL_DEVICE_REVOKED'
  | 'PERSONAL_HOST_TICKET_INVALID'
  | 'MEETING_ALREADY_ACTIVE'
  | 'MEETING_LIMIT_REACHED'
  | 'MEETING_NOT_FOUND'
  | 'MEETING_EXPIRED'
  | 'MEETING_FULL'
  | 'INVALID_MEETING_PASSWORD'
  | 'SHARE_ALREADY_ACTIVE'
  | 'SHARE_NOT_AUTHORIZED'
  | 'HOST_TRANSFER_UNAVAILABLE'
  | 'UNSUPPORTED_CLIENT'
  | 'MEDIA_SERVICE_UNAVAILABLE';

export class DomainError extends Error {
  public constructor(public readonly code: DomainErrorCode) {
    super(code);
    this.name = 'DomainError';
  }
}

export function domainError(code: DomainErrorCode): DomainError {
  return new DomainError(code);
}

export class SfuCleanupPendingError extends DomainError {
  constructor() { super('MEDIA_SERVICE_UNAVAILABLE'); }
}
