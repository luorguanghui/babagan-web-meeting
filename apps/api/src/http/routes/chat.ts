import { CHAT_MAX_IMAGE_BYTES, ChatPostSchema, type ChatPost } from '@meeting/contracts';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { P2pRoomRegistry } from '../../p2p/room-registry.js';
import { participantCookie, readMeetingSessionCookie } from '../../security/session-token.js';
import type { ParticipantApplicationService } from '../../services/participant-application-service.js';
import type { MeetingChat } from '../../services/meeting-chat.js';
import { SessionAuthenticationError } from '../auth.js';
import { generalApiRateLimit } from '../rate-limit.js';

export function registerChatRoutes(app: FastifyInstance, dependencies: {
  participants: ParticipantApplicationService; p2p: P2pRoomRegistry; chat: MeetingChat;
}) {
  const { participants, p2p, chat } = dependencies;
  const url = '/api/v1/meetings/:slug/chat';
  const slug = Type.String({ minLength: 22, maxLength: 256 });
  const params = Type.Object({ slug });
  const auth = (request: FastifyRequest, room: string) => {
    const token = readMeetingSessionCookie(request, participantCookie, room);
    if (!token) throw new SessionAuthenticationError();
    return participants.authenticate(token, room);
  };
  const limit = (groupId: string, max: number) => app.rateLimit({ ...generalApiRateLimit({ max }), groupId });
  app.get<{ Params: { slug: string } }>(url, {
    schema: { params }, onRequest: limit('chat-read', 600)
  }, async (request, reply) => {
    auth(request, request.params.slug);
    return reply.header('Cache-Control', 'private, no-store').send(chat.history(request.params.slug));
  });
  app.get<{ Params: { slug: string; id: string } }>(url + '/images/:id', {
    schema: { params: Type.Object({ slug, id: Type.String({ pattern: '^[0-9a-f-]{36}$' }) }) },
    onRequest: limit('chat-image', 600)
  }, async (request, reply) => {
    const { slug, id } = request.params;
    auth(request, slug);
    reply.header('Cache-Control', 'private, no-store');
    const bytes = chat.image(slug, id);
    if (!bytes) return reply.status(404).send();
    return reply.type('image/jpeg').header('X-Content-Type-Options', 'nosniff').send(bytes);
  });
  app.post<{ Params: { slug: string }; Body: ChatPost }>(url, {
    schema: { params }, bodyLimit: Math.ceil(CHAT_MAX_IMAGE_BYTES / 3) * 4 + 16_384,
    onRequest: limit('chat-write', 120), logLevel: 'warn',
    preParsing: async (request, _reply, payload) => { auth(request, request.params.slug); return payload; }
  }, async (request, reply) => {
    const { slug } = request.params;
    const sender = auth(request, slug);
    if (!Value.Check(ChatPostSchema, request.body)) return reply.status(400).send();
    if (request.body.participantIdentity !== sender.identity) throw new SessionAuthenticationError();
    const message = chat.post(slug, sender, request.body);
    if (!message) return reply.status(400).send();
    // Only an invalidation crosses the media signaling channel. Even history
    // and image reads require a fresh check of the meeting cookie.
    p2p.broadcast(slug, { type: 'chat-changed' }, sender.identity);
    return reply.header('Cache-Control', 'private, no-store').status(201).send(message);
  });
}
