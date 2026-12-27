// Real sign-in journeys, run by pasofi-backend/local-tools/onesa-signin-lab/run.mjs.
// Identity routes reach the real identity service, configured as production is:
// customers use PasoFi's own email-and-password login (direct sign-up, email
// verification, 30-day renewed sessions, in-app account deletion) and staff
// use the shared Onesa sign-in. Both run against a local fake of the managed
// issuer. Everything else the screens read (bundles, usage, orders…) is
// answered here, so no other service, payment provider or router is involved.
// Accounts are dummy addresses at lab.pasofi.test with generated passwords.
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { test, expect, type Page, type Route } from '@playwright/test';
import { accountActivity, purchaseContext } from './customer-contract-fixture';
import { usageSnapshot } from './usage-fixture';

const issuer = process.env.PAMOFI_ONESA_LAB_ISSUER!;
const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const identityRoute = /^\/api\/(?:session|onesa\/|recovery|handoff|staff\/)/;
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
type Account = { email: string; password: string };
type LabEvent = { type: string; ok?: boolean; client?: string; prompt?: string; screenHint?: string; maxAge?: string; connection?: string; sso?: boolean; rotated?: boolean; email?: string; method?: string };

test.beforeAll(() => { if (!issuer) throw Error('Run through pasofi-backend/local-tools/onesa-signin-lab/run.mjs'); });
// The app keeps checking the session in the background; let a check still in
// flight when a journey ends finish without failing it.
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

// Two tabs of one browser share what they have `seen`.
async function services(page: Page, seen = {
  // What the open account holds. A journey sets this to give a guest a bundle.
  // sessionFails: the page cannot read its session, while the service still has it.
  customerId: '', entitlements: [] as object[], sessionFails: false }) {
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (path === '/api/session') {
      if (seen.sessionFails) return json(route, { error: 'unavailable' }, 503);
      const response = await route.fetch();
      if (route.request().method() === 'GET' && response.status() === 200) seen.customerId = (await response.json()).customerId ?? seen.customerId;
      return route.fulfill({ response });
    }
    if (identityRoute.test(path)) return route.fallback();
    const sites = [{ id: siteId, name: 'Lab hotspot' }];
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }], candidate: false });
    if (path === '/api/sites') return json(route, { sites, purchaseContext: purchaseContext(sites) });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/network/session') return json(route, { customerId: seen.customerId, session: null, purchaseContext: purchaseContext(sites) });
    if (path === '/api/network/sites') return json(route, { accessPoints: [] });
    if (path === '/api/access') return json(route, { customerId: seen.customerId, entitlements: seen.entitlements, hasMore: false, nextOffset: null });
    if (path === '/api/usage' && url.searchParams.get('view') === 'activity') return json(route, accountActivity(seen.customerId));
    if (path === '/api/usage') { const held = seen.entitlements.length ? '5000000000' : '0'; return json(route, usageSnapshot('0', { customerId: seen.customerId, allowanceBytes: held, queuedBytes: held })); }
    if (path === '/api/customer/invoices') return json(route, { invoices: [], hasMore: false, nextOffset: null });
    if (path === '/api/orders') return json(route, { customerId: seen.customerId, orders: [] });
    if (path === '/api/vouchers/redeem') { const bundle = unusedBundle(); seen.entitlements = [bundle]; return json(route, { entitlementId: bundle.id, replayed: false }); }
    return json(route, { error: 'not_in_lab' }, 404);
  });
  return seen;
}
const session = async (page: Page) => {
  const response = await page.request.get('/api/session');
  return { status: response.status(), customerId: response.status() === 200 ? (await response.json()).customerId as string : null };
};
const labEvents = async (page: Page): Promise<LabEvent[]> => (await page.request.get(issuer + 'lab/events')).json();
const labUser = async (page: Page, email: string) => (await page.request.get(issuer + 'lab/account?email=' + encodeURIComponent(email))).json();
const dummyAccount = (): Account => ({ email: `qa+${randomBytes(6).toString('hex')}@lab.pasofi.test`, password: 'Lab-' + randomBytes(12).toString('base64url') });
// An existing account in PasoFi's customer store, made directly at the fake.
async function labAccount(page: Page, verified = true) {
  const account = dummyAccount();
  const created = await page.request.post(issuer + 'lab/accounts', { data: { ...account, verified } });
  expect(created.status(), await created.text()).toBe(201);
  return account;
}
async function database<T>(work: (query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>) {
  const { default: pg } = await import(pathToFileURL(process.env.PAMOFI_ONESA_LAB_PG!).href);
  const pool = new pg.Pool({ connectionString: process.env.PAMOFI_ONESA_LAB_DATABASE_URL, max: 1 });
  try { return await work((text, values) => pool.query(text, values)); } finally { await pool.end(); }
}

// The sign-in screen PasoFi's login shows: 'Log in' or 'Sign up'.
async function atLogin(page: Page, screen: 'Log in' | 'Sign up') {
  await page.waitForURL(url => url.href.startsWith(issuer));
  await expect(page.getByRole('heading', { name: screen, exact: true })).toBeVisible();
  await expect(page.getByLabel('Password')).toBeVisible();
}
async function submit(page: Page, account: Account) {
  await page.getByLabel('Email address').fill(account.email);
  await page.getByLabel('Password').fill(account.password);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
}
async function signedInToAccount(page: Page) {
  await page.waitForURL(url => !url.href.startsWith(issuer) && url.hash === '#account');
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
}
async function signIn(page: Page, account: Account) {
  await page.goto('/#account');
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await atLogin(page, 'Log in');
  await submit(page, account);
  await signedInToAccount(page);
}
async function signOut(page: Page) {
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  // Signing out returns to Home with no account open.
  await page.waitForURL(url => url.hash === '#home' || url.hash === '');
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0);
  expect((await session(page)).status).toBe(401);
}
async function refusedForVerification(page: Page) {
  await page.waitForURL(url => !url.href.startsWith(issuer) && url.pathname === '/onesa-callback.html');
  await expect(page.getByRole('heading', { name: 'Verify your email first' })).toBeVisible();
  expect((await session(page)).status).toBe(401);
}
async function startSignUp(page: Page) {
  await page.goto('/#account');
  await page.getByRole('main').getByRole('button', { name: 'Sign up', exact: true }).click();
  await atLogin(page, 'Sign up');
}

test('a new customer signs up, verifies the email, then signs in', async ({ page }) => {
  await services(page);
  const account = dummyAccount();
  await page.goto('/#account');
  expect((await session(page)).status).toBe(401);
  await startSignUp(page);
  const start = (await labEvents(page)).filter(e => e.type === 'authorize').at(-1)!;
  expect(start).toMatchObject({ client: 'customer', ok: true, screenHint: 'signup', prompt: 'login', connection: 'pasofi-customers' });
  await submit(page, account);
  // The account exists but cannot be used until the email is verified.
  await refusedForVerification(page);
  expect(await labUser(page, account.email)).toEqual({ exists: true, verified: false });

  await page.goto(issuer + 'lab/mailbox?to=' + encodeURIComponent(account.email));
  await page.getByRole('link', { name: 'Verify my email' }).click();
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible();

  await signIn(page, account);
  const signedIn = await session(page);
  expect(signedIn.status).toBe(200);
  expect(signedIn.customerId).toMatch(/^[0-9a-f-]{36}$/);
  await page.getByRole('button', { name: 'Your account' }).click();
  await expect(page.getByRole('menu', { name: 'Your account' }).getByText(account.email, { exact: true })).toBeVisible();
});

test('a customer who never got the verification email asks for a new one from the verify screen', async ({ page }) => {
  await services(page);
  const account = dummyAccount();
  await startSignUp(page);
  await submit(page, account);
  await refusedForVerification(page);
  const origin = new URL(page.url()).origin;
  // An address with no account gets the same answer, and nothing is sent.
  const stranger = dummyAccount().email;
  const unknown = await page.request.post('/api/onesa/verification-email', { data: { email: stranger }, headers: { origin } });
  expect(unknown.status()).toBe(202);
  expect((await page.request.post('/api/onesa/verification-email', { data: { email: stranger } })).status()).toBe(403);

  await page.getByLabel('Email address').fill('not an email');
  await page.getByRole('button', { name: 'Send a new email' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Enter the email address you signed up with.' })).toBeVisible();
  await page.getByLabel('Email address').fill(account.email);
  await page.getByRole('button', { name: 'Send a new email' }).click();
  await expect(page.getByText(`If ${account.email} has a PasoFi account waiting for confirmation, a new email is on its way.`)).toBeVisible();
  // A pause stops repeated presses.
  await expect(page.getByRole('button', { name: 'Send a new email' })).toBeDisabled();
  await expect.poll(async () => (await labEvents(page)).filter(e => e.type === 'verification-email')).toEqual([{ type: 'verification-email', ok: true, email: account.email }]);

  await page.goto(issuer + 'lab/mailbox?to=' + encodeURIComponent(stranger));
  await expect(page.getByText('No messages.')).toBeVisible();
  await page.goto(issuer + 'lab/mailbox?to=' + encodeURIComponent(account.email));
  await expect(page.getByRole('link', { name: 'Verify my email' })).toHaveCount(2);
  await page.getByRole('link', { name: 'Verify my email' }).last().click();
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible();
  await signIn(page, account);
  expect((await session(page)).status).toBe(200);
});

test('signing up with a registered email says so and signs nobody in', async ({ page }) => {
  await services(page);
  const existing = await labAccount(page);
  await startSignUp(page);
  await submit(page, { email: existing.email, password: dummyAccount().password });
  await expect(page.getByRole('alert')).toHaveText('This email is already registered. Sign in instead.');
  expect((await session(page)).status).toBe(401);
});

test('a wrong password is refused', async ({ page }) => {
  await services(page);
  const account = await labAccount(page);
  await page.goto('/#account');
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await atLogin(page, 'Log in');
  await submit(page, { email: account.email, password: account.password + 'x' });
  await expect(page.getByRole('alert')).toHaveText('Wrong email or password.');
  expect((await session(page)).status).toBe(401);
});

test('a refused sign-in leaves a provider session, yet the next Sign in still asks for the password', async ({ page, context }) => {
  await services(page);
  const account = await labAccount(page, false);
  await page.goto('/#account');
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await atLogin(page, 'Log in');
  await submit(page, account);
  await refusedForVerification(page);
  // The provider kept its session even though PasoFi was refused.
  expect((await context.cookies(issuer)).some(cookie => cookie.name === 'onesa_lab_sso')).toBe(true);

  await page.goto('/#account');
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await atLogin(page, 'Log in');
  expect((await labEvents(page)).filter(e => e.type === 'authorize').at(-1)).toMatchObject({ client: 'customer', sso: true, prompt: 'login' });
  // Control: without prompt=login the same request would reuse that session
  // silently, which is why PasoFi always asks for the password.
  const silent = new URL(page.url());
  silent.searchParams.delete('prompt');
  await page.goto(silent.href);
  await refusedForVerification(page);
  expect((await labEvents(page)).some(e => e.type === 'silent' && e.email === account.email)).toBe(true);
});

test('signing out ends the session and the next sign-in asks again for the same account', async ({ page }) => {
  await services(page);
  const account = await labAccount(page);
  await signIn(page, account);
  const first = (await session(page)).customerId;
  await signOut(page);
  await signIn(page, account);
  expect((await session(page)).customerId).toBe(first);
  await signOut(page);
});

test('an expired access token is renewed with a rotated refresh token for 30 days', async ({ page }) => {
  await services(page);
  const account = await labAccount(page);
  await signIn(page, account);
  const { customerId } = await session(page);
  const renewal = () => database(async query => (await query(`SELECT r.id, extract(epoch FROM r.expires_at - now()) AS remaining,
      extract(epoch FROM r.access_expires_at - now()) AS access_remaining
    FROM onesa_session_renewals r JOIN customer_onesa_sessions s ON s.renewal_id = r.id
    WHERE s.customer_id = $1 AND s.revoked_at IS NULL`, [customerId])).rows);
  const [before] = await renewal();
  // A 30-day customer session, not the eight hours staff get.
  expect(Number(before.remaining)).toBeGreaterThan(30 * 86400 - 600);
  expect(Number(before.remaining)).toBeLessThanOrEqual(30 * 86400);

  const refreshes = (await labEvents(page)).filter(e => e.type === 'refresh').length;
  await database(query => query('UPDATE onesa_session_renewals SET access_expires_at = now() WHERE id = $1', [before.id]));
  const renewed = await session(page);
  expect(renewed).toEqual({ status: 200, customerId });
  const refresh = (await labEvents(page)).filter(e => e.type === 'refresh').slice(refreshes);
  expect(refresh).toEqual([expect.objectContaining({ ok: true, client: 'customer', rotated: true, email: account.email })]);
  const [after] = await renewal();
  expect(after.id).toBe(before.id);
  expect(Number(after.access_remaining)).toBeGreaterThan(200);
  // Renewal never extends the absolute session.
  expect(Number(after.remaining)).toBeLessThanOrEqual(Number(before.remaining));
});

// The same guest session the app makes before a guest purchase.
async function startAsGuest(page: Page) {
  await page.goto('/#account');
  const created = await page.request.post('/api/session', { headers: { origin: new URL(page.url()).origin, 'Idempotency-Key': randomBytes(32).toString('base64url') } });
  expect(created.ok(), await created.text()).toBe(true);
  const guest = (await session(page)).customerId!;
  await page.reload();
  await expect(page.getByText('If you bought something here, sign up to keep it.', { exact: true })).toBeVisible();
  return guest;
}
const openLogin = (page: Page, name: 'Sign in' | 'Sign up' = 'Sign in') => page.getByRole('main').getByRole('button', { name, exact: true }).click();
const unusedBundle = () => ({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800,
  activated_at: null, revoked_at: null, start_by: new Date(Date.now() + 86400_000).toISOString() });

test('a guest keeps this browser\'s purchases by signing in', async ({ page }) => {
  const seen = await services(page);
  const account = await labAccount(page);
  const guest = await startAsGuest(page);
  seen.entitlements = [unusedBundle()];
  await openLogin(page);
  await atLogin(page, 'Log in');
  await submit(page, account);
  // This login had no PasoFi account yet, so the guest becomes it.
  await signedInToAccount(page);
  expect((await session(page)).customerId).toBe(guest);
  await signOut(page);
  // The purchases now belong to the login, on any device.
  await signIn(page, account);
  expect((await session(page)).customerId).toBe(guest);
  await signOut(page);
});

test('a guest keeps this browser\'s purchases by signing up', async ({ page }) => {
  const seen = await services(page);
  const account = dummyAccount();
  const guest = await startAsGuest(page);
  seen.entitlements = [unusedBundle()];
  await openLogin(page, 'Sign up');
  await atLogin(page, 'Sign up');
  expect((await labEvents(page)).filter(e => e.type === 'authorize').at(-1)).toMatchObject({ client: 'customer', ok: true, screenHint: 'signup', prompt: 'login', maxAge: '0' });
  await submit(page, account);
  // Until the email is confirmed this browser is still the same guest.
  await page.waitForURL(url => !url.href.startsWith(issuer) && url.pathname === '/onesa-callback.html');
  await expect(page.getByRole('heading', { name: 'Verify your email first' })).toBeVisible();
  expect(await session(page)).toEqual({ status: 200, customerId: guest });

  await page.goto(issuer + 'lab/mailbox?to=' + encodeURIComponent(account.email));
  await page.getByRole('link', { name: 'Verify my email' }).click();
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible();
  await signIn(page, account);
  expect((await session(page)).customerId).toBe(guest);
  await signOut(page);
});

test('a guest with nothing left opens the account that already exists', async ({ page }) => {
  await services(page);
  const account = await labAccount(page);
  await signIn(page, account);
  const member = (await session(page)).customerId;
  await signOut(page);

  const guest = await startAsGuest(page);
  expect(guest).not.toBe(member);
  await openLogin(page);
  await atLogin(page, 'Log in');
  await submit(page, account);
  await signedInToAccount(page);
  expect((await session(page)).customerId).toBe(member);
  await signOut(page);
});

test('a guest with a bundle is asked before the account that already exists opens', async ({ page }) => {
  const seen = await services(page);
  const account = await labAccount(page);
  await signIn(page, account);
  const member = (await session(page)).customerId;
  await signOut(page);

  const guest = await startAsGuest(page);
  seen.entitlements = [unusedBundle()];
  await openLogin(page);
  await atLogin(page, 'Log in');
  await submit(page, account);
  await page.waitForURL(url => !url.href.startsWith(issuer) && url.pathname === '/onesa-callback.html');
  await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  // Nothing changed: the browser is still the guest, with its bundle.
  expect(await session(page)).toEqual({ status: 200, customerId: guest });
  await page.getByRole('link', { name: 'Back to my purchase', exact: true }).click();
  await expect(page).toHaveURL(/\/#wifi$/);
  await page.goto('/#usage');
  await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
  expect(await session(page)).toEqual({ status: 200, customerId: guest });

  // The same login asks again, and signing in anyway leaves the guest behind.
  await page.goto('/#account');
  await openLogin(page);
  await atLogin(page, 'Log in');
  await submit(page, account);
  await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to my purchase', exact: true })).toHaveAttribute('href', '/#wifi');

  await page.getByRole('link', { name: 'Sign in anyway', exact: true }).click();
  await atLogin(page, 'Log in');
  await submit(page, account);
  await signedInToAccount(page);
  expect((await session(page)).customerId).toBe(member);
  await signOut(page);
});

// The cookie decides, not the page: a page that could not check its session says
// leaveGuest:false, and the guest's purchases must still be kept or asked about.
for (const existing of [false, true]) test(`a guest whose session check fails ${existing ? 'is still asked before an existing account opens' : 'still keeps the purchases'}`, async ({ page }) => {
  const seen = await services(page);
  const account = await labAccount(page);
  if (existing) { await signIn(page, account); await signOut(page); }
  const guest = await startAsGuest(page);
  seen.entitlements = [unusedBundle()];
  seen.sessionFails = true;
  await page.reload();
  const started = page.waitForRequest(request => new URL(request.url()).pathname === '/api/onesa/start');
  await openLogin(page);
  expect((await started).postDataJSON()).toEqual({ returnTo: '/#account', leaveGuest: false });
  await atLogin(page, 'Log in');
  seen.sessionFails = false;
  await submit(page, account);
  if (existing) await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  else await signedInToAccount(page);
  expect(await session(page)).toEqual({ status: 200, customerId: guest });
});

// This browser has no session when the sign-in starts, and buys something in another
// tab before it is finished. Finishing would take the browser away from that purchase.
for (const existing of [false, true]) test(`a visitor who becomes a guest in another tab signs in again and ${existing ? 'is asked about' : 'keeps'} the bundle`, async ({ page, context }) => {
  const seen = await services(page);
  const account = await labAccount(page);
  if (existing) { await signIn(page, account); await signOut(page); }
  await page.goto('/#account');
  expect((await session(page)).status).toBe(401);
  const started = page.waitForRequest(request => new URL(request.url()).pathname === '/api/onesa/start');
  await openLogin(page);
  expect((await started).postDataJSON()).toEqual({ returnTo: '/#account', leaveGuest: false });
  await atLogin(page, 'Log in');

  const other = await context.newPage();
  await services(other, seen);
  await other.goto('/#voucher');
  await other.getByLabel('Voucher code', { exact: true }).fill('ABCD-EFGH-JKLM-NPQR');
  await other.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(other).toHaveURL(/\/#wifi$/);
  await other.goto('/#usage');
  await expect(other.getByTestId('usage-remaining')).toHaveText('5.000 GB');
  const guest = (await session(other)).customerId;
  expect(guest).toMatch(/^[0-9a-f-]{36}$/);
  await other.unrouteAll({ behavior: 'ignoreErrors' });
  await other.close();

  const signIns = async () => (await labEvents(page)).filter(e => e.type === 'token').length;
  const accounts = () => database(async query => Number((await query('SELECT count(*) FROM customer_onesa_identities')).rows[0].count));
  const before = [await signIns(), await accounts()];
  await submit(page, account);
  await expect(page.getByRole('heading', { name: 'Please sign in again', exact: true })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('Something changed on this device while you were signing in. Nothing is lost. Return to PasoFi and sign in once more.');
  // Refused before the sign-in was used: no account was made, and the guest is still here.
  expect([await signIns(), await accounts()]).toEqual(before);
  expect(await session(page)).toEqual({ status: 200, customerId: guest });
  await page.getByRole('link', { name: 'Return to PasoFi', exact: true }).click();
  await expect(page.getByText('If you bought something here, sign up to keep it.', { exact: true })).toBeVisible();

  // The second sign-in knows about the guest.
  await openLogin(page);
  await atLogin(page, 'Log in');
  await submit(page, account);
  if (existing) {
    await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
    await page.getByRole('link', { name: 'Back to my purchase', exact: true }).click();
    await expect(page).toHaveURL(/\/#wifi$/);
  } else await signedInToAccount(page);
  await page.goto('/#usage');
  await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
  expect(await session(page)).toEqual({ status: 200, customerId: guest });
  expect(await accounts()).toBe(before[1] + (existing ? 0 : 1));
});

test('Account deletes the account and its login, and the email can sign up again', async ({ page }) => {
  await services(page);
  const account = await labAccount(page);
  await signIn(page, account);
  await page.getByRole('button', { name: 'Your account' }).click();
  await page.getByRole('menuitem', { name: 'Account', exact: true }).click();
  await page.getByRole('button', { name: 'Delete account…' }).click();
  await page.getByRole('button', { name: 'Delete my account' }).click();
  await expect(page.getByText('Your PasoFi account has been deleted and you are signed out.', { exact: false })).toBeVisible();
  expect((await session(page)).status).toBe(401);
  expect(await labUser(page, account.email)).toEqual({ exists: false, verified: false });
  expect((await labEvents(page)).filter(e => e.type === 'management' && e.email === account.email).map(e => e.method)).toEqual(['GET', 'GET', 'DELETE']);

  // The same email starts a new account.
  await startSignUp(page);
  await submit(page, account);
  await refusedForVerification(page);
  expect(await labUser(page, account.email)).toEqual({ exists: true, verified: false });
});

for (const [persona, role] of [['PasoFi administrator', 'admin'], ['PasoFi agent', 'agent']] as const) {
  test(`a bound ${role} signs in to PasoFi Staff through Onesa`, async ({ page }) => {
    await services(page);
    await page.goto('/admin');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(url => url.href.startsWith(issuer + 'authorize'));
    await page.getByRole('button', { name: persona, exact: true }).click();
    await page.waitForURL(url => url.pathname === '/admin');
    const staff = await page.request.get('/api/staff/session');
    expect(staff.status(), await staff.text()).toBe(200);
    expect(JSON.stringify(await staff.json())).toContain(`"${role}"`);
  });
}

test('an agent without a PasoFi staff record does not get staff access', async ({ page }) => {
  await services(page);
  await page.goto('/admin');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(url => url.href.startsWith(issuer + 'authorize'));
  await page.getByRole('button', { name: 'Agent without a PasoFi staff record', exact: true }).click();
  await page.waitForURL(url => url.pathname === '/admin' || url.pathname === '/onesa-callback.html');
  const staff = await page.request.get('/api/staff/session');
  const body = staff.ok() ? JSON.stringify(await staff.json()) : '';
  expect(body).not.toMatch(/"status":"approved"/);
});

// The owner's report: a staff member signs in on the normal (customer) sign-in.
// That login only knows customer accounts, so the provider refuses the staff
// email on its own page, before PasoFi sees anything. Staff go in through the
// footer's Staff entry, which leads to PasoFi Staff.
test('a staff email at the customer sign-in is refused there, and the footer Staff entry leads to PasoFi Staff', async ({ page }) => {
  await services(page);
  await page.goto('/#account');
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await atLogin(page, 'Log in');
  await submit(page, { email: 'admin@lab.pasofi.test', password: 'Lab-staff-password-1' });
  await expect(page.getByRole('alert')).toHaveText('Wrong email or password.');
  expect((await session(page)).status).toBe(401);
  await page.goto('/#home');
  await page.getByRole('button', { name: 'Staff', exact: true }).click();
  await page.waitForURL(url => url.pathname === '/admin');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(url => url.href.startsWith(issuer + 'authorize'));
  await page.getByRole('button', { name: 'PasoFi administrator', exact: true }).click();
  await page.waitForURL(url => url.pathname === '/admin');
  const staff = await page.request.get('/api/staff/session');
  expect(staff.status(), await staff.text()).toBe(200);
  expect(JSON.stringify(await staff.json())).toContain('"admin"');
});

// If the customer login ever returned a staff account, PasoFi opens PasoFi Staff
// instead of an error, and creates no customer account or session for it.
for (const mode of ['deny', 'token'] as const) test(`a staff account returned by the customer login opens PasoFi Staff (${mode})`, async ({ page }) => {
  await services(page);
  const armed = await page.request.post(issuer + 'lab/staff-on-customer-login', { data: { persona: 'agent', mode } });
  expect(armed.status(), await armed.text()).toBe(201);
  const accounts = () => database(async query => Number((await query('SELECT count(*) FROM customer_onesa_identities')).rows[0].count));
  const before = await accounts();
  await page.goto('/#account');
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await atLogin(page, 'Log in');
  await submit(page, { email: 'agent@lab.pasofi.test', password: 'Lab-staff-password-1' });
  await page.waitForURL(url => !url.href.startsWith(issuer) && url.pathname === '/admin');
  expect((await session(page)).status).toBe(401);
  expect(await accounts()).toBe(before);
  const events = await labEvents(page);
  expect(events.some(event => event.type === 'staff-on-customer-login')).toBe(true);
  if (mode === 'token') expect(events.some(event => event.type === 'token' && event.client === 'customer-staff')).toBe(true);
});
