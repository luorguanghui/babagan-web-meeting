import { Static, Type } from '@sinclair/typebox';
import { P2pPunchClientMessageSchema, P2pPunchStartSchema, P2pPunchUpdateSchema, P2pRecoveryRouteSchema, p2pHandoverSchema } from './p2p.js';

const exact = { additionalProperties: false } as const;
export const PersonalIdSchema = Type.String({ pattern: '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' });
export const PersonalKeySchema = Type.String({ pattern: '^[A-Za-z0-9_-]{43}$' });
const UsernameSchema = Type.String({ minLength: 3, maxLength: 40, pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]*$' });
const LoginFields = { username: UsernameSchema, password: Type.String({ minLength: 1, maxLength: 256 }) };

export const PersonalAccountSchema = Type.Object({
  id: PersonalIdSchema,
  username: UsernameSchema,
  role: Type.Union([Type.Literal('admin'), Type.Literal('member')])
}, exact);
export type PersonalAccount = Static<typeof PersonalAccountSchema>;

export const AccountLoginSchema = Type.Object(LoginFields, exact);
export const AccountRegistrationSchema = Type.Object({
  ...LoginFields, password: Type.String({ minLength: 8, maxLength: 256 }), inviteCode: PersonalKeySchema
}, exact);
export const AccountSessionSchema = Type.Object({ account: Type.Union([PersonalAccountSchema, Type.Null()]) }, exact);
export const AccountSignedInSchema = Type.Object({ account: PersonalAccountSchema }, exact);
export const AccountInvitationSchema = Type.Object({ code: PersonalKeySchema, expiresAt: Type.Integer() }, exact);
export type AccountInvitation = Static<typeof AccountInvitationSchema>;

const PlatformSchema = Type.Union([Type.Literal('windows'), Type.Literal('android'), Type.Literal('browser')]);
const LabelSchema = Type.String({ minLength: 1, maxLength: 80 });
export const PersonalDeviceSchema = Type.Object({
  id: PersonalIdSchema,
  platform: PlatformSchema,
  label: LabelSchema,
  online: Type.Boolean(),
  acceptsControl: Type.Boolean(),
  lastSeenAt: Type.Integer()
}, exact);
export type PersonalDevice = Static<typeof PersonalDeviceSchema>;
export const PersonalDeviceListSchema = Type.Object({ devices: Type.Array(PersonalDeviceSchema) }, exact);
export const PersonalDeviceRegistrationSchema = Type.Object({ key: PersonalKeySchema, platform: PlatformSchema, label: LabelSchema }, exact);
export const PersonalDeviceResponseSchema = Type.Object({ device: PersonalDeviceSchema }, exact);
export const VerifyPersonalHostSchema = Type.Object({
  accountId: PersonalIdSchema, deviceId: PersonalIdSchema, sessionId: PersonalIdSchema, ticket: PersonalKeySchema
}, exact);
export type VerifyPersonalHost = Static<typeof VerifyPersonalHostSchema>;
export const VerifyPersonalTransportSchema = Type.Object({
  sessionId: PersonalIdSchema, deviceId: PersonalIdSchema, punchId: PersonalIdSchema, ticket: PersonalKeySchema,
  role: Type.Union([Type.Literal('sharer'), Type.Literal('viewer')])
}, exact);
export type VerifyPersonalTransport = Static<typeof VerifyPersonalTransportSchema>;

const session = { sessionId: PersonalIdSchema };
const GenerationSchema = Type.String({ minLength: 1, maxLength: 128 });
const generation = Type.Optional(GenerationSchema);
const sdp = Type.String({ minLength: 1, maxLength: 64 * 1024 });
const CandidatesSchema = Type.Union([Type.String({ minLength: 1, maxLength: 8192 }), Type.Null()]);
const PersonalVideoHeightSchema = Type.Union([Type.Literal(1080), Type.Literal(2160)]);
export const PersonalSignalSchema = Type.Union([
  p2pHandoverSchema({ type: Type.Literal('route-handover'), ...session }),
  Type.Object({ type: Type.Literal('desktop-lock'), ...session, locked: Type.Boolean() }, exact),
  Type.Object({ type: Type.Literal('video-loss'), ...session, generation: GenerationSchema,
    lost: Type.Integer({ minimum: 0, maximum: 100_000 }),
    received: Type.Integer({ minimum: 1, maximum: 100_000 }),
    receivedBitsPerSecond: Type.Integer({ minimum: 1, maximum: 100_000_000 }) }, exact),
  Type.Object({ type: Type.Literal('offer'), ...session, sdp, generation, punch: Type.Optional(Type.Literal(true)) }, exact),
  Type.Object({ type: Type.Literal('answer'), ...session, sdp, generation, punch: Type.Optional(Type.Literal(true)) }, exact),
  Type.Object({ type: Type.Literal('ice'), ...session, candidate: CandidatesSchema, generation }, exact),
  Type.Object({ type: Type.Literal('media-ready'), ...session, generation }, exact),
  Type.Object({ type: Type.Literal('video-resolution'), ...session, videoHeight: PersonalVideoHeightSchema }, exact),
  Type.Object({ type: Type.Literal('video-resolution-state'), ...session, videoHeight: Type.Literal(1080), maxVideoHeight: Type.Literal(1080) }, exact),
  Type.Object({ type: Type.Literal('video-resolution-state'), ...session, videoHeight: PersonalVideoHeightSchema, maxVideoHeight: Type.Literal(2160) }, exact),
  Type.Object({ type: Type.Literal('retry'), ...session, iceRestartGeneration: Type.Optional(GenerationSchema) }, exact),
  Type.Object({ type: Type.Literal('retry'), ...session, iceRestartGeneration: GenerationSchema, route: P2pRecoveryRouteSchema }, exact)
]);
export type PersonalSignal = Static<typeof PersonalSignalSchema>;

const EndReasonSchema = Type.Union([Type.Literal('stopped'), Type.Literal('offline'), Type.Literal('unavailable')]);
export const PersonalClientMessageSchema = Type.Union([
  Type.Object({ type: Type.Literal('punch'), ...session, message: P2pPunchClientMessageSchema }, exact),
  Type.Object({ type: Type.Literal('hello'), deviceId: PersonalIdSchema, key: PersonalKeySchema, acceptsControl: Type.Boolean(),
    resumeSessionId: Type.Optional(PersonalIdSchema) }, exact),
  Type.Object({ type: Type.Literal('availability'), acceptsControl: Type.Boolean() }, exact),
  Type.Object({ type: Type.Literal('connect'), targetId: PersonalIdSchema, relayOnly: Type.Boolean() }, exact),
  Type.Object({ type: Type.Literal('ice-servers'), ...session }, exact),
  Type.Object({ type: Type.Literal('end'), ...session, reason: Type.Union([Type.Literal('stopped'), Type.Literal('unavailable')]) }, exact),
  PersonalSignalSchema
]);
export type PersonalClientMessage = Static<typeof PersonalClientMessageSchema>;

const IceServersSchema = Type.Array(Type.Object({
  urls: Type.Array(Type.String()),
  username: Type.Optional(Type.String()),
  credential: Type.Optional(Type.String())
}, exact), { maxItems: 8 });
const AttachmentFields = { type: Type.Literal('session'), ...session, peer: PersonalDeviceSchema, relayOnly: Type.Boolean(), iceServers: IceServersSchema,
  punch: Type.Optional(Type.Literal(true)), routeHandover: Type.Optional(Type.Literal(true)),
  qualityHandover: Type.Optional(Type.Literal(true)), resumable: Type.Optional(Type.Literal(true)) };
export const PersonalSessionSchema = Type.Union([
  Type.Object({ ...AttachmentFields, role: Type.Literal('host'), ticket: PersonalKeySchema }, exact),
  Type.Object({ ...AttachmentFields, role: Type.Literal('viewer') }, exact)
]);
export type PersonalSession = Static<typeof PersonalSessionSchema>;
export const PersonalServerMessageSchema = Type.Union([
  Type.Object({ type: Type.Literal('punch'), ...session, message: P2pPunchStartSchema, transportTicket: PersonalKeySchema }, exact),
  Type.Object({ type: Type.Literal('punch'), ...session, message: P2pPunchUpdateSchema, transportTicket: Type.Optional(Type.Never()) }, exact),
  Type.Object({ type: Type.Literal('ready'), resumedSessionId: Type.Optional(PersonalIdSchema) }, exact),
  Type.Object({ type: Type.Literal('session-network'), ...session,
    state: Type.Union([Type.Literal('reconnecting'), Type.Literal('resumed')]) }, exact),
  Type.Object({ type: Type.Literal('devices-changed') }, exact),
  PersonalSessionSchema,
  PersonalSignalSchema,
  Type.Object({ type: Type.Literal('ice-servers'), ...session, iceServers: IceServersSchema }, exact),
  Type.Object({ type: Type.Literal('ended'), ...session, reason: EndReasonSchema }, exact),
  Type.Object({ type: Type.Literal('error'), code: Type.Union([
    Type.Literal('offline'), Type.Literal('busy'), Type.Literal('unavailable'), Type.Literal('forbidden')
  ]) }, exact)
]);
export type PersonalServerMessage = Static<typeof PersonalServerMessageSchema>;

export interface PersonalHostStatus { enrolled: boolean; ready: boolean; privileged: boolean }
