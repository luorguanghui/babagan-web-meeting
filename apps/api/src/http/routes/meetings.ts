import {
  AdminEndMeetingRequestSchema,
  CreateMeetingRequestSchema,
  type CreateMeetingRequest,
  CreateMeetingResponseSchema,
  CurrentMeetingResponseSchema,
  OpenMeetingsResponseSchema,
  MAX_OPEN_MEETINGS,
  KickParticipantRequestSchema,
  HostTransferRequestSchema,
  type HostTransferRequest,
  MeetingHostStateSchema,
  MeetingSummarySchema,
  ShareGrantRequestSchema
} from '@meeting/contracts';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import type { CloudflareMoqService } from '../../services/cloudflare-moq.js';
import type { CloudflareSfuService } from '../../services/cloudflare-sfu.js';
import type { AppConfig } from '../../config.js';
import { domainError } from '../../domain/errors.js';
import type { P2pRoomRegistry } from '../../p2p/room-registry.js';
import type { AccountService } from '../../services/account-service.js';
import type { HostApplicationService } from '../../services/host-application-service.js';
import type { MeetingService } from '../../services/meeting-service.js';
import type { ParticipantApplicationService } from '../../services/participant-application-service.js';
import { clearMeetingSessionCookie, hostCookie, participantCookie, readMeetingSessionCookie, setHostSessionCookie } from '../../security/session-token.js';
import { requireAccountSession, SessionAuthenticationError } from '../auth.js';
import { adminPasswordRateLimit, generalApiRateLimit } from '../rate-limit.js';

const SlugParamsSchema = Type.Object({ slug: Type.String({ minLength: 22, maxLength: 256 }) });

export function registerMeetingRoutes(app: FastifyInstance, dependencies: {
  config: AppConfig;
  meetings: MeetingService;
  hosts: HostApplicationService;
  accounts?: AccountService;
  participants: ParticipantApplicationService;
  p2p: P2pRoomRegistry;
  screenSfu: CloudflareSfuService;
  screenMoq: CloudflareMoqService;
}): void {
  app.post('/api/v1/meetings', {
    schema: { body: CreateMeetingRequestSchema, response: { 201: CreateMeetingResponseSchema } },
    preHandler: app.rateLimit(dependencies.accounts ? generalApiRateLimit() : adminPasswordRateLimit())
  }, async (request, reply) => {
    const body = request.body as CreateMeetingRequest;
    let result;
    if (dependencies.accounts) {
      requireAccountSession(request, dependencies.accounts);
      result = await dependencies.hosts.createAuthorizedMeeting(body);
    } else {
      if (!body.adminPassword) throw domainError('UNSUPPORTED_CLIENT');
      result = await dependencies.hosts.createMeeting({ ...body, adminPassword: body.adminPassword });
    }
    setHostSessionCookie(reply, result.rawHostToken, result.meeting.slug, result.meeting.expiresAt);
    return reply.status(201).send({
      slug: result.meeting.slug,
      joinUrl: new URL(`/meetings/${result.meeting.slug}`, dependencies.config.publicBaseUrl).toString()
    });
  });

  app.get('/api/v1/meetings/current', {
    schema: { response: { 200: CurrentMeetingResponseSchema } },
    preHandler: app.rateLimit(generalApiRateLimit())
  }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const meeting = await dependencies.meetings.getCurrentMeetingSummary();
    return {
      meeting: meeting === null ? null : {
        ...meeting,
        joinUrl: new URL(`/meetings/${meeting.slug}`, dependencies.config.publicBaseUrl).toString()
      }
    };
  });

  app.get('/api/v1/meetings/open', {
    schema: { response: { 200: OpenMeetingsResponseSchema } },
    preHandler: app.rateLimit(generalApiRateLimit())
  }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const meetings = await dependencies.meetings.getOpenMeetingSummaries();
    return { maxOpenMeetings: MAX_OPEN_MEETINGS, meetings: meetings.map(meeting => ({
      ...meeting, joinUrl: new URL(`/meetings/${meeting.slug}`, dependencies.config.publicBaseUrl).toString()
    })) };
  });

  app.get('/api/v1/meetings/:slug', {
    schema: { params: SlugParamsSchema, response: { 200: MeetingSummarySchema } },
    preHandler: app.rateLimit(generalApiRateLimit())
  }, async (request) => dependencies.meetings.getMeetingSummary(slug(request.params)));

  app.get('/api/v1/meetings/:slug/host-session', hostOptions(app), async (request, reply) => {
    const value = slug(request.params);
    hostSession(request, dependencies.hosts, value);
    return reply.status(204).send();
  });

  app.post('/api/v1/meetings/:slug/host-state', {
    ...hostOptions(app), schema: { params: SlugParamsSchema, response: { 200: MeetingHostStateSchema } }
  }, async (request, reply) => {
    const value = slug(request.params);
    const member = participantSession(request, value);
    const state = dependencies.hosts.hostState(member, readMeetingSessionCookie(request, hostCookie, value));
    reply.header('Cache-Control', 'no-store');
    if (state.rawHostToken) setHostSessionCookie(reply, state.rawHostToken, value, member.expiresAt);
    if (state.bound) dependencies.p2p.broadcast(value, { type: 'host-changed' });
    return { participantIdentity: member.identity, hostIdentity: state.hostIdentity };
  });

  app.post('/api/v1/meetings/:slug/transfer-host', {
    ...hostOptions(app), schema: { params: SlugParamsSchema, body: HostTransferRequestSchema }
  }, async (request, reply) => {
    const value = slug(request.params);
    await dependencies.hosts.transferHost(hostSession(request, dependencies.hosts, value), value,
      participantSession(request, value), (request.body as HostTransferRequest).participantIdentity);
    dependencies.p2p.broadcast(value, { type: 'host-changed' });
    return reply.status(204).send();
  });

  function participantSession(request: FastifyRequest, value: string) {
    const raw = readMeetingSessionCookie(request, participantCookie, value);
    if (!raw) throw new SessionAuthenticationError();
    return dependencies.participants.authenticate(raw, value);
  }

  app.post('/api/v1/meetings/:slug/end', hostOptions(app), async (request, reply) => {
    const value = slug(request.params);
    await dependencies.hosts.endMeeting(hostSession(request, dependencies.hosts, value), value);
    await closeMeetingTransports(value);
    clearMeetingCookies(reply, value);
    return reply.status(204).send();
  });

  app.post('/api/v1/meetings/:slug/admin-end', {
    schema: { params: SlugParamsSchema, body: AdminEndMeetingRequestSchema },
    preHandler: app.rateLimit(adminPasswordRateLimit())
  }, async (request, reply) => {
    const body = request.body as { adminPassword: string };
    const value = slug(request.params);
    await dependencies.hosts.endMeetingWithAdminPassword(value, body.adminPassword);
    await closeMeetingTransports(value);
    clearMeetingCookies(reply, value);
    return reply.status(204).send();
  });

  app.post('/api/v1/meetings/:slug/kick', {
    ...hostOptions(app), schema: { params: SlugParamsSchema, body: KickParticipantRequestSchema }
  }, async (request, reply) => {
    const value = slug(request.params);
    const body = request.body as { participantIdentity: string };
    // The share lock is released inside kickParticipant; read the holder first
    // so `share-gone` is only announced when the kicked peer was the sharer.
    const wasSharer = dependencies.participants.getShareIdentity(value) === body.participantIdentity;
    await dependencies.hosts.kickParticipant(hostSession(request, dependencies.hosts, value), value, body.participantIdentity,
      () => dependencies.p2p.disconnectParticipant(value, body.participantIdentity));
    if (wasSharer) dependencies.p2p.broadcastShareGone(value);
    await Promise.all([
      dependencies.screenMoq.closeParticipant(value, body.participantIdentity),
      dependencies.screenSfu.closeParticipant(value, body.participantIdentity)
    ]);
    return reply.status(204).send();
  });

  app.put('/api/v1/meetings/:slug/share-grant', {
    ...hostOptions(app), schema: { params: SlugParamsSchema, body: ShareGrantRequestSchema }
  }, async (request, reply) => {
    const value = slug(request.params);
    const body = request.body as { participantIdentity: string };
    await dependencies.hosts.grantShare(hostSession(request, dependencies.hosts, value), value, body.participantIdentity);
    return reply.status(204).send();
  });

  app.delete('/api/v1/meetings/:slug/share-grant', hostOptions(app), async (request, reply) => {
    const value = slug(request.params);
    // revokeShare is a no-op when no share is active; read the holder first so
    // `share-gone` is only announced when the lock is actually released.
    const wasSharing = dependencies.participants.getShareIdentity(value) !== null;
    await dependencies.hosts.revokeShare(hostSession(request, dependencies.hosts, value), value);
    if (wasSharing) dependencies.p2p.broadcastShareGone(value);
    await Promise.all([dependencies.screenMoq.reconcile(value), dependencies.screenSfu.reconcile(value)]);
    return reply.status(204).send();
  });

  async function closeMeetingTransports(value: string): Promise<void> {
    try { await Promise.all([dependencies.screenMoq.closeMeeting(value), dependencies.screenSfu.closeMeeting(value)]); }
    catch { app.log.error({}, 'Screen transport cleanup failed for a room'); }
    finally { dependencies.p2p.closeRoom(value, 'meeting ended'); }
  }
}

function clearMeetingCookies(reply: import('fastify').FastifyReply, value: string): void {
  clearMeetingSessionCookie(reply, hostCookie, value);
  clearMeetingSessionCookie(reply, participantCookie, value);
}

function hostOptions(app: FastifyInstance) {
  return {
    schema: { params: SlugParamsSchema },
    preHandler: app.rateLimit(generalApiRateLimit())
  };
}

function hostSession(
  request: FastifyRequest,
  hosts: HostApplicationService,
  slugValue: string
) {
  const raw = readMeetingSessionCookie(request, hostCookie, slugValue);
  return hosts.authenticate(raw, slugValue, readMeetingSessionCookie(request, participantCookie, slugValue));
}

function slug(params: unknown): string {
  return (params as { slug: string }).slug;
}
