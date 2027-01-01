import * as oidc from 'openid-client';
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import { decryptMfa, encryptMfa, freshOpaque, isOpaque, opaqueHash } from './staff-crypto.js';

type Store = pg.Pool | pg.PoolClient;
export type Configuration = {
  issuer: string; clientId: string; clientSecret: string; callback: URL;
  managed?: {
    audience: string; recordIssuer: string; keys: JSONWebKeySet; renewal?: boolean; sessionDays?: number;
    // Both lengths concern customers only (whole days, at most 30). Staff stay
    // signed in while they use PasoFi, see staffIdle.
    customerSessionDays?: number;
    // PasoFi's own customer login: a public application whose only connection
    // is the PasoFi customer store (see onesa-identity docs/product-sign-in.md).
    customer?: { clientId: string; connection: string };
  };
};
export type Admin = { subject: string; email: string; name: string; expires: number; authenticated: number; siteOperator?: true; providerSubject?: string; authorizedClient?: string; localRole?: string; realm?: 'pasofi-customer'; emailUnconfirmed?: true; passwordTime?: number; staffRole?: true };
// `renewed`: this request exchanged the token. `passkeyId`: the device key of a staff sign-in, if one is set up.
type RenewalSession = { identity: Admin; access: string; renewed: boolean; passkeyId: string | null };
// Mirrors the Onesa post-login Action: a PasoFi customer ID derived from the
// provider's immutable user ID (RFC 9562 version 8 layout).
export function pasofiCustomerId(providerSubject: string) {
  const digest = createHash('sha256').update('onesa:pasofi-customer-login:v1\0' + providerSubject).digest();
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export class OnesaError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
// Staff stay signed in: every renewal moves the end this far ahead, in seconds.
const staffIdle = 90 * 86400;
// The longest a browser keeps a cookie, so that the server alone ends a staff sign-in.
export const staffCookieAge = 400 * 86400;
/**
 * Ends a staff sign-in together with the provider credential behind it. Tells whether it was a managed one.
 * A renewal under way holds the credential while it waits for the provider, and signing out never waits for
 * that: the credential then opens nothing without its session, and a later sign-in clears it (startRenewal).
 */
export async function endStaffSession(db: Store, hash: Buffer): Promise<boolean> {
  const ended = await db.query(`WITH ended AS (
      DELETE FROM staff_onesa_sessions WHERE token_hash=$1 RETURNING renewal_id,left(access_ciphertext,8)='managed.' AS managed
    ), idle AS (
      SELECT id FROM onesa_session_renewals WHERE id IN (SELECT renewal_id FROM ended) AND staff_mfa_at IS NOT NULL FOR UPDATE SKIP LOCKED
    ), credential AS (
      DELETE FROM onesa_session_renewals WHERE id IN (SELECT id FROM idle)
    ) SELECT managed FROM ended`, [hash]);
  return ended.rows[0]?.managed === true;
}
// Retire the credential after any enclosing authorization transaction releases its locks.
export class RejectedStaffSession extends OnesaError {
  constructor(readonly hash: Buffer) { super(401, 'onesa_sign_in_rejected'); }
}
const denied = () => new OnesaError(401, 'onesa_sign_in_rejected');
// A verified PasoFi token for a staff account, seen on a customer entry. It is
// refused like any other rejected sign-in; PasoFi's own customer login sends
// the person to the staff sign-in instead. It never opens a customer account.
export class StaffOnCustomerEntry extends OnesaError {
  constructor(readonly authorizedClient: string | undefined, readonly providerSubject: string) { super(401, 'onesa_sign_in_rejected'); }
}
const staffRoleNames = ['admin', 'administrator', 'agent', 'support'];

export function nativeCustomerClient(platform: 'ios' | 'android', confidentialId: string) {
  const shared = process.env.PASOFI_ONESA_NATIVE_CLIENT_ID;
  const ios = process.env.PASOFI_ONESA_IOS_CLIENT_ID;
  const android = process.env.PASOFI_ONESA_ANDROID_CLIENT_ID;
  const id = shared || (platform === 'ios' ? ios : android);
  if (!id || !/^[A-Za-z0-9_-]{16,128}$/.test(id) || id === confidentialId) return null;
  if (shared) return process.env.PASOFI_ONESA_VERIFIED_NATIVE_CALLBACK === 'true' ? id : null;
  return ios === android ? null : id;
}

export function adminAssertion(input: unknown, config: Configuration, now: number): Admin {
  if (!input || typeof input !== 'object') throw denied();
  const value = input as Record<string, unknown>;
  const roles = value.onesa_product_roles as Record<string, unknown> | undefined;
  if (value.active !== true || value.iss !== config.issuer || value.aud !== config.clientId ||
      typeof value.sub !== 'string' || !uuid.test(value.sub) || value.email_verified !== true ||
      typeof value.email !== 'string' || !value.email.includes('@') || value.email.length > 254 ||
      typeof value.name !== 'string' || !value.name.trim() || value.name.length > 200 ||
      !Array.isArray(value.onesa_applications) || !value.onesa_applications.includes('pasofi') ||
      !Array.isArray(value.onesa_roles) || !value.onesa_roles.includes('global_admin') || !['admin', 'administrator'].includes(String(roles?.pasofi)) ||
      !Array.isArray(value.amr) || !value.amr.some(method => method === 'otp' || method === 'mfa') ||
      typeof value.exp !== 'number' || !Number.isSafeInteger(value.exp) || value.exp <= now ||
      typeof value.auth_time !== 'number' || !Number.isSafeInteger(value.auth_time) ||
      value.auth_time > now || value.auth_time <= now - 28800) throw denied();
  return { subject: value.sub, email: value.email, name: value.name.trim(), authenticated: value.auth_time, expires: Math.min(value.exp, value.auth_time + 28800) };
}

export function customerAssertion(input: unknown, config: Configuration, now: number): Admin {
  if (!input || typeof input !== 'object') throw denied();
  const value = input as Record<string, unknown>;
  const roles = value.onesa_product_roles as Record<string, unknown> | undefined;
  if (roles?.pasofi === 'admin' || roles?.pasofi === 'administrator') return adminAssertion(input, config, now);
  if (value.active !== true || value.iss !== config.issuer || value.aud !== config.clientId ||
      typeof value.sub !== 'string' || !uuid.test(value.sub) || value.email_verified !== true ||
      typeof value.email !== 'string' || !value.email.includes('@') || value.email.length > 254 ||
      typeof value.name !== 'string' || !value.name.trim() || value.name.length > 200 ||
      !Array.isArray(value.onesa_applications) || !value.onesa_applications.includes('pasofi') || roles?.pasofi !== 'customer' ||
      typeof value.exp !== 'number' || !Number.isSafeInteger(value.exp) || value.exp <= now ||
      typeof value.auth_time !== 'number' || !Number.isSafeInteger(value.auth_time) || value.auth_time > now || value.auth_time <= now - 28800) throw denied();
  return { subject: value.sub, email: value.email, name: value.name.trim(), authenticated: value.auth_time, expires: Math.min(value.exp, value.auth_time + 28800) };
}
function staffAssertion(input: unknown, config: Configuration, now: number): Admin {
  const identity = customerAssertion(input, config, now);
  const claims = input as { onesa_product_roles: { pasofi: string }; amr?: unknown };
  if (claims.onesa_product_roles.pasofi === 'admin' || claims.onesa_product_roles.pasofi === 'administrator') return identity;
  if (!Array.isArray(claims.amr) || !claims.amr.some(method => method === 'mfa' || method === 'otp')) throw denied();
  return { ...identity, siteOperator: true };
}

const ns = 'https://onesa.eu/claims/';
const mfaPolicy = 'http://schemas.openid.net/pape/policies/2007/06/multi-factor';
// Allow time for password managers, browser handoff and MFA enrollment. The
// existing ID token authentication age and recent-factor rules still apply.
export const staffFlowLifetime = 15 * 60;

function publicKeys(raw: string): JSONWebKeySet {
  const keys = JSON.parse(raw)?.keys;
  if (!Array.isArray(keys) || !keys.length || keys.length > 16 ||
      !keys.every(key => key && key.kty === 'RSA' && (!key.alg || key.alg === 'RS256') &&
        (!key.use || key.use === 'sig') && typeof key.kid === 'string' && key.kid &&
        typeof key.n === 'string' && typeof key.e === 'string' && !('d' in key)) ||
      new Set(keys.map(key => key.kid)).size !== keys.length) throw Error('Invalid managed public keys');
  return { keys };
}

export function configuredOnesaStaff(key: Buffer | null, allowed: (origin: string) => boolean): OnesaStaff | null {
  const { PASOFI_ONESA_ISSUER: issuer, PASOFI_ONESA_CLIENT_ID: clientId, PASOFI_ONESA_CLIENT_SECRET: clientSecret, PASOFI_ONESA_REDIRECT_URI: uri } = process.env;
  if (!key || !issuer || !clientId || !clientSecret || !uri) return null;
  try {
    const endpoint = new URL(issuer), callback = new URL(uri);
    const mode = process.env.PASOFI_ONESA_MODE || 'portal';
    if (mode !== 'portal' && mode !== 'managed') return null;
    const managed = mode === 'managed';
    if (endpoint.protocol !== 'https:' || issuer !== endpoint.origin + (managed ? '/' : '/api/v1/identity') ||
        callback.protocol !== 'https:' || uri !== callback.origin + '/onesa-callback.html' || !allowed(callback.origin) ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(clientId) || clientSecret.length < 48 || clientSecret.length > 256) return null;
    const config: Configuration = { issuer, clientId, clientSecret, callback };
    if (managed) {
      const audience = process.env.PASOFI_ONESA_AUDIENCE;
      const recordIssuer = process.env.PASOFI_ONESA_RECORD_ISSUER;
      if (!audience || !recordIssuer) return null;
      const legacy = new URL(recordIssuer);
      const resource = new URL(audience);
      if (legacy.protocol !== 'https:' || recordIssuer !== legacy.origin + '/api/v1/identity' ||
          resource.protocol !== 'https:' || resource.origin !== audience) return null;
      const renewal = process.env.PASOFI_ONESA_SESSION_RENEWAL === 'true';
      const days = process.env.PASOFI_ONESA_SESSION_DAYS, customerDays = process.env.PASOFI_ONESA_CUSTOMER_SESSION_DAYS;
      const validDays = (value: string | undefined) => !value || renewal && /^[1-9][0-9]?$/.test(value) && Number(value) <= 30;
      if (!validDays(days) || !validDays(customerDays)) return null;
      const customerClient = process.env.PASOFI_ONESA_CUSTOMER_CLIENT_ID, connection = process.env.PASOFI_ONESA_CUSTOMER_CONNECTION;
      // Both or neither: a half-configured customer login must not start.
      if (Boolean(customerClient) !== Boolean(connection) || customerClient && (
        !/^[A-Za-z0-9_-]{16,128}$/.test(customerClient) || customerClient === clientId ||
        !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,126}[A-Za-z0-9])?$/.test(connection!))) return null;
      config.managed = {
        audience, recordIssuer, keys: publicKeys(process.env.PASOFI_ONESA_PUBLIC_JWKS || ''),
        renewal, ...(days ? { sessionDays: Number(days) } : {}), ...(customerDays ? { customerSessionDays: Number(customerDays) } : {}),
        ...(customerClient ? { customer: { clientId: customerClient, connection: connection! } } : {}),
      };
    }
    return new OnesaStaff(config, key);
  } catch { return null; }
}

export class OnesaStaff {
  private discovery?: Promise<oidc.Configuration>;
  private readonly legacyClient?: oidc.Configuration;
  private readonly verificationKeys?: ReturnType<typeof createLocalJWKSet>;
  get recordIssuer() { return this.config.managed?.recordIssuer ?? this.config.issuer; }
  // PasoFi-login customers keep their own namespace beside Onesa Identity's.
  get realmIssuer() { return this.config.issuer + '#pasofi-customer'; }
  protected publicCustomerClients(): (string | null)[] {
    return [nativeCustomerClient('ios',this.config.clientId),nativeCustomerClient('android',this.config.clientId),
      this.config.managed?.customer?.clientId ?? null].filter(Boolean);
  }
  protected get authorizationParameters(): Record<string, string> {
    return this.config.managed
      ? { scope: 'openid email profile' + (this.config.managed.renewal ? ' offline_access' : ''), audience: this.config.managed.audience }
      : { scope: 'openid email profile onesa' };
  }
  protected async protocolClient() {
    if (this.legacyClient) return this.legacyClient;
    const { issuer, clientId, clientSecret } = this.config;
    this.discovery ??= oidc.discovery(new URL(issuer), clientId,
      { client_secret: clientSecret, id_token_signed_response_alg: 'RS256' }, oidc.ClientSecretBasic(clientSecret),
      { timeout: 5, [oidc.customFetch]: (url, init) => fetch(url, { ...init, redirect: 'error' } as RequestInit) }
    ).then(client => {
      const metadata = client.serverMetadata();
      if (metadata.issuer !== issuer || ![metadata.authorization_endpoint,metadata.token_endpoint,metadata.jwks_uri].every(endpoint => {
        if (!endpoint) return false;
        const url = new URL(endpoint);
        return url.origin === new URL(issuer).origin && !url.username && !url.password && !url.hash;
      })) throw denied();
      oidc.enableNonRepudiationChecks(client);
      return client;
    }).catch(error => { this.discovery = undefined; throw error; });
    return this.discovery;
  }
  protected protectAccess(token: string, context: string) {
    const envelope = encryptMfa(token, this.key, context);
    return this.config.managed ? 'managed.' + envelope : envelope;
  }
  protected readAccess(envelope: string, context: string) {
    const isManaged = envelope.startsWith('managed.');
    if (isManaged !== Boolean(this.config.managed)) throw denied();
    return decryptMfa(isManaged ? envelope.slice(8) : envelope, this.key, context);
  }

  // The absolute length of a customer session in days, if one is configured.
  // Without one a renewed customer session ends after eight hours.
  protected sessionDays(staff: boolean) {
    const managed = this.config.managed;
    return staff ? undefined : managed?.customerSessionDays ?? managed?.sessionDays;
  }

  protected async startRenewal(db: Store, access: string, refresh: unknown, identity: Admin) {
    const managed = this.config.managed;
    if (!managed?.renewal) return null;
    const days = this.sessionDays(this.staffFlow);
    if (!identity.providerSubject || !identity.authorizedClient ||
        typeof refresh !== 'string' || !refresh || refresh.length > 16384) {
      if (days) throw new OnesaError(503, 'onesa_unavailable');
      return null;
    }
    const lifetime = this.staffFlow ? staffIdle : days ? days * 86400 : 8 * 3600;
    const id = randomUUID(), expires = Math.floor(Date.now() / 1000) + lifetime;
    // A session that outlives its renewal has ended with it, for example by a password
    // reset. That must stay known once the renewal is gone.
    await db.query(`WITH r AS (SELECT id,expires_at FROM onesa_session_renewals WHERE expires_at<now()-interval '10 minutes' FOR UPDATE)
      UPDATE customer_onesa_sessions s SET revoked_at=r.expires_at FROM r WHERE r.id=s.renewal_id AND s.revoked_at IS NULL AND r.expires_at<s.expires_at`);
    // A staff credential without a session is not left to run for months. A day
    // spares one that another sign-in has stored but not yet attached.
    await db.query(`DELETE FROM onesa_session_renewals r WHERE expires_at<now()-interval '10 minutes'
      OR staff_mfa_at IS NOT NULL AND access_expires_at<now()-interval '1 day'
        AND NOT EXISTS (SELECT 1 FROM staff_onesa_sessions s WHERE s.renewal_id=r.id AND s.expires_at>now())`);
    await db.query(`INSERT INTO onesa_session_renewals
        (id,subject,provider_subject,client_id,access_ciphertext,refresh_ciphertext,access_expires_at,expires_at,staff_mfa_at)
      VALUES($1,$2,$3,$4,$5,$6,to_timestamp($7),to_timestamp($8),to_timestamp($9))`,
    [id, identity.subject, identity.providerSubject, identity.authorizedClient, this.protectAccess(access, 'onesa-access:' + id),
      this.protectAccess(refresh, 'onesa-refresh:' + id), identity.expires, expires, this.staffFlow ? identity.authenticated : null]);
    return { id, expires };
  }

  /** Whether this sign-in may not go on because the password was reset after it. Only for customers. */
  protected async endedByPasswordReset(_store: Store, _id: string, _identity: Admin) { return false; }

  // Keep the validated current credential server-side for an optional profile
  // request. Callers that only authorize a request still receive identity only.
  protected async renewalSession(db: Store, id: string, staff: boolean, inTransaction = false): Promise<RenewalSession> {
    // Requests renew before they open a transaction, because a transaction that
    // is refused loses the rotated token. Inside one, the token is used almost to its end.
    const current = (row: { access_expires_at: Date }) => row.access_expires_at.getTime() > Date.now() + (inTransaction ? 1000 : 20000);
    const load = async (store: Store, lock: boolean) => (await store.query(`SELECT * FROM onesa_session_renewals
      WHERE id=$1 AND expires_at>now() AND (staff_mfa_at IS NOT NULL)=$2 ${lock ? 'FOR UPDATE' : ''}`, [id, staff])).rows[0];
    const check = async (row: { subject: string; provider_subject: string; client_id: string; staff_mfa_at?: Date; passkey_id: string | null }, access: string, renewed = false): Promise<RenewalSession> => {
      const identity = await this.inspect(access, true);
      if(identity.subject!==row.subject || identity.providerSubject!==row.provider_subject || identity.authorizedClient!==row.client_id)throw denied();
      return { identity: staff && row.staff_mfa_at ? {...identity, authenticated: Math.floor(row.staff_mfa_at.getTime()/1000)} : identity, access, renewed, passkeyId: row.passkey_id };
    };
    const existing = await load(db,false);
    if (!existing) throw denied();
    if (current(existing)) {
      return check(existing,this.readAccess(existing.access_ciphertext,'onesa-access:' + id));
    }
    // A returned refusal is thrown only after the change made for it is committed.
    const renew = async (store: Store): Promise<RenewalSession | OnesaError> => {
      const row = await load(store,true);
      if (!row) throw denied();
      if (current(row))
        return check(row,this.readAccess(row.access_ciphertext,'onesa-access:' + id));
      const own = row.client_id===this.config.clientId, { clientSecret } = this.config;
      if(!own && (staff || !this.publicCustomerClients().includes(row.client_id)))throw denied();
      // A client of its own, without the check of the unused ID token. That check may have to fetch
      // keys after the token was replaced; when only that failed, the new one was lost with the sign-in.
      const provider = new oidc.Configuration((await this.protocolClient()).serverMetadata(),row.client_id,
        own ? clientSecret : undefined,own ? oidc.ClientSecretBasic(clientSecret) : oidc.None());
      provider.timeout=5;
      provider[oidc.customFetch]=(url, init)=>fetch(url,{...init,redirect:'error'} as RequestInit);
      const saved = this.readAccess(row.refresh_ciphertext,'onesa-refresh:' + id);
      let tokens;
      try { tokens = await oidc.refreshTokenGrant(provider,saved); }
      catch(error) {
        // Onesa refuses a blocked person and everybody during its own restart with
        // the same words. Staff get no access while it refuses, and are signed out
        // only when it refuses again half an hour after the first time.
        if(staff && error instanceof oidc.ResponseBodyError && error.error==='access_denied' &&
            !(row.refused_since && row.refused_since.getTime()<Date.now()-1800000)) {
          await store.query('UPDATE onesa_session_renewals SET refused_since=COALESCE(refused_since,now()) WHERE id=$1',[id]);
          return new OnesaError(503,'onesa_unavailable');
        }
        if(error instanceof oidc.ResponseBodyError && ['invalid_grant','access_denied'].includes(error.error)) {
          // Remove the rejected provider credential, allowing any sibling
          // handoff session to fail closed from the same revocation.
          await store.query("UPDATE onesa_session_renewals SET expires_at=now(),refresh_ciphertext='' WHERE id=$1",[id]);
          return denied();
        }
        throw new OnesaError(503,'onesa_unavailable');
      }
      if(tokens.token_type.toLowerCase()!=='bearer'||!tokens.access_token||tokens.access_token.length>16384||
          tokens.refresh_token!==undefined&&(!tokens.refresh_token||tokens.refresh_token.length>16384))throw denied();
      if (this.sessionDays(staff) && (!tokens.refresh_token || tokens.refresh_token === saved)) {
        await store.query("UPDATE onesa_session_renewals SET expires_at=now(),refresh_ciphertext='' WHERE id=$1",[id]);
        return denied();
      }
      const checked = await check(row,tokens.access_token,true);
      if (await this.endedByPasswordReset(store,id,checked.identity)) {
        await store.query("UPDATE onesa_session_renewals SET expires_at=now(),access_ciphertext='',refresh_ciphertext='' WHERE id=$1",[id]);
        return denied();
      }
      await store.query(`UPDATE onesa_session_renewals SET access_ciphertext=$2,refresh_ciphertext=$3,access_expires_at=to_timestamp($4),
        refused_since=NULL,expires_at=CASE WHEN staff_mfa_at IS NULL THEN expires_at ELSE now()+$5*interval '1 second' END WHERE id=$1`,
        [id,this.protectAccess(tokens.access_token,'onesa-access:' + id),
          this.protectAccess(tokens.refresh_token ?? saved,'onesa-refresh:' + id),checked.identity.expires,staffIdle]);
      return checked;
    };
    if (inTransaction) {
      const result = await renew(db);
      if (result instanceof OnesaError) throw result;
      return result;
    }
    const client = await (db as pg.Pool).connect();
    let result: RenewalSession | OnesaError;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='5s'");
      result = await renew(client);
      await client.query('COMMIT');
    } catch(error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    if (result instanceof OnesaError) throw result;
    return result;
  }

  constructor(readonly config: Configuration, protected readonly key: Buffer) {
    const { issuer, clientId, clientSecret } = config;
    if (config.managed) {
      this.verificationKeys = createLocalJWKSet(config.managed.keys);
      return;
    }
    this.legacyClient = new oidc.Configuration({
      issuer, authorization_endpoint: issuer + '/auth', token_endpoint: issuer + '/token',
      jwks_uri: issuer + '/jwks', code_challenge_methods_supported: ['S256'],
    }, clientId, { client_secret: clientSecret, id_token_signed_response_alg: 'RS256' }, oidc.ClientSecretBasic(clientSecret));
    this.legacyClient.timeout = 5;
    this.legacyClient[oidc.customFetch] = (url, init) => fetch(url, { ...init, redirect: 'error' } as RequestInit);
    oidc.enableNonRepudiationChecks(this.legacyClient);
  }

  async start(db: Store, reauthenticate = false) {
    const state = freshOpaque(), browser = freshOpaque(), verifier = oidc.randomPKCECodeVerifier(), nonce = freshOpaque();
    const authorization = oidc.buildAuthorizationUrl(await this.protocolClient(), {
      redirect_uri: this.config.callback.href, response_type: 'code', ...this.authorizationParameters,
      state, nonce, code_challenge_method: 'S256', code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      acr_values: this.config.managed ? mfaPolicy : 'urn:onesa:mfa', max_age: reauthenticate ? '0' : '300',
      ...(reauthenticate ? {prompt:'login'} : {}),
    });
    await db.query('DELETE FROM staff_onesa_flows WHERE expires_at<=now()');
    await db.query("INSERT INTO staff_onesa_flows(state_hash,browser_hash,verifier,nonce,expires_at) VALUES($1,$2,$3,$4,now()+$5::int*interval '1 second')",
      [opaqueHash(state), opaqueHash(browser), verifier, nonce, staffFlowLifetime]);
    return { browser, authorizationUrl: authorization.href };
  }

  protected assertion(input: unknown): Admin {
    return staffAssertion(input, this.config, Math.floor(Date.now() / 1000));
  }

  protected get staffFlow() { return true; }

  async inspect(token: string, renewal = false) {
    const managed = this.config.managed;
    if (managed && this.verificationKeys) {
      const now = Math.floor(Date.now() / 1000);
      const { payload } = await jwtVerify(token, this.verificationKeys, { algorithms: ['RS256'],
        issuer: this.config.issuer, audience: managed.audience, requiredClaims: ['sub','exp','iat'], maxTokenAge: '300s',
        // A token checked in the second it was issued must not fail, and end a
        // valid session, because this server's clock is slightly behind.
        clockTolerance: 5,
      }).catch(() => { throw denied(); });
      const stable = payload[ns + 'user_id'], products = payload[ns + 'products'], roles = payload[ns + 'roles'];
      if (typeof stable !== 'string' || !uuid.test(stable) || typeof payload.sub !== 'string' || !payload.sub || !Number.isSafeInteger(payload.iat) || !payload.iat ||
          !Number.isSafeInteger(payload.exp) || !payload.exp ||
          payload.exp <= payload.iat || !Array.isArray(products) ||
          products.length !== 1 || products[0] !== 'pasofi' || !Array.isArray(roles)) throw denied();
      const identity: Admin = { subject: stable.toLowerCase(), providerSubject: payload.sub, authorizedClient: typeof payload.azp === 'string' ? payload.azp : undefined, email: '', name: '',
        authenticated: payload.iat, expires: Math.min(payload.exp,payload.iat + 300) };
      const mfa = payload[ns + 'mfa_time'];
      const freshMfa = typeof mfa === 'number' && Number.isSafeInteger(mfa) && mfa <= now && mfa + 300 > now;
      const realm = payload[ns + 'realm'], changed = payload[ns + 'password_time'];
      const passwordTime = typeof changed === 'number' ? { passwordTime: changed } : {};
      if (realm !== undefined) {
        // A PasoFi-only customer login is never staff, carries exactly the
        // customer role and the ID derived from its own provider user.
        if (realm !== 'pasofi-customer' || this.staffFlow || !managed.customer || payload.azp !== managed.customer.clientId ||
            roles.length !== 1 || roles[0] !== 'customer' || identity.subject !== pasofiCustomerId(payload.sub)) throw denied();
        // A new customer may confirm the email later. Until the provider stops
        // saying so, nothing here may take the address for the customer's own.
        const confirmed = payload[ns + 'email_confirmed'];
        return { ...identity, realm: 'pasofi-customer' as const,
          ...(confirmed === undefined || confirmed === true ? {} : { emailUnconfirmed: true as const }), ...passwordTime };
      }
      if (!this.staffFlow) {
        // Customer access requires its own product grant. Legacy global roles
        // are outside the managed resource-token contract.
        if (roles.includes('customer')) return identity;
        if (roles.length===1 && (roles[0]==='admin' || roles[0]==='administrator') && (freshMfa || renewal)) return { ...identity, staffRole: true as const };
        if (roles.some(role => staffRoleNames.includes(role))) throw new StaffOnCustomerEntry(identity.authorizedClient, payload.sub);
        throw denied();
      }
      // Every managed staff role, including administrator, needs its matching
      // approved local binding. Multiple staff roles cannot select a weaker
      // binding based on claim order or bypass product-owned approval.
      const localRoles = roles.filter(role => role === 'admin' || role === 'administrator' || role === 'agent' || role === 'support');
      if (localRoles.length !== 1 || (!freshMfa && !renewal)) throw denied();
      return { ...identity, localRole: (localRoles[0] === 'administrator' ? 'admin' : localRoles[0]) as 'admin' | 'agent' | 'support', siteOperator: true as const,
        authenticated: freshMfa ? mfa as number : 0, expires: identity.expires, ...passwordTime };
    }
    const { clientId, clientSecret, issuer } = this.config;
    const encode = (value: string) => new URLSearchParams({ c: value }).toString().slice(2);
    const basic = Buffer.from(encode(clientId) + ':' + encode(clientSecret)).toString('base64');
    const response = await fetch(issuer + '/session', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ token }),
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw new OnesaError(503, 'onesa_unavailable');
    return this.assertion(await response.json());
  }

  async finish(db: Store, browser: unknown, params: { state: string; code: string; iss?: string }, previous?: unknown) {
    if (!isOpaque(params.state)) throw denied();
    if (!isOpaque(browser)) throw new OnesaError(401, 'staff_sign_in_expired');
    const result = await db.query('DELETE FROM staff_onesa_flows WHERE state_hash=$1 AND browser_hash=$2 AND expires_at>now() RETURNING verifier,nonce',
      [opaqueHash(params.state), opaqueHash(browser)]);
    if (!result.rowCount) throw new OnesaError(401, 'staff_sign_in_expired');
    const url = new URL(this.config.callback);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const tokens = await oidc.authorizationCodeGrant(await this.protocolClient(), url, {
      pkceCodeVerifier: result.rows[0].verifier, expectedNonce: result.rows[0].nonce, expectedState: params.state, idTokenExpected: true, maxAge: 300,
    }).catch(() => { throw denied(); });
    if (tokens.token_type.toLowerCase() !== 'bearer' || !tokens.access_token || tokens.access_token.length > (this.config.managed ? 16384 : 2048)) throw denied();
    const staff = await this.inspect(tokens.access_token);
    const claims = tokens.claims();
    if (claims?.sub !== (staff.providerSubject ?? staff.subject)) throw denied();
    if (this.config.managed && staff.authorizedClient && staff.authorizedClient !== this.config.clientId) throw denied();
    // Managed onboarding creates a pending local record. An independently
    // approved role matching the signed Onesa role is required for a session.
    if (this.config.managed && staff.siteOperator && process.env.PASOFI_ONESA_STAFF_ONBOARDING === 'true') {
      const bound = await db.query(`SELECT u.status FROM staff_onesa_bindings b JOIN staff_users u ON u.id=b.staff_id
        WHERE b.issuer=$1 AND b.subject=$2::uuid`, [this.recordIssuer, staff.subject]);
      if (bound.rows[0]?.status === 'pending') throw new OnesaError(403, 'staff_assignment_pending');
      if (!bound.rowCount) {
        if (claims.email_verified !== true || typeof claims.email !== 'string') throw denied();
        const created = await db.query('SELECT public.create_managed_staff_applicant($1,$2::uuid,$3) AS created',
          [this.recordIssuer, staff.subject, claims.email.trim().toLowerCase()]);
        if (created.rows[0].created) throw new OnesaError(403, 'staff_assignment_pending');
        // A parallel request may have created the same applicant. Email
        // conflicts with another identity remain an ownership review.
        const applicant = await db.query(`SELECT u.status FROM staff_onesa_bindings b JOIN staff_users u ON u.id=b.staff_id
          WHERE b.issuer=$1 AND b.subject=$2::uuid`, [this.recordIssuer, staff.subject]);
        if (applicant.rows[0]?.status === 'pending') throw new OnesaError(403, 'staff_assignment_pending');
        if (!applicant.rowCount) throw new OnesaError(409, 'staff_binding_review_required');
      }
    }
    const session = freshOpaque(), hash = opaqueHash(session);
    const envelope = this.protectAccess(tokens.access_token, 'onesa-session:' + hash.toString('hex'));
    const renewal = await this.startRenewal(db,tokens.access_token,tokens.refresh_token,staff);
    // Keep recently expired managed session records available for explicit SSO
    // logout. Principal lookup still checks the database expiry independently.
    await db.query(`DELETE FROM staff_onesa_sessions WHERE expires_at<=now() AND (left(access_ciphertext,8)<>'managed.' OR expires_at<now()-interval '30 days')
      OR renewal_id IS NULL AND created_at<now()-interval '30 days'`);
    // The renewal holds the real end and moves it. The service may not change
    // this row later, so its own end lies far behind any renewal.
    const ends = renewal ? Math.floor(Date.now() / 1000) + 10 * 365 * 86400 : staff.expires;
    const values = [hash, this.recordIssuer, staff.subject, envelope, ends, renewal?.id ?? null];
    if (staff.siteOperator) {
      const inserted = await db.query(`INSERT INTO staff_onesa_sessions(token_hash,issuer,subject,access_ciphertext,expires_at,renewal_id,binding_id,staff_version)
        SELECT $1,$2,$3,$4,to_timestamp($5),$6,b.id,u.version FROM staff_onesa_bindings b JOIN staff_users u ON u.id=b.staff_id
        WHERE b.issuer=$2 AND b.subject=$3::uuid AND u.status='approved' AND (($7::text IS NULL AND u.role IN ('agent','support')) OR u.role=$7)`, [...values, staff.localRole ?? null]);
      if (!inserted.rowCount) {
        if (!this.config.managed || staff.localRole!=='admin') throw denied();
        // A central administrator can enter PasoFi without a site grant. Never
        // replace an existing, conflicting or disabled local staff binding.
        const pending=await db.query(`INSERT INTO staff_onesa_sessions(token_hash,issuer,subject,access_ciphertext,expires_at,renewal_id)
          SELECT $1,$2,$3::uuid,$4,to_timestamp($5),$6 WHERE NOT EXISTS
          (SELECT 1 FROM staff_onesa_bindings WHERE issuer=$2 AND subject=$3::uuid)`,values);
        if(!pending.rowCount)throw denied();
      }
    } else {
      await db.query('INSERT INTO staff_onesa_sessions(token_hash,issuer,subject,access_ciphertext,expires_at,renewal_id) VALUES($1,$2,$3,$4,to_timestamp($5),$6)', values);
    }
    // This browser now holds the new sign-in; nobody could end the earlier one. The same person
    // has just given password and code here, so a device check they turned on stays on. One from
    // before a password change goes, because whoever knew the old password may have turned it on.
    if (isOpaque(previous)) {
      await db.query(`UPDATE onesa_session_renewals r SET passkey_id=e.passkey_id,passkey_key=e.passkey_key
        FROM staff_onesa_sessions n, staff_onesa_sessions p JOIN onesa_session_renewals e ON e.id=p.renewal_id
        WHERE n.token_hash=$1 AND r.id=n.renewal_id AND p.token_hash=$2 AND p.issuer=n.issuer AND p.subject=n.subject
          AND p.binding_id=n.binding_id AND p.staff_version=n.staff_version AND p.expires_at>now() AND e.expires_at>now()
          AND e.staff_mfa_at IS NOT NULL AND e.passkey_id IS NOT NULL
          AND ($3::float8 IS NULL OR p.created_at>=to_timestamp($3))`, [hash, opaqueHash(previous), staff.passwordTime ?? null]);
      await endStaffSession(db, opaqueHash(previous));
    }
    return { session, maxAge: this.config.managed ? staffCookieAge : Math.max(1, staff.expires - Math.floor(Date.now() / 1000)) };
  }

  async administerStaff(db: Store, session: unknown, body?: unknown) {
    if (!this.config.managed || this.config.issuer !== 'https://auth.onesa.eu/' ||
        this.config.managed.audience !== 'https://api.pasofi.mobile.onesa.eu')
      throw new OnesaError(503, 'staff_administration_unavailable');
    if (!isOpaque(session)) throw denied();
    const hash = opaqueHash(session);
    const result = await db.query('SELECT access_ciphertext,created_at,renewal_id FROM staff_onesa_sessions WHERE token_hash=$1 AND issuer=$2 AND expires_at>now()',
      [hash, this.recordIssuer]);
    if (!result.rowCount) throw denied();
    const row = result.rows[0];
    // Onesa decides about people itself and accepts only its own recent code,
    // which is as old as this sign-in. The device check does not count there.
    const codeRequired = () => new OnesaError(428, 'staff_code_required');
    if (body !== undefined && Date.now() - row.created_at.getTime() >= 300000) throw codeRequired();
    const token = row.renewal_id ? (await this.renewalSession(db, row.renewal_id, true, body !== undefined)).access
      : this.readAccess(row.access_ciphertext, 'onesa-session:' + hash.toString('hex'));
    const response = await fetch('https://account.onesa.eu/internal/pasofi/staff-administration', {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
      headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 401 || response.status === 428) throw codeRequired();
    if (response.status === 403) throw new OnesaError(403, 'admin_required');
    if (response.status === 409) {
      const invitation = (body as { action?: unknown } | null)?.action === 'invite';
      throw new OnesaError(409, invitation ? 'staff_invitation_unavailable' : 'staff_review_conflict');
    }
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json'))
      throw new OnesaError(503, 'staff_administration_unavailable');
    return response.json();
  }

  async principal(db: Store, session: string, lock: boolean) {
    const hash = opaqueHash(session);
    const result = await db.query('SELECT subject,access_ciphertext,created_at,binding_id,renewal_id FROM staff_onesa_sessions WHERE token_hash=$1 AND issuer=$2 AND expires_at>now()',
      [hash, this.recordIssuer]);
    if (!result.rowCount) throw denied();
    const row = result.rows[0];
    let assertion: Admin, renewal: RenewalSession | undefined;
    try {
      if (row.renewal_id) renewal = await this.renewalSession(db,row.renewal_id,true,lock);
      assertion = renewal?.identity ?? await this.inspect(this.readAccess(row.access_ciphertext, 'onesa-session:' + hash.toString('hex')));
    } catch (error) {
      if (error instanceof OnesaError && error.status === 401) throw new RejectedStaffSession(hash);
      throw error;
    }
    // A password change at Onesa ends the sign-ins from before it.
    if (row.subject !== assertion.subject ||
        assertion.passwordTime !== undefined && row.created_at.getTime() < assertion.passwordTime * 1000) throw new RejectedStaffSession(hash);
    const pendingAdmin=!row.binding_id && this.config.managed && assertion.siteOperator && assertion.localRole==='admin';
    if(pendingAdmin){
      const current=await db.query(`SELECT 1 FROM staff_onesa_sessions s WHERE token_hash=$1 AND expires_at>now()
        AND binding_id IS NULL AND NOT EXISTS (SELECT 1 FROM staff_onesa_bindings b WHERE b.issuer=s.issuer AND b.subject=s.subject)
        ${lock?'FOR UPDATE OF s':''}`,[hash]);
      if(!current.rowCount)throw new RejectedStaffSession(hash);
      return {id:assertion.subject,email:assertion.email,display_name:assertion.name,status:'pending',role:'admin',site_ids:[],
        version:1,mfa_enrolled_at:new Date(assertion.authenticated*1000),mfa_verified_at:new Date(assertion.authenticated*1000),created_at:row.created_at};
    }
    if (Boolean(row.binding_id) !== Boolean(assertion.siteOperator)) throw new RejectedStaffSession(hash);
    if (assertion.siteOperator) {
      const operator = await db.query(`SELECT u.id,u.email,u.display_name,u.status,u.role,u.site_ids,u.version,u.created_at
        FROM staff_onesa_sessions s JOIN staff_onesa_bindings b ON b.id=s.binding_id AND b.issuer=s.issuer AND b.subject=s.subject
        JOIN staff_users u ON u.id=b.staff_id AND u.version=s.staff_version
        WHERE s.token_hash=$1 AND s.expires_at>now() AND u.status='approved' AND (($2::text IS NULL AND u.role IN ('agent','support')) OR u.role=$2)
        ${lock ? 'FOR UPDATE OF u,s' : ''}`, [hash, assertion.localRole ?? null]);
      if (!operator.rowCount) throw new RejectedStaffSession(hash);
      return { ...operator.rows[0], mfa_enrolled_at: new Date(assertion.authenticated * 1000), mfa_verified_at: new Date(assertion.authenticated * 1000),
        renewed: renewal?.renewed, passkey_id: renewal?.passkeyId };
    }
    // Fence sign-out while the live Portal check was in flight.
    const current = await db.query('SELECT 1 FROM staff_onesa_sessions WHERE token_hash=$1 AND expires_at>now()' + (lock ? ' FOR UPDATE' : ''), [hash]);
    if (!current.rowCount) throw denied();
    return { id: assertion.subject, email: assertion.email, display_name: assertion.name, status: 'approved', role: 'admin', site_ids: [],
      version: 1, mfa_enrolled_at: new Date(assertion.authenticated * 1000), mfa_verified_at: new Date(assertion.authenticated * 1000), created_at: row.created_at };
  }
}
