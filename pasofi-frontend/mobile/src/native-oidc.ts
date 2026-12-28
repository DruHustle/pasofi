// The native application is a public client. Retain only a short-lived PKCE
// transaction and destination in this tab. Never persist a provider token.
import type * as Oidc from 'openid-client';
import type { CustomerTab } from './CustomerAccess';

export const callback = 'com.onesa.pasofi.identity://login/callback';
export const verifiedCallback = 'https://pasofi.mobile.onesa.eu/native/onesa-callback.html';
export const flowKey = 'pasofi-native-oidc-v1';
const signInLifetimeMs = 15 * 60 * 1000;
export type NativeRegistration = { issuer: string; audience: string; ios: string | null; android: string | null; connection?: string; verifiedCallback?: string; renewal?: boolean; claimGuest?: boolean };
// PasoFi's own customer login is named explicitly, so the sign-in page never
// offers another product's login.
const connectionName = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,126}[A-Za-z0-9])?$/;
export type Platform = 'ios' | 'android';
type Flow = {
  state: string;
  nonce: string;
  verifier: string;
  created: number;
  destination: CustomerTab;
  clientId: string;
  issuer: string;
  callback?: string;
  // The guest whose purchases the customer chose to keep.
  guest?: string;
};
const destinations = new Set<CustomerTab>([
  'access',
  'wifi',
  'history',
  'voucher',
  'receipt',
  'purchase',
  'recovery',
]);

export function isCustomerDestination(value:unknown): value is CustomerTab {
  return typeof value==='string' && destinations.has(value as CustomerTab);
}

// Only a sign-in needs the library. The sign-in screen fetches it ahead, so that a tap never waits for it.
export const signInLibrary = () => import('openid-client');
// What the start of a sign-in learned serves its end as well, while the app stays open: two waits less on a slow phone.
let known: { registration: NativeRegistration; client?: Oidc.Configuration; platform: Platform; at: number } | null = null;
export function knownRegistration(platform: Platform): NativeRegistration | null {
  return known && known.platform === platform && Date.now() - known.at < signInLifetimeMs && Date.now() >= known.at ? known.registration : null;
}
async function publicClient(registration: NativeRegistration, platform: Platform, transport?: Oidc.CustomFetch) {
  const oidc = await signInLibrary();
  if (!transport && known?.client && knownRegistration(platform) && JSON.stringify(known.registration) === JSON.stringify(registration)) return known.client;
  const id = registration[platform],
    issuer = new URL(registration.issuer);
  if (
    !id ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(id) ||
    issuer.protocol !== 'https:' ||
    issuer.origin + '/' !== registration.issuer ||
    !registration.audience
  )
    throw Error('Invalid native registration');
  const client = await oidc.discovery(
    issuer,
    id,
    { token_endpoint_auth_method: 'none', id_token_signed_response_alg: 'RS256' },
    oidc.None(),
    {
      timeout: 5,
      execute: [oidc.enableNonRepudiationChecks],
      ...(transport ? { [oidc.customFetch]: transport } : {}),
    },
  );
  const meta = client.serverMetadata();
  if (
    meta.issuer !== issuer.href ||
    ![meta.authorization_endpoint, meta.token_endpoint, meta.jwks_uri].every((raw) => {
      if (!raw) return false;
      const url = new URL(raw);
      return url.origin === issuer.origin && !url.username && !url.password && !url.hash;
    })
  )
    throw Error('Unexpected identity endpoint');
  if (!transport) known = { registration, client, platform, at: Date.now() };
  return client;
}
/** Learns ahead what a tap on Sign in needs. A failure shows only when somebody taps. */
export async function prepareNativeSignIn(registration: NativeRegistration, platform: Platform) {
  try { await publicClient(registration, platform); } catch { /* The tap asks again. */ }
}
export async function startNativeSignIn(
  registration: NativeRegistration,
  platform: Platform,
  destination: CustomerTab,
  storage: Storage,
  // appSession: the return is captured by the in-app authentication sheet
  // itself (iOS ASWebAuthenticationSession), so the private-scheme callback is
  // used. It needs no associated-domain verification, which a fresh install,
  // an unverified Apple CDN copy or a simulator build cannot guarantee. Android
  // uses the same return while this install is not verified for the site. The
  // verified HTTPS return stays for routes that leave the app (system browser,
  // verified Android App Links).
  options: { transport?: Oidc.CustomFetch; reauthenticate?: boolean; appSession?: boolean; signUp?: boolean; guest?: string } = {},
) {
  if (!destinations.has(destination)) throw Error('Invalid customer destination');
  const oidc = await signInLibrary(), client = await publicClient(registration, platform, options.transport);
  const flow: Flow = {
    state: oidc.randomState(),
    nonce: oidc.randomNonce(),
    verifier: oidc.randomPKCECodeVerifier(),
    created: Date.now(),
    destination,
    clientId: registration[platform]!,
    issuer: registration.issuer,
    callback: !options.appSession && registration.verifiedCallback === verifiedCallback ? verifiedCallback : callback,
    ...(options.guest && registration.claimGuest === true ? { guest: options.guest } : {}),
  };
  const url = oidc.buildAuthorizationUrl(client, {
    redirect_uri: flow.callback!,
    response_type: 'code',
    // Sign-up opens PasoFi's own login on its create-account screen.
    ...(options.signUp ? {screen_hint:'signup',prompt:'login'} : options.reauthenticate ? {prompt:'login'} : {}),
    scope: registration.renewal === true ? 'openid email offline_access' : 'openid email',
    state: flow.state,
    nonce: flow.nonce,
    audience: registration.audience,
    ...(typeof registration.connection === 'string' && connectionName.test(registration.connection) ? { connection: registration.connection } : {}),
    acr_values: 'urn:onesa:authentication:pasofi-customer',
    code_challenge_method: 'S256',
    code_challenge: await oidc.calculatePKCECodeChallenge(flow.verifier),
  });
  storage.setItem(flowKey, JSON.stringify(flow));
  return url.href;
}
export function isNativeCallback(value: string) {
  try {
    const u = new URL(value);
    return [callback,verifiedCallback].includes(value.split('?')[0]) && !u.hash && !u.username && !u.password;
  } catch {
    return false;
  }
}
export function pendingNativeDestination(storage: Storage): CustomerTab | null {
  try {
    const flow = JSON.parse(storage.getItem(flowKey) || 'null') as Flow | null;
    if (
      flow &&
      Date.now() >= flow.created &&
      Date.now() - flow.created < signInLifetimeMs &&
      destinations.has(flow.destination)
    )
      return flow.destination;
  } catch {
    /* Invalid or unavailable storage cannot resume. */
  }
  return null;
}
// A PasoFi staff account that used the customer sign-in: the service answers
// staff_sign_in_required, or the sign-in page refuses every account that is not
// a PasoFi customer account with this reason. Staff sign in on PasoFi Staff on
// the web, with its own verification; the app never signs them in.
export function staffSignInRequired(error: unknown) {
  const value = error as { code?: unknown; error?: unknown; error_description?: unknown } | null;
  return typeof value === 'object' && value !== null && (value.code === 'staff_sign_in_required' ||
    (value.error === 'access_denied' && value.error_description === 'Onesa access is unavailable for this application.'));
}
// A new customer account whose owner has not yet opened the link in our email.
export function emailUnconfirmed(error: unknown) {
  const value = error as { error?: unknown; error_description?: unknown } | null;
  return typeof value === 'object' && value !== null && value.error === 'access_denied' && value.error_description === 'PasoFi email verification is required.';
}
export function staffSignInUrl(origin: string | null) {
  if (!origin) return null;
  try {
    const url = new URL('/admin', origin);
    return url.protocol === 'https:' && url.origin === origin ? url.href : null;
  } catch { return null; }
}

export async function finishNativeSignIn(
  registration: NativeRegistration,
  platform: Platform,
  value: string,
  storage: Storage,
  establish: (accessToken: string, platform: Platform, refreshToken?: string, guest?: string) => Promise<void>,
  transport?: Oidc.CustomFetch,
) {
  if (!isNativeCallback(value)) throw Error('Wrong return address');
  const url = new URL(value),
    destination = pendingNativeDestination(storage);
  const flow = JSON.parse(storage.getItem(flowKey) || 'null') as Flow | null;
  if (
    !flow ||
    !destination ||
    registration[platform] !== flow.clientId ||
    registration.issuer !== flow.issuer ||
    value.split('?')[0] !== (flow.callback ?? callback) ||
    url.searchParams.getAll('state').length !== 1 ||
    url.searchParams.get('state') !== flow.state
  )
    throw Error('Sign-in transaction unavailable');
  storage.removeItem(flowKey);
  const oidc = await signInLibrary(), client = await publicClient(registration, platform, transport);
  const tokens = await oidc.authorizationCodeGrant(client, url, {
    expectedState: flow.state,
    expectedNonce: flow.nonce,
    pkceCodeVerifier: flow.verifier,
    idTokenExpected: true,
  });
  if (tokens.token_type.toLowerCase() !== 'bearer') throw Error('Unexpected token type');
  await establish(tokens.access_token, platform, registration.renewal === true ? tokens.refresh_token : undefined, flow.guest);
  return destination;
}
