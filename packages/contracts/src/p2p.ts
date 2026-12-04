import { Static, Type, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { SchemaError } from './errors.js';
import { CloudflareSfuPublicationSchema } from './cloudflare-sfu.js';

export const P2P_ICE_NEGOTIATION_TIMEOUT_MS = 8000;
/** Deadline extension granted per ICE progress event while negotiating (candidate pair checks). */
export const P2P_ICE_NEGOTIATION_PROGRESS_TIMEOUT_MS = 8000;
/** Absolute ceiling for a negotiation from the first offer, including progress extensions and retries. */
export const P2P_ICE_NEGOTIATION_MAX_MS = 30_000;
export const P2P_ICE_DISCONNECT_TIMEOUT_MS = 5000;
export const P2P_RTP_STALL_TIMEOUT_MS = 5000;
export const P2P_MESSAGE_MAX_BYTES = 64 * 1024;
/** Terminal for this socket when its participant session is revoked or displaced. */
export const P2P_CLOSE_PARTICIPANT_SESSION = 4003;
export const P2P_SCREEN_BITRATES = [5_000_000, 8_000_000, 10_000_000, 15_000_000, 20_000_000] as const;
/**
 * Sharer uplink safety cap for the whole P2P screen share: the selected tier
 * applies per viewer, but the sum of all live session caps never exceeds this
 * budget. The 15/20 Mbps tiers give motion more room for one or two viewers;
 * four viewers remain capped at 10 Mbps each.
 */
export const P2P_TOTAL_UPLINK_BUDGET_BPS = 40_000_000;

export type P2pScreenBitrate = typeof P2P_SCREEN_BITRATES[number];

export const P2P_TURN_PROVIDERS = ['coturn'] as const;
export type P2pTurnProvider = typeof P2P_TURN_PROVIDERS[number];

export const P2pRecoveryRouteSchema = Type.Union([Type.Literal('ipv4-direct'), Type.Literal('turn')]);
export type P2pRecoveryRoute = Static<typeof P2pRecoveryRouteSchema>;

const IdentitySchema = Type.String({ minLength: 1, maxLength: 256 });
const ScreenTransportSchema = Type.Union([Type.Literal('peer'), Type.Literal('sfu')]);
const GenerationSchema = Type.String({ minLength: 1, maxLength: 128 });
const HandoverAttemptSchema = Type.String({ pattern: '^[a-f0-9-]{36}$' });
export function p2pHandoverSchema<T extends Record<string, TSchema>>(envelope: T) {
  const shared = { ...envelope, generation: GenerationSchema };
  return Type.Union([
    Type.Object({ ...shared, action: Type.Literal('prepare'), route: P2pRecoveryRouteSchema,
      attemptId: Type.Optional(HandoverAttemptSchema) }, { additionalProperties: false }),
    Type.Object({ ...shared, action: Type.Literal('select'), keepProbing: Type.Optional(Type.Literal(true)) }, { additionalProperties: false })
  ]);
}

export const P2pHandoverSchema = p2pHandoverSchema({});
export type P2pHandover = Static<typeof P2pHandoverSchema>;
const SdpSchema = Type.String({ minLength: 1, maxLength: P2P_MESSAGE_MAX_BYTES });
const CandidateSchema = Type.Union([
  Type.String({ minLength: 1, maxLength: P2P_MESSAGE_MAX_BYTES }),
  Type.Null()
]);

const PunchSecretSchema = Type.String({ pattern: '^[A-Za-z0-9_-]{43}$' });
const PunchIdSchema = Type.String({ pattern: '^[a-f0-9-]{36}$' });
const PunchGroupIdSchema = Type.String({ pattern: '^[a-zA-Z0-9_.:-]{1,64}$' });
const punchGroup = { id: PunchGroupIdSchema, proof: Type.Optional(PunchSecretSchema) };
const punchEndpoint = { ip: Type.String({ minLength: 2, maxLength: 45 }), port: Type.Integer({ minimum: 1024, maximum: 65535 }) };
export const P2pPunchGroupSchema = Type.Union([
  Type.Object({ ...punchGroup, family: Type.Union([Type.Literal(4), Type.Literal(6)]),
    samples: Type.Array(Type.Object({ server: Type.Integer({ minimum: 0, maximum: 7 }), ...punchEndpoint },
      { additionalProperties: false }), { minItems: 1, maxItems: 8 })
  }, { additionalProperties: false }),
  Type.Object({ ...punchGroup, host: Type.Literal(true), family: Type.Literal(6),
    samples: Type.Array(Type.Object({ server: Type.Literal(-1), ...punchEndpoint },
      { additionalProperties: false }), { minItems: 1, maxItems: 1 })
  }, { additionalProperties: false })
]);
export type P2pPunchGroup = Static<typeof P2pPunchGroupSchema>;
const PunchGroupsSchema = Type.Array(P2pPunchGroupSchema, { maxItems: 16 });
const punchClientBinding = { sessionId: PunchIdSchema, generation: GenerationSchema, to: IdentitySchema };
const punchServerBinding = {
  sessionId: PunchIdSchema, generation: GenerationSchema, sharer: IdentitySchema, viewer: IdentitySchema
};
export const P2pPunchStartSchema = Type.Object({
    type: Type.Literal('punch-start'), ...punchServerBinding,
    secret: PunchSecretSchema, stunUrls: Type.Array(Type.String({ maxLength: 512 }), { minItems: 1, maxItems: 8 }),
    witness: Type.Optional(Type.Object({
      url: Type.String({ minLength: 6, maxLength: 512 }),
      token: Type.String({ pattern: '^[a-f0-9]{64}$' })
    }, { additionalProperties: false }))
  }, { additionalProperties: false });
export const P2pPunchUpdateSchema = Type.Union([
  Type.Object({ type: Type.Literal('punch-peer'), ...punchServerBinding, groups: PunchGroupsSchema,
    localIds: Type.Array(PunchGroupIdSchema, { minItems: 1, maxItems: 16 }) }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('punch-stop'), ...punchServerBinding, reason: Type.String({ minLength: 1, maxLength: 80 })
  }, { additionalProperties: false })
]);
export const P2pPunchServerMessageSchema = Type.Union([P2pPunchStartSchema, P2pPunchUpdateSchema]);
export type P2pPunchServerMessage = Static<typeof P2pPunchServerMessageSchema>;

export const P2pPunchClientMessageSchema = Type.Union([
  Type.Object({ type: Type.Literal('punch-samples'), ...punchClientBinding, groups: PunchGroupsSchema }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('punch-cancel'), ...punchClientBinding }, { additionalProperties: false })
]);
export type P2pPunchClientMessage = Static<typeof P2pPunchClientMessageSchema>;
export const P2pClientMessageSchema = Type.Union([
  P2pPunchClientMessageSchema,
  p2pHandoverSchema({ type: Type.Literal('route-handover'), to: IdentitySchema }),
  Type.Object({
    type: Type.Literal('hello'),
    participantIdentity: IdentitySchema
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('offer'),
    to: IdentitySchema,
    sdp: SdpSchema,
    punch: Type.Optional(Type.Literal(true)),
    generation: Type.Optional(GenerationSchema),
    turnProvider: Type.Optional(Type.Literal('coturn'))
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('answer'),
    to: IdentitySchema,
    sdp: SdpSchema,
    punch: Type.Optional(Type.Literal(true)),
    generation: Type.Optional(GenerationSchema)
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('ice'),
    to: IdentitySchema,
    candidate: CandidateSchema,
    generation: Type.Optional(GenerationSchema)
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('media-ready'),
    to: IdentitySchema,
    generation: Type.Optional(GenerationSchema)
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('retry'),
    to: IdentitySchema,
    iceRestartGeneration: Type.Optional(GenerationSchema)
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('retry'), to: IdentitySchema, iceRestartGeneration: GenerationSchema, route: P2pRecoveryRouteSchema
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('bye'),
    to: IdentitySchema,
    reason: Type.Optional(Type.String({ minLength: 1, maxLength: 512 }))
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('screen-transport'),
    transport: ScreenTransportSchema
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('ping')
  }, { additionalProperties: false })
]);

export type P2pClientMessage = Static<typeof P2pClientMessageSchema>;

export const P2pServerMessageSchema = Type.Union([
  P2pPunchServerMessageSchema,
  p2pHandoverSchema({ type: Type.Literal('route-handover'), from: IdentitySchema }),
  Type.Object({
    type: Type.Literal('screen-sfu'),
    publication: Type.Union([CloudflareSfuPublicationSchema, Type.Null()])
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('welcome'),
    punch: Type.Optional(Type.Literal(true)),
    iceRestart: Type.Optional(Type.Literal(true)),
    routeRetry: Type.Optional(Type.Literal(true)),
    routeHandover: Type.Optional(Type.Literal(true)),
    screenSfu: Type.Optional(Type.Union([CloudflareSfuPublicationSchema, Type.Null()])),
    peers: Type.Array(Type.Object({
      identity: IdentitySchema,
      nickname: Type.String({ minLength: 1, maxLength: 40 })
    }, { additionalProperties: false }))
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('peer-joined'),
    peer: Type.Object({
      identity: IdentitySchema,
      nickname: Type.String({ minLength: 1, maxLength: 40 })
    }, { additionalProperties: false })
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('peer-left'),
    peer: Type.Object({
      identity: IdentitySchema
    }, { additionalProperties: false })
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('pong')
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('share-gone'),
    reason: Type.String({ minLength: 1 })
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('screen-transport'),
    transport: ScreenTransportSchema,
    from: IdentitySchema
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('error'),
    code: Type.String({ minLength: 1 }),
    message: Type.String({ minLength: 1 })
  }, { additionalProperties: false })
]);

export type P2pServerMessage = Static<typeof P2pServerMessageSchema>;

const textEncoder = new TextEncoder();

export function parseP2pClientMessage(raw: unknown): P2pClientMessage {
  try {
    if (serializedByteLength(raw) > P2P_MESSAGE_MAX_BYTES) {
      throw new SchemaError(`P2P client message exceeds ${P2P_MESSAGE_MAX_BYTES} bytes`);
    }
    if (!Value.Check(P2pClientMessageSchema, raw)) {
      throw new SchemaError('Invalid P2P client message');
    }
    return raw as P2pClientMessage;
  } catch (error) {
    if (error instanceof SchemaError) {
      throw error;
    }
    throw new SchemaError('Invalid P2P client message');
  }
}

function serializedByteLength(value: unknown): number {
  try {
    return textEncoder.encode(JSON.stringify(value) ?? '').length;
  } catch {
    return -1; // not JSON-serializable; let the schema check reject it
  }
}
