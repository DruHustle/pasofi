import { expect, test, type Page, type Route } from '@playwright/test';
import { purchaseContext } from './customer-contract-fixture';
import { usageSnapshot } from './usage-fixture';
import { voucherField } from './voucher-field';

const paused = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: false, receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false };
const bundle = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 86400 };

for (const width of [320, 390, 1280]) test(`customer sign-in opens directly and can be retried at ${width}px`, async ({ page }, info) => {
  let starts = 0;
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    const body = url.pathname === '/api/onesa/availability' ? { origin: url.origin }
      : url.pathname === '/api/capabilities' ? paused
      : url.pathname === '/api/bundles' ? { products: [bundle], candidate: false }
      : url.pathname === '/api/help' ? { articles: [] } : { error: 'unavailable' };
    if (url.pathname === '/api/onesa/start') starts++;
    return route.fulfill({ status: url.pathname === '/api/onesa/start' ? 503 : url.pathname === '/api/session' ? 401 : 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.setViewportSize({ width, height: 900 }); await page.goto('/#account');
  const entry = page.getByRole('button', { name: 'Sign in', exact: true });
  await expect(entry).toHaveCount(1); await expect(entry).toBeInViewport();
  await entry.click();
  await expect(page.getByRole('alert')).toContainText('Sign-in is temporarily unavailable');
  await expect(entry).toBeEnabled();
  expect(starts).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`customer-entry-${width}.png`), fullPage: true });
});

test('Sign in goes directly to the provider while Sign up uses the approved enrollment entry', async ({ page }) => {
  let starts = 0;
  let releaseAvailability!: () => void;
  const waiting = new Promise<void>(resolve => {releaseAvailability = resolve;});
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/onesa/start') {
      starts++;
      expect(route.request().postDataJSON()).toEqual({returnTo:'/#account',leaveGuest:false});
      return route.fulfill({json:{authorizationUrl:'https://auth.example.invalid/authorize'}});
    }
    if (url.pathname === '/api/onesa/availability') await waiting;
    const body = url.pathname === '/api/onesa/availability' ? {origin:url.origin}
      : url.pathname === '/api/capabilities' ? paused : url.pathname === '/api/bundles' ? {products:[],candidate:false}
      : {error:'not_authenticated'};
    return route.fulfill({status:url.pathname === '/api/session' ? 401 : 200,json:body});
  });
  await page.route('https://auth.example.invalid/**', route => route.fulfill({body:'Test sign-in and sign-up page'}));
  await page.goto('/#account');
  await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
  await expect(page.getByRole('button', {name:'Sign in',exact:true})).toHaveCount(0);
  releaseAvailability();
  const signIn = page.getByRole('button', {name:'Sign in',exact:true});
  await expect(signIn).toBeVisible();
  await expect(page.getByText('New to PasoFi? Sign up.', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', {name:'Sign up',exact:true})).toHaveAttribute('href',
    'https://account.onesa.eu/register?audience=user&product=pasofi&platform=web');
  await signIn.click();
  await expect(page).toHaveURL('https://auth.example.invalid/authorize');
  expect(starts).toBe(1);
});

test('an inactive member session keeps sign-in and explicit guest continuation separate', async ({ page }) => {
  const mutations: { method: string; path: string; body: unknown }[] = [];
  let signedOut = false;
  const authorizationUrl = 'https://auth.example.invalid/authorize?state=' + 'e'.repeat(43);
  const savedPurchaseKey = 'pamofi.operation:customer:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:purchase-details';
  const savedPurchase = JSON.stringify({ payload: JSON.stringify({ bundleId: 'flex' }) });
  await page.route('**/api/**', route => {
    const request = route.request(), url = new URL(request.url());
    const method = request.method(), path = url.pathname;
    if (method !== 'GET') mutations.push({ method, path, body: request.postDataJSON() });
    if (path === '/api/onesa/start' && method === 'POST') return route.fulfill({ json: { authorizationUrl } });
    if (path === '/api/session' && method === 'DELETE') {
      expect(request.headers()['x-pasofi-end-session']).toBe('onesa');
      signedOut = true;
      return route.fulfill({ json: {} });
    }
    if (method !== 'GET') return route.fulfill({ status: 405, json: { error: 'unexpected_mutation' } });
    if (path === '/api/session') return route.fulfill({ status: 401, json: { error: signedOut ? 'not_authenticated' : 'onesa_sign_in_required' } });
    // Leaving also checks for a staff sign-in in this browser; there is none.
    if (path === '/api/staff/session') return route.fulfill({ status: 401, json: { error: 'not_authenticated' } });
    if (path === '/api/onesa/availability') return route.fulfill({ json: { origin: url.origin } });
    if (path === '/api/capabilities') return route.fulfill({ json: { ...paused, staffSales: true, receiptPairing: true, paymentCheckout: true, vouchers: true } });
    if (path === '/api/bundles') return route.fulfill({ json: { products: [bundle], candidate: false } });
    if (path === '/api/help') return route.fulfill({ json: { articles: [] } });
    return route.fulfill({ status: 500, json: { error: 'unexpected_request' } });
  });
  await page.route('https://auth.example.invalid/**', route => route.fulfill({ body: 'Synthetic provider sign-in' }));
  await page.goto('/#account');
  const notice = page.locator('.customer-session-notice');
  await expect(notice).toHaveText('You are signed out. Continue without signing in');
  await page.evaluate(({ key, value }) => sessionStorage.setItem(key, value), { key: savedPurchaseKey, value: savedPurchase });
  expect(mutations).toEqual([]);

  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(authorizationUrl);
  expect(mutations).toEqual([{ method: 'POST', path: '/api/onesa/start', body: { returnTo: '/#account', leaveGuest: false } }]);

  // Returning without authenticating must still offer the explicit choice;
  // beginning sign-in must not delete the old session or its saved purchase.
  await page.goto('/#account');
  await expect(notice.getByRole('button', { name: 'Continue without signing in', exact: true })).toBeVisible();
  expect(await page.evaluate(key => sessionStorage.getItem(key), savedPurchaseKey)).toBe(savedPurchase);
  expect(mutations).toHaveLength(1);
  await notice.getByRole('button', { name: 'Continue without signing in', exact: true }).click();
  await expect(page).toHaveURL(/\/#home$/);
  await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Buy 5 GB for 1 day from an agent', exact: true })).toBeEnabled();
  expect(await page.evaluate(key => sessionStorage.getItem(key), savedPurchaseKey)).toBeNull();
  expect(mutations).toEqual([
    { method: 'POST', path: '/api/onesa/start', body: { returnTo: '/#account', leaveGuest: false } },
    { method: 'DELETE', path: '/api/session', body: null },
  ]);
});

test('with PasoFi\'s own sign-up one button serves new and returning customers', async ({ page }) => {
  const starts: unknown[] = [];
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/onesa/availability') return route.fulfill({ json: { origin: url.origin, signup: true } });
    if (url.pathname === '/api/onesa/start') {
      starts.push(route.request().postDataJSON());
      return route.fulfill({ json: { authorizationUrl: 'https://auth.example.invalid/authorize' } });
    }
    if (url.pathname === '/api/session') return route.fulfill({ status: 401, json: { error: 'not_authenticated' } });
    if (url.pathname === '/api/capabilities') return route.fulfill({ json: paused });
    return route.fulfill({ json: url.pathname === '/api/help' ? { articles: [] } : { products: [], candidate: false } });
  });
  await page.route('https://auth.example.invalid/**', route => route.fulfill({ body: 'Sign in or sign up' }));
  await page.route('https://account.onesa.eu/register?audience=user&product=pasofi&platform=web',
    route => route.fulfill({ body: 'Synthetic verified enrollment entry' }));
  await page.goto('/#account');
  // The central Onesa registration would make an account that PasoFi's sign-in does not accept.
  await expect(page.getByRole('link', { name: 'Sign up', exact: true })).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('button', { name: /^Sign (?:in|up)/ })).toHaveText(['Sign up or sign in']);
  await page.getByRole('main').getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect(page).toHaveURL('https://auth.example.invalid/authorize');
  expect(starts).toEqual([{ returnTo: '/#account', leaveGuest: false, signup: true }]);
});

test('the account button and Forgot password? on Account keep what a guest bought', async ({ page }) => {
  const starts: unknown[] = [];
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/onesa/start') {
      starts.push(route.request().postDataJSON());
      return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    }
    if (path === '/api/onesa/availability') return route.fulfill({ json: { origin: new URL(route.request().url()).origin, signup: true } });
    if (path === '/api/session') return route.fulfill({ json: { customerId: guestId, guest: true } });
    if (path === '/api/usage') return route.fulfill({ json: metered('0') });
    if (path === '/api/customer/invoices') return route.fulfill({ json: { invoices: [], hasMore: false, nextOffset: null } });
    if (path === '/api/capabilities') return route.fulfill({ json: paused });
    if (path === '/api/help') return route.fulfill({ json: { articles: [] } });
    return route.fulfill({ json: { products: [], candidate: false } });
  });
  await page.goto('/#account');
  const main = page.getByRole('main'), kept = { returnTo: '/#account', claimGuest: true };
  await expect(main.getByText('Sign up to keep what you bought here.', { exact: true })).toBeVisible();
  // Nobody has to choose between a plain sign-in and one that keeps purchases.
  await expect(page.getByRole('button', { name: /keep|recover/i })).toHaveCount(0);
  for (const [name, body] of [['Sign up or sign in', { ...kept, signup: true }], ['Forgot password?', kept]] as const) {
    starts.length = 0;
    const entry = main.getByRole('button', { name, exact: true });
    await entry.click();
    await expect.poll(() => starts).toEqual([body]);
    await expect(main.getByRole('alert')).toHaveText(`${body.signup ? 'Sign-up' : 'Sign-in'} is temporarily unavailable. Try again.`);
    await expect(entry).toBeEnabled();
  }
});

test('Forgot password? on Account opens the sign-in page for a signed-out customer', async ({ page }) => {
  const starts: unknown[] = [];
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/onesa/start') {
      starts.push(route.request().postDataJSON());
      return route.fulfill({ json: { authorizationUrl: 'https://auth.example.invalid/authorize?state=' + 'p'.repeat(43) } });
    }
    if (url.pathname === '/api/session') return route.fulfill({ status: 401, json: { error: 'not_authenticated' } });
    return route.fulfill({ json: url.pathname === '/api/onesa/availability' ? { origin: url.origin, signup: true } : url.pathname === '/api/capabilities' ? paused
      : url.pathname === '/api/help' ? { articles: [] } : { products: [], candidate: false } });
  });
  await page.route('https://auth.example.invalid/**', route => route.fulfill({ body: 'Sign in, or reset your password' }));
  await page.goto('/#account');
  // The line about earlier purchases is only for a browser that holds some.
  await expect(page.getByRole('button', { name: 'Forgot password?', exact: true })).toBeEnabled();
  await expect(page.getByText('Sign up to keep what you bought here.', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Forgot password?', exact: true }).click();
  await expect(page).toHaveURL(/^https:\/\/auth\.example\.invalid\/authorize/);
  expect(starts).toEqual([{ returnTo: '/#account', leaveGuest: false }]);
});

// Two accounts are never merged. The note lets the return page open an account that
// already exists without asking, so it is written only when the guest would lose nothing.
// Every tab shares it, because every tab can buy.
const guestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', orderId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', existingNote = 'pasofi-onesa-open-existing', cashNote = 'pasofi.cashCode.earlier';
const guestState = 'n'.repeat(43), siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', pairingId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
// The service's clock. The phone's own clock is wrong in some of the cases below.
const hoursFromNow = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const held = (change: object = {}) => ({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800,
  activated_at: null, revoked_at: null, start_by: hoursFromNow(48), ...change });
const placed = (change: object = {}) => ({ id: orderId, bundle_id: 'flex', price_minor: 500, currency: 'USD', status: 'awaiting_payment', created_at: hoursFromNow(-1), quote_expires_at: hoursFromNow(-0.75), ...change });
// A payment page this guest opened, by the service's clock.
const opened = (hours: number, state = 'pending') => ({ state, createdAt: hoursFromNow(-hours) });
const days = 24, threeDaysOld = () => placed({ created_at: hoursFromNow(-3 * days), quote_expires_at: hoursFromNow(-3 * days + 0.25) });
// A receipt for cash paid to an agent. Only a voucher that is not redeemed yet names its pairing.
const receipt = (change: object = {}) => ({ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', number: 'PF-SYNTHETIC-1', issuedAt: hoursFromNow(-2), ...change });
const metered = (used: string, allowance = '5000000000', queued = '0') => usageSnapshot(used, { customerId: guestId, allowanceBytes: allowance, queuedBytes: queued });
const nothingUsable = () => metered('0', '0');
const unlimited = (change: object) => ({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', bundleId: 'unlimited-1h-v1', validitySeconds: 3600, purchasedAt: hoursFromNow(-2), startBy: hoursFromNow(48), activatedAt: null, expiresAt: null, consumedBytes: '0', ...change });
const timed = (timeOnly: { active?: object[]; queued?: object[] }) => ({ ...nothingUsable(), entitlementUpdates: [], contractVersion: 2, hasUsableAllowance: !!(timeOnly.active || timeOnly.queued), timeOnly: { active: [], queued: [], ...timeOnly } });
type GuestHolds = { usage?: () => object; invoices?: object[]; entitlements?: object[]; orders?: object[]; attempts?: { state: string; createdAt?: string }[]; safeToRequote?: boolean;
  fails?: string; tabCashCode?: boolean; cashCodeMinutes?: number; phoneAhead?: number; v2?: boolean };
type Reply = (route: Route, path: string, method: string) => Promise<void> | undefined;
/** The service as this guest sees it, for every tab of the browser. */
async function guestService(page: Page, holds: GuestHolds, reply?: Reply) {
  const calls = { starts: [] as unknown[], paths: [] as string[], writes: [] as string[], signingIn: false };
  await page.context().route('**/api/**', route => {
    const url = new URL(route.request().url()), path = url.pathname.replace('/api/v2/', '/api/'), method = route.request().method();
    calls.paths.push(url.pathname);
    // Only what buys or redeems. Starting and finishing a sign-in are counted apart, and a guest's session is renewed once a day.
    if (method !== 'GET' && !['/api/onesa/start', '/api/onesa/complete', '/api/session'].includes(path)) calls.writes.push(`${method} ${path}`);
    const answered = reply?.(route, path, method);
    if (answered) return answered;
    if (path === holds.fails) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    if (path === '/api/onesa/start') { calls.starts.push(route.request().postDataJSON()); return route.fulfill({ json: { authorizationUrl: 'https://auth.example.invalid/authorize?state=' + guestState } }); }
    if (path === '/api/onesa/availability') return route.fulfill({ json: { origin: url.origin } });
    if (path === '/api/session') return route.fulfill({ json: { customerId: guestId, guest: true } });
    if (path === '/api/capabilities') return route.fulfill({ json: { ...paused, ...(holds.v2 ? { allowanceContractVersion: 2 } : {}) } });
    // As on the server, a page that does not know unlimited bundles is told to update.
    if (path === '/api/usage') return holds.v2 && url.pathname === path ? route.fulfill({ status: 426, json: { error: 'upgrade_required' } }) : route.fulfill({ json: (holds.usage ?? (holds.v2 ? () => timed({}) : nothingUsable))() });
    if (path === '/api/access') return route.fulfill({ json: { customerId: guestId, entitlements: holds.entitlements ?? [], hasMore: false, nextOffset: null } });
    if (path === '/api/customer/invoices') {
      const all = holds.invoices ?? [], limit = Number(url.searchParams.get('limit') ?? 20);
      return route.fulfill({ json: { invoices: all.slice(0, limit), hasMore: all.length > limit, nextOffset: all.length > limit ? limit : null } });
    }
    if (path === '/api/orders') return route.fulfill({ json: { customerId: guestId, orders: holds.orders ?? [] } });
    if (path === `/api/orders/${orderId}/status`) return route.fulfill({ json: { attempts: holds.attempts ?? [], safeToRequote: holds.safeToRequote === true } });
    return route.fulfill({ json: path === '/api/help' ? { articles: [] } : { products: [], candidate: false } });
  });
  await page.context().route('https://auth.example.invalid/**', route => route.fulfill({ body: 'Synthetic sign-in page' }));
  return calls;
}
const sharedNote = (page: Page) => page.evaluate(key => localStorage.getItem(key), existingNote);
/** Signs in from Account and reports what the note tells the return page. */
async function signInAsGuest(page: Page, calls: { starts: unknown[]; paths: string[]; signingIn: boolean }, v2 = false, patience = 5_000) {
  calls.starts.length = calls.paths.length = 0;
  await page.goto('/favicon.svg'); await page.goto('/#account');
  if (v2) await expect.poll(() => calls.paths).toContain('/api/v2/bundles');
  // Account asks once whether there is a bundle to keep. Only what the button asks is counted.
  await expect.poll(() => calls.paths.some(path => path.endsWith('/usage'))).toBe(true); await page.waitForLoadState('networkidle');
  calls.paths.length = 0; calls.signingIn = true;
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL('https://auth.example.invalid/authorize?state=' + guestState, { timeout: patience });
  // The guest is always handed over, whatever it holds.
  expect(calls.starts).toEqual([{ returnTo: '/#account', claimGuest: true }]);
  await page.goto('/favicon.svg');
  const note = await sharedNote(page);
  // Another tab cannot see tab storage, so the note must never be left there.
  expect(await page.evaluate(key => sessionStorage.getItem(key), existingNote)).toBeNull();
  return note === null ? 'asks first' : note === guestState ? 'opens the existing account' : note;
}
const nothingLeft: [string, GuestHolds][] = [
  ['nothing bought', {}],
  ['only bundles that are used up, ended, never started in time or refunded', { usage: () => ({ ...nothingUsable(), lifetimeAccountedBytes: '5000000010' }), entitlements: [
    held({ consumed_bytes: '5000000000', activated_at: hoursFromNow(-24) }), held({ consumed_bytes: '10', activated_at: hoursFromNow(-8 * days) }), held({ start_by: hoursFromNow(-1) }), held({ revoked_at: hoursFromNow(-1) })] }],
  ['a running bundle with its data used up', { usage: () => metered('5000000000'), entitlements: [held({ consumed_bytes: '5000000000', activated_at: hoursFromNow(-24) })] }],
  ['an unlimited bundle that has ended', { v2: true }],
  ['a receipt for a voucher already redeemed', { invoices: [receipt()] }],
  ['an order never paid', { orders: [placed()] }],
  ['an order whose payment failed', { orders: [placed()], attempts: [{ state: 'failed' }, { state: 'reversed' }] }],
  ['a cancelled checkout', { orders: [placed()], attempts: [{ state: 'pending' }], safeToRequote: true }],
  ['a payment page opened two hours ago', { orders: [placed({ created_at: hoursFromNow(-2) })], attempts: [opened(3, 'failed'), opened(2)] }],
  ['a payment page left open three days ago', { orders: [threeDaysOld()], attempts: [opened(3 * days, 'failed'), opened(3 * days)] }],
  ['a cancelled EcoCash payment', { orders: [{ ...threeDaysOld(), ecocash_manual_state: 'cancelled' }], attempts: [{ state: 'failed' }] }],
  ['a cash code that has closed', { cashCodeMinutes: 11 }],
  // Tab storage keeps an old request until that tab closes. Only the note that every tab shares counts.
  ['a cash request saved in this tab long ago', { tabCashCode: true }],
  // The phone's clock is two hours slow: by its own time this page was opened just now.
  ['a payment page opened two hours ago on a phone with a slow clock', { phoneAhead: -2, orders: [placed({ created_at: hoursFromNow(-2) })], attempts: [opened(2)] }],
  ['nothing bought on a phone with a fast clock', { phoneAhead: 2 }],
];
const somethingLeft: [string, GuestHolds][] = [
  ['a bundle not started yet', { usage: () => metered('0', '5000000000', '5000000000'), entitlements: [held()] }],
  ['a running bundle with data left', { usage: () => metered('4999999999'), entitlements: [held({ consumed_bytes: '4999999999', activated_at: hoursFromNow(-24) })] }],
  ['a running bundle after a used-up one', { usage: () => metered('5000000000', '10000000000'), entitlements: [held({ consumed_bytes: '5000000000' }), held({ activated_at: hoursFromNow(-24) })] }],
  ['a running unlimited bundle', { v2: true, usage: () => timed({ active: [unlimited({ activatedAt: hoursFromNow(-0.5), expiresAt: hoursFromNow(0.5), consumedBytes: '9000000000' })] }) }],
  ['an unlimited bundle not started yet', { v2: true, usage: () => timed({ queued: [unlimited({})] }) }],
  ['a paid voucher not redeemed yet', { invoices: [receipt({ pairingId })] }],
  ['a paid voucher behind sixty later receipts', { invoices: [...Array.from({ length: 60 }, () => receipt()), receipt({ pairingId })] }],
  ['a payment page opened 30 minutes ago', { orders: [placed()], attempts: [opened(0.75, 'failed'), opened(0.5)] }],
  // Trying again on an old order opens a new payment page, so the order's own age says nothing.
  ['a payment page opened 30 minutes ago for an order placed three days ago', { orders: [threeDaysOld()], attempts: [opened(3 * days), opened(0.5)] }],
  ['a payment that does not say when it began', { orders: [threeDaysOld()], attempts: [{ state: 'pending' }] }],
  // Staff check EcoCash payments by hand, so these stay open however old they are.
  ...(['to_check', 'awaiting_code', 'not_found'] as const).map(state => [`an EcoCash payment ${state} for three days`, { orders: [{ ...threeDaysOld(), ecocash_manual_state: state }], attempts: [opened(3 * days)] }] as [string, GuestHolds]),
  ...(['review', 'unknown'] as const).map(state => [`a payment in ${state} for three days`, { orders: [threeDaysOld()], attempts: [opened(3 * days, 'failed'), opened(3 * days, state)] }] as [string, GuestHolds]),
  ['a cash code waiting for the agent', { tabCashCode: true, cashCodeMinutes: 1 }],
  ['a cash code shown nine minutes ago', { cashCodeMinutes: 9 }],
  // By the phone's own clock both of these are over; by the service's clock they are not.
  ['a bundle in its last hour on a phone with a fast clock', { phoneAhead: 2, usage: () => metered('10'), entitlements: [held({ consumed_bytes: '10', activated_at: hoursFromNow(-7 * days + 1) })] }],
  ['a payment page opened 30 minutes ago on a phone with a fast clock', { phoneAhead: 2, orders: [placed()], attempts: [opened(0.5)] }],
  ['a balance that cannot be read', { fails: '/api/usage' }],
  ['a receipt list that cannot be read', { fails: '/api/customer/invoices' }],
  ['an order list that cannot be read', { fails: '/api/orders' }],
  ['a payment that cannot be checked', { orders: [placed()], fails: `/api/orders/${orderId}/status` }],
];
for (const [outcome, cases] of [['opens the existing account', nothingLeft], ['asks first', somethingLeft]] as const)
  for (const [holding, holds] of cases) test(`signing in with ${holding} ${outcome}`, async ({ page }) => {
    const calls = await guestService(page, holds);
    if (holds.phoneAhead) await page.clock.install({ time: Date.now() + holds.phoneAhead * 3_600_000 });
    // A note left by an earlier sign-in must never survive into this one.
    await page.goto('/favicon.svg');
    await page.evaluate(({ note, saved, code, minutes }) => {
      localStorage.setItem(note, 'o'.repeat(43));
      if (saved) sessionStorage.setItem(saved, 'synthetic-cash-code');
      if (minutes) localStorage.setItem(code, String(Date.now() - minutes * 60_000));
    }, { note: existingNote, saved: holds.tabCashCode ? `pamofi.operation:customer:${guestId}:receipt-pairing` : '', code: cashNote, minutes: holds.cashCodeMinutes ?? 0 });
    if (holds.phoneAhead) expect(Math.round((await page.evaluate(() => Date.now()) - Date.now()) / 3_600_000)).toBe(holds.phoneAhead);
    expect(await signInAsGuest(page, calls, holds.v2)).toBe(outcome);
    expect(calls.writes).toEqual([]);
  });

// Phones drop single requests while they join Wi-Fi. That alone must not cost the customer a question.
for (const fault of ['is answered with an error', 'is dropped'] as const) test(`a check that ${fault} once is repeated and still opens the existing account`, async ({ page }) => {
  const reads = ['/api/usage', '/api/orders', '/api/customer/invoices', `/api/orders/${orderId}/status`], failed = new Set<string>();
  const calls = await guestService(page, { orders: [placed()], attempts: [opened(0.5, 'failed')] }, (route, path) => {
    if (!calls.signingIn || !reads.includes(path) || failed.has(path)) return undefined;
    failed.add(path);
    return fault === 'is dropped' ? route.abort('connectionreset') : route.fulfill({ status: 503, json: { error: 'unavailable' } });
  });
  expect(await signInAsGuest(page, calls, false, 10_000)).toBe('opens the existing account');
  // Each one failed, was read once more, and was then left alone.
  expect(reads.map(read => calls.paths.filter(path => path === read).length)).toEqual([2, 2, 2, 2]);
});

for (const [silent, reads] of [['nothing', ['/api/usage', '/api/orders', '/api/customer/invoices']], ['only the payment check', [`/api/orders/${orderId}/status`]]] as const)
  test(`a line where ${silent === 'nothing' ? 'nothing answers' : 'the payment check never answers'} is given up after about eight seconds and asks first`, async ({ page }) => {
    let asked = 0, started = 0;
    const calls = await guestService(page, { orders: [placed()], attempts: [opened(0.5, 'failed')] }, (route, path) => {
      if (path === '/api/onesa/start') started = Date.now();
      if (!calls.signingIn || !(reads as readonly string[]).includes(path)) return undefined;
      asked ||= Date.now();
      return new Promise<void>(() => {});
    });
    expect(await signInAsGuest(page, calls, false, 15_000)).toBe('asks first');
    // One request alone would be waited for ten seconds, and then be sent again.
    expect(started - asked).toBeGreaterThan(7_000);
    expect(started - asked).toBeLessThan(9_800);
    expect(reads.map(read => calls.paths.filter(path => path === read).length)).toEqual(reads.map(() => 1));
  });

test('a guest whose session could not be checked is still looked for by the service', async ({ page }) => {
  let down = false;
  const calls = await guestService(page, { usage: () => metered('0') }, (route, path) => down && path === '/api/session' ? route.fulfill({ status: 503, json: { error: 'unavailable' } }) : undefined);
  await page.goto('/#account');
  await expect(page.getByText('Sign up to keep what you bought here.', { exact: true })).toBeVisible();
  await page.evaluate(key => localStorage.setItem(key, 'o'.repeat(43)), existingNote);
  down = true;
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL('https://auth.example.invalid/authorize?state=' + guestState);
  // Not claimed, because this page does not know; not given up either. The return page asks.
  expect(calls.starts).toEqual([{ returnTo: '/#account', leaveGuest: false }]);
  await page.goto('/favicon.svg');
  expect(await sharedNote(page)).toBeNull();
});

for (const [guest, holds, told] of [
  ['who bought nothing', {}, false],
  ['whose bundle is used up', { usage: () => metered('5000000000'), invoices: [receipt()] }, false],
  ['with data left', { usage: () => metered('4999999999') }, true],
  ['with a paid voucher that is not redeemed', { invoices: [receipt({ pairingId })] }, true],
  ['whose balance could not be read', { fails: '/api/usage' }, false],
] as [string, GuestHolds, boolean][]) test(`Account tells a guest ${guest} ${told ? 'that an account keeps it' : 'nothing about keeping a purchase'}`, async ({ page }) => {
  const calls = await guestService(page, holds);
  await page.goto('/#account');
  await expect(page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  await expect.poll(() => calls.paths.some(path => path.endsWith('/usage'))).toBe(true); await page.waitForLoadState('networkidle');
  await expect(page.getByText('Sign up to keep what you bought here.', { exact: true })).toHaveCount(told ? 1 : 0);
});

// A shop that sells to this guest in any tab. All replies are synthetic.
const quoted = { bundleId: 'flex', priceMinor: 500, currency: 'USD', byteLimit: '5000000000', validitySeconds: 604800, siteId: null, siteName: null }, largePairingId = 'cccccccc-cccc-4ccc-8ccc-dddddddddddd';
const selling: Reply = (route, path, method) => {
  const site = { id: siteId, name: 'Synthetic payment site' }, json = (body: object, status = 200) => route.fulfill({ status, json: body });
  if (path === '/api/capabilities') return json({ ...paused, paymentMode: 'sandbox', paymentCheckout: true, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true, ecocashManualReview: true });
  if (path === '/api/bundles') return json({ candidate: false, products: [{ ...bundle, price_minor: 500, validity_seconds: 604800 }, { ...bundle, id: 'large', price_minor: 500, validity_seconds: 604800 }] });
  if (path === '/api/sites') return json({ sites: [site], purchaseContext: purchaseContext([site]) });
  if (path === '/api/network/session') return json({ customerId: guestId, session: null, purchaseContext: purchaseContext([site]) });
  if (path === '/api/payments/methods') return json({ enabled: true, mode: 'sandbox', simulation: true, methods: [{ code: 'STRIPE_CARD', name: 'Card', currency: 'USD', minMinor: 50, maxMinor: 99999999 }] });
  if (path === '/api/vouchers/redeem' && method === 'POST') return json({ entitlementId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', replayed: false });
  if (path === '/api/orders' && method === 'POST') return json({ order: { ...placed({ created_at: hoursFromNow(0), quote_expires_at: hoursFromNow(0.25) }), purchase_mode: 'checkout' } }, 201);
  if (path === `/api/orders/${orderId}/checkout`) return json({ error: 'payment_unavailable' }, 503);
  if (path.startsWith('/api/receipt-pairings')) {
    const large = path.includes(largePairingId) || path === '/api/receipt-pairings' && route.request().postDataJSON().bundleId === 'large';
    return json({ status: path.endsWith('/cancel') ? 'cancelled' : 'pending', pairing: { id: large ? largePairingId : pairingId, code: 'ABCDEFGHJK', expiresAt: hoursFromNow(5 / 60), status: 'pending', quote: { ...quoted, bundleId: large ? 'large' : 'flex' } } }, path === '/api/receipt-pairings' ? 201 : 200);
  }
};
async function askForCashCode(tab: Page, bundleId = 'flex') {
  await tab.goto(`/#receipt?bundle=${bundleId}`);
  await tab.getByRole('button', { name: 'Get a code for the agent', exact: true }).click();
  await expect(tab.getByRole('button', { name: 'Cancel this code', exact: true })).toBeEnabled();
}

test('a cancelled code is said where the customer looks, not a screen above', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 560 });
  await guestService(page, {}, selling); await askForCashCode(page);
  const cancel = page.getByRole('button', { name: 'Cancel this code', exact: true });
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await cancel.click();
  await expect(page.getByText('Your code was cancelled.', { exact: true })).toBeInViewport({ ratio: 1 });
});

test('a cash code shown in another tab is not given up, until it is cancelled there', async ({ page }) => {
  const calls = await guestService(page, {}, selling), other = await page.context().newPage();
  await askForCashCode(other);
  expect(await signInAsGuest(page, calls)).toBe('asks first');
  // Only the shared note told this tab about the code.
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':receipt-pairing')))).toEqual([]);
  await other.getByRole('button', { name: 'Cancel this code', exact: true }).click();
  await expect(other.getByText('Your code was cancelled.', { exact: true })).toBeVisible();
  expect(calls.writes).toEqual(['POST /api/receipt-pairings', `POST /api/receipt-pairings/${pairingId}/cancel`]);
  expect(await signInAsGuest(page, calls)).toBe('opens the existing account');
});

test('cancelling a code in one tab does not hide the open code of another', async ({ page }) => {
  const calls = await guestService(page, {}, selling), first = await page.context().newPage(), second = await page.context().newPage();
  await askForCashCode(first); await askForCashCode(second, 'large');
  for (const [tab, outcome] of [[first, 'asks first'], [second, 'opens the existing account']] as const) {
    await tab.getByRole('button', { name: 'Cancel this code', exact: true }).click();
    await expect(tab.getByText('Your code was cancelled.', { exact: true })).toBeVisible();
    expect(await signInAsGuest(page, calls)).toBe(outcome);
  }
});

test('a second tab shows the open code for the same bundle, and cancelling it there gives it up for both', async ({ page }) => {
  const calls = await guestService(page, {}, selling), first = await page.context().newPage(), second = await page.context().newPage();
  await askForCashCode(first); await second.goto('/#receipt?bundle=flex');
  await second.getByRole('button', { name: 'Cancel this code', exact: true }).click();
  await expect(second.getByText('Your code was cancelled.', { exact: true })).toBeVisible();
  expect(await signInAsGuest(page, calls)).toBe('opens the existing account');
});

test('cancelling a code does not hide the open code of a duplicated tab', async ({ page }) => {
  const calls = await guestService(page, {}, selling), first = await page.context().newPage();
  await askForCashCode(first);
  await first.getByRole('button', { name: 'Cancel this code', exact: true }).click();
  await expect(first.getByText('Your code was cancelled.', { exact: true })).toBeVisible();
  // Like Duplicate in the browser, this copies the tab's own storage.
  const [second] = await Promise.all([page.context().waitForEvent('page'), first.evaluate(() => { window.open(location.href); })]);
  await askForCashCode(second); await askForCashCode(first, 'large');
  for (const [tab, outcome] of [[first, 'asks first'], [second, 'opens the existing account']] as const) {
    await tab.getByRole('button', { name: 'Cancel this code', exact: true }).click();
    await expect(tab.getByText('Your code was cancelled.', { exact: true })).toBeVisible();
    expect(await signInAsGuest(page, calls)).toBe(outcome);
  }
});

/** PasoFi's own sign-up is on, as it is live. Without it the menu leads new customers to Account instead of the sign-in page. */
const withSignUp = (page: Page) => page.route('**/api/onesa/availability', route => route.fulfill({ json: { origin: new URL(route.request().url()).origin, signup: true } }));

test('a bundle chosen while the sign-in page opens is the one the customer returns to', async ({ page }) => {
  const other = { ...bundle, id: 'other', price_minor: 200 };
  const calls = await guestService(page, {}, (route, path, method) => path === '/api/bundles' ? route.fulfill({ json: { candidate: false, products: [bundle, other] } }) : selling(route, path, method));
  await withSignUp(page); const start = await holdBack(page, '/api/onesa/start');
  await page.goto('/#receipt?bundle=flex');
  await expect(page.getByRole('button', { name: 'Get a code for the agent', exact: true })).toBeEnabled();
  await page.getByRole('banner').getByRole('button', { name: 'Your account', exact: true }).click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'Sign up or sign in', exact: true }).click();
  await start.arrived;
  await page.getByRole('combobox', { name: 'Cash bundle' }).selectOption('other');
  start.release(); await page.waitForURL('https://auth.example.invalid/**');
  expect(calls.starts.at(-1)).toEqual({ returnTo: '/#receipt?bundle=other', claimGuest: true, signup: true });
});

/** Back can show a page exactly as it was left. Chromium switches that off under test, so only its event is sent here. */
const comeBack = (page: Page, persisted: boolean) => page.evaluate(persisted => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted })); }, persisted);
for (const from of ['Account', 'the account menu'] as const) test(`the sign-in buttons on ${from} work again after Back from the sign-in page`, async ({ page }) => {
  await guestService(page, {}, selling); await holdBack(page, '/api/onesa/start');
  const inMenu = from === 'the account menu'; if (inMenu) await withSignUp(page);
  const name = inMenu ? 'Sign up or sign in' : 'Sign in', role = inMenu ? 'menuitem' : 'button', area = inMenu ? page.getByRole('menu') : page.getByRole('main');
  await page.goto('/#account');
  if (inMenu) await page.getByRole('banner').getByRole('button', { name: 'Your account', exact: true }).click();
  await area.getByRole(role, { name, exact: true }).click();
  const opening = area.getByRole(role, { name: inMenu ? 'Opening…' : 'Opening sign-in…', exact: true });
  await expect(opening).toBeDisabled();
  // An ordinary load says nothing about a page that was left.
  await comeBack(page, false); await expect(opening).toBeDisabled();
  await comeBack(page, true);
  await expect(area.getByRole(role, { name, exact: true })).toBeEnabled(); await expect(area.getByRole(role, { name: inMenu ? 'Help' : 'Forgot password?', exact: true })).toBeEnabled();
});

test('a cash code that could not be cancelled is not given up', async ({ page }) => {
  let failing = true;
  const calls = await guestService(page, {}, (route, path, method) => failing && path.endsWith('/cancel')
    ? route.fulfill({ status: 503, json: { error: 'unavailable' } }) : selling(route, path, method));
  const other = await page.context().newPage(), cancel = `POST /api/receipt-pairings/${pairingId}/cancel`;
  await askForCashCode(other);
  const answered = other.waitForResponse(response => response.url().endsWith('/cancel'));
  await other.getByRole('button', { name: 'Cancel this code', exact: true }).click();
  expect((await answered).status()).toBe(503);
  // The agent can still take money for this code.
  await expect(other.getByRole('button', { name: 'Cancel this code', exact: true })).toBeEnabled();
  expect(await signInAsGuest(page, calls)).toBe('asks first');
  failing = false;
  await other.getByRole('button', { name: 'Cancel this code', exact: true }).click();
  await expect(other.getByText('Your code was cancelled.', { exact: true })).toBeVisible();
  expect(calls.writes).toEqual(['POST /api/receipt-pairings', cancel, cancel]);
  expect(await signInAsGuest(page, calls)).toBe('opens the existing account');
});

for (const [answer, status, earlier, outcome] of [
  ['has refused', 409, false, 'opens the existing account'],
  // The first code may still be open, so an agent can take money for it.
  ['has refused while an earlier one is open', 409, true, 'asks first'],
  ['may have made before it failed', 503, false, 'asks first'],
] as const) test(`a cash code the service ${answer} ${outcome}`, async ({ page }) => {
  const calls = await guestService(page, {}, (route, path, method) => path === '/api/receipt-pairings' && method === 'POST'
    ? route.fulfill({ status, json: { error: status === 409 ? 'sales_paused' : 'unavailable' } }) : selling(route, path, method));
  const other = await page.context().newPage();
  await other.goto('/#receipt?bundle=flex');
  const ask = other.getByRole('button', { name: 'Get a code for the agent', exact: true });
  await expect(ask).toBeEnabled();
  // The same request may have made it, so a refusal has to put exactly this note back.
  if (earlier) await other.evaluate(([request, note]) => { sessionStorage.setItem(request, JSON.stringify({ key: 'earlier', payload: JSON.stringify({ bundleId: 'flex' }) })); localStorage.setItem(note, String(Date.now() - 3 * 60_000)); }, [`pamofi.operation:customer:${guestId}:receipt-pairing`, cashNote]);
  const answered = other.waitForResponse(response => response.url().endsWith('/receipt-pairings'));
  await ask.click();
  expect((await answered).status()).toBe(status);
  await expect.poll(() => other.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('pasofi.buying.')))).toEqual([]);
  expect(await signInAsGuest(page, calls)).toBe(outcome);
});

/** Keeps the service's answer to one path back until the test lets it go. */
async function holdBack(page: Page, held: string) {
  let release!: () => void, arrive!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; }), arrived = new Promise<void>(resolve => { arrive = resolve; });
  await page.context().route('**' + held, async route => { arrive(); await released; await route.fallback(); });
  return { arrived, release };
}
/** Fills in a voucher, so that one tap redeems it. */
async function readyToRedeem(tab: Page) {
  await tab.goto('/#voucher');
  await (await voucherField(tab)).fill('ABCD-EFGH-JKLM-NPQR');
  const redeem = tab.getByRole('button', { name: 'Redeem voucher', exact: true });
  await expect(redeem).toBeEnabled();
  return { redeem, redeemed: () => expect(tab.getByText('Voucher redeemed.', { exact: false })).toBeVisible() };
}
/** The service at the end of a sign-in whose login already has an account. */
function existingAccount(completions: unknown[]): Reply {
  const customerId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  let member = false;
  return (route, path, method) => {
    if (path === '/api/session' && member) return route.fulfill({ json: { customerId, guest: false } });
    if (path !== '/api/onesa/complete') return selling(route, path, method);
    const body = route.request().postDataJSON(); completions.push(body);
    member = body.openExisting === true;
    return member ? route.fulfill({ json: { authenticated: true, returnTo: '/#account', customerId } })
      : route.fulfill({ status: 409, json: { error: 'guest_transfer_requires_review' } });
  };
}

for (const from of ['Account', 'the account menu'] as const) test(`a sign-in started from ${from} does not open after the customer has gone to another screen`, async ({ page }) => {
  const calls = await guestService(page, {}, selling), start = await holdBack(page, '/api/onesa/start'), inMenu = from === 'the account menu';
  if (inMenu) await withSignUp(page);
  const main = page.getByRole('main'), onAccount = main.getByRole('button', { name: inMenu ? 'Sign up or sign in' : 'Sign in', exact: true }), go = (name: string) => page.getByRole('navigation', { name: 'Main navigation' }).filter({ visible: true }).getByRole('button', { name, exact: true }).click();
  await page.goto('/#account');
  if (!inMenu) await onAccount.click();
  else {
    await page.getByRole('banner').getByRole('button', { name: 'Your account', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Sign up or sign in', exact: true }).click();
  }
  await start.arrived;
  await go('Bundles'); await expect(page).toHaveURL(/#bundles$/);
  const answered = page.waitForResponse(response => response.url().endsWith('/onesa/start'));
  start.release(); await answered;
  await page.waitForTimeout(700);
  await expect(page).toHaveURL(/#bundles$/); await expect(page.locator('.pf-bundle-card')).toHaveCount(2);
  expect(await sharedNote(page)).toBeNull();
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('pasofi-onesa-flow:')))).toEqual([]);
  // Asking again on Account works as usual.
  await go('Account'); await onAccount.click();
  await expect(page).toHaveURL('https://auth.example.invalid/authorize?state=' + guestState);
  expect(calls.starts).toHaveLength(2);
});

test('a voucher redeemed in another tab while the sign-in is still being prepared asks first', async ({ page }) => {
  const calls = await guestService(page, {}, selling), other = await page.context().newPage();
  const voucher = await readyToRedeem(other), start = await holdBack(page, '/api/onesa/start');
  const signingIn = signInAsGuest(page, calls);
  await start.arrived;
  // The check is over and found nothing. Only the sign-in page's address is still missing.
  expect(calls.paths).toEqual(expect.arrayContaining(['/api/usage', '/api/orders', '/api/customer/invoices']));
  expect(await sharedNote(other)).toMatch(/^checking:/);
  await voucher.redeem.click(); await voucher.redeemed();
  expect(await sharedNote(other)).toBeNull();
  start.release();
  expect(await signingIn).toBe('asks first');
  expect(calls.writes).toEqual(['POST /api/vouchers/redeem']);
});

// The request left before the sign-in began, so the check cannot see the bundle yet.
for (const answer of ['after the sign-in page has opened', 'only after the return page has opened'] as const) test(`a voucher whose redemption is answered ${answer} asks first`, async ({ page }) => {
  const completions: unknown[] = [];
  const calls = await guestService(page, {}, existingAccount(completions)), other = await page.context().newPage();
  const voucher = await readyToRedeem(other), redemption = await holdBack(page, '/api/vouchers/redeem');
  await voucher.redeem.click(); await redemption.arrived;
  await signInAsGuest(page, calls);
  if (answer === 'after the sign-in page has opened') { redemption.release(); await voucher.redeemed(); expect(await sharedNote(other)).toBeNull(); }
  await page.goto('/onesa-callback.html?code=fixture&state=' + guestState);
  await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  // The account was not opened on the way, so the voucher is still this guest's.
  expect(completions).toEqual([{ code: 'fixture', state: guestState }]);
  redemption.release(); await voucher.redeemed();
  expect(calls.writes).toEqual(['POST /api/vouchers/redeem']);
});

// The customer leaves the sign-in page open and does something else in PasoFi meanwhile.
const meanwhile: [string, string[], (tab: Page) => Promise<unknown>][] = [
  ['only looks at bundles, orders and History', [], async tab => {
    await tab.goto('/#bundles'); await expect(tab.locator('.pf-bundle-card')).toHaveCount(2);
    const looked = tab.waitForResponse(response => new URL(response.url()).pathname === '/api/orders');
    await tab.goto('/#usage'); await looked;
    await tab.goto('/#history'); await expect(tab.getByRole('heading', { name: 'History', exact: true })).toBeVisible();
  }],
  ['redeems a voucher', ['POST /api/vouchers/redeem'], async tab => {
    await tab.goto('/#voucher'); await (await voucherField(tab)).fill('ABCD-EFGH-JKLM-NPQR');
    await tab.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
    await expect(tab.getByText('Voucher redeemed.', { exact: false })).toBeVisible();
  }],
  ['places an order', ['POST /api/orders', `POST /api/orders/${orderId}/checkout`], async tab => {
    await tab.route('https://js.stripe.com/**', route => route.fulfill({ contentType: 'application/javascript', body: 'window.Stripe = function () { return {}; };' }));
    await tab.goto('/#checkout?bundle=flex');
    const answered = tab.waitForResponse(response => response.url().endsWith(`/api/orders/${orderId}/checkout`));
    await tab.getByRole('button', { name: 'Continue to pay $5.00', exact: true }).click();
    await answered;
  }],
  ['asks for a cash code', ['POST /api/receipt-pairings'], askForCashCode],
];
for (const [doing, writes, run] of meanwhile) test(`a sign-in finished after another tab ${doing} ${writes.length ? 'asks first' : 'still opens the existing account'}`, async ({ page }) => {
  const completions: unknown[] = [];
  const calls = await guestService(page, {}, existingAccount(completions));
  expect(await signInAsGuest(page, calls)).toBe('opens the existing account');
  const other = await page.context().newPage();
  await run(other);
  expect(calls.writes).toEqual(writes);
  expect(await sharedNote(other)).toBe(writes.length ? null : guestState);
  await page.goto('/onesa-callback.html?code=fixture&state=' + guestState);
  if (writes.length) await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  else await expect(page).toHaveURL(/\/#account$/);
  expect(completions).toEqual([{ code: 'fixture', state: guestState, ...(writes.length ? {} : { openExisting: true }) }]);
  expect(await sharedNote(other)).toBeNull();
});

test('unverified availability cannot enable a published bundle and an explicit refresh recovers', async ({ page }) => {
  let available = false;
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    const body = path === '/api/onesa/availability' ? { origin: null }
      : path === '/api/capabilities' ? { ...paused, staffSales: available }
      : path === '/api/bundles' ? { products: [bundle], candidate: false }
      : path === '/api/help' ? { articles: [] } : { error: 'not_authenticated' };
    return route.fulfill({ status: path === '/api/capabilities' && !available ? 503 : path === '/api/session' ? 401 : 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('/#bundles');
  await expect(page.getByText('Purchase availability is not confirmed', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '5 GB for 1 day purchasing is not available' })).toBeDisabled();
  available = true;
  await page.getByRole('button', { name: 'Refresh availability', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Buy 5 GB for 1 day from an agent', exact: true })).toBeEnabled();
  await expect(page.getByText('Purchase availability is not confirmed', { exact: true })).toHaveCount(0);
});

test('staff sign-in clears an abandoned customer flow and signup has its own administrator entry', async ({ page, baseURL }) => {
  const label = 'Sign in';
  // Preserve production's HTTPS requirement while serving this test's local UI.
  // No request reaches the reserved example hostname.
  await page.route('https://pasofi-entry.example.invalid/**', async route => {
    const target = new URL(route.request().url()), local = new URL(baseURL!);
    target.protocol = local.protocol; target.host = local.host;
    await route.fulfill({ response: await page.request.get(target.href) });
  });
  await page.addInitScript(() => sessionStorage.setItem('pasofi-onesa-customer', '1'));
  let starts = 0;
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/staff/onesa/start') {
      expect(await page.evaluate(() => sessionStorage.getItem('pasofi-onesa-customer'))).toBeNull();
      starts++;
      return route.fulfill({ status: 503, json: { error: 'onesa_unavailable' } });
    }
    const body = url.pathname === '/api/staff/onesa/availability' ? { origin: url.origin }
      : url.pathname === '/api/onesa/availability' ? { origin: null }
      : url.pathname === '/api/capabilities' ? paused
      : url.pathname === '/api/bundles' ? { products: [], candidate: false }
      : url.pathname === '/api/help' ? { articles: [] } : { error: 'not_authenticated' };
    return route.fulfill({ status: url.pathname === '/api/staff/session' ? 401 : 200, json: body });
  });
  await page.goto('https://pasofi-entry.example.invalid/#staff');
  await expect(page.getByRole('link', {name:'Request administrator access'})).toHaveAttribute('href','https://account.onesa.eu/access?product=pasofi&role=administrator');
  await page.getByRole('button', { name: label, exact: true }).click();
  await expect.poll(() => starts).toBe(1);
  await expect(page.getByRole('button', { name: label, exact: true })).toBeEnabled();
});

test('customer entry and staff access remain fail-closed when Identity is unavailable', async ({ page }) => {
  let credentialWrites = 0;
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST') credentialWrites++;
    return route.fulfill({ status: path.endsWith('/session') ? 401 : 200,
      json: path === '/api/capabilities' ? paused : path.endsWith('/availability') ? { origin: null } : {} });
  });
  for (const hash of ['#account', '#staff?apply=1']) {
    await page.goto('/' + hash);
    const scope = hash.startsWith('#staff') ? page.getByRole('region', { name: 'Staff workspace' }) : page;
    if (hash.startsWith('#staff')) await expect(scope.getByRole('link',{name:'Request administrator access'})).toHaveAttribute('href','https://account.onesa.eu/access?product=pasofi&role=administrator');
    else await expect(scope.locator('a[href*="account.onesa.eu/register"]')).toHaveCount(0);
    if (hash.startsWith('#staff')) {
      await scope.getByRole('button',{name:'Sign in',exact:true}).click();
      await expect(scope.getByText('Staff sign-in is unavailable right now. Try again in a moment.')).toBeVisible();
      await expect(scope.getByRole('link',{name:'Sign in to Company Portal'})).toHaveCount(0);
    } else {
      await expect(scope.getByRole('button',{name:'Retry sign-in'})).toBeVisible();
      await expect(scope.getByText(/Sign-in unavailable/)).toBeVisible();
      await expect(scope.getByRole('link',{name:'Sign in to Company Portal'})).toHaveCount(0);
    }
    await expect(scope.getByRole('button',{name:'Start a new customer account'})).toHaveCount(0);
    await expect(scope.locator('input[type="password"]')).toHaveCount(0);
  }
  expect(credentialWrites).toBe(0);
});

test('a gateway outage keeps customer and staff Identity access fail-closed', async ({page}) => {
  let writes = 0;
  await page.route('**/api/**', route => {
    if (route.request().method() !== 'GET') writes++;
    return route.fulfill({status:503,json:{error:'api_unconfigured'}});
  });
  for (const hash of ['#account','#staff?apply=1']) {
    await page.goto('/'+hash);
    const scope = hash.startsWith('#staff') ? page.getByRole('region',{name:'Staff workspace'}) : page.getByRole('main');
    if (hash.startsWith('#staff')) {
      await scope.getByRole('button',{name:'Sign in',exact:true}).click();
      await expect(scope.getByRole('status').filter({hasText:/unavailable/})).toBeVisible();
      await expect(scope.getByRole('button',{name:'Sign in',exact:true})).toBeEnabled();
      await expect(scope.getByRole('link',{name:'Sign in to Company Portal',exact:true})).toHaveCount(0);
    } else {
      await expect(scope.getByRole('button',{name:'Retry sign-in',exact:true})).toBeVisible();
      await expect(scope.getByRole('link',{name:'Sign in to Company Portal',exact:true})).toHaveCount(0);
    }
    if (hash.startsWith('#staff')) await expect(scope.getByRole('link',{name:'Request administrator access',exact:true})).toHaveAttribute('href','https://account.onesa.eu/access?product=pasofi&role=administrator');
    else await expect(scope.locator('a[href*="account.onesa.eu/register"]')).toHaveCount(0);
    await expect(scope.locator('input[type="password"]')).toHaveCount(0);
  }
  expect(writes).toBe(0);
});

test('a customer signing in at the hotspot welcome returns to the welcome screen', async ({ page, baseURL }) => {
  let returnTo: string | undefined;
  let signedIn = false;
  const state = 'c'.repeat(43);
  const authorize = 'https://portal.example.invalid/authorize?state=' + state;
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/onesa/start') {
      returnTo = route.request().postDataJSON().returnTo;
      return route.fulfill({ json: { authorizationUrl: authorize } });
    }
    const customerId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    if (path === '/api/session' && !signedIn) return route.fulfill({ status: 401, json: { error: 'not_authenticated' } });
    if (path === '/api/onesa/complete') signedIn = true;
    const body = path === '/api/onesa/complete' ? { authenticated: true, returnTo, customerId }
      : path === '/api/session' ? { customerId }
      : path === '/api/onesa/availability' ? { origin: new URL(route.request().url()).origin }
      : path === '/api/capabilities' ? paused : path === '/api/help' ? { articles: [] } : { products: [] };
    return route.fulfill({ json: body });
  });
  await page.route(authorize, route =>
    route.fulfill({contentType:'text/html',body:'<script>location.replace('+JSON.stringify(new URL('/onesa-callback.html?code=test&state=' + state,baseURL).href)+')</script>'}));
  await page.goto('/connect');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect.poll(() => returnTo).toBe('/#connect');
  await expect(page).toHaveURL(/\/#connect$/);
  await expect(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toBeVisible();
});

test('a staff callback shows its own recovery page even after a customer sign-in starts', async ({ page }) => {
  const state = 's'.repeat(43);
  await page.addInitScript(state => {
    sessionStorage.setItem('pasofi-onesa-flow:' + state, JSON.stringify({
      staff: true, returnTo: '/#staff', expires: Date.now() + 300000,
    }));
    sessionStorage.setItem('pasofi-onesa-customer', '1');
  }, state);
  let endpoint: string | undefined;
  await page.route('**/api/**', route => {
    endpoint = new URL(route.request().url()).pathname;
    return route.fulfill({ status: 401, json: { error: 'onesa_sign_in_rejected' } });
  });
  await page.goto('/onesa-callback.html?code=fixture&state=' + state);
  await expect(page.getByRole('heading', { name: 'Staff sign-in needs attention' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Return to PasoFi Staff' })).toHaveAttribute('href', '/admin');
  await expect(page.getByRole('link', { name: 'Check your Onesa access' })).toHaveCount(0);
  await expect(page).toHaveURL(/\/onesa-callback\.html$/);
  expect(endpoint).toBe('/api/staff/onesa/complete');
});

for (const width of [320, 1280]) test(`a guest with a purchase left chooses between it and the account that already exists at ${width}px`, async ({ page, baseURL }) => {
  const state = 'g'.repeat(43), next = 'h'.repeat(43);
  const authorize = 'https://portal.example.invalid/authorize?state=' + next;
  await page.addInitScript(state => {
    sessionStorage.setItem('pasofi-onesa-flow:' + state, JSON.stringify({ staff: false, returnTo: '/#account', expires: Date.now() + 300000 }));
  }, state);
  const starts: unknown[] = [], completions: unknown[] = [];
  let failStart = true;
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/onesa/complete') {
      completions.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { error: 'guest_transfer_requires_review' } });
    }
    if (path === '/api/onesa/start') {
      starts.push(route.request().postDataJSON());
      if (failStart) { failStart = false; return route.fulfill({ status: 503, json: { error: 'onesa_unavailable' } }); }
      return route.fulfill({ json: { authorizationUrl: authorize, expiresIn: 900 } });
    }
    return route.fulfill({ status: 500, json: { error: 'unexpected_request' } });
  });
  await page.route(authorize, route => route.fulfill({ contentType: 'text/html', body: '<title>Provider</title>' }));
  await page.setViewportSize({ width, height: 760 });
  await page.goto('/onesa-callback.html?code=fixture&state=' + state);
  await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('What you bought here without signing in cannot move to that account. If you sign in now, you lose it.');
  // The page asked before opening the account: the server was told nothing about giving the purchase up.
  expect(completions).toEqual([{ code: 'fixture', state }]);
  // Going back to the purchase comes first. Signing in anyway is the second choice.
  await expect(page.getByRole('main').getByRole('link')).toHaveText(['Back to my purchase', 'Sign in anyway']);
  const back = page.getByRole('link', { name: 'Back to my purchase', exact: true });
  await expect(back).toHaveAttribute('href', '/#wifi');
  const open = page.getByRole('link', { name: 'Sign in anyway', exact: true });
  await expect(open).toBeInViewport();
  const colours = await Promise.all([back, open].map(link => link.evaluate(element => getComputedStyle(element).backgroundColor)));
  expect(colours[0]).not.toBe(colours[1]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // A failed start keeps the page usable and points to the ordinary sign-in.
  await open.click();
  await expect(page.getByText('Your account did not open. Try again.')).toBeVisible();
  await open.click();
  await expect(page).toHaveURL(authorize);
  // The server keeps a live guest unless it is told otherwise, so this sign-in says that it leaves it.
  expect(starts).toEqual([{ returnTo: '/#account', leaveGuest: true }, { returnTo: '/#account', leaveGuest: true }]);
  // The new flow is recorded for this tab, so its callback returns to the same screen.
  await page.goto(new URL('/favicon.svg', baseURL).href);
  const record = JSON.parse(await page.evaluate(next => sessionStorage.getItem('pasofi-onesa-flow:' + next) ?? 'null', next));
  expect(record).toMatchObject({ staff: false, returnTo: '/#account' });
  expect(record.expires).toBeGreaterThan(Date.now() + 800_000);
});

for (const [noted, opens] of [['this sign-in', true], ['another sign-in', false]] as const) test(`the return page ${opens ? 'opens an existing account without asking' : 'still asks'} when the note is from ${noted}`, async ({ page }) => {
  const state = 'g'.repeat(43), customerId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  await page.goto('/favicon.svg');
  await page.evaluate(({ state, note, key }) => {
    sessionStorage.setItem('pasofi-onesa-flow:' + state, JSON.stringify({ staff: false, returnTo: '/#account', expires: Date.now() + 300000 }));
    localStorage.setItem(key, note);
  }, { state, note: opens ? state : 'z'.repeat(43), key: existingNote });
  const completions: unknown[] = [];
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (path === '/api/onesa/complete') {
      const body = route.request().postDataJSON(); completions.push(body);
      return body.openExisting === true ? route.fulfill({ json: { authenticated: true, returnTo: '/#account', customerId } })
        : route.fulfill({ status: 409, json: { error: 'guest_transfer_requires_review' } });
    }
    if (path === '/api/session') return route.fulfill({ json: { customerId, guest: false, email: 'member@example.invalid' } });
    return route.fulfill({ json: path === '/api/onesa/availability' ? { origin: url.origin } : path === '/api/capabilities' ? paused
      : path === '/api/recovery/status' ? { authentication: 'onesa', closure: 'in-app' } : path === '/api/help' ? { articles: [] } : { products: [], candidate: false } });
  });
  await page.goto('/onesa-callback.html?code=fixture&state=' + state);
  if (opens) {
    await expect(page).toHaveURL(/\/#account$/);
    await expect(page.locator('.customer-profile-email')).toHaveText('member@example.invalid');
  } else await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  expect(completions).toEqual([{ code: 'fixture', state, ...(opens ? { openExisting: true } : {}) }]);
  // The note is used once, by this return only.
  expect(await sharedNote(page)).toBeNull();
});

// A staff member who uses the customer sign-in is sent to PasoFi Staff, where the
// staff sign-in runs with its own verification. Nothing is signed in on the way.
for (const signal of ['service', 'sign-in page'] as const) test(`a staff account at the customer sign-in opens PasoFi Staff (${signal})`, async ({ page }) => {
  const state = 'k'.repeat(43);
  await page.addInitScript(state => {
    sessionStorage.setItem('pasofi-onesa-flow:' + state, JSON.stringify({ staff: false, returnTo: '/#account', expires: Date.now() + 900000 }));
  }, state);
  const calls: string[] = [];
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    // Count only what the callback page asks for, not the staff page it opens.
    if (new URL(route.request().frame().url()).pathname === '/onesa-callback.html') calls.push(path);
    if (path === '/api/onesa/complete') return route.fulfill({ status: 403, json: { error: 'staff_sign_in_required' } });
    return route.fulfill({ status: 503, json: { error: 'unavailable' } });
  });
  await page.goto(signal === 'service' ? '/onesa-callback.html?code=fixture&state=' + state
    : '/onesa-callback.html?error=access_denied&error_description=' + encodeURIComponent('Onesa access is unavailable for this application.') + '&state=' + state);
  await expect(page).toHaveURL(/\/admin$/);
  expect(calls.includes('/api/session')).toBe(false);
  expect(calls.filter(path => path === '/api/onesa/complete')).toHaveLength(signal === 'service' ? 1 : 0);
});

test('the same refusal reason on a staff sign-in keeps the staff guidance', async ({ page }) => {
  const state = 'm'.repeat(43);
  await page.addInitScript(state => {
    sessionStorage.setItem('pasofi-onesa-flow:' + state, JSON.stringify({ staff: true, returnTo: '/admin', expires: Date.now() + 900000 }));
  }, state);
  await page.goto('/onesa-callback.html?error=access_denied&error_description=' + encodeURIComponent('Onesa access is unavailable for this application.') + '&state=' + state);
  await expect(page.getByRole('heading', { name: 'Staff sign-in needs attention' })).toBeVisible();
  await expect(page).toHaveURL(/\/onesa-callback\.html$/);
});

test('the footer Staff entry opens PasoFi Staff and the account menu stays customer-only', async ({ page }) => {
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    const body = url.pathname === '/api/onesa/availability' ? { origin: url.origin }
      : url.pathname === '/api/capabilities' ? paused : url.pathname === '/api/bundles' ? { products: [], candidate: false }
      : url.pathname === '/api/help' ? { articles: [] } : { error: 'not_authenticated' };
    return route.fulfill({ status: url.pathname === '/api/session' ? 401 : 200, json: body });
  });
  await page.goto('/#home');
  await page.getByRole('button', { name: 'Your account' }).click();
  await expect(page.getByRole('menuitem', { name: 'Sign up or sign in', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /staff/i })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Staff sign-in', exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);
});
