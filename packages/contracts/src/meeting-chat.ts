import { Type, type Static } from '@sinclair/typebox';

export const CHAT_MAX_TEXT = 2000;
export const CHAT_MAX_IMAGE_BYTES = 384 * 1024;
export const CHAT_IMAGE_EDGE = 1600;
export const CHAT_TTL_MS = 30 * 60_000;
export const CHAT_LIMIT = 100;

export const ChatPostSchema = Type.Object({
  participantIdentity: Type.String({ minLength: 1, maxLength: 256 }),
  text: Type.String({ maxLength: CHAT_MAX_TEXT }),
  jpeg: Type.Optional(Type.String({ minLength: 4, maxLength: Math.ceil(CHAT_MAX_IMAGE_BYTES / 3) * 4 }))
}, { additionalProperties: false });

export const ChatMessageSchema = Type.Object({
  id: Type.String({ pattern: '^[0-9a-f-]{36}$' }),
  sender: Type.String(),
  name: Type.String(),
  sentAt: Type.Integer(),
  text: Type.String(),
  image: Type.Optional(Type.Object({ width: Type.Integer(), height: Type.Integer() }))
});

export const ChatHistorySchema = Type.Object({
  now: Type.Integer(),
  messages: Type.Array(ChatMessageSchema, { maxItems: CHAT_LIMIT })
});
export type ChatPost = Static<typeof ChatPostSchema>;
export type ChatMessage = Static<typeof ChatMessageSchema>;
export type ChatHistory = Static<typeof ChatHistorySchema>;
