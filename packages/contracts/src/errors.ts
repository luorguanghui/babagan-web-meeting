import { Static, Type } from '@sinclair/typebox';

export const ApiErrorCodeSchema = Type.Union([
  Type.Literal('MEETING_NOT_FOUND'),
  Type.Literal('MEETING_EXPIRED'),
  Type.Literal('MEETING_FULL'),
  Type.Literal('MEETING_LIMIT_REACHED'),
  Type.Literal('INVALID_MEETING_PASSWORD'),
  Type.Literal('ADMIN_AUTH_FAILED'),
  Type.Literal('SHARE_ALREADY_ACTIVE'),
  Type.Literal('SHARE_NOT_AUTHORIZED'),
  Type.Literal('HOST_TRANSFER_UNAVAILABLE'),
  Type.Literal('UNSUPPORTED_CLIENT'),
  Type.Literal('RATE_LIMITED'),
  Type.Literal('MEDIA_SERVICE_UNAVAILABLE'),
  Type.Literal('P2P_FORBIDDEN'),
  Type.Literal('P2P_PEER_NOT_FOUND'),
  Type.Literal('ACCOUNT_AUTH_FAILED'),
  Type.Literal('INVALID_INVITE_CODE'),
  Type.Literal('ACCOUNT_USERNAME_TAKEN'),
  Type.Literal('PERSONAL_DEVICE_NOT_FOUND'),
  Type.Literal('PERSONAL_DEVICE_REVOKED'),
  Type.Literal('PERSONAL_HOST_TICKET_INVALID')
]);

export type ApiErrorCode = Static<typeof ApiErrorCodeSchema>;

export class SchemaError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'SchemaError';
  }
}
