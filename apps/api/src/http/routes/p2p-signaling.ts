import type { WebSocket } from '@fastify/websocket';
import { viewerLinkKey } from '@meeting/contracts';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import type { CloudflareSfuService } from '../../services/cloudflare-sfu.js';
import type { AppConfig } from '../../config.js';
import type { P2pSocket } from '../../p2p/room-registry.js';
import { P2pRoomRegistry } from '../../p2p/room-registry.js';
import { P2pSignalingSession } from '../../p2p/signaling-session.js';
import { observedPunchIp } from '../../p2p/punch-witness.js';
import { participantCookie, readMeetingSessionCookie } from '../../security/session-token.js';
import type { ParticipantApplicationService } from '../../services/participant-application-service.js';
import { screenShareMeetingKey, videoSdpForLogging } from '../../services/screen-share-telemetry.js';
import { SessionAuthenticationError } from '../auth.js';
import { assertTrustedOrigin } from '../origin.js';

const SlugParamsSchema = Type.Object({ slug: Type.String({ minLength: 22, maxLength: 256 }) });

export interface P2pSignalingDependencies {
  participants: ParticipantApplicationService;
  p2p: P2pRoomRegistry;
  screenSfu?: CloudflareSfuService;
  config: Pick<AppConfig, 'publicBaseUrl' | 'p2pPunch' | 'cookieSecret'>;
}

export interface P2pHandshakeSession {
  meetingId: string;
  identity: string;
  nickname: string;
  sessionKey: string;
  isActive: () => boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Auth result captured by the pre-upgrade `onRequest` hook. */
    p2pAuth?: P2pHandshakeSession;
  }
}

/**
 * Authenticates the upgrade request with the participant session cookie and
 * rejects invalid or expired sessions/meetings. Throws are turned into HTTP
 * error responses (401 for invalid/revoked sessions, 404 for unknown
 * meetings) by the error handler before the upgrade happens.
 */
export function authenticateP2pHandshake(
  request: FastifyRequest,
  participants: ParticipantApplicationService,
  slugValue: string
): P2pHandshakeSession {
  const raw = readMeetingSessionCookie(request, participantCookie, slugValue);
  if (!raw) throw new SessionAuthenticationError();
  const session = participants.authenticate(raw, slugValue);
  return {
    meetingId: session.meetingId, identity: session.identity, nickname: session.nickname, sessionKey: session.tokenHash,
    isActive: () => participants.isParticipantActive(session, slugValue)
  };
}

export function registerP2pSignalingRoute(app: FastifyInstance, dependencies: P2pSignalingDependencies): void {
  app.get('/api/v1/meetings/:slug/p2p', {
    websocket: true,
    schema: { params: SlugParamsSchema },
    // Auth lives in an async `onRequest` hook: it runs before the upgrade and
    // a throw becomes an HTTP error response (401/404/410). Note it must be
    // async — a synchronous hook that returns undefined would leave Fastify's
    // hook chain stalled for upgrade requests. A passing `preValidation` hook
    // also hangs the upgrade with @fastify/websocket 11.x, so we avoid it.
    onRequest: async (request) => {
      assertTrustedOrigin(request, dependencies.config.publicBaseUrl);
      // Authenticate before the upgrade so an invalid cookie gets an HTTP
      // response. The socket rechecks that session after this async reconcile.
      request.p2pAuth = authenticateP2pHandshake(request, dependencies.participants, slug(request.params));
      await dependencies.screenSfu?.reconcile(slug(request.params));
    }
  }, (socket, request) => {
    const value = slug(request.params);
    const auth = request.p2pAuth ?? authenticateP2pHandshake(request, dependencies.participants, value);
    const adapter = createSocketAdapter(socket);
    const networkResume = (request.query as Record<string, unknown>)?.['network-resume'];
    const meetingKey = screenShareMeetingKey(dependencies.config.cookieSecret, auth.meetingId);
    const session = new P2pSignalingSession({
      registry: dependencies.p2p,
      slug: value,
      identity: auth.identity,
      nickname: auth.nickname,
      socket: adapter,
      networkResumeId: typeof networkResume === 'string'
        && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(networkResume)
        ? networkResume : undefined,
      sessionKey: auth.sessionKey,
      routeHandover: (request.query as Record<string, unknown>)?.handover === '1',
      qualityHandover: (request.query as Record<string, unknown>)?.['quality-handover'] === '1',
      // Forwarding headers can describe a user-selected third party. Direct mode is opt-in on an unproxied listener.
      observedIp: observedPunchIp(dependencies.config.p2pPunch?.directSocket, request.raw.socket.remoteAddress, request.headers),
      onRelayedDescription: message => {
        const linkKey = viewerLinkKey(message.generation);
        app.log.info({
          event: 'screen_share_sdp', meetingKey, description: message.type,
          ...(linkKey ? { viewerLinkKey: linkKey, generation: message.generation } : {}),
          sdp: videoSdpForLogging(message.sdp)
        }, 'Screen share SDP');
      },
      getShareIdentity: () => dependencies.participants.getShareIdentity(value),
      isSessionActive: auth.isActive
    });
    adapter.on('message', (raw) => session.handleMessage(String(raw)));
    adapter.on('close', (code) => session.teardown(typeof code === 'number' ? code : undefined));
    adapter.on('error', (error) => {
      // The ws parser reports protocol and payload violations before its close event.
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      session.teardown(code?.startsWith('WS_ERR_') ? 1008 : 1006);
    });
    session.start();
  });
}

/** Wraps the ws `WebSocket` in the minimal `P2pSocket` interface. */
function createSocketAdapter(socket: WebSocket): P2pSocket {
  return {
    send: (raw) => socket.send(raw),
    close: (code) => socket.close(code),
    on: (event, listener) => {
      if (event === 'message') {
        socket.on('message', (data: unknown) => listener(String(data)));
      } else {
        socket.on(event, listener);
      }
    }
  };
}

function slug(params: unknown): string {
  return (params as { slug: string }).slug;
}
