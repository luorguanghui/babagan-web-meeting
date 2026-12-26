import { Static, Type } from '@sinclair/typebox';

import { ApiErrorCodeSchema } from './errors.js';

export const CreateMeetingRequestSchema = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 80 }),
  adminPassword: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  meetingPassword: Type.Optional(Type.String({ minLength: 6, maxLength: 128 }))
}, { additionalProperties: false });

export type CreateMeetingRequest = Static<typeof CreateMeetingRequestSchema>;

export const CreateMeetingResponseSchema = Type.Object({
  slug: Type.String({ minLength: 22, maxLength: 256 }),
  joinUrl: Type.String({ minLength: 1, pattern: '^https?://' })
}, { additionalProperties: false });

export type CreateMeetingResponse = Static<typeof CreateMeetingResponseSchema>;

export const JoinMeetingRequestSchema = Type.Object({
  nickname: Type.String({ minLength: 1, maxLength: 40 }),
  meetingPassword: Type.Optional(Type.String({ maxLength: 128 }))
}, { additionalProperties: false });

export type JoinMeetingRequest = Static<typeof JoinMeetingRequestSchema>;

export const MeetingSummarySchema = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 80 }),
  status: Type.Union([
    Type.Literal('created'),
    Type.Literal('active'),
    Type.Literal('grace'),
    Type.Literal('ended'),
    Type.Literal('expired')
  ]),
  requiresPassword: Type.Boolean(),
  isFull: Type.Boolean()
}, { additionalProperties: false });

export type MeetingSummary = Static<typeof MeetingSummarySchema>;

export const NonTerminalMeetingStatusSchema = Type.Union([
  Type.Literal('created'),
  Type.Literal('active'),
  Type.Literal('grace')
]);

export const CurrentMeetingSchema = Type.Object({
  slug: Type.String({ minLength: 22, maxLength: 256 }),
  name: Type.String({ minLength: 1, maxLength: 80 }),
  status: NonTerminalMeetingStatusSchema,
  joinUrl: Type.String({ minLength: 1, pattern: '^https?://' }),
  requiresPassword: Type.Boolean(),
  isFull: Type.Boolean()
}, { additionalProperties: false });

export const CurrentMeetingResponseSchema = Type.Object({
  meeting: Type.Union([CurrentMeetingSchema, Type.Null()])
}, { additionalProperties: false });

export type CurrentMeeting = Static<typeof CurrentMeetingSchema>;
export type CurrentMeetingResponse = Static<typeof CurrentMeetingResponseSchema>;

export const MAX_OPEN_MEETINGS = 3;

// Keep the legacy single-room response closed and unchanged for cached clients.
export const OpenMeetingSchema = Type.Object({
  ...CurrentMeetingSchema.properties,
  unavailable: Type.Optional(Type.Literal(true))
}, { additionalProperties: false });

export const OpenMeetingsResponseSchema = Type.Object({
  meetings: Type.Array(OpenMeetingSchema, { maxItems: MAX_OPEN_MEETINGS }),
  maxOpenMeetings: Type.Literal(MAX_OPEN_MEETINGS)
}, { additionalProperties: false });

export type OpenMeeting = Static<typeof OpenMeetingSchema>;
export type OpenMeetingsResponse = Static<typeof OpenMeetingsResponseSchema>;

export const AdminEndMeetingRequestSchema = Type.Object({
  adminPassword: Type.String({ minLength: 1, maxLength: 256 })
}, { additionalProperties: false });

export type AdminEndMeetingRequest = Static<typeof AdminEndMeetingRequestSchema>;

export const ScreenShareCodecSchema = Type.Union([
  Type.Literal('auto'),
  Type.Literal('h264'),
  Type.Literal('vp8')
]);

export type ScreenShareCodec = Static<typeof ScreenShareCodecSchema>;

/**
 * Screen-share quality presets. Each preset fixes the capture resolution,
 * frame rate and degradation policy; `standard` is the default.
 */
export const ScreenShareQualitySchema = Type.Union([
  Type.Literal('flow'),      // 720p30, resolution first (weak-network friendly)
  Type.Literal('standard'),  // 1080p30, frame-rate first (default)
  Type.Literal('motion'),    // 1080p60, frame-rate first (high motion)
  Type.Literal('detail60')   // 1080p60, resolution first (sharp detail)
]);

export type ScreenShareQuality = Static<typeof ScreenShareQualitySchema>;

export const ParticipantSummarySchema = Type.Object({
  identity: Type.String({ minLength: 1, maxLength: 256 }),
  name: Type.String({ minLength: 1, maxLength: 40 }),
  isSharing: Type.Boolean()
}, { additionalProperties: false });

export type ParticipantSummary = Static<typeof ParticipantSummarySchema>;

export const ParticipantsResponseSchema = Type.Object({
  participants: Type.Array(ParticipantSummarySchema, { maxItems: 5 })
}, { additionalProperties: false });

export type ParticipantsResponse = Static<typeof ParticipantsResponseSchema>;

export const JoinMeetingResponseSchema = Type.Object({
  participantIdentity: Type.String({ minLength: 1, maxLength: 256 }),
  participantName: Type.String({ minLength: 1, maxLength: 40 }),
  livekitUrl: Type.String({ minLength: 1, pattern: '^wss://' }),
  token: Type.String({ minLength: 1 }),
  meetingExpiresAt: Type.Integer({ minimum: 0 }),
  permissions: Type.Object({
    publishSources: Type.Array(Type.Union([
      Type.Literal('microphone'),
      Type.Literal('screen_share'),
      Type.Literal('screen_share_audio')
    ]), { minItems: 1, uniqueItems: true })
  }, { additionalProperties: false })
}, { additionalProperties: false });

export type JoinMeetingResponse = Static<typeof JoinMeetingResponseSchema>;

export const RefreshParticipantTokenResponseSchema = Type.Object({
  participantIdentity: Type.String({ minLength: 1, maxLength: 256 }),
  participantName: Type.String({ minLength: 1, maxLength: 40 }),
  livekitUrl: Type.String({ minLength: 1, pattern: '^wss://' }),
  token: Type.String({ minLength: 1 }),
  meetingExpiresAt: Type.Integer({ minimum: 0 }),
  permissions: Type.Object({
    canPublishMicrophone: Type.Literal(true),
    canShareScreen: Type.Boolean()
  }, { additionalProperties: false })
}, { additionalProperties: false });

export type RefreshParticipantTokenResponse = Static<typeof RefreshParticipantTokenResponseSchema>;

export const KickParticipantRequestSchema = Type.Object({
  participantIdentity: Type.String({ minLength: 1, maxLength: 256 })
}, { additionalProperties: false });

export type KickParticipantRequest = Static<typeof KickParticipantRequestSchema>;

export const ShareGrantRequestSchema = Type.Object({
  participantIdentity: Type.String({ minLength: 1, maxLength: 256 })
}, { additionalProperties: false });

export type ShareGrantRequest = Static<typeof ShareGrantRequestSchema>;

export const HostTransferRequestSchema = Type.Object({
  participantIdentity: Type.String({ minLength: 1, maxLength: 256 })
}, { additionalProperties: false });
export type HostTransferRequest = Static<typeof HostTransferRequestSchema>;

export const MeetingHostStateSchema = Type.Object({
  participantIdentity: Type.String({ minLength: 1, maxLength: 256 }),
  hostIdentity: Type.Union([Type.String({ minLength: 1, maxLength: 256 }), Type.Null()])
}, { additionalProperties: false });
export type MeetingHostState = Static<typeof MeetingHostStateSchema>;

export const ApiErrorResponseSchema = Type.Object({
  error: Type.Object({
    code: ApiErrorCodeSchema,
    message: Type.String({ minLength: 1 }),
    correlationId: Type.String({ minLength: 1 })
  }, { additionalProperties: false })
}, { additionalProperties: false });

export type ApiErrorResponse = Static<typeof ApiErrorResponseSchema>;
