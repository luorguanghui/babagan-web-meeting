import { P2P_MESSAGE_MAX_BYTES, viewerLinkKey } from '@meeting/contracts';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';

import { CloudflareMoqClient } from './services/cloudflare-moq-client.js';
import { CloudflareMoqService } from './services/cloudflare-moq.js';
import { registerScreenMoqRoutes } from './http/routes/screen-moq.js';
import { registerChatRoutes } from './http/routes/chat.js';
import { MeetingChat } from './services/meeting-chat.js';
import { CloudflareSfuClient } from './services/cloudflare-sfu-client.js';
import { CloudflareSfuService } from './services/cloudflare-sfu.js';
import { registerScreenSfuRoutes } from './http/routes/screen-sfu.js';
import { registerScreenShareQualityRoutes } from './http/routes/screen-share-quality.js';
import type { AppConfig } from './config.js';
import { registerErrorHandler } from './http/error-handler.js';
import { registerStrictOriginValidation } from './http/origin.js';
import { registerAccountRoutes } from './http/routes/accounts.js';
import { registerPersonalDeviceRoutes } from './http/routes/personal-devices.js';
import { registerHealthRoutes } from './http/routes/health.js';
import { registerIceServersRoutes } from './http/routes/ice-servers.js';
import { registerLiveKitWebhookRoute } from './http/routes/livekit-webhook.js';
import { registerMeetingRoutes } from './http/routes/meetings.js';
import { registerP2pStatsRoutes } from './http/routes/p2p-stats.js';
import { registerParticipantRoutes } from './http/routes/participants.js';
import { registerP2pSignalingRoute } from './http/routes/p2p-signaling.js';
import type { MediaService } from './livekit/media-service.js';
import type { WebhookHandler } from './livekit/webhook-handler.js';
import type { MoqRelayJournal } from './repositories/sqlite-moq-relay-journal.js';
import { P2pRoomRegistry } from './p2p/room-registry.js';
import { PersonalSignalingRegistry } from './personal/signaling-registry.js';
import type { AccountService } from './services/account-service.js';
import { PunchWitness, readIPv6Witness } from './p2p/punch-witness.js';
import type { HostApplicationService } from './services/host-application-service.js';
import type { MeetingService } from './services/meeting-service.js';
import type { ParticipantApplicationService } from './services/participant-application-service.js';

export interface AppDependencies {
  config: AppConfig;
  meetings: MeetingService;
  hosts: HostApplicationService;
  accounts?: AccountService;
  participants: ParticipantApplicationService;
  media: MediaService;
  webhooks: WebhookHandler;
  /** Shared P2P room registry; created per-app when not provided. */
  p2p?: P2pRoomRegistry;
  screenSfu?: CloudflareSfuService;
  screenMoqJournal?: MoqRelayJournal;
  moqBridge?: typeof import('./services/moq-transport.js').bridgeMoq;
}

export async function buildApp(dependencies: AppDependencies): Promise<FastifyInstance> {
  // Trust the X-Forwarded-For chain from the Caddy reverse proxy (Cloudflare →
  // Caddy → API). Without this, `request.ip` is the proxy container for every
  // client, so the per-IP API rate limits would be shared by the whole
  // deployment — a burst from any meeting could 429 the ICE-credentials
  // fetches of everyone else.
  const app = Fastify({
    logger: dependencies.config.nodeEnv !== 'test',
    trustProxy: true
  });
  await app.register(cookie, { secret: dependencies.config.cookieSecret });
  await app.register(cors, { origin: dependencies.config.publicBaseUrl.origin, credentials: true });
  await app.register(helmet);
  await app.register(rateLimit, { global: false });
  await app.register(websocket, { options: { maxPayload: P2P_MESSAGE_MAX_BYTES } });
  registerErrorHandler(app);
  registerStrictOriginValidation(
    app,
    dependencies.config.publicBaseUrl,
    new Set(['/internal/livekit/webhook'])
  );
  const signaling = dependencies.accounts && new PersonalSignalingRegistry(dependencies.accounts, dependencies.config, app.log);
  if (dependencies.accounts && signaling) {
    app.addHook('onClose', async () => signaling.close());
    app.addHook('onSend', async (request, reply, payload) => {
      const route = request.routeOptions.url;
      if (route?.startsWith('/api/v1/account/') || route?.startsWith('/api/v1/personal/')) {
        reply.header('Cache-Control', 'no-store');
      }
      return payload;
    });
    registerAccountRoutes(app, dependencies.accounts, signaling);
    registerPersonalDeviceRoutes(app, dependencies.accounts, signaling, dependencies.config);
  }
  const p2p = dependencies.p2p ?? new P2pRoomRegistry();
  const chat = new MeetingChat();
  const sweepChat = setInterval(() => chat.sweep(), 30_000);
  sweepChat.unref();
  const onTerminal = (slug: string) => {
    chat.clear(slug);
    p2p.closeRoom(slug, 'meeting ended');
  };
  const detachTerminal = dependencies.meetings.onTerminal(onTerminal);
  app.addHook('onClose', async () => { clearInterval(sweepChat); detachTerminal(); });
  const punchConfig = dependencies.config.p2pPunch;
  if (punchConfig) {
    let witness: PunchWitness | undefined;
    if (punchConfig.witnessUrl) {
      const edge = dependencies.config.nodeEnv === 'production'
        ? readIPv6Witness(dependencies.config.databasePath) : undefined;
      const configured = new PunchWitness(punchConfig.witnessUrl, edge);
      try {
        const local = await configured.listen();
        if (!local.ipv4 || (!local.ipv6 && !edge)) {
          app.log.warn({ event: 'punch_witness_partial_bind', local, remoteIpv6Configured: !!edge },
            'P2P UDP witness bound to only one local address family');
        }
        app.addHook('onClose', () => configured.close());
        witness = configured;
      } catch {
        await configured.close();
        app.log.warn('P2P UDP address witness unavailable; clients can continue with standard ICE');
      }
    }
    if (punchConfig.directSocket || witness) {
      const urls = punchConfig.stunUrls ?? dependencies.config.p2pStunUrls;
      p2p.configurePunch(urls, witness, entry => app.log.info(
        { event: 'screen_punch_samples', ...entry }, 'Screen share verified UDP address families'),
        (_room, binding, data) => app.log.info({event: 'screen_punch_sync', punchId: binding.sessionId,
          viewerLinkKey: viewerLinkKey(binding.generation), ...data}, 'Screen DCUtR'));
      signaling?.configurePunch(urls, witness);
      if (!p2p.punch) app.log.warn('P2P punching disabled because no UDP STUN URL is configured');
    }
  }
  const screenSfu = dependencies.screenSfu ?? new CloudflareSfuService({
    participants: dependencies.participants, registry: p2p,
    api: dependencies.config.cloudflareSfuGatewayUrl || (dependencies.config.cloudflareSfuAppId && dependencies.config.cloudflareSfuAppSecret)
      ? new CloudflareSfuClient({ appId: dependencies.config.cloudflareSfuAppId, appSecret: dependencies.config.cloudflareSfuAppSecret, gatewayUrl: dependencies.config.cloudflareSfuGatewayUrl, gatewayToken: dependencies.config.cloudflareSfuGatewayToken }) : undefined
  });
  const { cloudflareMoqAccountId: accountId, cloudflareMoqApiToken: apiToken } = dependencies.config;
  const screenMoq = new CloudflareMoqService({
    journal: dependencies.screenMoqJournal,
    participants: dependencies.participants,
    api: accountId && apiToken ? new CloudflareMoqClient({ accountId, apiToken }) : undefined
  });
  app.addHook('onClose', async () => { await Promise.all([screenSfu.close(), screenMoq.close()]); });
  const appDependencies = { ...dependencies, p2p, screenSfu, screenMoq };
  registerScreenMoqRoutes(app, appDependencies);
  registerScreenSfuRoutes(app, appDependencies);
  registerMeetingRoutes(app, appDependencies);
  registerParticipantRoutes(app, appDependencies);
  registerChatRoutes(app, { ...appDependencies, chat });
  registerP2pStatsRoutes(app, appDependencies);
  registerScreenShareQualityRoutes(app, appDependencies);
  registerIceServersRoutes(app, dependencies);
  registerLiveKitWebhookRoute(app, dependencies.webhooks, p2p, screenSfu, screenMoq, onTerminal);
  registerP2pSignalingRoute(app, appDependencies);
  registerHealthRoutes(app, dependencies);
  await app.ready();
  return app;
}
