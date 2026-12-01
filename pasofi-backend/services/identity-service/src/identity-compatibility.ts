import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { createHash, createHmac } from 'node:crypto';

// Persisted version-one envelopes, idempotency keys and browser credentials used this namespace.
// Keep the historical spelling in one place so a rename never detaches a customer or a factor.
const previousProduct = 'pamofi';
export const legacyMfaContext = (context: string) => `${previousProduct}-staff-mfa-v1:${context}`;
export const sessionRequestHash = (key: string) => createHash('sha256').update(`${previousProduct}-session-request\0`).update(key).digest();
export const previousSessionToken = (key: string, secret: string) => createHmac('sha256', secret).update(`${previousProduct}-session-token\0`).update(key).digest('base64url');

// Keep the same bigint used by existing PostgreSQL writers throughout deployment and rollback.
export async function lockStaffDecisions(client: PoolClient) {
  await client.query('SELECT pg_advisory_xact_lock(6550372418288679060::bigint)');
}

const previousCookie = (name: string) => name.replace('pasofi', previousProduct);
export function presentedCredentials(request: FastifyRequest, name: string) {
  return [...new Set([request.cookies[name], request.cookies[previousCookie(name)]])];
}

export function installCookieCompatibility(app: FastifyInstance, demo: boolean) {
  const prefix = demo ? 'pasofi_demo_' : '__Host-pasofi_';
  const cookies = ['session', 'staff_session', 'staff_challenge'].map(type => {
    const name = prefix + type;
    return {name, previous: previousCookie(name)};
  });
  app.addHook('onRequest', async request => {
    for (const {name, previous} of cookies) {
      if (request.cookies[name] === undefined && request.cookies[previous] !== undefined)
        request.cookies[name] = request.cookies[previous];
    }
  });
  app.addHook('onSend', async (request, reply, payload) => {
    const set = reply.getHeader('set-cookie');
    const headers = Array.isArray(set) ? set : typeof set === 'string' ? [set] : [];
    for (const {name, previous} of cookies) {
      if (request.cookies[previous] !== undefined && headers.some(header => header.startsWith(name + '=')))
        reply.clearCookie(previous, {path:'/', secure:!demo, httpOnly:true, sameSite:'lax'});
    }
    return payload;
  });
}
