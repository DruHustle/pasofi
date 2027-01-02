import { configureOnesaCustomer, registerCustomerOnesa, type CustomerSession } from './onesa-customer.js';
import { managedBrowserLogoutUrl } from './onesa-browser-logout.js';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import { jwtVerify } from 'jose';
import { registerStaffRoutes } from './staff.js';
import type { StaffResetDelivery } from './staff-reset-mail.js';
import { registerHandoffRoutes } from './handoff.js';
import { registerInternalSessions } from './internal-sessions.js';
import { trustedProxies } from './trusted-proxies.js';
import { publicOrigins } from './public-origins.js';
import { bodyField, credentialKey, firstKey, opaqueKey, SITE_CEILING, siteRateLimit } from './client-rate-limits.js';
import { databasePoolMax } from './database-pool.js';
const { Pool } = pg;
const tokenHash = (token: string) => createHash('sha256').update(token).digest();
export function buildApp(options: { staffResetDelivery?: StaffResetDelivery } = {}) {
  const app = Fastify({ logger: false, bodyLimit: 16384, trustProxy: trustedProxies(), ajv: { customOptions: { removeAdditional: false } } });
  const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, max: databasePoolMax(10), connectionTimeoutMillis: 2000 }) : null;
  // pg discards the broken idle connection; handling its error keeps the
  // service alive so readiness and later requests can recover. Never log DSNs.
  pool?.on('error', () => console.error('identity: database idle connection lost'));
  // A connection lost inside a transaction already fails that request; it must not end the service too.
  pool?.on('connect', client => client.on('error', () => { /* The running query reports it. */ }));
  const demo = process.env.APP_ENV === 'demo' && process.env.NODE_ENV === 'development';
  if (options.staffResetDelivery && (!demo || process.env.PAMOFI_TEST_CONFIRM_ISOLATED !== '1')) throw Error('Injected recovery delivery requires isolated demo tests.');
  const staffResetJobs = new Set<Promise<void>>();
  const cookieName = demo ? 'pamofi_demo_session' : '__Host-pamofi_session';
  const origin = process.env.PUBLIC_ORIGIN;
  const origins = publicOrigins(origin, process.env.PUBLIC_ORIGIN_ALIASES, demo);
  const validOrigin = origins !== null;
  const originAllowed = (value: string | undefined) => typeof value === 'string' && origins?.has(value) === true;
  const onesaCustomer = configureOnesaCustomer(demo, originAllowed);
  // Customers at one hotspot site share a public address: limit each by its
  // own session (see client-rate-limits.ts), never the whole site at once.
  const customerKey = (request: FastifyRequest) => opaqueKey('customer', request.cookies[cookieName]);
  const customerLimit = (max: number) => siteRateLimit(app, { max, ceiling: SITE_CEILING, key: customerKey });
  app.register(cookie);
  app.register(rateLimit, { global: false });
  // Route-specific rate limits are attached by the plugin's onRoute hook. Wait
  // for that hook to exist before registering any routes in this sync builder.
  app.after(error => {
  if (error) throw error;
  app.addHook('onClose', async () => { await Promise.allSettled([...staffResetJobs]); if (pool) await pool.end(); });
  app.get('/health/live', async () => ({ status: 'ok', service: 'identity' }));
  app.get('/health/ready', async (_request, reply) => {
    if (!pool) return reply.code(503).send({ status: 'not_ready' });
    try { await pool.query('SELECT 1'); return { status: 'ready' }; }
    catch { return reply.code(503).send({ status: 'not_ready' }); }
  });
  async function current(request: FastifyRequest) {
    return (await currentSession(request))?.customerId ?? null;
  }
  async function currentSession(request: FastifyRequest, includeEmail = false): Promise<CustomerSession | null> {
    const token = request.cookies[cookieName];
    if (!pool || !token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const result = await pool.query('SELECT customer_id FROM customer_onesa_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now() UNION ALL SELECT customer_id FROM customer_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now() LIMIT 1', [tokenHash(token)]);
    const id = result.rows[0]?.customer_id as string | undefined;
    if (!id) return null;
    if (onesaCustomer) return onesaCustomer.customerSession(pool, token, id, includeEmail);
    const federated = await pool.query('SELECT 1 FROM customer_onesa_identities WHERE customer_id=$1',[id]);
    return federated.rowCount ? null : { customerId: id };
  }
  async function sessionGuest(token: string, customerId: string): Promise<boolean | null> {
    const classification = await pool!.query(`SELECT false AS guest FROM customer_onesa_sessions
      WHERE token_hash=$1 AND customer_id=$2 AND revoked_at IS NULL AND expires_at>now()
      UNION ALL SELECT NOT s.recovered AS guest FROM customer_sessions s
      WHERE s.token_hash=$1 AND s.customer_id=$2 AND s.revoked_at IS NULL AND s.expires_at>now()
       AND (s.recovered OR NOT EXISTS(SELECT 1 FROM customer_onesa_identities i WHERE i.customer_id=s.customer_id))
      LIMIT 1`, [tokenHash(token), customerId]);
    return classification.rows[0]?.guest ?? null;
  }
  /** Whether this browser's session belongs to an account now, and whether it was a guest's until that account was made. */
  async function previousOnesaSession(token: string | undefined): Promise<'member' | 'guest' | null> {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const { rows } = await pool!.query(
      'SELECT false AS guest FROM customer_onesa_sessions WHERE token_hash=$1 UNION ALL SELECT NOT s.recovered FROM customer_sessions s JOIN customer_onesa_identities i ON i.customer_id=s.customer_id WHERE s.token_hash=$1',
      [tokenHash(token)],
    );
    return rows.length ? rows.every(row => row.guest) ? 'guest' : 'member' : null;
  }
  // Only the prepaid service may resolve its forwarded customer cookie. The
  // browser never supplies a customer ID to select the account.
  app.get('/internal/v1/session', async (request, reply) => {
    reply.header('Cache-Control','no-store');
    const secret = process.env.INTERNAL_IDENTITY_SECRET;
    if (!pool || !secret || Buffer.byteLength(secret) < 32 || (!demo && secret.startsWith('DEMO_ONLY_'))) return reply.code(503).send({ error: 'identity_unavailable' });
    const auth = request.headers.authorization;
    if (!auth?.startsWith('Bearer ')) return reply.code(401).send({ error: 'unauthorized' });
    try {
      const { payload } = await jwtVerify(auth.slice(7), new TextEncoder().encode(secret), {
        algorithms: ['HS256'], issuer: 'prepaid-access', audience: 'identity', subject: 'prepaid-access',
        requiredClaims: ['exp', 'iat', 'sub'], maxTokenAge: '30s'
      });
      if (payload.scope !== 'identity:resolve') return reply.code(403).send({ error: 'forbidden' });
    } catch { return reply.code(401).send({ error: 'unauthorized' }); }
    try {
      const customerId = await current(request);
      // Downstream usage history is scoped by this verified session, never by
      // a client-supplied guest/member flag. Do not expose the opaque cookie.
      if(!customerId)return reply.code(401).send({error:'not_authenticated'});
      const guest = await sessionGuest(request.cookies[cookieName]!,customerId);
      // Recheck the token after external identity verification. A guest being
      // claimed or revoked concurrently must not turn into a member lookup.
      return guest !== null ? {customerId,guest} : reply.code(401).send({error:'not_authenticated'});
    } catch { return reply.code(503).send({ error: 'identity_unavailable' }); }
  });
  app.get<{ Querystring: { restore?: string } }>('/v1/session', async (request, reply) => {
    reply.header('Cache-Control','no-store');
    if (!pool || !validOrigin) return reply.code(503).send({ error: 'identity_unavailable' });
    try {
      const session = await currentSession(request,true);
      if (session) {
        const guest = await sessionGuest(request.cookies[cookieName]!,session.customerId);
        if (guest !== null) return { customerId: session.customerId, guest, ...(!guest && session.email ? {email:session.email} : {}),
          ...(!guest && session.unconfirmedEmail ? {unconfirmedEmail:session.unconfirmedEmail} : {}) };
      }
      const previous = await previousOnesaSession(request.cookies[cookieName]);
      // An optional check (restore=1) answers "no session" without an error.
      // A member whose Onesa sign-in lapsed still needs to sign in again.
      if (!previous && request.query.restore === '1') return reply.code(204).send();
      // A guest has never signed in. The page then says where the bundle is, and not that a sign-in has ended.
      return reply.code(401).send(previous ? { error: 'onesa_sign_in_required', ...(previous === 'guest' ? { guest: true } : {}) } : { error: 'not_authenticated' });
    }
    catch { return reply.code(503).send({ error: 'identity_unavailable' }); }
  });
  app.delete('/v1/session', { onRequest: customerLimit(20) }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!pool || !validOrigin) return reply.code(503).send({ error: 'identity_unavailable' });
    if (!originAllowed(request.headers.origin)) return reply.code(403).send({ error: 'origin_rejected' });
    try {
      const token = request.cookies[cookieName];
      let revokedManagedSession = false;
      if (token && /^[A-Za-z0-9_-]{43}$/.test(token)) {
        // Retain the creation record and its revoked session. Removing either
        // would let a retained first-response retry secret create an account
        // again after the user explicitly signed out.
        await pool.query('UPDATE customer_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE token_hash = $1', [tokenHash(token)]);
        const revoked = await pool.query(`UPDATE customer_onesa_sessions SET revoked_at=COALESCE(revoked_at,now())
          WHERE token_hash=$1
          RETURNING left(access_ciphertext,8)='managed.' AS managed`, [tokenHash(token)]);
        revokedManagedSession = revoked.rows[0]?.managed === true;
      }
      reply.clearCookie(cookieName, { path: '/', httpOnly: true, secure: !demo, sameSite: 'lax' });
      const endSessionUrl = managedBrowserLogoutUrl(onesaCustomer?.config, {
        preference: request.headers['x-pasofi-end-session'], publicOrigin: origin,
        requestOrigin: request.headers.origin, revokedManagedSession,
        hotspotOrigin: onesaCustomer?.hotspotCallback?.origin,
      });
      if (endSessionUrl) return reply.send({ endSessionUrl });
      return reply.code(204).send();
    } catch { return reply.code(503).send({ error: 'identity_unavailable' }); }
  });
  // A guest has no login. A signed-in customer may manage a key only where the
  // account allows one, and only from a session opened with the email and password:
  // whoever holds the key alone can neither replace it nor make another.
  // Nor before the email is confirmed: a key outlives the days allowed for that,
  // and it would still open the account after the address's owner took it over.
  // A window opened with a voucher code gets none either: a key opens more than the code does.
  async function keyOwner(request: FastifyRequest, { customerId, emailUnconfirmed }: CustomerSession): Promise<'guest' | 'member' | 'opened_by_voucher' | 'onesa_sign_in_required' | 'email_confirmation_required'> {
    const linked = (await pool!.query('SELECT issuer FROM customer_onesa_identities WHERE customer_id=$1', [customerId])).rows[0];
    if (!linked) return (await pool!.query('SELECT 1 FROM customer_sessions WHERE token_hash=$1 AND opened_by_voucher', [tokenHash(request.cookies[cookieName]!)])).rowCount ? 'opened_by_voucher' : 'guest';
    if (!onesaCustomer?.allowsRecoveryKey(linked.issuer) || !await signedInWithPassword(request, customerId)) return 'onesa_sign_in_required';
    return emailUnconfirmed ? 'email_confirmation_required' : 'member';
  }
  async function signedInWithPassword(request: FastifyRequest, customerId: string) {
    return !!(await pool!.query('SELECT 1 FROM customer_onesa_sessions WHERE token_hash=$1 AND customer_id=$2 AND revoked_at IS NULL AND expires_at>now()',
      [tokenHash(request.cookies[cookieName]!), customerId])).rowCount;
  }
  // The first sign-in after a password reset ends earlier sign-ins together with their key. A request
  // for a key may be under way just then: here it waits for that, and learns that its sign-in has ended.
  async function stillSignedIn(client: pg.PoolClient, request: FastifyRequest) {
    const hash = tokenHash(request.cookies[cookieName]!);
    await client.query(`SELECT 1 FROM onesa_session_renewals
      WHERE id=(SELECT renewal_id FROM customer_onesa_sessions WHERE token_hash=$1) FOR SHARE`, [hash]);
    // Not now(): this transaction may have begun before the one it waited for.
    return !!(await client.query(`SELECT 1 FROM customer_onesa_sessions s LEFT JOIN onesa_session_renewals r ON r.id=s.renewal_id
      WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
        AND (r.id IS NULL OR r.expires_at>clock_timestamp())`, [hash])).rowCount;
  }
  // Recovery values are displayed once, never logged or sent in URLs.
  app.post('/v1/recovery/setup', { onRequest: customerLimit(10) }, async (request, reply) => {
    reply.header('Cache-Control','no-store');
    if (!pool || !validOrigin) return reply.code(503).send({error:'identity_unavailable'});
    if (!originAllowed(request.headers.origin)) return reply.code(403).send({error:'origin_rejected'});
    try {
      const session=await currentSession(request),id=session?.customerId;if(!session||!id)return reply.code(401).send({error:'not_authenticated'});
      const owner=await keyOwner(request,session);if(owner!=='guest'&&owner!=='member')return reply.code(409).send({error:owner});
      const accountReference=randomBytes(10).toString('base64url'), recoveryKey=randomBytes(32).toString('base64url');
      const client=await pool.connect();
      try {
        await client.query('BEGIN');
        if(owner==='member'&&!await stillSignedIn(client,request)){await client.query('ROLLBACK');return reply.code(401).send({error:'not_authenticated'});}
        // A key from the time before this account had a login, or one that a password reset ended, is replaced, never reused.
        const row=await client.query(`INSERT INTO customer_recovery(customer_id,account_reference,key_hash,member) VALUES ($1,$2,$3,$4)
          ON CONFLICT(customer_id) DO UPDATE SET account_reference=EXCLUDED.account_reference,key_hash=EXCLUDED.key_hash,member=true,version=1,updated_at=now()
          WHERE EXCLUDED.member AND NOT customer_recovery.member RETURNING customer_id`,[id,accountReference,tokenHash(recoveryKey),owner==='member']);
        await client.query('COMMIT');
        if(!row.rowCount)return reply.code(409).send({error:'recovery_already_set'});
      } catch(error){await client.query('ROLLBACK');throw error;} finally{client.release();}
      return reply.code(201).send({accountReference,recoveryKey});
    } catch {return reply.code(503).send({error:'identity_unavailable'});}
  });
  app.get('/v1/recovery/status', async (request,reply) => {
    reply.header('Cache-Control','no-store');
    if (!pool || !validOrigin) return reply.code(503).send({error:'identity_unavailable'});
    try {
      const session=await currentSession(request),id=session?.customerId;if(!session||!id)return reply.code(401).send({error:'not_authenticated'});
      // A PasoFi-login account is deleted in the app; an account made with the
      // shared Onesa login is closed where it was made.
      const linked=await pool.query('SELECT issuer FROM customer_onesa_identities WHERE customer_id=$1',[id]);
      const result=await pool.query('SELECT account_reference,version FROM customer_recovery WHERE customer_id=$1 AND member=$2',[id,!!linked.rowCount]);
      const key=result.rowCount?{configured:true,accountReference:result.rows[0].account_reference,version:result.rows[0].version}:{configured:false};
      if (!linked.rowCount) return key;
      const issuer=linked.rows[0].issuer;
      const account={authentication:'onesa',closure:onesaCustomer?.closureAvailable && issuer===onesaCustomer.realmIssuer?'in-app':'onesa-account'};
      if (!onesaCustomer?.allowsRecoveryKey(issuer)) return {configured:false,...account};
      // Left out until the email is confirmed, so clients offer no key yet.
      if (session.emailUnconfirmed) return {...key,...account};
      return {...key,...account,recoveryKey:await signedInWithPassword(request,id)?'available':'sign-in-required'};
    } catch{return reply.code(503).send({error:'identity_unavailable'});}
  });
  app.post<{Body:{expectedVersion:number}}>('/v1/recovery/rotate', { onRequest: customerLimit(5), schema:{body:{type:'object',required:['expectedVersion'],additionalProperties:false,properties:{expectedVersion:{type:'integer',minimum:1,maximum:2147483646}}}} }, async (request, reply) => {
    reply.header('Cache-Control','no-store');
    if (!pool || !validOrigin) return reply.code(503).send({error:'identity_unavailable'});
    if (!originAllowed(request.headers.origin)) return reply.code(403).send({error:'origin_rejected'});
    try {
      const session=await currentSession(request),id=session?.customerId;if(!session||!id)return reply.code(401).send({error:'not_authenticated'});
      const owner=await keyOwner(request,session);if(owner!=='guest'&&owner!=='member')return reply.code(409).send({error:owner});
      // The reference changes too, so tries with the earlier one cannot use up the new key's tries.
      const accountReference=randomBytes(10).toString('base64url'), recoveryKey=randomBytes(32).toString('base64url');
      const client=await pool.connect();
      try {
        await client.query('BEGIN');
        if(owner==='member'&&!await stillSignedIn(client,request)){await client.query('ROLLBACK');return reply.code(401).send({error:'not_authenticated'});}
        const changed=await client.query(`UPDATE customer_recovery SET account_reference=$2,key_hash=$3,version=version+1,updated_at=now()
          WHERE customer_id=$1 AND version=$4 AND member=$5`,[id,accountReference,tokenHash(recoveryKey),request.body.expectedVersion,owner==='member']);
        if(!changed.rowCount){await client.query('ROLLBACK');return reply.code(409).send({error:'recovery_changed'});}
        // Whoever opened the account with the earlier key is signed out with it. This must be its own
        // statement: only then does it see a session that was being opened while the update waited.
        await client.query('UPDATE customer_sessions SET revoked_at=now() WHERE customer_id=$1 AND recovered AND revoked_at IS NULL',[id]);
        await client.query('COMMIT');
      } catch(error){await client.query('ROLLBACK');throw error;} finally{client.release();}
      return {accountReference,recoveryKey};
    } catch {return reply.code(503).send({error:'identity_unavailable'});}
  });
  app.post<{Body:{accountReference:string;recoveryKey:string}}>('/v1/recovery', {
    // Attempts count per account reference, wherever they come from; the
    // address ceiling bounds one caller trying many references.
    preValidation:siteRateLimit(app,{max:8,ceiling:120,key:request=>{
      const reference=bodyField(request,'accountReference');
      return typeof reference==='string'&&/^[A-Za-z0-9_-]{14}$/.test(reference)?credentialKey('recovery',reference):null;
    }}),
    schema:{body:{type:'object',required:['accountReference','recoveryKey'],additionalProperties:false,properties:{accountReference:{type:'string',pattern:'^[A-Za-z0-9_-]{14}$'},recoveryKey:{type:'string',pattern:'^[A-Za-z0-9_-]{43}$'}}}}
  }, async (request,reply) => {
    reply.header('Cache-Control','no-store');
    if (!pool || !validOrigin) return reply.code(503).send({error:'identity_unavailable'});
    if (!originAllowed(request.headers.origin)) return reply.code(403).send({error:'origin_rejected'});
    try {
      const client=await pool.connect();
      try {
        await client.query('BEGIN');
        const found=await client.query(`SELECT r.customer_id,r.key_hash,r.member FROM customer_recovery r WHERE r.account_reference=$1
          AND NOT EXISTS (SELECT 1 FROM customer_account_closures c WHERE c.customer_id=r.customer_id) FOR UPDATE OF r`,[request.body.accountReference]);
        const supplied=tokenHash(request.body.recoveryKey), stored=found.rowCount?found.rows[0].key_hash:Buffer.alloc(32);
        if(!timingSafeEqual(supplied,stored) || !found.rowCount){await client.query('ROLLBACK');return reply.code(401).send({error:'invalid_recovery'});}
        const token=randomBytes(32).toString('base64url'), customerId=found.rows[0].customer_id as string;
        // An account opens only with a key its signed-in customer made. A guest's key
        // from before the account had a login does not open it.
        const linked=(await client.query('SELECT issuer FROM customer_onesa_identities WHERE customer_id=$1',[customerId])).rows[0];
        if(linked && !(found.rows[0].member && onesaCustomer?.allowsRecoveryKey(linked.issuer))){
          await client.query('ROLLBACK');return reply.code(409).send({error:'onesa_sign_in_required'});
        }
        await client.query("INSERT INTO customer_sessions(token_hash,customer_id,expires_at,recovered) VALUES($1,$2,now()+interval '30 days',$3)",[tokenHash(token),customerId,!!linked]);
        await client.query('COMMIT');
        reply.setCookie(cookieName,token,{path:'/',httpOnly:true,secure:!demo,sameSite:'lax',maxAge:30*86400});
        return {customerId};
      } catch(error){await client.query('ROLLBACK');throw error;} finally{client.release();}
    } catch {return reply.code(503).send({error:'identity_unavailable'});}
  });
  // New visitors have no session yet: count each by its creation retry key
  // (or its cookie), with an address ceiling sized for a busy shared site.
  app.post('/v1/session', { onRequest: siteRateLimit(app, { max: 20, ceiling: 300,
    key: request => firstKey(customerKey(request), opaqueKey('creation', request.headers['idempotency-key'])) }) }, async (request, reply: FastifyReply) => {
    reply.header('Cache-Control','no-store');
    if (!pool || !validOrigin) return reply.code(503).send({ error: 'identity_unavailable' });
    if (!originAllowed(request.headers.origin)) return reply.code(403).send({ error: 'origin_rejected' });
    try {
      const existing = await current(request);
      if (existing) {
        // A guest's purchases are reachable only through this browser's session,
        // so an active guest keeps it: extend this exact unrevoked session and
        // resend the same cookie. Members renew through their own sign-in.
        const token = request.cookies[cookieName]!;
        const renewed = await pool.query(`UPDATE customer_sessions s SET expires_at=now()+interval '30 days'
          WHERE s.token_hash=$1 AND s.customer_id=$2 AND s.revoked_at IS NULL AND s.expires_at>now()
            AND NOT EXISTS (SELECT 1 FROM customer_onesa_identities i WHERE i.customer_id=s.customer_id)`, [tokenHash(token), existing]);
        if (renewed.rowCount) reply.setCookie(cookieName, token, { path: '/', httpOnly: true, secure: !demo, sameSite: 'lax', maxAge: 30 * 86400 });
        return { customerId: existing };
      }
      if (await previousOnesaSession(request.cookies[cookieName])) return reply.code(401).send({error:'onesa_sign_in_required'});
      // An expired Portal session must not silently become a new guest account.
      const key = request.headers['idempotency-key'];
      if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key) || Buffer.from(key,'base64url').toString('base64url') !== key) return reply.code(400).send({error:'invalid_idempotency_key'});
      const secret=process.env.SESSION_CREATION_SECRET;
      if (!secret || Buffer.byteLength(secret)<32 || (!demo && secret.startsWith('DEMO_ONLY_'))) return reply.code(503).send({error:'identity_unavailable'});
      const requestHash=createHash('sha256').update('pamofi-session-request\0').update(key).digest();
      const token=createHmac('sha256',secret).update('pamofi-session-token\0').update(key).digest('base64url');
      const hashedToken=tokenHash(token);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[requestHash.toString('hex')]);
        const previous=await client.query(`SELECT s.customer_id,s.token_hash,s.revoked_at,s.expires_at>now() AS session_valid,c.expires_at>now() AS retry_valid
          FROM customer_session_creations c JOIN customer_sessions s ON s.token_hash=c.session_token_hash WHERE c.request_hash=$1 FOR UPDATE OF c,s`,[requestHash]);
        if(previous.rowCount){
          const row=previous.rows[0];
          if(row.revoked_at || !row.session_valid || !row.retry_valid){await client.query('ROLLBACK');return reply.code(409).send({error:'session_retry_expired'});}
          if(!timingSafeEqual(hashedToken,row.token_hash)){await client.query('ROLLBACK');return reply.code(503).send({error:'identity_unavailable'});}
          await client.query('COMMIT');
          reply.setCookie(cookieName,token,{path:'/',httpOnly:true,secure:!demo,sameSite:'lax',maxAge:30*86400});
          return {customerId:row.customer_id};
        }
        const id=randomUUID();
        await client.query('INSERT INTO customers (id) VALUES ($1)', [id]);
        await client.query("INSERT INTO customer_sessions (token_hash, customer_id, expires_at) VALUES ($1, $2, now() + interval '30 days')", [hashedToken,id]);
        await client.query('INSERT INTO customer_session_creations(request_hash,session_token_hash) VALUES ($1,$2)',[requestHash,hashedToken]);
        await client.query('COMMIT');
        reply.setCookie(cookieName,token,{path:'/',httpOnly:true,secure:!demo,sameSite:'lax',maxAge:30*86400});
        return reply.code(201).send({customerId:id});
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    } catch { return reply.code(503).send({ error: 'identity_unavailable' }); }
  });
  registerCustomerOnesa(app, pool, demo, onesaCustomer);
  registerStaffRoutes(app, { pool, demo, origin, validOrigin, originAllowed, resetDelivery: options.staffResetDelivery, resetJobs: staffResetJobs });
  registerHandoffRoutes(app, { pool, demo, validOrigin, originAllowed, onesa: onesaCustomer });
  registerInternalSessions(app, { pool, demo });
  });
  return app;
}
