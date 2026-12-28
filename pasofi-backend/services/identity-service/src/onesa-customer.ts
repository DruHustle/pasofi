import * as oidc from 'openid-client';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { OnesaStaff, OnesaError, StaffOnCustomerEntry, customerAssertion, configuredOnesaStaff, nativeCustomerClient, type Admin } from './onesa-staff.js';
import { freshOpaque, isOpaque, mfaKey, opaqueHash } from './staff-crypto.js';
import { managedBrowserLogoutUrl } from './onesa-browser-logout.js';
import { bodyField, credentialKey, opaqueKey, SITE_CEILING, siteRateLimit } from './client-rate-limits.js';

type Store = pg.Pool | pg.PoolClient;
const denied = () => new OnesaError(401, 'onesa_sign_in_rejected');
// A staff member who signed in through PasoFi's customer login. Clients open
// PasoFi Staff, where the staff sign-in with its own verification runs.
export const staffSignInRequired = () => new OnesaError(403, 'staff_sign_in_required');
const managedIssuer = 'https://auth.onesa.eu/';
// Long enough to create an account and confirm its email on the provider's
// pages within one sign-in. The flow stays single-use and browser-bound.
export const customerFlowLifetime = 15 * 60;
// `email` is always confirmed. `unconfirmedEmail` is only for reminding the
// customer. `emailUnconfirmed` comes from the signed token, without a lookup.
export type CustomerSession = { customerId: string; email?: string; unconfirmedEmail?: string; emailUnconfirmed?: true };
export { customerAssertion };
function displayEmail(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const email = value.trim();
  return email.length <= 254 && /^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+$/.test(email) ? email : undefined;
}
export function customerReturnTo(value: unknown, hotspot = false): string {
  if (typeof value !== 'string') return '/#account';
  if (value === '/#connect' || (hotspot && ['/connect', '/connect#bundles', '/connect#voucher'].includes(value))) return value;
  return /^\/#(?:home|usage|bundles|history|account|wifi|voucher|checkout|receipt)(?:\?bundle=[a-z][a-z0-9-]{0,39})?$/.test(value) ? value : '/#account';
}
// The tenant's canonical Management API origin, for deleting a closed PasoFi
// login. The custom sign-in domain does not serve the Management API.
function managementOrigin() {
  const value = process.env.PASOFI_ONESA_MANAGEMENT_ORIGIN;
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && value === url.origin && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.auth0\.com$/.test(url.hostname) ? url.origin : null;
  } catch { return null; }
}
export class OnesaCustomer extends OnesaStaff {
  constructor(config: OnesaStaff['config'], key: Buffer, readonly hotspotCallback?: URL) { super(config, key); }
  protected get staffFlow() { return false; }
  protected assertion(input: unknown): Admin { return customerAssertion(input, this.config, Math.floor(Date.now() / 1000)); }
  get signupEnabled() {
    return Boolean(this.config.managed && process.env.PASOFI_ONESA_DIRECT_SIGNUP === 'true');
  }
  get verifiedNativeCallback() {
    return this.config.callback.origin === 'https://pasofi.mobile.onesa.eu' &&
      process.env.PASOFI_ONESA_VERIFIED_NATIVE_CALLBACK === 'true'
      ? 'https://pasofi.mobile.onesa.eu/native/onesa-callback.html' : undefined;
  }
  nativeClient(platform: 'ios' | 'android') {
    // PasoFi's own customer login serves the web, hotspot and both apps.
    if (this.config.managed?.customer) return this.config.managed.customer.clientId;
    if (process.env.PASOFI_ONESA_NATIVE_CLIENT_ID && !this.verifiedNativeCallback) return null;
    return nativeCustomerClient(platform, this.config.clientId);
  }
  // The client a customer sign-in uses: PasoFi's own public application when
  // configured (PKCE without a secret), otherwise the shared confidential one.
  private customerProvider?: Promise<oidc.Configuration>;
  private async signInClient() {
    const customer = this.config.managed?.customer;
    if (!customer) return this.protocolClient();
    this.customerProvider ??= this.protocolClient().then(confidential => {
      const provider = new oidc.Configuration(confidential.serverMetadata(), customer.clientId, { id_token_signed_response_alg: 'RS256' }, oidc.None());
      provider.timeout = 5;
      provider[oidc.customFetch] = (url, init) => fetch(url, { ...init, redirect: 'error' } as RequestInit);
      oidc.enableNonRepudiationChecks(provider);
      return provider;
    }).catch(error => { this.customerProvider = undefined; throw error; });
    return this.customerProvider;
  }
  // New sign-ins through PasoFi's own application must come from its login.
  private assertSignIn(identity: Admin, client: string) {
    const customer = this.config.managed?.customer;
    if (identity.authorizedClient !== client) throw denied();
    if (customer && client === customer.clientId && identity.realm !== 'pasofi-customer') throw identity.staffRole ? staffSignInRequired() : denied();
  }
  // PasoFi's own login only issues customer accounts. A verified staff token
  // for its client is sent to the staff sign-in: no customer account or session
  // is created for it. The shared Onesa login keeps its existing rules.
  private async signedInIdentity(access: string, client: string | undefined, providerSubject?: unknown) {
    try {
      return await this.inspect(access);
    } catch (error) {
      const customer = this.config.managed?.customer;
      if (error instanceof StaffOnCustomerEntry && customer && client === customer.clientId && error.authorizedClient === client &&
          (providerSubject === undefined || providerSubject === error.providerSubject)) throw staffSignInRequired();
      throw error;
    }
  }
  issuerFor(identity: Admin) { return identity.realm ? this.realmIssuer : this.recordIssuer; }
  private knownIssuer(issuer: unknown) { return issuer === this.recordIssuer || issuer === this.realmIssuer; }
  // Only accounts of PasoFi's own login can have a recovery key. An account made with
  // the shared Onesa login is never opened without that login.
  allowsRecoveryKey(issuer: unknown) { return Boolean(this.config.managed?.customer) && issuer === this.realmIssuer; }
  // Keep the opaque member locator after provider authorization expires. Its
  // database privileges still end at expires_at and it cannot create a guest.
  private cookieAge(expires: number) {
    return this.config.managed ? 30 * 86400 : Math.max(1, expires - Math.floor(Date.now() / 1000));
  }
  webCallback(origin: string | undefined) {
    if (origin === this.config.callback.origin) return this.config.callback;
    return origin && this.hotspotCallback?.origin === origin ? this.hotspotCallback : null;
  }
  private browserHash(browser: string, callback: URL) {
    // Retain existing canonical in-flight flows. A captive flow's cookie proof
    // is bound to its exact callback even if a client replays it on another host.
    return opaqueHash(callback.href === this.config.callback.href ? browser : callback.href + '\0' + browser);
  }
  /** Whether this cookie is a guest session that no account owns yet. */
  async liveGuest(db: pg.Pool, token: unknown) {
    return isOpaque(token) && !!(await db.query(`SELECT 1 FROM customer_sessions s
      WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now()
      AND NOT EXISTS (SELECT 1 FROM customer_onesa_identities i WHERE i.customer_id=s.customer_id)`, [opaqueHash(token)])).rowCount;
  }
  async start(db: pg.Pool | pg.PoolClient, returnTo: unknown = '/#account', callback = this.config.callback, guestToken?: string, signup = false, keepsGuest = false) {
    if (signup && !this.signupEnabled) throw new OnesaError(403, 'onesa_signup_unavailable');
    const state = freshOpaque(), browser = freshOpaque(), verifier = oidc.randomPKCECodeVerifier(), nonce = freshOpaque();
    const customer = this.config.managed?.customer;
    const authorization = oidc.buildAuthorizationUrl(await this.signInClient(), {
      redirect_uri: callback.href, response_type: 'code', ...this.authorizationParameters,
      // Name the store explicitly; customers never see the shared Onesa login.
      ...(customer ? { connection: customer.connection } : {}),
      state, nonce, code_challenge_method: 'S256', code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      // A customer entry asks Onesa for the customer role only. Onesa's Actions
      // then skip the staff authenticator detour for administrators and issue
      // a customer token; earlier Actions ignore the value.
      ...(this.config.managed ? {acr_values:'urn:onesa:authentication:pasofi-customer'} : {}),
      // Always ask for the password. A sign-in that Onesa refused (for example
      // before the email was verified) still leaves a provider session, and on
      // a shared phone it must never sign the next person in silently. PasoFi
      // keeps its own session once the customer is signed in.
      prompt: 'login',
      ...(signup ? { screen_hint: 'signup' } : {}),
      ...(guestToken ? {max_age:'0'} : {}),
    });
    await db.query('DELETE FROM customer_onesa_flows WHERE expires_at<=now()');
    await db.query("INSERT INTO customer_onesa_flows(state_hash,browser_hash,verifier,nonce,return_to,guest_session_hash,expires_at,keeps_guest) VALUES($1,$2,$3,$4,$5,$6,now()+($7 * interval '1 second'),$8)",
      [opaqueHash(state), this.browserHash(browser, callback), verifier, nonce, customerReturnTo(returnTo, callback.href === this.hotspotCallback?.href),
        guestToken ? opaqueHash(guestToken) : null, customerFlowLifetime, keepsGuest]);
    return { browser, authorizationUrl: authorization.href };
  }
  async finish(db: pg.Pool, browser: unknown, params: { state: string; code: string; iss?: string }, callback = this.config.callback, guestToken?: string, openExisting = false) {
    if (!isOpaque(browser) || !isOpaque(params.state)) throw denied();
    const result = await db.query('DELETE FROM customer_onesa_flows WHERE state_hash=$1 AND browser_hash=$2 AND expires_at>now() RETURNING verifier,nonce,return_to,guest_session_hash,keeps_guest', [opaqueHash(params.state), this.browserHash(browser, callback)]);
    if (!result.rowCount) throw denied();
    const guestHash: Buffer | null = result.rows[0].guest_session_hash;
    if (guestHash && (!isOpaque(guestToken) || !guestHash.equals(opaqueHash(guestToken)))) throw denied();
    // Something was bought here after this sign-in started, for example in another
    // tab. Finishing would take this browser away from it, so sign in once more.
    if (!guestHash && result.rows[0].keeps_guest && await this.liveGuest(db, guestToken)) throw new OnesaError(409,'guest_session_changed');
    const url = new URL(callback);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const tokens = await oidc.authorizationCodeGrant(await this.signInClient(), url, {
      pkceCodeVerifier: result.rows[0].verifier, expectedNonce: result.rows[0].nonce, expectedState: params.state, idTokenExpected: true,
      ...(guestHash ? {maxAge:300} : {}),
    }).catch(() => { throw denied(); });
    if (tokens.token_type.toLowerCase() !== 'bearer' || !tokens.access_token || tokens.access_token.length > (this.config.managed ? 16384 : 2048)) throw denied();
    const subject = tokens.claims()?.sub;
    const identity = await this.signedInIdentity(tokens.access_token, this.config.managed?.customer?.clientId, subject ?? null);
    if (subject !== (identity.providerSubject ?? identity.subject)) throw denied();
    if (this.config.managed?.customer) this.assertSignIn(identity, this.config.managed.customer.clientId);
    else if (this.config.managed && identity.authorizedClient && identity.authorizedClient !== this.config.clientId) throw denied();
    return {
      ...await this.saveCustomer(db, tokens.access_token, identity, undefined, tokens.refresh_token, guestHash, openExisting),
      returnTo: customerReturnTo(result.rows[0].return_to, callback.href === this.hotspotCallback?.href),
    };
  }
  async nativeSession(db: pg.Pool, access: string, platform: 'ios' | 'android', existingToken?: string, refresh?: string, claimGuest = false) {
    const id = this.nativeClient(platform);
    if (!this.config.managed || !id) throw new OnesaError(503,'onesa_unavailable');
    const identity = await this.signedInIdentity(access, id);
    this.assertSignIn(identity, id);
    // The app asked to keep its own guest purchases. Only the guest session the
    // app presents can be claimed, under the same rules as in the browser.
    if (claimGuest) {
      if (!isOpaque(existingToken)) throw new OnesaError(409,'guest_session_changed');
      return this.saveCustomer(db, access, identity, undefined, refresh, opaqueHash(existingToken));
    }
    return this.saveCustomer(db, access, identity, existingToken, refresh);
  }
  // A password reset goes to the email address, so it settles whose account this
  // is. Somebody else may have signed up with that address first, and the owner
  // may have opened the confirmation link before resetting. So every sign-in and
  // recovery key from before the reset ends, however it looked by then. The
  // provider itself goes on renewing those sign-ins.
  private async endEarlierKey(store: Store, identity: Admin, customerId: string) {
    // An earlier sign-in can still make a key in the minutes until it ends. Only
    // a key made since the first new sign-in after the reset is the owner's, so
    // before that sign-in no key is, not even one made while this was waiting.
    // The row stays (the service may not delete it) and no longer counts as a key.
    const ended = await store.query(`UPDATE customer_recovery SET member=false,key_hash=$3,updated_at=now()
      WHERE customer_id=$1 AND member AND updated_at<COALESCE((SELECT min(created_at) FROM customer_onesa_sessions
        WHERE customer_id=$1 AND created_at>=to_timestamp($2)),'infinity')`,
    [customerId, identity.passwordTime, randomBytes(32)]);
    if (ended.rowCount) await store.query('UPDATE customer_sessions SET revoked_at=now() WHERE customer_id=$1 AND recovered AND revoked_at IS NULL', [customerId]);
  }
  private async endEarlierAccess(store: Store, identity: Admin, customerId: string) {
    if (!identity.realm || identity.passwordTime === undefined) return;
    // A session handed over to the app shares the renewal of the sign-in it came from.
    await store.query(`UPDATE onesa_session_renewals r SET expires_at=now(),access_ciphertext='',refresh_ciphertext=''
      WHERE r.provider_subject=$1 AND r.expires_at>now() AND r.staff_mfa_at IS NULL
        AND (SELECT min(s.created_at) FROM customer_onesa_sessions s WHERE s.renewal_id=r.id)<to_timestamp($2)`, [identity.providerSubject, identity.passwordTime]);
    await this.endEarlierKey(store,identity,customerId);
  }
  protected override async endedByPasswordReset(store: Store, id: string, identity: Admin) {
    if (!identity.realm || identity.passwordTime === undefined) return false;
    const first = (await store.query(`SELECT customer_id,created_at<to_timestamp($2) AS earlier FROM customer_onesa_sessions
      WHERE renewal_id=$1 ORDER BY created_at LIMIT 1`, [id, identity.passwordTime])).rows[0];
    if (!first?.earlier) return false;
    // Only this sign-in and the key: another one may be renewing at the same moment and ends by itself.
    await this.endEarlierKey(store,identity,first.customer_id);
    return true;
  }
  private async saveCustomer(db: pg.Pool, access: string, identity: Admin, existingToken?: string, refresh?: string, guestHash?: Buffer | null, openExisting = false) {
    const session = freshOpaque(), hash = opaqueHash(session);
    const envelope = this.protectAccess(access, 'onesa-customer:' + hash.toString('hex'));
    const transaction = await db.connect();
    let customerId: string;
    try {
      await transaction.query('BEGIN');
      if (existingToken && isOpaque(existingToken)) {
        const occupied = await transaction.query('SELECT 1 FROM customer_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now() UNION ALL SELECT 1 FROM customer_onesa_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()', [opaqueHash(existingToken)]);
        if (occupied.rowCount) throw new OnesaError(409, 'session_already_exists');
      }
      const issuer = this.issuerFor(identity);
      await transaction.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [issuer + ':' + identity.subject]);
      const existing = await transaction.query('SELECT customer_id FROM customer_onesa_identities WHERE issuer=$1 AND subject=$2', [issuer,identity.subject]);
      // A deleted account never reopens, even before its login is removed.
      if (existing.rowCount && (await transaction.query('SELECT 1 FROM customer_account_closures WHERE customer_id=$1',[existing.rows[0].customer_id])).rowCount)
        throw new OnesaError(403,'account_closed');
      let guestId: string | undefined;
      if (guestHash) {
        const presented = await transaction.query('SELECT customer_id FROM customer_sessions WHERE token_hash=$1',[guestHash]);
        guestId = presented.rows[0]?.customer_id;
        if (!guestId) throw new OnesaError(409,'guest_session_changed');
        await transaction.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['onesa-guest-link:' + guestId]);
        const guest = await transaction.query(`SELECT 1 FROM customer_sessions
          WHERE token_hash=$1 AND customer_id=$2 AND revoked_at IS NULL AND expires_at>now() FOR UPDATE`, [guestHash,guestId]);
        if (!guest.rowCount || (await transaction.query('SELECT 1 FROM customer_onesa_identities WHERE customer_id=$1',[guestId])).rowCount)
          throw new OnesaError(409,'guest_session_changed');
        // Two accounts are never merged. A browser whose guest has nothing left
        // to use says so, and then simply opens the account of this login.
        if (existing.rowCount && !openExisting) throw new OnesaError(409,'guest_transfer_requires_review');
      }
      customerId = existing.rows[0]?.customer_id ?? guestId ?? randomUUID();
      if (!existing.rowCount) {
        if (!guestId) await transaction.query('INSERT INTO customers(id) VALUES($1)',[customerId]);
        await transaction.query('INSERT INTO customer_onesa_identities(issuer,subject,customer_id) VALUES($1,$2,$3)',[issuer,identity.subject,customerId]);
        if (guestId) await transaction.query('UPDATE customer_sessions SET revoked_at=COALESCE(revoked_at,now()) WHERE customer_id=$1',[guestId]);
      }
      await this.endEarlierAccess(transaction,identity,customerId);
      const renewal = await this.startRenewal(transaction,access,refresh,identity);
      await transaction.query('INSERT INTO customer_onesa_sessions(token_hash,customer_id,access_ciphertext,expires_at,renewal_id) VALUES($1,$2,$3,to_timestamp($4),$5)',
        [hash,customerId,envelope,renewal?.expires ?? identity.expires,renewal?.id ?? null]);
      await transaction.query('COMMIT');
    } catch(error) { await transaction.query('ROLLBACK'); throw error; } finally { transaction.release(); }
    return { session, maxAge: this.cookieAge(identity.expires), customerId };
  }

  async issueHandoff(db: pg.Pool, token: string) {
    const hash = opaqueHash(token);
    const source = (await db.query('SELECT customer_id FROM customer_onesa_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()',[hash])).rows[0];
    if (!source || await this.customer(db,token,source.customer_id) !== source.customer_id) throw denied();
    const client = await db.connect(), code = freshOpaque();
    try {
      await client.query('BEGIN');
      const current = await client.query('SELECT customer_id FROM customer_onesa_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now() FOR UPDATE',[hash]);
      if (!current.rowCount || current.rows[0].customer_id !== source.customer_id) throw denied();
      await client.query('UPDATE customer_onesa_handoffs SET consumed_at=now() WHERE source_session_hash=$1 AND consumed_at IS NULL',[hash]);
      const issued = await client.query("INSERT INTO customer_onesa_handoffs(code_hash,customer_id,source_session_hash,expires_at) SELECT $1,customer_id,token_hash,LEAST(expires_at,now()+interval '2 minutes') FROM customer_onesa_sessions WHERE token_hash=$2 RETURNING expires_at",[opaqueHash(code),hash]);
      await client.query('COMMIT');
      return {handoffCode:code,expiresIn:Math.max(0,Math.min(120,Math.floor((issued.rows[0].expires_at.getTime()-Date.now())/1000)))};
    } catch(error) {await client.query('ROLLBACK');throw error;} finally {client.release();}
  }
  async redeemHandoff(db: pg.Pool, code: string, existingToken: string | undefined) {
    const codeHash = opaqueHash(code);
    const source = (await db.query(`SELECT s.*,i.issuer,i.subject FROM customer_onesa_handoffs h
      JOIN customer_onesa_sessions s ON s.token_hash=h.source_session_hash AND s.customer_id=h.customer_id
      JOIN customer_onesa_identities i ON i.customer_id=s.customer_id
      WHERE h.code_hash=$1 AND h.consumed_at IS NULL AND h.expires_at>now() AND s.revoked_at IS NULL AND s.expires_at>now()`,[codeHash])).rows[0];
    if (!source || !this.knownIssuer(source.issuer)) throw denied();
    if (await this.customerByHash(db,source.token_hash,source.customer_id) !== source.customer_id) throw denied();
    const access = this.readAccess(source.access_ciphertext, 'onesa-customer:'+source.token_hash.toString('hex'));
    const token=freshOpaque(),hash=opaqueHash(token),expires=Math.floor(source.expires_at.getTime()/1000);
    const client=await db.connect();
    try {
      await client.query('BEGIN');
      if (isOpaque(existingToken)) {
        const existing=await client.query('SELECT 1 FROM customer_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now() UNION ALL SELECT 1 FROM customer_onesa_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()',[opaqueHash(existingToken)]);
        if(existing.rowCount)throw new OnesaError(409,'session_already_exists');
      }
      const current=await client.query('SELECT customer_id FROM customer_onesa_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now() FOR UPDATE',[source.token_hash]);
      const handoff=await client.query('SELECT customer_id,source_session_hash FROM customer_onesa_handoffs WHERE code_hash=$1 AND consumed_at IS NULL AND expires_at>now() FOR UPDATE',[codeHash]);
      if(!current.rowCount||!handoff.rowCount||current.rows[0].customer_id!==source.customer_id||handoff.rows[0].customer_id!==source.customer_id||!handoff.rows[0].source_session_hash.equals(source.token_hash)||expires<=Math.floor(Date.now()/1000))throw denied();
      await client.query('UPDATE customer_onesa_handoffs SET consumed_at=now() WHERE code_hash=$1',[codeHash]);
      // It is still the sign-in it came from, so it keeps that time: a password reset since then ends it too.
      await client.query('INSERT INTO customer_onesa_sessions(token_hash,customer_id,access_ciphertext,expires_at,renewal_id,created_at) VALUES($1,$2,$3,to_timestamp($4),$5,$6)',
        [hash,source.customer_id,this.protectAccess(access,'onesa-customer:'+hash.toString('hex')),expires,source.renewal_id,source.created_at]);
      await client.query('COMMIT');
      return {customerId:source.customer_id as string,token,maxAge:this.cookieAge(expires)};
    } catch(error) {await client.query('ROLLBACK');throw error;} finally {client.release();}
  }
  async customer(db: pg.Pool, token: string, customerId: string): Promise<string | null> {
    return this.customerByHash(db,opaqueHash(token),customerId);
  }
  async customerSession(db: pg.Pool, token: string, customerId: string, includeEmail = true): Promise<CustomerSession | null> {
    return this.customerSessionByHash(db,opaqueHash(token),customerId,includeEmail);
  }
  private async customerByHash(db: pg.Pool, hash: Buffer, customerId: string): Promise<string | null> {
    return (await this.customerSessionByHash(db,hash,customerId))?.customerId ?? null;
  }
  private async sessionEmail(access: string, identity: Admin): Promise<{ email?: string; unconfirmedEmail?: string }> {
    if (!this.config.managed) { const email = displayEmail(identity.email); return email ? { email } : {}; }
    if (!identity.providerSubject) return {};
    try {
      const client = await this.protocolClient();
      const endpoint = client.serverMetadata().userinfo_endpoint;
      if (!endpoint) return {};
      const url = new URL(endpoint);
      // Never send the bearer credential to a discovery-supplied foreign host.
      // The existing OIDC client enforces a five-second timeout and no redirects.
      if (url.origin !== new URL(this.config.issuer).origin || url.username || url.password || url.hash) return {};
      const profile = await oidc.fetchUserInfo(client,access,identity.providerSubject);
      const address = displayEmail(profile.email);
      if (!address) return {};
      // Read afresh each time, so the reminder ends as soon as the customer has
      // confirmed. Only PasoFi's own login lets a customer in before that.
      if (profile.email_verified === true) return { email: address };
      return profile.email_verified === false && identity.realm ? { unconfirmedEmail: address } : {};
    } catch {
      // Profile metadata must not turn a valid account into a signed-out one.
      return {};
    }
  }
  private async customerSessionByHash(db: pg.Pool, hash: Buffer, customerId: string, includeEmail = false, live?: { identity?: Admin }): Promise<CustomerSession | null> {
    const row = (await db.query(`SELECT i.issuer,i.subject,s.access_ciphertext,s.renewal_id FROM customer_onesa_identities i
      LEFT JOIN customer_onesa_sessions s ON s.token_hash=$2 AND s.customer_id=i.customer_id AND s.revoked_at IS NULL AND s.expires_at>now()
      WHERE i.customer_id=$1`, [customerId, hash])).rows[0];
    if (!row) return { customerId };
    if (!this.knownIssuer(row.issuer)) return null;
    if (!row.access_ciphertext) return this.allowsRecoveryKey(row.issuer) && await this.openedWithKey(db, hash, customerId) ? { customerId } : null;
    let identity: Admin;
    let access: string;
    try {
      if (row.renewal_id) ({ identity, access } = await this.renewalSession(db,row.renewal_id,false));
      else {
        access = this.readAccess(row.access_ciphertext, 'onesa-customer:' + hash.toString('hex'));
        identity = await this.inspect(access);
      }
    }
    catch (error) {
      if (error instanceof OnesaError && error.status === 401) {
        await db.query('UPDATE customer_onesa_sessions SET revoked_at=COALESCE(revoked_at,now()) WHERE token_hash=$1 AND customer_id=$2',[hash,customerId]);
        return null;
      }
      throw error;
    }
    if (row.subject !== identity.subject || row.issuer !== this.issuerFor(identity)) {
      await db.query('UPDATE customer_onesa_sessions SET revoked_at=COALESCE(revoked_at,now()) WHERE token_hash=$1 AND customer_id=$2',[hash,customerId]);
      return null;
    }
    if (live) live.identity = identity;
    const email = includeEmail ? await this.sessionEmail(access,identity) : {};
    // Recheck the same session and immutable identity binding after external
    // verification/profile retrieval, so concurrent logout or reassignment wins.
    const current = await db.query(`SELECT 1 FROM customer_onesa_sessions s
      JOIN customer_onesa_identities i ON i.customer_id=s.customer_id
      WHERE s.token_hash=$1 AND s.customer_id=$2 AND s.revoked_at IS NULL AND s.expires_at>now()
        AND i.issuer=$3 AND i.subject=$4`, [hash, customerId, this.issuerFor(identity), identity.subject]);
    return current.rowCount ? { customerId, ...email, ...(identity.emailUnconfirmed ? { emailUnconfirmed: true } : {}) } : null;
  }

  /** Whether this session was opened with the account's recovery key, and still counts. */
  private async openedWithKey(db: pg.Pool, hash: Buffer, customerId: string) {
    return !!(await db.query(`SELECT 1 FROM customer_sessions s
      WHERE s.token_hash=$1 AND s.customer_id=$2 AND s.recovered AND s.revoked_at IS NULL AND s.expires_at>now()
        AND NOT EXISTS (SELECT 1 FROM customer_account_closures c WHERE c.customer_id=s.customer_id)`, [hash, customerId])).rowCount;
  }

  // In-app account deletion for customers who use PasoFi's own login.
  get closureAvailable() { return Boolean(this.config.managed?.customer && managementOrigin()); }
  private managementToken?: { value: string; expires: number };
  private async management(path: string, method: 'GET' | 'DELETE' | 'POST', body?: unknown) {
    const origin = managementOrigin();
    if (!origin) throw new OnesaError(503, 'closure_unavailable');
    if (!this.managementToken || this.managementToken.expires <= Date.now() + 60000) {
      // The confidential PasoFi application holds only the user permissions
      // these calls need (read, delete, and update for verification emails);
      // the token never leaves this service.
      const response = await fetch(origin + '/oauth/token', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'client_credentials', client_id: this.config.clientId, client_secret: this.config.clientSecret, audience: origin + '/api/v2/' }),
      });
      const body = response.ok ? await response.json().catch(() => null) as Record<string, unknown> | null : null;
      if (!body || typeof body.access_token !== 'string' || !body.access_token || body.access_token.length > 16384 ||
          String(body.token_type).toLowerCase() !== 'bearer' || !Number.isSafeInteger(body.expires_in) || (body.expires_in as number) <= 0)
        throw new OnesaError(503, 'closure_unavailable');
      this.managementToken = { value: body.access_token, expires: Date.now() + (body.expires_in as number) * 1000 };
    }
    return fetch(origin + '/api/v2/' + path, { method, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + this.managementToken.value, accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  // A customer who never received or lost the verification email asks for a
  // new one by address. Only an unverified login in PasoFi's own customer store
  // gets one, at most every ten minutes per address. If the provider could not
  // take the request, the next one may try again at once. Callers answer the
  // same way whatever happens here, so the address never reveals an account.
  get verificationResendAvailable() { return this.closureAvailable; }
  private verificationResends = new Map<string, number>();
  async resendVerification(db: pg.Pool, email: string) {
    const customer = this.config.managed?.customer;
    if (!customer || !this.verificationResendAvailable) return false;
    const now = Date.now(), key = opaqueHash('pasofi-verification-resend:' + email).toString('hex');
    for (const [address, until] of this.verificationResends) if (until <= now) this.verificationResends.delete(address);
    if (this.verificationResends.has(key) || this.verificationResends.size >= 10000) return false;
    // Set before asking the provider, so that two requests at once send one email.
    this.verificationResends.set(key, now + 10 * 60 * 1000);
    try { return await this.sendVerification(db, customer, email); }
    catch (error) { this.verificationResends.delete(key); throw error; }
  }
  private async sendVerification(db: pg.Pool, customer: { clientId: string; connection: string }, email: string) {
    const found = await this.management('users-by-email?email=' + encodeURIComponent(email) +
      '&fields=user_id%2Cemail_verified%2Cidentities&include_fields=true', 'GET');
    const users = found.ok ? await found.json().catch(() => null) as unknown : null;
    if (!Array.isArray(users)) throw new OnesaError(503, 'onesa_unavailable');
    const own = users.filter((user: { user_id?: unknown; identities?: { connection?: unknown; provider?: unknown }[] }) =>
      typeof user?.user_id === 'string' && /^auth0\|[A-Za-z0-9_-]{1,128}$/.test(user.user_id) &&
      Array.isArray(user.identities) && user.identities.length === 1 &&
      user.identities[0]?.connection === customer.connection && user.identities[0]?.provider === 'auth0');
    if (own.length !== 1 || own[0].email_verified !== false) return false;
    const subject = own[0].user_id as string;
    // A deleted account is never offered a new verification email.
    if ((await db.query('SELECT 1 FROM customer_account_closures WHERE provider_subject=$1', [subject])).rowCount) return false;
    // Naming PasoFi's own application gives the email PasoFi's look.
    const sent = await this.management('jobs/verification-email', 'POST',
      { user_id: subject, client_id: customer.clientId, identity: { user_id: subject.slice('auth0|'.length), provider: 'auth0' } });
    if (!sent.ok) throw new OnesaError(503, 'onesa_unavailable');
    return true;
  }
  // Only a user of PasoFi's own customer store can be deleted from here.
  // Returns false when the provider user is already gone.
  private async providerUser(providerSubject: string) {
    const connection = this.config.managed?.customer?.connection;
    if (!connection || !/^auth0\|[A-Za-z0-9_-]{1,128}$/.test(providerSubject)) throw new OnesaError(409, 'closure_unavailable');
    const found = await this.management('users/' + encodeURIComponent(providerSubject) + '?fields=user_id%2Cidentities&include_fields=true', 'GET');
    if (found.status === 404) return false;
    const user = found.ok ? await found.json().catch(() => null) as { user_id?: unknown; identities?: { connection?: unknown; provider?: unknown }[] } | null : null;
    if (!user) throw new OnesaError(503, 'closure_unavailable');
    if (user.user_id !== providerSubject || !Array.isArray(user.identities) || user.identities.length !== 1 ||
        user.identities[0]?.connection !== connection || user.identities[0]?.provider !== 'auth0') throw new OnesaError(409, 'closure_unavailable');
    return true;
  }
  private async removeProviderUser(db: pg.Pool, customerId: string, providerSubject: string) {
    try {
      if (await this.providerUser(providerSubject)) {
        const removed = await this.management('users/' + encodeURIComponent(providerSubject), 'DELETE');
        if (!removed.ok && removed.status !== 404) throw new OnesaError(503, 'closure_unavailable');
      }
    } catch (error) {
      // A foreign user is never retried; an outage is retried in the background.
      const foreign = error instanceof OnesaError && error.status === 409;
      await db.query('UPDATE customer_account_closures SET attempts=CASE WHEN $2 THEN 1000 ELSE attempts+1 END WHERE customer_id=$1 AND provider_deleted_at IS NULL', [customerId, foreign]);
      return false;
    }
    await db.query(`UPDATE customer_account_closures SET provider_deleted_at=now(),provider_subject=NULL
      WHERE customer_id=$1 AND provider_deleted_at IS NULL`, [customerId]);
    return true;
  }
  async closeAccount(db: pg.Pool, token: string) {
    if (!this.closureAvailable) throw new OnesaError(503, 'closure_unavailable');
    const hash = opaqueHash(token);
    const session = (await db.query('SELECT customer_id FROM customer_onesa_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()', [hash])).rows[0];
    if (!session) throw new OnesaError(401, 'not_authenticated');
    const customerId = session.customer_id as string, live: { identity?: Admin } = {};
    if (!await this.customerSessionByHash(db, hash, customerId, false, live)) throw new OnesaError(401, 'not_authenticated');
    const identity = live.identity;
    // Accounts made with the shared Onesa login close where they were made.
    if (!identity?.providerSubject || identity.realm !== 'pasofi-customer') throw new OnesaError(409, 'closure_unavailable');
    // Confirm the provider user belongs to PasoFi's store before closing anything.
    await this.providerUser(identity.providerSubject);
    const issuer = this.issuerFor(identity), client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [issuer + ':' + identity.subject]);
      const mapped = await client.query('SELECT 1 FROM customer_onesa_identities WHERE customer_id=$1 AND issuer=$2 AND subject=$3', [customerId, issuer, identity.subject]);
      const closed = mapped.rowCount && await client.query(`INSERT INTO customer_account_closures(customer_id,provider_subject) VALUES($1,$2)
        ON CONFLICT (customer_id) DO NOTHING RETURNING 1`, [customerId, identity.providerSubject]);
      if (!closed || !closed.rowCount) throw new OnesaError(401, 'not_authenticated');
      // The mapping stays as a tombstone. Sign out everywhere and discard
      // every stored provider credential, transfer code and recovery key.
      await client.query(`UPDATE onesa_session_renewals SET expires_at=now(),access_ciphertext='',refresh_ciphertext=''
        WHERE id IN (SELECT renewal_id FROM customer_onesa_sessions WHERE customer_id=$1 AND renewal_id IS NOT NULL)`, [customerId]);
      await client.query("UPDATE customer_onesa_sessions SET revoked_at=COALESCE(revoked_at,now()),access_ciphertext='' WHERE customer_id=$1", [customerId]);
      await client.query('UPDATE customer_onesa_handoffs SET consumed_at=COALESCE(consumed_at,now()) WHERE customer_id=$1', [customerId]);
      await client.query('UPDATE customer_handoffs SET consumed_at=COALESCE(consumed_at,now()) WHERE customer_id=$1', [customerId]);
      // The key before the sessions, in the same order as replacing the key.
      await client.query('UPDATE customer_recovery SET key_hash=$2,version=version+1,updated_at=now() WHERE customer_id=$1', [customerId, randomBytes(32)]);
      await client.query('UPDATE customer_sessions SET revoked_at=COALESCE(revoked_at,now()) WHERE customer_id=$1', [customerId]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    return { loginRemoved: await this.removeProviderUser(db, customerId, identity.providerSubject) };
  }
  // Finish provider deletions that an outage interrupted.
  async retryClosures(db: pg.Pool) {
    if (!this.closureAvailable) return;
    const pending = await db.query(`SELECT customer_id,provider_subject FROM customer_account_closures
      WHERE provider_deleted_at IS NULL AND attempts<50 ORDER BY closed_at LIMIT 20`);
    for (const row of pending.rows) await this.removeProviderUser(db, row.customer_id, row.provider_subject);
  }
}
export function configureOnesaCustomer(demo: boolean, allowed: (value: string | undefined) => boolean) {
  const key = mfaKey(demo), config = configuredOnesaStaff(key, allowed);
  if (!key || !config) return null;
  let hotspotCallback: URL | undefined;
  const uri = process.env.PASOFI_ONESA_HOTSPOT_REDIRECT_URI;
  if (uri && config.config.managed && config.config.issuer === managedIssuer) {
    try {
      const callback = new URL(uri);
      if (callback.protocol === 'https:' && uri === callback.origin + '/onesa-callback.html' &&
          callback.origin !== config.config.callback.origin && allowed(callback.origin)) hotspotCallback = callback;
    } catch { /* An invalid optional binding leaves the canonical flow available. */ }
  }
  return new OnesaCustomer(config.config, key, hotspotCallback);
}
export function registerCustomerOnesa(app: FastifyInstance, pool: pg.Pool | null, demo: boolean, onesa: OnesaCustomer | null) {
  const flowCookie = demo ? 'pasofi_demo_onesa_customer_flow' : '__Host-pasofi_onesa_customer_flow';
  const sessionCookie = demo ? 'pamofi_demo_session' : '__Host-pamofi_session';
  const attributes = { path: '/', httpOnly: true, secure: !demo, sameSite: 'lax' as const };
  const signingKey = mfaKey(demo);
  const signature = (id:string) => createHmac('sha256', signingKey!).update('pasofi-onesa-browser-rate:'+id).digest();
  const browserKeys = new WeakMap<object,string>();
  let checkBrowserRate:ReturnType<typeof app.createRateLimit>;
  app.addHook('onReady', async () => {
    checkBrowserRate = app.createRateLimit({ max: 12, timeWindow: '1 minute', keyGenerator: request => browserKeys.get(request)! });
  });
  app.get('/v1/onesa/availability', async (_request, reply) => {
    reply.header('Cache-Control','no-store');
    const origin = pool && onesa ? onesa.config.callback.origin : null;
    const managed = onesa?.config.managed;
    const hotspotOrigin = pool && onesa?.hotspotCallback?.origin;
    return { origin, handoff: Boolean(origin), ...(origin && onesa?.signupEnabled ? { signup: true } : {}),
      ...(hotspotOrigin ? { hotspotOrigin } : {}), ...(origin && managed ? { native: {
      issuer: onesa.config.issuer, audience: managed.audience, ios: onesa.nativeClient('ios'), android: onesa.nativeClient('android'), claimGuest: true,
      ...(managed.customer ? { connection: managed.customer.connection } : {}),
      ...(managed.renewal ? { renewal: true } : {}),
      ...(onesa.verifiedNativeCallback ? {
        verifiedCallback: onesa.verifiedNativeCallback,
        ...(onesa.signupEnabled ? { signup: true } : {}),
      } : {}),
    } } : {}) };
  });
  app.post<{Body:{accessToken:string;platform:'ios'|'android';refreshToken?:string;claimGuest?:boolean}}>('/v1/onesa/native-session', {
    // Counted per presented access token; phones at one site share an address.
    preValidation:siteRateLimit(app,{max:20,ceiling:SITE_CEILING,key:request=>credentialKey('native',bodyField(request,'accessToken'))}), schema:{body:{type:'object',additionalProperties:false,
      required:['accessToken','platform'],properties:{
        platform:{enum:['ios','android']},accessToken:{type:'string',minLength:100,maxLength:12000},
        refreshToken:{type:'string',minLength:1,maxLength:3000},claimGuest:{type:'boolean'},
      }}},
  }, async (request,reply)=>{
    reply.header('Cache-Control','no-store');
    if (!pool || !onesa?.config.managed) return reply.code(503).send({error:'onesa_unavailable'});
    if (request.headers.origin !== onesa.config.callback.origin) return reply.code(403).send({error:'origin_rejected'});
    try {
      const issued = await onesa.nativeSession(pool, request.body.accessToken, request.body.platform, request.cookies[sessionCookie], request.body.refreshToken, request.body.claimGuest === true);
      reply.setCookie(sessionCookie, issued.session, {...attributes,maxAge:issued.maxAge});
      return {customerId:issued.customerId};
    } catch(error) { return reply.code(error instanceof OnesaError ? error.status : 503).send({error:error instanceof OnesaError ? error.code : 'onesa_unavailable'}); }
  });
  // Deletes a PasoFi-login account from inside the app (App Store 5.1.1).
  app.post<{Body:{confirm:'delete-account'}}>('/v1/onesa/close-account', {
    onRequest:siteRateLimit(app,{max:5,ceiling:SITE_CEILING,key:request=>opaqueKey('customer',request.cookies[sessionCookie])}),
    schema:{body:{type:'object',additionalProperties:false,required:['confirm'],properties:{confirm:{const:'delete-account'}}}},
  }, async (request,reply)=>{
    reply.header('Cache-Control','no-store');
    if (!pool || !onesa?.closureAvailable) return reply.code(503).send({error:'closure_unavailable'});
    if (request.headers.origin !== onesa.config.callback.origin) return reply.code(403).send({error:'origin_rejected'});
    const token = request.cookies[sessionCookie];
    if (!isOpaque(token)) return reply.code(401).send({error:'not_authenticated'});
    try {
      const result = await onesa.closeAccount(pool, token);
      // Every session is already revoked. Clients then run their ordinary
      // sign-out, which clears the browser cookie or the app's stored session.
      const endSessionUrl = managedBrowserLogoutUrl(onesa.config, { preference:'onesa', publicOrigin:onesa.config.callback.origin,
        requestOrigin:request.headers.origin, revokedManagedSession:true });
      return { closed:true, loginRemoved:result.loginRemoved, ...(endSessionUrl ? {endSessionUrl} : {}) };
    } catch(error) { return reply.code(error instanceof OnesaError ? error.status : 503).send({error:error instanceof OnesaError ? error.code : 'closure_unavailable'}); }
  });
  // "Didn't get the email?" on the verify-your-email screen. The reply is the
  // same whether or not the address has an account, and it is sent before the
  // provider is asked, so neither the answer nor its timing reveals one.
  app.post<{Body:{email:string}}>('/v1/onesa/verification-email', {
    // Counted per address asked about, so one person's retries never use up a
    // site's budget; the address ceiling bounds provider lookups per caller.
    preValidation:siteRateLimit(app,{max:10,ceiling:60,timeWindow:'10 minutes',key:request=>{
      const email=bodyField(request,'email');
      return typeof email==='string'&&email.length<=254?credentialKey('verification',email.trim().toLowerCase()):null;
    }}),
    schema:{body:{type:'object',additionalProperties:false,required:['email'],properties:{email:{type:'string',minLength:3,maxLength:254}}}},
  }, async (request,reply)=>{
    reply.header('Cache-Control','no-store');
    if (!pool || !onesa?.verificationResendAvailable) return reply.code(503).send({error:'verification_resend_unavailable'});
    if (!onesa.webCallback(request.headers.origin)) return reply.code(403).send({error:'origin_rejected'});
    const email = request.body.email.trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+\.[^\s@\u0000-\u001f\u007f]+$/.test(email))
      return reply.code(400).send({error:'invalid_email'});
    onesa.resendVerification(pool, email).catch(() => { /* Never reported to the requester. */ });
    return reply.code(202).send({accepted:true});
  });
  if (pool && onesa?.closureAvailable) {
    const retry = () => { onesa.retryClosures(pool).catch(() => { /* Retried on the next run. */ }); };
    const timer = setInterval(retry, 15 * 60 * 1000);
    timer.unref();
    app.addHook('onReady', async () => { retry(); });
    app.addHook('onClose', async () => { clearInterval(timer); });
  }
  for (const action of ['start', 'complete'] as const) app.post<{Body:Record<string,unknown>}>(`/v1/onesa/${action}`, {
    config: { rateLimit: { max: 240, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', additionalProperties: false, required: action === 'complete' ? ['code','state'] : [], properties: action === 'start' ? {
      returnTo: { type:'string',maxLength:100 }, claimGuest: { type:'boolean' }, leaveGuest: { type:'boolean' }, signup: { type:'boolean' },
    } : {
      state: { type:'string',minLength:43,maxLength:43 }, code:{ type:'string',minLength:1,maxLength:2048 }, iss:{ type:'string',maxLength:1024 }, openExisting:{ type:'boolean' }
    } } }
  }, async (request, reply) => {
    reply.header('Cache-Control','no-store');
    if (!pool || !onesa) return reply.code(503).send({error:'onesa_unavailable'});
    const callback = onesa.webCallback(request.headers.origin);
    if (!callback) return reply.code(403).send({error:'origin_rejected'});
    const presented = request.cookies[flowCookie];
    const [proof, browserId, mac, extra] = (presented ?? '').split('.');
    const validBrowser = !!signingKey && isOpaque(proof) && isOpaque(browserId) && isOpaque(mac) && extra === undefined &&
      timingSafeEqual(signature(browserId), Buffer.from(mac,'base64url'));
    if (validBrowser) {
      browserKeys.set(request, action + ':' + browserId);
      const limit = await checkBrowserRate(request);
      if (!limit.isAllowed && limit.isExceeded) return reply.header('Retry-After',limit.ttlInSeconds).code(429).send({error:'onesa_rate_limited'});
    }
    try {
      if (action === 'start') {
        const guest = request.cookies[sessionCookie];
        const signup = request.body.signup === true;
        const {claimGuest, leaveGuest} = request.body;
        const live = await onesa.liveGuest(pool, guest);
        if (claimGuest === true && !live) return reply.code(409).send({error:'guest_session_changed'});
        // leaveGuest:false comes from a page that could not tell whether it has a
        // guest: the cookie decides, now and when the sign-in returns. leaveGuest:true
        // follows once the customer has agreed. A page that sends neither is older
        // and has no way to agree, so it keeps the rule it was built for.
        const keeps = leaveGuest !== true && (claimGuest === true || leaveGuest === false);
        const flow = await onesa.start(pool, request.body.returnTo, callback, keeps && live ? guest : undefined, signup, keeps);
        const id = validBrowser ? browserId : freshOpaque();
        const cookie = signingKey ? flow.browser + '.' + id + '.' + signature(id).toString('base64url') : flow.browser;
        reply.setCookie(flowCookie, cookie, {...attributes,maxAge:customerFlowLifetime});
        return {authorizationUrl:flow.authorizationUrl,expiresIn:customerFlowLifetime};
      }
      const {openExisting,...answer} = request.body as {state:string;code:string;iss?:string;openExisting?:boolean};
      const result = await onesa.finish(pool, validBrowser ? proof : presented, answer, callback, request.cookies[sessionCookie], openExisting === true);
      reply.clearCookie(flowCookie,attributes);
      reply.setCookie(sessionCookie,result.session,{...attributes,maxAge:result.maxAge});
      return {authenticated:true,customerId:result.customerId,returnTo:result.returnTo};
    } catch(error) { return reply.code(error instanceof OnesaError ? error.status : 503).send({error:error instanceof OnesaError ? error.code : 'onesa_unavailable'}); }
  });
}
