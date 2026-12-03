import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import {
  AccountInvitationSchema, AccountLoginSchema, AccountRegistrationSchema, AccountSessionSchema, AccountSignedInSchema
} from '@meeting/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { PersonalSignalingRegistry } from '../../personal/signaling-registry.js';
import { accountCookie, clearAccountSessionCookie, readSignedSessionCookie, setAccountSessionCookie } from '../../security/session-token.js';
import type { AccountService, AccountSignIn } from '../../services/account-service.js';
import { readAccountSession, requireAccountSession } from '../auth.js';
import { accountAuthenticationRateLimit, generalApiRateLimit } from '../rate-limit.js';

export function registerAccountRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  signaling: PersonalSignalingRegistry
): void {
  const routes = app.withTypeProvider<TypeBoxTypeProvider>();
  const authenticateLimit = app.rateLimit(accountAuthenticationRateLimit());
  const normalLimit = app.rateLimit(generalApiRateLimit());

  routes.get('/api/v1/account/session', {
    onRequest: normalLimit,
    schema: { response: { 200: AccountSessionSchema } }
  }, async request => ({ account: readAccountSession(request, accounts)?.account ?? null }));

  routes.post('/api/v1/account/login', {
    onRequest: authenticateLimit,
    bodyLimit: 4096,
    schema: { body: AccountLoginSchema, response: { 200: AccountSignedInSchema } }
  }, async (request, reply) => signedIn(request, reply, await accounts.login(request.body)));

  routes.post('/api/v1/account/register', {
    onRequest: authenticateLimit,
    bodyLimit: 4096,
    schema: { body: AccountRegistrationSchema, response: { 200: AccountSignedInSchema } }
  }, async (request, reply) => signedIn(request, reply, await accounts.register(request.body)));

  routes.post('/api/v1/account/logout', { onRequest: normalLimit }, async (request, reply) => {
    revokePrevious(request);
    clearAccountSessionCookie(reply);
    return reply.status(204).send();
  });

  routes.post('/api/v1/account/invitations', {
    onRequest: normalLimit,
    schema: { response: { 200: AccountInvitationSchema } }
  }, async request => accounts.createInvitation(requireAccountSession(request, accounts).account));

  function signedIn(request: FastifyRequest, reply: FastifyReply, result: AccountSignIn) {
    revokePrevious(request);
    setAccountSessionCookie(reply, result.rawToken, result.session.expiresAt);
    return { account: result.session.account };
  }

  function revokePrevious(request: FastifyRequest): void {
    const raw = readSignedSessionCookie(request, accountCookie);
    if (raw) signaling.disconnectAccountSession(accounts.revokeSession(raw));
  }
}
