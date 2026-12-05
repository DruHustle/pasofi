// A local stand-in for the managed Onesa sign-in (Auth0 at auth.onesa.eu), for
// browser tests only. Onesa has a single Auth0 tenant, so sign-in journeys are
// exercised against this fake instead of creating real accounts there.
//
// It speaks the parts of OpenID Connect the identity service uses in managed
// mode: discovery, an authorization page, the code-for-token exchange with
// client_secret_basic and S256 PKCE, and the signing keys. Access tokens carry
// the same https://onesa.eu/claims/ claims the real tenant's Action adds.
//
// The authorization page lists test personas instead of asking for a password.
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { createServer } from 'node:https';

const ns = 'https://onesa.eu/claims/';
const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

/** Fixed subjects so a persona signs in as the same person every time. */
export const personas = {
  customer: { label: 'Returning customer', userId: '6f1d2c3b-4a59-4e6f-8a7b-9c0d1e2f3a4b', roles: ['customer'] },
  'new-customer': { label: 'New customer (first sign-in)', roles: ['customer'], fresh: true },
  'no-grant': { label: 'Onesa account without PasoFi access', userId: '0b8e7d6c-5f4a-4b3c-9d2e-1f0a9b8c7d6e', roles: [] },
  admin: { label: 'PasoFi administrator', userId: 'a1d2e3f4-0000-4000-8000-00000000ad01', roles: ['admin'], mfa: true },
  agent: { label: 'PasoFi agent', userId: 'a9e17000-0000-4000-8000-00000000a901', roles: ['agent'], mfa: true },
  'new-agent': { label: 'Agent without a PasoFi staff record', roles: ['agent'], mfa: true, fresh: true },
};

function jwt(privateKey, claims) {
  const head = b64({ alg: 'RS256', typ: 'JWT', kid: 'lab' }), body = b64(claims);
  return `${head}.${body}.${sign('sha256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
}
const escape = value => String(value).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

export async function startFakeOnesa({ key, cert, clientId, clientSecret, audience, redirectUris, port = 0 }) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'lab', alg: 'RS256', use: 'sig' }] };
  const codes = new Map();
  const events = [];
  let issuer = '';

  const server = createServer({ key, cert }, async (request, response) => {
    const url = new URL(request.url, issuer);
    const send = (status, body, type = 'application/json') => {
      response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
      response.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    try {
      if (request.method === 'GET' && url.pathname === '/.well-known/openid-configuration') return send(200, {
        issuer, authorization_endpoint: issuer + 'authorize', token_endpoint: issuer + 'oauth/token',
        jwks_uri: issuer + '.well-known/jwks.json', response_types_supported: ['code'], subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
      });
      if (request.method === 'GET' && url.pathname === '/.well-known/jwks.json') return send(200, jwks);

      if (request.method === 'GET' && url.pathname === '/authorize') {
        const q = url.searchParams;
        const problem = q.get('client_id') !== clientId ? 'unknown client' : !redirectUris.includes(q.get('redirect_uri')) ? 'redirect_uri not registered'
          : q.get('response_type') !== 'code' ? 'response_type must be code' : q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge') ? 'S256 PKCE required'
          : q.get('audience') !== audience ? 'wrong audience' : !q.get('state') || !q.get('nonce') ? 'state and nonce required' : null;
        events.push({ type: 'authorize', ok: !problem, prompt: q.get('prompt'), scope: q.get('scope') });
        if (problem) return send(400, `<!doctype html><title>Fake Onesa</title><h1>Rejected</h1><p>${escape(problem)}</p>`, 'text/html');
        const choices = Object.entries(personas).map(([id, p]) =>
          `<li><form method="post" action="/authorize/decide"><input type="hidden" name="persona" value="${id}">` +
          `<input type="hidden" name="request" value="${escape(q.toString())}"><button>${escape(p.label)}</button></form></li>`).join('');
        return send(200, `<!doctype html><meta charset="utf-8"><title>Fake Onesa sign-in</title><h1>Fake Onesa sign-in</h1>` +
          `<p>Local test issuer. Choose who signs in.</p><ul>${choices}</ul>` +
          `<form method="post" action="/authorize/decide"><input type="hidden" name="persona" value="cancel"><input type="hidden" name="request" value="${escape(q.toString())}"><button>Cancel sign-in</button></form>`, 'text/html');
      }
      if (request.method === 'POST' && url.pathname === '/authorize/decide') {
        const form = new URLSearchParams(await readBody(request)), q = new URLSearchParams(form.get('request') || '');
        const redirect = new URL(q.get('redirect_uri'));
        if (q.get('client_id') !== clientId || !redirectUris.includes(redirect.href)) return send(400, 'bad request', 'text/plain');
        redirect.searchParams.set('state', q.get('state'));
        const personaId = form.get('persona'), persona = personas[personaId];
        if (!persona) {
          redirect.searchParams.set('error', 'access_denied');
          events.push({ type: 'cancel' });
        } else {
          const code = randomBytes(24).toString('base64url');
          codes.set(code, { persona: personaId, userId: persona.fresh ? randomUUID() : persona.userId, nonce: q.get('nonce'),
            challenge: q.get('code_challenge'), redirectUri: q.get('redirect_uri'), expires: Date.now() + 60_000 });
          redirect.searchParams.set('code', code);
        }
        response.writeHead(302, { location: redirect.href, 'cache-control': 'no-store' });
        return response.end();
      }
      if (request.method === 'POST' && url.pathname === '/oauth/token') {
        const basic = request.headers.authorization || '';
        const [id, secret] = Buffer.from(basic.replace(/^Basic /, ''), 'base64').toString().split(':').map(decodeURIComponent);
        if (id !== clientId || secret !== clientSecret) return send(401, { error: 'invalid_client' });
        const form = new URLSearchParams(await readBody(request)), grant = codes.get(form.get('code'));
        codes.delete(form.get('code'));
        const verifier = form.get('code_verifier') || '';
        if (form.get('grant_type') !== 'authorization_code' || !grant || grant.expires < Date.now() || grant.redirectUri !== form.get('redirect_uri') ||
            createHash('sha256').update(verifier).digest('base64url') !== grant.challenge) return send(400, { error: 'invalid_grant' });
        const persona = personas[grant.persona], now = Math.floor(Date.now() / 1000), sub = 'auth0|lab' + grant.userId.replaceAll('-', '');
        events.push({ type: 'token', persona: grant.persona, userId: grant.userId });
        return send(200, {
          token_type: 'Bearer', expires_in: 300,
          access_token: jwt(privateKey, { iss: issuer, aud: [audience, issuer + 'userinfo'], sub, azp: clientId, iat: now, exp: now + 300,
            scope: 'openid email profile', [ns + 'user_id']: grant.userId, [ns + 'products']: ['pasofi'], [ns + 'roles']: persona.roles,
            ...(persona.mfa ? { [ns + 'mfa_time']: now } : {}) }),
          id_token: jwt(privateKey, { iss: issuer, aud: clientId, sub, nonce: grant.nonce, iat: now, exp: now + 300, auth_time: now,
            email: `${grant.persona}@lab.pasofi.test`, email_verified: true, name: persona.label }),
        });
      }
      send(404, { error: 'not_found' });
    } catch (error) { send(500, { error: String(error?.message || error) }); }
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  issuer = `https://localhost:${server.address().port}/`;
  return { issuer, jwks, events, close: () => new Promise(resolve => server.close(resolve)) };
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
