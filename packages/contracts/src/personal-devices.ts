import { Static, Type } from '@sinclair/typebox';
import { P2pPunchClientMessageSchema, P2pPunchStartSchema, P2pPunchUpdateSchema, P2pRecoveryRouteSchema, p2pHandoverSchema } from './p2p.js';
import { RtpLossWindowsSchema } from './rtp-loss.js';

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
const DiagnosticGeneration = Type.Optional(Type.String({ pattern: '^share-[a-f0-9]{32}-[0-9]{1,9}(?:-restart)?$' }));
const DiagnosticTimestamp = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const DiagnosticDuration = Type.Number({ minimum: 0, maximum: 60_000 });
const DiagnosticFrameRate = Type.Number({ minimum: 0, maximum: 240 });
const SecureCaptureDiagnosticSchema = Type.Object({
  backend: Type.Union([Type.Literal('dxgi'), Type.Literal('dxgi-cached'), Type.Literal('gdi'), Type.Literal('unknown')]),
  transfer: Type.Optional(Type.Union([Type.Literal('gpu-shared'), Type.Literal('cpu-pipe')])),
  width: Type.Optional(Type.Integer({ minimum: 1, maximum: 4096 })),
  height: Type.Optional(Type.Integer({ minimum: 1, maximum: 4096 })),
  grabMs: Type.Optional(DiagnosticDuration),
  pipeFps: Type.Optional(DiagnosticFrameRate),
  uploadFps: Type.Optional(DiagnosticFrameRate),
  encodedFps: Type.Optional(DiagnosticFrameRate),
  captureToRtpP95Ms: Type.Optional(DiagnosticDuration)
}, exact);
export type SecureCaptureDiagnostic = Static<typeof SecureCaptureDiagnosticSchema>;
const MotionApplyDiagnosticSchema = Type.Object({
  queueMs: DiagnosticDuration,
  nativeMs: DiagnosticDuration,
  accepted: Type.Boolean()
}, exact);
export type MotionApplyDiagnostic = Static<typeof MotionApplyDiagnosticSchema>;
const MotionRoundTripSchema = Type.Object({
  samples: Type.Integer({ minimum: 1, maximum: 100 }),
  p90Ms: DiagnosticDuration,
  p99Ms: DiagnosticDuration
}, exact);

const nativeEncoderErrorReasons = ['pipeline-error', 'helper-exited', 'local-connection-lost', 'sender-error',
  'offer-timeout', 'ice-setup-error'] as const;
export type NativeEncoderErrorReason = typeof nativeEncoderErrorReasons[number];

/** Older diagnostic collectors reject an entire signaling frame on an unknown reason. */
export function personalEncoderErrorReason(reason: string | undefined, includeStartupErrors: boolean): NativeEncoderErrorReason | undefined {
  if (!includeStartupErrors && (reason === 'offer-timeout' || reason === 'ice-setup-error')) return 'sender-error';
  return nativeEncoderErrorReasons.find(allowed => allowed === reason);
}

export const PersonalDiagnosticEventSchema = Type.Object({
  at: DiagnosticTimestamp,
  event: Type.Union(['session-start', 'session-ended', 'offer', 'answer', 'media-ready', 'media-route',
    'playback-confirmed', 'signaling-closed', 'signaling-resumed', 'media-recovery', 'handover-prepare',
    'handover-select', 'native-encoder-error', 'native-encoder-retry', 'browser-encoder-fallback',
    'control-input-sent', 'control-input-confirmed', 'motion-apply', 'motion-round-trip', 'secure-capture'].map(name => Type.Literal(name))),
  generation: DiagnosticGeneration,
  route: Type.Optional(Type.Union(['auto', 'p2p', 'turn', 'ipv4-direct', 'ipv6-direct'].map(name => Type.Literal(name)))),
  encoder: Type.Optional(Type.Union([Type.Literal('nvenc'), Type.Literal('browser')])),
  codec: Type.Optional(Type.Union(['av1', 'h265', 'h264'].map(name => Type.Literal(name)))),
  reason: Type.Optional(Type.Union(nativeEncoderErrorReasons.map(name => Type.Literal(name)))),
  secureCapture: Type.Optional(SecureCaptureDiagnosticSchema),
  motionApply: Type.Optional(MotionApplyDiagnosticSchema),
  motionRoundTrip: Type.Optional(MotionRoundTripSchema)
}, exact);
const SampleCount = Type.Optional(Type.Integer({ minimum: 1, maximum: 8 }));
export const ipv6SamplingStates = ['no-source', 'bind-failed', 'no-server', 'no-sample',
  'no-witness', 'no-receipt', 'receipt'] as const;
export type IPv6SamplingState = typeof ipv6SamplingStates[number];
export const PersonalPunchDiagnosticSchema = Type.Object({
  at: DiagnosticTimestamp, punchId: PersonalIdSchema, generation: DiagnosticGeneration,
  ipv6Status: Type.Optional(Type.Union(ipv6SamplingStates.map(state => Type.Literal(state)))),
  stage: Type.Union(['sampling', 'probing', 'round', 'hit', 'qualified', 'selected', 'media', 'control', 'fallback', 'direct']
    .map(stage => Type.Literal(stage))),
  family: Type.Optional(Type.Union([Type.Literal(4), Type.Literal(6)])),
  round: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
  mode: Type.Optional(Type.Union(['observed', 'observed-source-retry', 'cone-predict', 'linear-to-cone', 'both-linear',
    'cone-cross-send', 'cone-cross-bind', 'cone-birthday-send', 'symmetric-birthday-bind', 'mixed-birthday',
    'both-random-birthday'].map(mode => Type.Literal(mode)))),
  reason: Type.Optional(Type.Union(['round-finished', 'probe-budget-or-timeout', 'probe-timeout', 'probe-packet-budget-exhausted',
    'no-stun-observation', 'no-verified-public-address', 'no-common-address-family', 'network-unreachable',
    'peer-samples-timeout', 'peer-cancelled', 'candidate-not-selected', 'preflight-timeout'].map(reason => Type.Literal(reason)))),
  localSamples: SampleCount, localPorts: SampleCount, peerSamples: SampleCount, peerPorts: SampleCount
}, exact);
export type PersonalPunchDiagnostic = Static<typeof PersonalPunchDiagnosticSchema>;
export const PersonalDiagnosticsSchema = Type.Object({ type: Type.Literal('diagnostics'), ...session, final: Type.Boolean(),
  events: Type.Array(PersonalDiagnosticEventSchema, { maxItems: 24 }),
  punch: Type.Array(PersonalPunchDiagnosticSchema, { maxItems: 24 }),
  rtpLossWindows: Type.Optional(RtpLossWindowsSchema)
}, exact);
export type PersonalDiagnostics = Static<typeof PersonalDiagnosticsSchema>;
export const PersonalClientMessageSchema = Type.Union([
  PersonalDiagnosticsSchema,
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
  Type.Object({ type: Type.Literal('ready'), resumedSessionId: Type.Optional(PersonalIdSchema),
    diagnostics: Type.Optional(Type.Literal(true)), rtpLoss: Type.Optional(Type.Literal(true)),
    ipv6Status: Type.Optional(Type.Literal(true)), nativeStartupErrors: Type.Optional(Type.Literal(true)) }, exact),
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
