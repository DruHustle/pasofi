// A local stand-in for the managed Onesa sign-in (Auth0 at auth.onesa.eu), for
// browser tests only. Onesa has a single Auth0 tenant, so sign-in journeys are
// exercised against this fake instead of creating real accounts there.
//
// It speaks the parts of OpenID Connect and the Auth0 Management API that the
// identity service uses in managed mode, as production is configured:
//   - Staff use the shared confidential client (client_secret_basic, S256 PKCE).
//     Its authorization page lists test personas instead of asking for a
//     password; their tokens carry the claims the tenant's Action adds.
//   - Customers use PasoFi's own public client (PKCE, no secret) on the PasoFi
//     customer connection: an email-and-password login and sign-up page, a
//     verification mail in a local mailbox, an SSO session cookie, and the
//     post-login rule that refuses an email not verified within seven days.
//   - Refresh tokens rotate on every use (both clients) when offline_access is
//     asked for; /userinfo returns the profile; the Management API serves the
//     user read and delete that in-app account deletion needs, and the email
//     lookup and verification re-send behind the return page's "Send a new email".
// Everything is in memory and disappears with the process.
import { createHash, generateKeyPairSync, randomBytes, randomUUID, scryptSync, sign, timingSafeEqual, verify } from 'node:crypto';
import { createServer } from 'node:https';

const ns = 'https://onesa.eu/claims/';
const customerAcr = 'urn:onesa:authentication:pasofi-customer';
const ssoCookie = 'onesa_lab_sso';
const accessLifetime = 300;
// The tenant's PASOFI_CUSTOMER_CONFIRM_DAYS: a new customer may sign in this long before verifying the email.
const confirmDays = 7, day = 86400_000;
const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

/** Staff personas, with fixed subjects so each signs in as the same person every time. */
export const personas = {
  admin: { label: 'PasoFi administrator', userId: 'a1d2e3f4-0000-4000-8000-00000000ad01', roles: ['admin'] },
  agent: { label: 'PasoFi agent', userId: 'a9e17000-0000-4000-8000-00000000a901', roles: ['agent'] },
  'new-agent': { label: 'Agent without a PasoFi staff record', roles: ['agent'], fresh: true },
};

/** Mirrors the tenant's post-login Action: the PasoFi customer ID for a provider user. */
export function pasofiCustomerId(providerSubject) {
  const digest = createHash('sha256').update('onesa:pasofi-customer-login:v1\0' + providerSubject).digest();
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function jwt(privateKey, claims) {
  const head = b64({ alg: 'RS256', typ: 'JWT', kid: 'lab' }), body = b64(claims);
  return `${head}.${body}.${sign('sha256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
}
const escape = value => String(value).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const normalEmail = value => String(value ?? '').trim().toLowerCase();
const validEmail = value => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const passwordHash = (password, salt) => scryptSync(String(password), salt, 32);
const cookies = request => Object.fromEntries((request.headers.cookie ?? '').split(/;\s*/).filter(Boolean)
  .map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));

export async function startFakeOnesa({ key, cert, clientId, clientSecret, audience, redirectUris,
  customer = null, managementHost = null, port = 0 }) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'lab', alg: 'RS256', use: 'sig' }] };
  const codes = new Map(), refreshTokens = new Map(), retiredRefresh = new Set(), managementTokens = new Set();
  const users = new Map(), byEmail = new Map(), sso = new Map(), tickets = new Map(), staffProfiles = new Map();
  // Lab only: makes the next customer sign-in with a staff persona's email
  // return that staff account, as the tenant would if a staff login were ever
  // reachable from PasoFi's customer login. 'deny' answers as the tenant's
  // post-login rule does for any account that is not a PasoFi customer;
  // 'token' issues a staff token for the customer client.
  let staffOnCustomerLogin = null;
  const mail = [], events = [];
  let issuer = '', managementOrigin = '';

  // Accounts of PasoFi's customer store.
  function createUser(email, password, verified = false) {
    const salt = randomBytes(16), sub = 'auth0|' + randomBytes(12).toString('hex');
    const user = { sub, email, salt, hash: passwordHash(password, salt), verified, created: Date.now(), passwordChanged: 0 };
    users.set(sub, user); byEmail.set(email, sub);
    if (!verified) sendVerification(user);
    return user;
  }
  function sendVerification(user) {
    const ticket = randomBytes(24).toString('base64url');
    tickets.set(ticket, user.sub);
    mail.push({ to: user.email, subject: 'Verify your email', link: `/lab/verify?ticket=${ticket}`, sent: new Date().toISOString() });
  }
  function removeUser(sub) {
    const user = users.get(sub);
    if (!user) return false;
    users.delete(sub); byEmail.delete(user.email);
    for (const [id, session] of sso) if (session.sub === sub) sso.delete(id);
    for (const [token, grant] of refreshTokens) if (grant.sub === sub) { refreshTokens.delete(token); retiredRefresh.add(token); }
    return true;
  }

  function authorizeProblem(q) {
    const kind = q.get('client_id') === clientId ? 'staff' : customer && q.get('client_id') === customer.clientId ? 'customer' : null;
    const problem = !kind ? 'unknown client' : !redirectUris.includes(q.get('redirect_uri')) ? 'redirect_uri not registered'
      : q.get('response_type') !== 'code' ? 'response_type must be code' : q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge') ? 'S256 PKCE required'
      : q.get('audience') !== audience ? 'wrong audience' : !q.get('state') || !q.get('nonce') ? 'state and nonce required'
      : !(q.get('scope') ?? '').split(' ').includes('openid') ? 'openid scope required'
      // PasoFi's own login: only its connection, and only the customer role.
      : kind === 'customer' && q.get('connection') !== customer.connection ? 'connection must be the PasoFi customer connection'
      : kind === 'customer' && !(q.get('acr_values') ?? '').split(' ').includes(customerAcr) ? 'customer acr_values required' : null;
    return { kind, problem };
  }
  function redirectTo(response, q, params) {
    const redirect = new URL(q.get('redirect_uri'));
    redirect.searchParams.set('state', q.get('state'));
    for (const [name, value] of Object.entries(params)) redirect.searchParams.set(name, value);
    response.writeHead(302, { location: redirect.href, 'cache-control': 'no-store' });
    response.end();
  }
  function issueCode(response, q, grant) {
    const code = randomBytes(24).toString('base64url');
    codes.set(code, { ...grant, clientId: q.get('client_id'), nonce: q.get('nonce'), scope: q.get('scope'),
      challenge: q.get('code_challenge'), redirectUri: q.get('redirect_uri'), expires: Date.now() + 60_000 });
    redirectTo(response, q, { code });
  }
  // The tenant's post-login rule for the customer connection. It decides every
  // sign-in and every refresh.
  function refusal(user) {
    if (user.verified || Date.now() - user.created <= confirmDays * day) return null;
    events.push({ type: 'refused', reason: 'email_unverified', email: user.email });
    return { error: 'access_denied', error_description: 'PasoFi email verification is required.' };
  }
  function finishCustomer(response, q, sub, authTime) {
    const user = users.get(sub);
    if (!user) return redirectTo(response, q, { error: 'login_required', error_description: 'Sign in again.' });
    const refused = refusal(user);
    if (refused) return redirectTo(response, q, refused);
    issueCode(response, q, { kind: 'customer', sub, authTime });
  }
  function startSso(sub, authTime) {
    const id = randomBytes(24).toString('base64url');
    sso.set(id, { sub, authTime });
    return `${ssoCookie}=${id}; Path=/; HttpOnly; Secure; SameSite=None`;
  }

  function tokens(grant, { nonce } = {}) {
    const now = Math.floor(Date.now() / 1000), withRefresh = grant.scope.split(' ').includes('offline_access');
    let access, idClaims;
    if (grant.kind === 'customer') {
      const user = users.get(grant.sub);
      access = { sub: grant.sub, azp: customer.clientId, [ns + 'user_id']: pasofiCustomerId(grant.sub), [ns + 'products']: ['pasofi'],
        [ns + 'roles']: ['customer'], [ns + 'realm']: 'pasofi-customer', ...(user.verified ? {} : { [ns + 'email_confirmed']: false }),
        ...(user.passwordChanged ? { [ns + 'password_time']: Math.floor(user.passwordChanged / 1000) } : {}) };
      idClaims = { sub: grant.sub, aud: customer.clientId, email: user.email, email_verified: user.verified, name: user.email };
    } else {
      const persona = personas[grant.persona], sub = 'auth0|lab' + grant.userId.replaceAll('-', '');
      staffProfiles.set(sub, { email: `${grant.persona}@lab.pasofi.test`, name: persona.label });
      const azp = grant.kind === 'customer-staff' ? customer.clientId : clientId;
      access = { sub, azp, [ns + 'user_id']: grant.userId, [ns + 'products']: ['pasofi'], [ns + 'roles']: persona.roles,
        [ns + 'mfa_time']: grant.mfaTime };
      idClaims = { sub, aud: azp, email: `${grant.persona}@lab.pasofi.test`, email_verified: true, name: persona.label };
    }
    const body = {
      token_type: 'Bearer', expires_in: accessLifetime, scope: grant.scope,
      access_token: jwt(privateKey, { iss: issuer, aud: [audience, issuer + 'userinfo'], iat: now, exp: now + accessLifetime, scope: grant.scope, ...access }),
      id_token: jwt(privateKey, { iss: issuer, iat: now, exp: now + 36000, auth_time: grant.authTime, ...(nonce ? { nonce } : {}), ...idClaims }),
    };
    if (withRefresh) {
      body.refresh_token = randomBytes(32).toString('base64url');
      refreshTokens.set(body.refresh_token, { ...grant, clientId: grant.kind === 'customer' ? customer.clientId : clientId });
    }
    return body;
  }
  function verifiedAccess(header) {
    const token = /^Bearer (\S+)$/.exec(header ?? '')?.[1];
    if (!token) return null;
    const [head, body, signature] = token.split('.');
    if (!signature || !verify('sha256', Buffer.from(`${head}.${body}`), publicKey, Buffer.from(signature, 'base64url'))) return null;
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
    return claims.iss === issuer && claims.exp > Date.now() / 1000 ? claims : null;
  }

  function page(response, status, title, body) {
    response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>${escape(title)} | PasoFi</title>` +
      `<body style="font-family:system-ui;max-width:28rem;margin:3rem auto"><p><small>Local test issuer (PasoFi sign-in lab)</small></p>${body}</body></html>`);
  }
  function credentialsPage(response, q, screen, alert = '', email = '') {
    const signup = screen === 'signup', request = escape(q.toString());
    const other = new URLSearchParams(q); signup ? other.delete('screen_hint') : other.set('screen_hint', 'signup');
    page(response, alert ? 400 : 200, signup ? 'Sign up' : 'Log in',
      `<h1>${signup ? 'Sign up' : 'Log in'}</h1><p>${signup ? 'Create your PasoFi account.' : 'Log in to PasoFi to continue.'}</p>` +
      (alert ? `<p role="alert">${escape(alert)}</p>` : '') +
      `<form method="post" action="/u/${signup ? 'signup' : 'login'}"><input type="hidden" name="request" value="${request}">` +
      `<p><label>Email address <input name="email" type="email" autocomplete="username" required value="${escape(email)}"></label></p>` +
      `<p><label>Password <input name="password" type="password" autocomplete="${signup ? 'new-password' : 'current-password'}" required></label></p>` +
      `<button>Continue</button></form>` +
      `<p>${signup ? 'Already have an account?' : 'New to PasoFi?'} <a href="/authorize?${escape(other.toString())}">${signup ? 'Log in' : 'Sign up'}</a></p>`);
  }

  const server = createServer({ key, cert }, async (request, response) => {
    const url = new URL(request.url, issuer);
    const send = (status, body, type = 'application/json', headers = {}) => {
      response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
      response.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    const management = managementOrigin && request.headers.host === new URL(managementOrigin).host;
    try {
      if (request.method === 'GET' && url.pathname === '/.well-known/openid-configuration') return send(200, {
        issuer, authorization_endpoint: issuer + 'authorize', token_endpoint: issuer + 'oauth/token',
        userinfo_endpoint: issuer + 'userinfo', jwks_uri: issuer + '.well-known/jwks.json',
        response_types_supported: ['code'], subject_types_supported: ['public'], scopes_supported: ['openid', 'email', 'profile', 'offline_access'],
        grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
        id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'none'],
      });
      if (request.method === 'GET' && url.pathname === '/.well-known/jwks.json') return send(200, jwks);

      if (request.method === 'GET' && url.pathname === '/authorize') {
        const q = url.searchParams, { kind, problem } = authorizeProblem(q);
        const session = sso.get(cookies(request)[ssoCookie]);
        events.push({ type: 'authorize', client: kind, ok: !problem, prompt: q.get('prompt'), screenHint: q.get('screen_hint'),
          maxAge: q.get('max_age'), scope: q.get('scope'), connection: q.get('connection'), sso: Boolean(session && users.has(session.sub)) });
        if (problem) return page(response, 400, 'Rejected', `<h1>Rejected</h1><p>${escape(problem)}</p>`);
        if (kind === 'customer') {
          // Like Auth0: an existing session signs in silently unless the
          // client asks for the password (prompt=login) or a fresh login.
          if (session && users.has(session.sub) && q.get('prompt') !== 'login' && q.get('max_age') !== '0') {
            events.push({ type: 'silent', email: users.get(session.sub).email });
            return finishCustomer(response, q, session.sub, session.authTime);
          }
          return credentialsPage(response, q, q.get('screen_hint') === 'signup' ? 'signup' : 'login');
        }
        const choices = Object.entries(personas).map(([id, p]) =>
          `<li><form method="post" action="/authorize/decide"><input type="hidden" name="persona" value="${id}">` +
          `<input type="hidden" name="request" value="${escape(q.toString())}"><button>${escape(p.label)}</button></form></li>`).join('');
        return send(200, `<!doctype html><meta charset="utf-8"><title>Fake Onesa sign-in</title><h1>Fake Onesa sign-in</h1>` +
          `<p>Local test issuer. Choose who signs in.</p><ul>${choices}</ul>` +
          `<form method="post" action="/authorize/decide"><input type="hidden" name="persona" value="cancel"><input type="hidden" name="request" value="${escape(q.toString())}"><button>Cancel sign-in</button></form>`, 'text/html');
      }
      if (request.method === 'POST' && url.pathname === '/authorize/decide') {
        const form = new URLSearchParams(await readBody(request)), q = new URLSearchParams(form.get('request') || '');
        if (authorizeProblem(q).kind !== 'staff' || authorizeProblem(q).problem) return send(400, 'bad request', 'text/plain');
        const personaId = form.get('persona'), persona = personas[personaId];
        if (!persona) { events.push({ type: 'cancel' }); return redirectTo(response, q, { error: 'access_denied' }); }
        const now = Math.floor(Date.now() / 1000);
        return issueCode(response, q, { kind: 'staff', persona: personaId, userId: persona.fresh ? randomUUID() : persona.userId, authTime: now, mfaTime: now });
      }
      if (request.method === 'POST' && (url.pathname === '/u/login' || url.pathname === '/u/signup')) {
        const form = new URLSearchParams(await readBody(request)), q = new URLSearchParams(form.get('request') || '');
        if (authorizeProblem(q).kind !== 'customer' || authorizeProblem(q).problem) return send(400, 'bad request', 'text/plain');
        const email = normalEmail(form.get('email')), password = form.get('password') ?? '', now = Math.floor(Date.now() / 1000);
        if (url.pathname === '/u/signup') {
          if (!validEmail(email)) return credentialsPage(response, q, 'signup', 'Enter a valid email address.', email);
          if (password.length < 10) return credentialsPage(response, q, 'signup', 'Use at least 10 characters.', email);
          if (byEmail.has(email)) {
            events.push({ type: 'signup', ok: false, reason: 'duplicate' });
            return credentialsPage(response, q, 'signup', 'This email is already registered. Sign in instead.', email);
          }
          const user = createUser(email, password);
          events.push({ type: 'signup', ok: true, email });
          // Auth0 signs a new user in straight away; the post-login rule then decides.
          response.setHeader('set-cookie', startSso(user.sub, now));
          return finishCustomer(response, q, user.sub, now);
        }
        const user = users.get(byEmail.get(email));
        const armed = staffOnCustomerLogin;
        if (!user && armed && email === `${armed.persona}@lab.pasofi.test`) {
          staffOnCustomerLogin = null;
          events.push({ type: 'staff-on-customer-login', persona: armed.persona, mode: armed.mode });
          if (armed.mode === 'deny') return redirectTo(response, q, { error: 'access_denied', error_description: 'Onesa access is unavailable for this application.' });
          return issueCode(response, q, { kind: 'customer-staff', persona: armed.persona, userId: personas[armed.persona].userId, authTime: now, mfaTime: now });
        }
        if (!user || !timingSafeEqual(user.hash, passwordHash(password, user.salt))) {
          events.push({ type: 'login', ok: false });
          return credentialsPage(response, q, 'login', 'Wrong email or password.', email);
        }
        events.push({ type: 'login', ok: true, email });
        // The session cookie is set even when the post-login rule then refuses.
        response.setHeader('set-cookie', startSso(user.sub, now));
        return finishCustomer(response, q, user.sub, now);
      }

      if (request.method === 'POST' && url.pathname === '/oauth/token') {
        if (request.headers['content-type']?.startsWith('application/json')) {
          // Management API token (client credentials), on the tenant's canonical domain only.
          const body = JSON.parse(await readBody(request) || '{}');
          const ok = management && body.grant_type === 'client_credentials' && body.client_id === clientId && body.client_secret === clientSecret &&
            body.audience === managementOrigin + '/api/v2/';
          events.push({ type: 'management-token', ok });
          if (!ok) return send(401, { error: 'access_denied', error_description: 'Unauthorized' });
          const token = randomBytes(32).toString('base64url');
          managementTokens.add(token);
          return send(200, { access_token: token, token_type: 'Bearer', expires_in: 86400, scope: 'read:users delete:users' });
        }
        const form = new URLSearchParams(await readBody(request)), basic = request.headers.authorization;
        let client;
        if (basic) {
          const [id, secret] = Buffer.from(basic.replace(/^Basic /, ''), 'base64').toString().split(':').map(decodeURIComponent);
          if (id !== clientId || secret !== clientSecret) return send(401, { error: 'invalid_client' });
          client = clientId;
        } else if (customer && form.get('client_id') === customer.clientId && !form.has('client_secret')) client = customer.clientId;
        else return send(401, { error: 'invalid_client' });

        if (form.get('grant_type') === 'refresh_token') {
          const presented = form.get('refresh_token') ?? '', grant = refreshTokens.get(presented);
          if (!grant || grant.clientId !== client || (grant.kind === 'customer' && !users.has(grant.sub))) {
            events.push({ type: 'refresh', ok: false, reused: retiredRefresh.has(presented) });
            return send(400, { error: 'invalid_grant', error_description: 'Unknown or invalid refresh token.' });
          }
          const refused = grant.kind === 'customer' ? refusal(users.get(grant.sub)) : null;
          if (refused) return send(403, refused);
          // Rotation: the presented token is spent and a new one replaces it.
          refreshTokens.delete(presented); retiredRefresh.add(presented);
          const body = tokens(grant);
          events.push({ type: 'refresh', ok: true, client: grant.kind, rotated: Boolean(body.refresh_token && body.refresh_token !== presented),
            ...(grant.kind === 'customer' ? { email: users.get(grant.sub).email } : { persona: grant.persona }) });
          return send(200, body);
        }
        const grant = codes.get(form.get('code'));
        codes.delete(form.get('code'));
        const verifier = form.get('code_verifier') || '';
        if (form.get('grant_type') !== 'authorization_code' || !grant || grant.clientId !== client || grant.expires < Date.now() ||
            grant.redirectUri !== form.get('redirect_uri') || createHash('sha256').update(verifier).digest('base64url') !== grant.challenge)
          return send(400, { error: 'invalid_grant' });
        events.push({ type: 'token', client: grant.kind, ...(grant.kind === 'customer' ? { email: users.get(grant.sub)?.email } : { persona: grant.persona, userId: grant.userId }) });
        if (grant.kind === 'customer' && !users.has(grant.sub)) return send(400, { error: 'invalid_grant' });
        return send(200, tokens(grant, { nonce: grant.nonce }));
      }
      if (request.method === 'GET' && url.pathname === '/userinfo') {
        const claims = verifiedAccess(request.headers.authorization);
        const user = claims && users.get(claims.sub), staff = claims && staffProfiles.get(claims.sub);
        if (!user && !staff) return send(401, { error: 'invalid_token' }, 'application/json', { 'www-authenticate': 'Bearer error="invalid_token"' });
        return send(200, user ? { sub: user.sub, email: user.email, email_verified: user.verified, name: user.email }
          : { sub: claims.sub, email: staff.email, email_verified: true, name: staff.name });
      }

      // Management API: find users by email and re-send a verification email.
      if ((request.method === 'GET' && url.pathname === '/api/v2/users-by-email') ||
          (request.method === 'POST' && url.pathname === '/api/v2/jobs/verification-email')) {
        const token = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1];
        if (!management || !token || !managementTokens.has(token)) return send(401, { statusCode: 401, error: 'Unauthorized', message: 'Invalid token' });
        if (request.method === 'GET') {
          const user = users.get(byEmail.get(normalEmail(url.searchParams.get('email'))));
          events.push({ type: 'management', method: 'GET', lookup: 'email', found: Boolean(user) });
          return send(200, user ? [{ user_id: user.sub, email_verified: user.verified,
            identities: [{ connection: customer.connection, provider: 'auth0', user_id: user.sub.slice(6), isSocial: false }] }] : []);
        }
        const body = JSON.parse(await readBody(request) || '{}'), user = users.get(body.user_id);
        const ok = Boolean(user) && body.client_id === customer.clientId && body.identity?.provider === 'auth0' &&
          body.identity?.user_id === user.sub.slice(6) && !user.verified;
        events.push({ type: 'verification-email', ok, ...(user ? { email: user.email } : {}) });
        if (!ok) return send(400, { statusCode: 400, error: 'Bad Request', message: 'The verification email could not be sent.' });
        sendVerification(user);
        return send(201, { type: 'verification_email', status: 'pending', id: 'job_' + randomBytes(8).toString('hex') });
      }

      // Management API: read and delete one user.
      const managed = /^\/api\/v2\/users\/([^/]+)$/.exec(url.pathname);
      if (managed && (request.method === 'GET' || request.method === 'DELETE')) {
        const token = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1];
        if (!management || !token || !managementTokens.has(token)) return send(401, { statusCode: 401, error: 'Unauthorized', message: 'Invalid token' });
        const sub = decodeURIComponent(managed[1]), user = users.get(sub);
        events.push({ type: 'management', method: request.method, found: Boolean(user), ...(user ? { email: user.email } : {}) });
        if (!user) return send(404, { statusCode: 404, error: 'Not Found', message: 'The user does not exist.', errorCode: 'inexistent_user' });
        if (request.method === 'DELETE') { removeUser(sub); response.writeHead(204); return response.end(); }
        return send(200, { user_id: user.sub, identities: [{ connection: customer.connection, provider: 'auth0', user_id: user.sub.slice(6), isSocial: false }] });
      }

      // Lab-only helpers: the mailbox, verification links, test setup and the event log.
      if (request.method === 'GET' && url.pathname === '/lab/mailbox') {
        const to = normalEmail(url.searchParams.get('to')), messages = mail.filter(message => message.to === to);
        return page(response, 200, 'Mailbox', `<h1>Mailbox for ${escape(to)}</h1>` + (messages.length
          ? messages.map(message => `<article><h2>${escape(message.subject)}</h2><p>Sent ${escape(message.sent)}</p><p><a href="${escape(message.link)}">Verify my email</a></p></article>`).join('')
          : '<p>No messages.</p>'));
      }
      if (request.method === 'GET' && url.pathname === '/lab/verify') {
        const sub = tickets.get(url.searchParams.get('ticket') ?? ''), user = sub && users.get(sub);
        tickets.delete(url.searchParams.get('ticket') ?? '');
        if (!user) return page(response, 410, 'Link expired', '<h1>Link expired</h1><p>This verification link is no longer valid.</p>');
        user.verified = true;
        events.push({ type: 'verified', email: user.email });
        return page(response, 200, 'Email verified', '<h1>Email verified</h1><p>Your email was verified. Return to PasoFi.</p>');
      }
      if (request.method === 'POST' && url.pathname === '/lab/accounts') {
        const body = JSON.parse(await readBody(request) || '{}'), email = normalEmail(body.email);
        if (!validEmail(email) || String(body.password ?? '').length < 10 || byEmail.has(email)) return send(400, { error: 'invalid_account' });
        return send(201, { created: true, verified: createUser(email, body.password, body.verified === true).verified });
      }
      if (request.method === 'GET' && url.pathname === '/lab/account') {
        const user = users.get(byEmail.get(normalEmail(url.searchParams.get('email'))));
        return send(200, { exists: Boolean(user), verified: user?.verified ?? false });
      }
      // Moves the sign-up some days into the past, or does what the link in a
      // password reset email does: a new password, and the email is verified.
      // Like the tenant, it leaves refresh tokens from before the reset valid.
      if (request.method === 'POST' && url.pathname === '/lab/account') {
        const body = JSON.parse(await readBody(request) || '{}'), user = users.get(byEmail.get(normalEmail(body.email)));
        const reset = body.password !== undefined;
        if (!user || (reset ? String(body.password).length < 10 : !Number.isFinite(body.ageDays))) return send(400, { error: 'invalid_request' });
        if (reset) {
          Object.assign(user, { hash: passwordHash(body.password, user.salt), verified: true, passwordChanged: Date.now() });
          events.push({ type: 'password-reset', email: user.email });
        } else user.created = Date.now() - body.ageDays * day;
        return send(200, { exists: true, verified: user.verified });
      }
      if (request.method === 'GET' && url.pathname === '/lab/events') return send(200, events);
      if (request.method === 'POST' && url.pathname === '/lab/staff-on-customer-login') {
        const body = JSON.parse(await readBody(request) || '{}');
        if (!personas[body.persona] || personas[body.persona].fresh || !['deny', 'token'].includes(body.mode)) return send(400, { error: 'invalid_request' });
        staffOnCustomerLogin = { persona: body.persona, mode: body.mode };
        return send(201, { armed: true });
      }
      send(404, { error: 'not_found' });
    } catch (error) { send(500, { error: String(error?.message || error) }); }
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  const { port: listening } = server.address();
  issuer = `https://localhost:${listening}/`;
  if (managementHost) managementOrigin = `https://${managementHost}:${listening}`;
  return { issuer, managementOrigin, jwks, events, close: () => new Promise(resolve => server.close(resolve)) };
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; if (body.length > 65536) reject(Error('body too large')); });
    request.on('end', () => resolve(body));
    request.on('error', reject);
  });
}
