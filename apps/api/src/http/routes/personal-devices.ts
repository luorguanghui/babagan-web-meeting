import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import {
  PersonalDeviceListSchema, PersonalDeviceRegistrationSchema, PersonalDeviceResponseSchema, PersonalIdSchema,
  VerifyPersonalHostSchema, VerifyPersonalTransportSchema
} from '@meeting/contracts';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import type { AppConfig } from '../../config.js';
import { domainError } from '../../domain/errors.js';
import { observedPunchIp } from '../../p2p/punch-witness.js';
import { accountCookie } from '../../security/session-token.js';
import type { PersonalSignalingRegistry } from '../../personal/signaling-registry.js';
import type { AccountService } from '../../services/account-service.js';
import { readAccountSession, requireAccountSession } from '../auth.js';
import { assertTrustedOrigin } from '../origin.js';
import { generalApiRateLimit } from '../rate-limit.js';

export function registerPersonalDeviceRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  signaling: PersonalSignalingRegistry,
  config: AppConfig
): void {
  const routes = app.withTypeProvider<TypeBoxTypeProvider>();
  const rateLimit = app.rateLimit(generalApiRateLimit());
  const requireExpectedAccount = (request: FastifyRequest) => {
    const { account } = requireAccountSession(request, accounts);
    const expected = request.headers['x-babagan-account'];
    if (expected !== undefined && expected !== account.id) throw domainError('ACCOUNT_AUTH_FAILED');
    return account;
  };
  const signalLimit = app.rateLimit(generalApiRateLimit());
  const ticketLimit = app.rateLimit(generalApiRateLimit());
  const renewalLimit = app.rateLimit(generalApiRateLimit({ max: 600 }));

  routes.get('/api/v1/personal/devices', {
    onRequest: rateLimit,
    schema: { response: { 200: PersonalDeviceListSchema } }
  }, async (request) => {
    const account = requireExpectedAccount(request);
    return { devices: accounts.listDevices(account.id).map(device => signaling.deviceStatus(device)) };
  });

  routes.put('/api/v1/personal/devices/current', {
    onRequest: rateLimit,
    bodyLimit: 4096,
    schema: { body: PersonalDeviceRegistrationSchema, response: { 200: PersonalDeviceResponseSchema } }
  }, async (request) => {
    const account = requireExpectedAccount(request);
    const device = accounts.registerDevice(account.id, request.body);
    signaling.devicesChanged(account.id);
    return { device: signaling.deviceStatus(device) };
  });

  routes.delete('/api/v1/personal/devices/:deviceId', {
    onRequest: rateLimit,
    schema: { params: Type.Object({ deviceId: PersonalIdSchema }) }
  }, async (request, reply) => {
    const account = requireExpectedAccount(request);
    accounts.revokeDevice(account.id, request.params.deviceId);
    signaling.disconnectDevice(account.id, request.params.deviceId);
    return reply.status(204).send();
  });

  routes.post('/api/v1/personal/verify-host', {
    onRequest: ticketLimit,
    bodyLimit: 4096,
    schema: { body: VerifyPersonalHostSchema }
  }, async (request, reply) => {
    if (!signaling.verifyHost(request.body)) throw domainError('PERSONAL_HOST_TICKET_INVALID');
    return reply.status(204).send();
  });

  routes.post('/api/v1/personal/renew-host', {
    onRequest: renewalLimit,
    bodyLimit: 4096,
    schema: { body: VerifyPersonalHostSchema }
  }, async (request, reply) => {
    if (!signaling.renewHost(request.body)) throw domainError('PERSONAL_HOST_TICKET_INVALID');
    return reply.status(204).send();
  });

  routes.post('/api/v1/personal/verify-transport', {
    onRequest: ticketLimit, bodyLimit: 4096, schema: { body: VerifyPersonalTransportSchema }
  }, async (request, reply) => {
    // The native worker uses its one-use ticket; if an account cookie accompanies it, require the same account.
    const caller = request.cookies[accountCookie] === undefined ? undefined : requireAccountSession(request, accounts).account.id;
    if (!signaling.verifyTransport(request.body, caller)) throw domainError('PERSONAL_HOST_TICKET_INVALID');
    return reply.status(204).send();
  });

  routes.get('/api/v1/personal/signal', {
    websocket: true,
    onRequest: [
      async request => assertTrustedOrigin(request, config.publicBaseUrl),
      signalLimit,
      async request => { requireAccountSession(request, accounts); }
    ]
  }, (socket, request) => {
    const auth = readAccountSession(request, accounts);
    const query = request.query as Record<string, unknown>;
    if (auth) signaling.attach(socket, auth, query?.punch === '1', observedPunchIp(config.p2pPunch?.directSocket,
      request.raw.socket.remoteAddress, request.headers), query?.handover === '1', query?.['quality-handover'] === '1', query?.resume === '1',
      query?.diagnostics === '1', query?.['rtp-loss'] === '1', query?.['ipv6-status'] === '1', query?.['native-startup-errors'] === '1');
    else socket.close(4003);
  });
}
