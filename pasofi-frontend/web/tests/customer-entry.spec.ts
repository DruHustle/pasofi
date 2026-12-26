import { expect, test, type Page } from '@playwright/test';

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
      expect(route.request().postDataJSON()).toEqual({returnTo:'/#account'});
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
  await expect(notice).toContainText('Your session is no longer active. Sign in to access your existing purchases, or continue without signing in to buy a new voucher.');
  await expect(notice.getByText('You’ll return to Home to choose a bundle.', { exact: true })).toBeVisible();
  await page.evaluate(({ key, value }) => sessionStorage.setItem(key, value), { key: savedPurchaseKey, value: savedPurchase });
  expect(mutations).toEqual([]);

  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(authorizationUrl);
  expect(mutations).toEqual([{ method: 'POST', path: '/api/onesa/start', body: { returnTo: '/#account' } }]);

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
    { method: 'POST', path: '/api/onesa/start', body: { returnTo: '/#account' } },
    { method: 'DELETE', path: '/api/session', body: null },
  ]);
});

test('Sign up opens PasoFi\'s own sign-up when the service offers it', async ({ page }) => {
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
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  // The central Onesa registration would make an account that PasoFi's Sign in does not accept.
  await expect(page.getByRole('link', { name: 'Sign up', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign up', exact: true }).click();
  await expect(page).toHaveURL('https://auth.example.invalid/authorize');
  expect(starts).toEqual([{ returnTo: '/#account', signup: true }]);
});

test('Sign in, Sign up and Forgot password? on Account all keep what a guest bought', async ({ page }) => {
  const starts: unknown[] = [];
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/onesa/start') {
      starts.push(route.request().postDataJSON());
      return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    }
    if (path === '/api/onesa/availability') return route.fulfill({ json: { origin: new URL(route.request().url()).origin, signup: true } });
    if (path === '/api/session') return route.fulfill({ json: { customerId: guestId, guest: true } });
    if (path === '/api/capabilities') return route.fulfill({ json: paused });
    if (path === '/api/help') return route.fulfill({ json: { articles: [] } });
    return route.fulfill({ json: { products: [], candidate: false } });
  });
  await page.goto('/#account');
  const main = page.getByRole('main'), kept = { returnTo: '/#account', claimGuest: true };
  await expect(main.getByText('What you bought on this device is added to your account.', { exact: true })).toBeVisible();
  // Nobody has to choose between a plain sign-in and one that keeps purchases.
  await expect(page.getByRole('button', { name: /keep|recover/i })).toHaveCount(0);
  for (const [name, body] of [['Sign in', kept], ['Sign up', { ...kept, signup: true }], ['Forgot password?', kept]] as const) {
    starts.length = 0;
    const entry = main.getByRole('button', { name, exact: true });
    await entry.click();
    await expect.poll(() => starts).toEqual([body]);
    await expect(main.getByRole('alert')).toHaveText('Sign-in is temporarily unavailable. Please try again.');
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
  await expect(page.getByText('What you bought on this device is added to your account.', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Forgot password?', exact: true }).click();
  await expect(page).toHaveURL(/^https:\/\/auth\.example\.invalid\/authorize/);
  expect(starts).toEqual([{ returnTo: '/#account' }]);
});

// Two accounts are never merged. The note lets the return page open an account that
// already exists without asking, so it is written only when the guest would lose nothing.
const guestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', orderId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', existingNote = 'pasofi-onesa-open-existing';
const hoursFromNow = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const held = (change: object = {}) => ({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800,
  activated_at: null, revoked_at: null, start_by: hoursFromNow(48), ...change });
const placed = (change: object = {}) => ({ id: orderId, bundle_id: 'flex', price_minor: 500, currency: 'USD', status: 'awaiting_payment', created_at: hoursFromNow(-1), quote_expires_at: hoursFromNow(-0.75), ...change });
type GuestHolds = { entitlements?: object[]; orders?: object[]; attempts?: { state: string }[]; safeToRequote?: boolean; fails?: string; cashCode?: boolean; v2?: boolean };
async function signInAsGuest(page: Page, holds: GuestHolds) {
  const state = 'n'.repeat(43), starts: unknown[] = [];
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url()), path = url.pathname.replace('/api/v2/', '/api/');
    if (path === holds.fails) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    if (path === '/api/onesa/start') { starts.push(route.request().postDataJSON()); return route.fulfill({ json: { authorizationUrl: 'https://auth.example.invalid/authorize?state=' + state } }); }
    if (path === '/api/onesa/availability') return route.fulfill({ json: { origin: url.origin } });
    if (path === '/api/session') return route.fulfill({ json: { customerId: guestId, guest: true } });
    if (path === '/api/capabilities') return route.fulfill({ json: { ...paused, ...(holds.v2 ? { allowanceContractVersion: 2 } : {}) } });
    if (path === '/api/access') return route.fulfill({ json: { customerId: guestId, entitlements: holds.entitlements ?? [], hasMore: false, nextOffset: null } });
    if (path === '/api/orders') return route.fulfill({ json: { customerId: guestId, orders: holds.orders ?? [] } });
    if (path === `/api/orders/${orderId}/status`) return route.fulfill({ json: { attempts: holds.attempts ?? [], safeToRequote: holds.safeToRequote === true } });
    return route.fulfill({ json: path === '/api/help' ? { articles: [] } : { products: [], candidate: false } });
  });
  await page.route('https://auth.example.invalid/**', route => route.fulfill({ body: 'Synthetic sign-in page' }));
  // A note left by an earlier sign-in must never survive into this one.
  await page.goto('/favicon.svg');
  await page.evaluate(([note, cash]) => {
    sessionStorage.clear(); sessionStorage.setItem(note, 'o'.repeat(43));
    if (cash) sessionStorage.setItem(cash, 'synthetic-cash-code');
  }, [existingNote, holds.cashCode ? `pamofi.operation:customer:${guestId}:receipt-pairing` : '']);
  await page.goto('/#account');
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL('https://auth.example.invalid/authorize?state=' + state);
  // The guest is always handed over, whatever it holds.
  expect(starts).toEqual([{ returnTo: '/#account', claimGuest: true }]);
  await page.goto('/favicon.svg');
  const note = await page.evaluate(key => sessionStorage.getItem(key), existingNote);
  return note === null ? 'asks first' : note === state ? 'opens the existing account' : note;
}
const nothingLeft: [string, GuestHolds][] = [
  ['nothing bought', {}],
  ['a bundle with its data used up', { entitlements: [held({ consumed_bytes: '5000000000', activated_at: hoursFromNow(-24) })] }],
  ['a bundle whose time has ended', { entitlements: [held({ consumed_bytes: '10', activated_at: hoursFromNow(-8 * 24) })] }],
  ['a bundle never started in time', { entitlements: [held({ start_by: hoursFromNow(-1) })] }],
  ['a refunded bundle', { entitlements: [held({ revoked_at: hoursFromNow(-1) })] }],
  ['an order never paid', { orders: [placed()] }],
  ['an order whose payment failed', { orders: [placed()], attempts: [{ state: 'failed' }, { state: 'reversed' }] }],
  ['a cancelled checkout', { orders: [placed()], attempts: [{ state: 'pending' }], safeToRequote: true }],
];
const somethingLeft: [string, GuestHolds][] = [
  ['a bundle not started yet', { entitlements: [held()] }],
  ['a running bundle with data left', { entitlements: [held({ consumed_bytes: '4999999999', activated_at: hoursFromNow(-24) })] }],
  ['a running bundle after a used-up one', { entitlements: [held({ consumed_bytes: '5000000000' }), held({ activated_at: hoursFromNow(-24) })] }],
  ['a running unlimited bundle', { v2: true, entitlements: [held({ allowance_type: 'time_only', byte_limit: null, consumed_bytes: '9000000000', activated_at: hoursFromNow(-24) })] }],
  ['a payment under way', { orders: [placed()], attempts: [{ state: 'failed' }, { state: 'pending' }] }],
  ['a cash code waiting for the agent', { cashCode: true }],
  ['a bundle list that cannot be read', { fails: '/api/access' }],
  ['an order list that cannot be read', { fails: '/api/orders' }],
  ['a payment that cannot be checked', { orders: [placed()], fails: `/api/orders/${orderId}/status` }],
];
for (const [outcome, cases] of [['opens the existing account', nothingLeft], ['asks first', somethingLeft]] as const)
  for (const [holding, holds] of cases) test(`signing in with ${holding} ${outcome}`, async ({ page }) => {
    expect(await signInAsGuest(page, holds)).toBe(outcome);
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
      await expect(scope.getByText('Staff sign-in is temporarily unavailable.')).toBeVisible();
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
      await expect(scope.getByText('Staff sign-in is temporarily unavailable.')).toBeVisible();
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
  await expect(page.getByRole('button', { name: 'My WiFi', exact: true })).toBeVisible();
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

for (const width of [320, 1280]) test(`a guest with a bundle left chooses between it and the account that already exists at ${width}px`, async ({ page, baseURL }) => {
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
  await expect(page.getByRole('status')).toHaveText('You bought a bundle here without signing in, and it cannot be moved to that account. Use it first, then sign in. If you sign in now, you lose it.');
  // The page asked before opening the account: the server was told nothing about giving the bundle up.
  expect(completions).toEqual([{ code: 'fixture', state }]);
  // Going back to the bundle comes first. Signing in anyway is the second choice.
  await expect(page.getByRole('main').getByRole('link')).toHaveText(['Back to my bundle', 'Sign in anyway']);
  const back = page.getByRole('link', { name: 'Back to my bundle', exact: true });
  await expect(back).toHaveAttribute('href', '/#usage');
  const open = page.getByRole('link', { name: 'Sign in anyway', exact: true });
  await expect(open).toBeInViewport();
  const colours = await Promise.all([back, open].map(link => link.evaluate(element => getComputedStyle(element).backgroundColor)));
  expect(colours[0]).not.toBe(colours[1]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // A failed start keeps the page usable and points to the ordinary sign-in.
  await open.click();
  await expect(page.getByText('Your account could not be opened from here. Return to PasoFi and choose Sign in.')).toBeVisible();
  await open.click();
  await expect(page).toHaveURL(authorize);
  // The ordinary sign-in never claims the guest session.
  expect(starts).toEqual([{ returnTo: '/#account' }, { returnTo: '/#account' }]);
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
    sessionStorage.setItem(key, note);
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
  expect(await page.evaluate(key => sessionStorage.getItem(key), existingNote)).toBeNull();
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
  await expect(page.getByRole('menuitem', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /staff/i })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Staff', exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);
});
