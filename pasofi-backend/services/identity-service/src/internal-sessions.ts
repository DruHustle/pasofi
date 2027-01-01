import { createHmac, hkdfSync } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { jwtVerify } from 'jose';
import type pg from 'pg';
import { isOpaque, opaqueHash } from './staff-crypto.js';

const params = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };
const openBody = { type: 'object', required: ['customerId'], additionalProperties: false, properties: {
  customerId: { type: 'string', format: 'uuid' }, phones: { type: 'integer', minimum: 1, maximum: 5 },
} };
// Phones throw their window away at every dropout, so an honest customer may need many,
// and as many times more for a bundle that several phones may use at once.
const openingsPerDay = 20;

type Window = { token_hash: Buffer; signed_out: boolean; ended_at: Date | null };
/**
 * Prepaid-access names a browser window by a keyed hash of its session's token hash. The
 * key is not the hash that is stored here, and says nothing without the service secret.
 */
function windowFinder(secret: string, asked: unknown) {
  if (typeof asked !== 'string' || !/^[0-9a-f]{64}$/.test(asked)) return null;
  const key = Buffer.from(hkdfSync('sha256', secret, '', 'pasofi-windows', 32)), wanted = Buffer.from(asked, 'hex');
  return (window: Window) => createHmac('sha256', key).update(window.token_hash).digest().equals(wanted);
}

/** What prepaid-access asks about a customer's sessions. Browsers never reach these routes. */
export function registerInternalSessions(app: FastifyInstance, options: { pool: pg.Pool | null; demo: boolean }) {
  const { pool, demo } = options;
  const cookieName = demo ? 'pamofi_demo_session' : '__Host-pamofi_session';
  const usable = (secret: string | undefined) => !!secret && Buffer.byteLength(secret) >= 32 && (demo || !secret.startsWith('DEMO_ONLY_'));

  const only = (scope: string) => async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store');
    const secret = process.env.INTERNAL_IDENTITY_SECRET;
    if (!pool || !usable(secret)) return reply.code(503).send({ error: 'identity_unavailable' });
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith('Bearer ')) return reply.code(401).send({ error: 'unauthorized' });
    try {
      const { payload } = await jwtVerify(authorization.slice(7), new TextEncoder().encode(secret), {
        algorithms: ['HS256'], issuer: 'prepaid-access', audience: 'identity', subject: 'prepaid-access',
        requiredClaims: ['exp', 'iat', 'sub'], maxTokenAge: '30s',
      });
      if (payload.scope !== scope) return reply.code(403).send({ error: 'forbidden' });
    } catch { return reply.code(401).send({ error: 'unauthorized' }); }
  };

  // Is anybody still signed in as this customer? A sign-in that Onesa no longer renews has
  // ended even before its own end, and a guest's session ends when the guest gets an account.
  // `window` adds what became of one window of this customer: a phone that was joined with it
  // may come back by itself only to what that window may see.
  app.get<{ Params: { id: string }; Querystring: { window?: unknown } }>('/internal/v1/customers/:id/standing', { onRequest: only('identity:standing'), schema: { params } }, async (request, reply) => {
    try {
      const { open } = (await pool!.query(`SELECT NOT EXISTS(SELECT 1 FROM customer_account_closures WHERE customer_id=$1) AND (
        EXISTS(SELECT 1 FROM customer_sessions s WHERE s.customer_id=$1 AND s.revoked_at IS NULL AND s.expires_at>now()
          AND (s.recovered OR NOT EXISTS(SELECT 1 FROM customer_onesa_identities i WHERE i.customer_id=s.customer_id)))
        OR EXISTS(SELECT 1 FROM customer_onesa_sessions s LEFT JOIN onesa_session_renewals r ON r.id=s.renewal_id
          WHERE s.customer_id=$1 AND s.revoked_at IS NULL AND s.expires_at>now() AND (r.id IS NULL OR r.expires_at>now()))) AS open`, [request.params.id])).rows[0];
      const named = windowFinder(process.env.INTERNAL_IDENTITY_SECRET!, request.query.window);
      if (!named) return { open };
      // A phone is known for 30 days after its last connection, and that lasts a day at most.
      const window = (await pool!.query<Window>(`SELECT s.token_hash,s.revoked_at IS NOT NULL OR (r.expires_at<=now() AND r.expires_at<s.expires_at) IS TRUE AS signed_out,NULL::timestamptz AS ended_at
        FROM customer_onesa_sessions s LEFT JOIN onesa_session_renewals r ON r.id=s.renewal_id
        WHERE s.customer_id=$1 AND LEAST(s.expires_at,s.revoked_at)>now()-interval '31 days'
        UNION ALL SELECT s.token_hash,s.recovered AND s.revoked_at IS NOT NULL,CASE WHEN s.opened_by_voucher THEN s.revoked_at END
        FROM customer_sessions s WHERE s.customer_id=$1 AND LEAST(s.expires_at,s.revoked_at)>now()-interval '31 days'`, [request.params.id])).rows.find(named);
      if (!window) return { open };
      if (window.signed_out) return { open, window: 'signed-out' };
      return window.ended_at ? { open, window: 'ended', endedAt: window.ended_at.toISOString() } : { open, window: 'open' };
    } catch { return reply.code(503).send({ error: 'identity_unavailable' }); }
  });

  // Opens a guest again in the browser whose cookie prepaid-access passes on, after it has
  // checked the voucher and what both guests own. The cookie is the one POST /v1/session sets.
  app.post<{ Body: { customerId: string; phones?: number } }>('/internal/v1/guest-sessions', { onRequest: only('identity:open-guest'), schema: { body: openBody } }, async (request, reply) => {
    const secret = process.env.SESSION_CREATION_SECRET;
    if (!usable(secret)) return reply.code(503).send({ error: 'identity_unavailable' });
    const { customerId, phones = 1 } = request.body, presented = request.cookies[cookieName];
    const client = await pool!.connect().catch(() => null);
    if (!client) return reply.code(503).send({ error: 'identity_unavailable' });
    const refuse = async (status: number, error: string) => { await client.query('ROLLBACK'); return reply.code(status).send({ error }); };
    try {
      await client.query('BEGIN');
      // The same lock as joining this guest to an account: it never opens in between. It also
      // makes openings of one guest wait for each other, so that they are counted.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['onesa-guest-link:' + customerId]);
      if ((await client.query(`SELECT 1 FROM customer_onesa_identities WHERE customer_id=$1
        UNION ALL SELECT 1 FROM customer_account_closures WHERE customer_id=$1`, [customerId])).rowCount) return await refuse(409, 'member_target');
      if (!isOpaque(presented)) return await refuse(401, 'not_authenticated');
      // Made from the browser's own cookie, so that a repeated request finds the session
      // that the first one opened and gets the same cookie.
      const token = createHmac('sha256', secret!).update('pamofi-voucher-session\0').update(presented + '\0' + customerId).digest('base64url');
      const setCookie = app.serializeCookie(cookieName, token, { path: '/', httpOnly: true, secure: !demo, sameSite: 'lax', maxAge: 30 * 86400 });
      if ((await client.query(`SELECT 1 FROM customer_onesa_sessions WHERE token_hash=$1 UNION ALL SELECT 1 FROM customer_sessions s
        JOIN customer_onesa_identities i ON i.customer_id=s.customer_id WHERE s.token_hash=$1`, [opaqueHash(presented)])).rowCount) return await refuse(409, 'member_session');
      const live = (await client.query('SELECT 1 FROM customer_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now() FOR UPDATE', [opaqueHash(presented)])).rowCount;
      if ((await client.query('SELECT 1 FROM customer_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()', [opaqueHash(token)])).rowCount) {
        await client.query('COMMIT');
        return { setCookie };
      }
      if (!live) return await refuse(401, 'not_authenticated');
      if ((await client.query("SELECT count(*)::int AS opened FROM customer_sessions WHERE customer_id=$1 AND opened_by_voucher AND created_at>now()-interval '1 day'", [customerId])).rows[0].opened >= openingsPerDay * phones) return await refuse(409, 'too_many');
      await client.query("INSERT INTO customer_sessions(token_hash,customer_id,expires_at,opened_by_voucher) VALUES($1,$2,now()+interval '30 days',true)", [opaqueHash(token), customerId]);
      // The window's empty guest ends like a sign-out. Its rows stay, as they do there: a late
      // answer to its first request must not bring a new guest over this one.
      await client.query('UPDATE customer_sessions SET revoked_at=now() WHERE token_hash=$1', [opaqueHash(presented)]);
      await client.query('COMMIT');
      return { setCookie };
    } catch { await client.query('ROLLBACK').catch(() => undefined); return reply.code(503).send({ error: 'identity_unavailable' }); }
    finally { client.release(); }
  });

  // A guest is about to pay or to redeem a new voucher. Whoever came in with an older code may see
  // what that code paid for, not this, so the guest's other windows opened that way end first.
  app.post('/internal/v1/guest-sessions/end-others', { onRequest: only('identity:end-others') }, async (request, reply) => {
    const presented = request.cookies[cookieName];
    if (!isOpaque(presented)) return reply.code(401).send({ error: 'not_authenticated' });
    const client = await pool!.connect().catch(() => null);
    if (!client) return reply.code(503).send({ error: 'identity_unavailable' });
    try {
      await client.query('BEGIN');
      const customerId = (await client.query('SELECT customer_id FROM customer_sessions WHERE token_hash=$1', [opaqueHash(presented)])).rows[0]?.customer_id;
      // The lock of opening a guest. Of two windows that pay at once one ends the other, never both:
      // the second finds here that its own session has ended.
      if (customerId) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['onesa-guest-link:' + customerId]);
      const own = (await client.query(`SELECT 'member' AS kind FROM customer_onesa_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()
        UNION ALL SELECT CASE WHEN s.recovered THEN 'member' ELSE 'guest' END FROM customer_sessions s WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now()
          AND (s.recovered OR NOT EXISTS(SELECT 1 FROM customer_onesa_identities i WHERE i.customer_id=s.customer_id))`, [opaqueHash(presented)])).rows[0]?.kind;
      const ended = own === 'guest' ? (await client.query(`UPDATE customer_sessions SET revoked_at=now()
        WHERE customer_id=$1 AND token_hash<>$2 AND opened_by_voucher AND revoked_at IS NULL AND expires_at>now()`, [customerId, opaqueHash(presented)])).rowCount : 0;
      await client.query('COMMIT');
      return own ? { ended } : reply.code(401).send({ error: 'not_authenticated' });
    } catch { await client.query('ROLLBACK').catch(() => undefined); return reply.code(503).send({ error: 'identity_unavailable' }); }
    finally { client.release(); }
  });
}
