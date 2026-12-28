import { expect, test, type Page } from '@playwright/test';
import { usageSnapshot } from './usage-fixture';
import { voucherField } from './voucher-field';

// A guest signs in with a login that already has a PasoFi account, from the
// Account screen through the return page (public/onesa-callback.js) and back.
// Two accounts are never merged, so the guest's own things decide what happens.
const guestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', memberId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const existingNote = 'pasofi-onesa-open-existing';
const capabilities = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false };
const bundle = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 86400 };
const held = (startBy: number) => ({ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0',
  validity_seconds: 86400, activated_at: null, revoked_at: null, start_by: new Date(startBy).toISOString() });

// `left` is what the server says the guest can still use, whatever its bundle list shows.
// Every tab of the browser reaches the same service, so a purchase in one tab shows in the others.
async function guestWithAnAccount(page: Page, baseURL: string, entitlements: object[], left: string) {
  const calls = { starts: [] as Record<string, unknown>[], completions: [] as Record<string, unknown>[], mutations: [] as string[], signedIn: false, left, guest: true, sessionFails: false, holdSignIn: false };
  let tied = false;
  // As the identity service decides: a sign-in keeps the guest when the page knows
  // about one, or says that it could not tell. A page that says neither never does.
  const keepsGuest = (start: Record<string, unknown>) => start.leaveGuest !== true && (start.claimGuest === true || start.leaveGuest === false);
  await page.context().route('**/api/**', route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (path === '/api/onesa/start') {
      const start = request.postDataJSON();
      calls.starts.push(start);
      if (start.claimGuest === true && !calls.guest) return route.fulfill({ status: 409, json: { error: 'guest_session_changed' } });
      tied = keepsGuest(start) && calls.guest;
      // Every sign-in has its own state: 111…, 222…, 333…
      return route.fulfill({ json: { authorizationUrl: 'https://auth.example.invalid/authorize?state=' + String(calls.starts.length).repeat(43), expiresIn: 900 } });
    }
    if (path === '/api/onesa/complete') {
      const body = request.postDataJSON();
      calls.completions.push(body);
      // A guest that appeared after the start, for example in another tab, needs a new sign-in.
      if (!tied && keepsGuest(calls.starts.at(-1)!) && calls.guest) return route.fulfill({ status: 409, json: { error: 'guest_session_changed' } });
      // This login has an account already. That is refused unless the browser said that nothing would be lost.
      if (tied && body.openExisting !== true) return route.fulfill({ status: 409, json: { error: 'guest_transfer_requires_review' } });
      calls.signedIn = true;
      return route.fulfill({ json: { authenticated: true, customerId: memberId, returnTo: '/#account' } });
    }
    const customerId = calls.signedIn ? memberId : guestId;
    if (path === '/api/session' && calls.sessionFails) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    if (path === '/api/session' && !calls.guest && !calls.signedIn) {
      if (request.method() !== 'POST') return url.searchParams.get('restore') === '1' ? route.fulfill({ status: 204 }) : route.fulfill({ status: 401, json: { error: 'not_authenticated' } });
      calls.mutations.push('POST /api/session'); calls.guest = true;
    }
    // A guest session renews itself; that keeps the same guest.
    if (path === '/api/session' && request.method() !== 'DELETE') return route.fulfill({ json: { customerId, guest: !calls.signedIn } });
    if (path === '/api/vouchers/redeem') {
      calls.mutations.push(request.method() + ' ' + path); calls.left = bundle.byte_limit;
      return route.fulfill({ json: { entitlementId: held(0).id, replayed: false } });
    }
    if (request.method() !== 'GET') { calls.mutations.push(request.method() + ' ' + path); return route.fulfill({ status: 503, json: { error: 'unavailable' } }); }
    if (path === '/api/onesa/availability') return route.fulfill({ json: { origin: url.origin, signup: true } });
    if (path === '/api/access') return route.fulfill({ json: { customerId, entitlements: calls.signedIn ? [] : entitlements, hasMore: false, nextOffset: null } });
    if (path === '/api/usage') return route.fulfill({ json: usageSnapshot('0', { customerId, allowanceBytes: calls.signedIn ? '0' : calls.left }) });
    if (path === '/api/customer/invoices') return route.fulfill({ json: { invoices: [], hasMore: false, nextOffset: null } });
    if (path === '/api/orders') return route.fulfill({ json: { customerId, orders: [] } });
    if (path === '/api/capabilities') return route.fulfill({ json: capabilities });
    if (path === '/api/bundles') return route.fulfill({ json: { products: [bundle], candidate: false } });
    if (path === '/api/help') return route.fulfill({ json: { articles: [] } });
    return route.fulfill({ status: 404, json: { error: 'not_found' } });
  });
  // The sign-in page sends the browser straight back with a code, or waits for the customer.
  const callback = new URL('/onesa-callback.html?code=fixture&state=', baseURL).href;
  await page.context().route('https://auth.example.invalid/**', route => route.fulfill({ contentType: 'text/html',
    body: calls.holdSignIn ? '<a href="' + callback + new URL(route.request().url()).searchParams.get('state') + '">Continue fixture sign-in</a>'
      : '<script>location.replace(' + JSON.stringify(callback) + '+new URLSearchParams(location.search).get("state"))</script>' }));
  return calls;
}
async function signIn(page: Page) {
  await page.goto('/#account');
  await page.getByRole('main').getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
}
const signedIn = (page: Page) => expect(page.getByRole('main').getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
const storedNote = (page: Page) => page.evaluate(key => localStorage.getItem(key), existingNote);
const proceed = (page: Page) => page.getByRole('link', { name: 'Continue fixture sign-in', exact: true });
async function redeemVoucher(page: Page) {
  await (await voucherField(page)).fill('ABCD-EFGH-JKLM-NPQR');
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
}
async function redeemed(page: Page) {
  await expect(page).toHaveURL(/\/#usage$/);
  await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
}

test('a guest with nothing left goes straight into the account that already exists', async ({ page, baseURL }) => {
  // The only bundle was not started in time. The server decides that: by this phone's
  // clock, which is a day slow, the bundle could still be started.
  const calls = await guestWithAnAccount(page, baseURL!, [held(Date.now() - 3600_000)], '0');
  await page.addInitScript(() => { const now = Date.now; Date.now = () => now() - 86400_000; });
  await signIn(page);
  await signedIn(page);
  await expect(page).toHaveURL(/\/#account$/);
  expect(calls.starts).toEqual([{ returnTo: '/#account', claimGuest: true, signup: true }]);
  expect(calls.completions).toEqual([{ code: 'fixture', state: '1'.repeat(43), openExisting: true }]);
  expect(await storedNote(page)).toBeNull();
  expect(calls.mutations).toEqual([]);
});

test('a guest with a bundle goes back to it, or signs in anyway and leaves it behind', async ({ page, baseURL }) => {
  const calls = await guestWithAnAccount(page, baseURL!, [held(Date.now() + 86400_000)], bundle.byte_limit);
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  expect(calls.completions).toEqual([{ code: 'fixture', state: '1'.repeat(43) }]);
  // They have an account, so the account button opens sign-in from now on.
  expect(await page.evaluate(() => localStorage.getItem('pasofi.accountKnown'))).toBe('1');
  await page.getByRole('link', { name: 'Back to my purchase', exact: true }).click();
  await expect(page).toHaveURL(/\/#wifi$/);
  await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi', exact: true })).toBeVisible();
  await page.goto('/#usage');
  await expect(page.getByRole('heading', { name: 'Your usage', exact: true })).toBeVisible();
  await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
  await expect(page.locator(`[data-entitlement-id="${held(0).id}"]`)).toBeVisible();
  // Still the same guest: nothing was signed in, ended or given up.
  expect(calls.signedIn).toBe(false);
  expect(calls.mutations).toEqual([]);

  await signIn(page);
  await page.getByRole('link', { name: 'Sign in anyway', exact: true }).click();
  await signedIn(page);
  await expect(page).toHaveURL(/\/#account$/);
  // Signing in anyway tells the service that the guest is left behind, and carries no note.
  expect(calls.starts).toEqual([{ returnTo: '/#account', claimGuest: true, signup: true }, { returnTo: '/#account', claimGuest: true }, { returnTo: '/#account', leaveGuest: true }]);
  expect(calls.completions.slice(1)).toEqual([{ code: 'fixture', state: '2'.repeat(43) }, { code: 'fixture', state: '3'.repeat(43) }]);
  expect(await storedNote(page)).toBeNull();
  expect(calls.mutations).toEqual([]);
});

test('something bought in another tab while the sign-in page is open brings the question back', async ({ page, context, baseURL }) => {
  const calls = await guestWithAnAccount(page, baseURL!, [], '0');
  calls.holdSignIn = true;
  await signIn(page);
  await expect(proceed(page)).toBeVisible();

  // Nothing was left when the sign-in started, so the note is there until the voucher is redeemed.
  const other = await context.newPage();
  await other.goto('/#voucher');
  expect(await storedNote(other)).toBe('1'.repeat(43));
  await redeemVoucher(other);
  await redeemed(other);
  expect(await storedNote(other)).toBeNull();
  await other.close();

  await proceed(page).click();
  await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  expect(calls.starts).toEqual([{ returnTo: '/#account', claimGuest: true, signup: true }]);
  expect(calls.completions).toEqual([{ code: 'fixture', state: '1'.repeat(43) }]);
  expect(calls.signedIn).toBe(false);
  expect(calls.mutations).toEqual(['POST /api/vouchers/redeem']);
});

test('a visitor who becomes a guest in another tab during the sign-in signs in again and keeps the bundle', async ({ page, context, baseURL }) => {
  const calls = await guestWithAnAccount(page, baseURL!, [held(Date.now() + 86400_000)], '0');
  // Nothing was ever bought in this browser, so it has no session at all.
  calls.guest = false; calls.holdSignIn = true;
  await signIn(page);
  await expect(proceed(page)).toBeVisible();
  expect(calls.starts).toEqual([{ returnTo: '/#account', leaveGuest: false, signup: true }]);

  const other = await context.newPage();
  await other.goto('/#voucher');
  await redeemVoucher(other);
  await redeemed(other);
  await other.close();

  // Finishing this sign-in would take the browser away from the new bundle.
  await proceed(page).click();
  await expect(page.getByRole('heading', { name: 'Please sign in again', exact: true })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('Something changed on this device while you were signing in. Nothing is lost. Return to PasoFi and sign in once more.');
  await expect(page.getByRole('main').getByRole('link')).toHaveText(['Return to PasoFi']);
  expect(calls.signedIn).toBe(false);
  await page.getByRole('link', { name: 'Return to PasoFi', exact: true }).click();
  await expect(page).toHaveURL(/\/#account$/);
  await expect(page.getByText('If you bought something here, sign up to keep it.', { exact: true })).toBeVisible();

  // The second sign-in knows about the guest, and asks before anything is given up.
  await signIn(page);
  await proceed(page).click();
  await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to my purchase', exact: true }).click();
  await expect(page).toHaveURL(/\/#wifi$/);
  await page.goto('/#usage'); await redeemed(page);
  await expect(page.locator(`[data-entitlement-id="${held(0).id}"]`)).toBeVisible();
  expect(calls.starts.slice(1)).toEqual([{ returnTo: '/#account', claimGuest: true, signup: true }]);
  expect(calls.completions).toEqual([{ code: 'fixture', state: '1'.repeat(43) }, { code: 'fixture', state: '2'.repeat(43) }]);
  expect(calls.signedIn).toBe(false);
  expect(calls.mutations).toEqual(['POST /api/session', 'POST /api/vouchers/redeem']);
});

test('a sign-in started while the session cannot be checked still asks before anything is given up', async ({ page, baseURL }) => {
  const calls = await guestWithAnAccount(page, baseURL!, [held(Date.now() + 86400_000)], bundle.byte_limit);
  // A note left by an earlier sign-in is removed too.
  await page.goto('/favicon.svg');
  await page.evaluate(([key, note]) => localStorage.setItem(key, note), [existingNote, '1'.repeat(43)]);
  calls.sessionFails = true;
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  // The page could not tell whether there is a guest, and says so; the service knows.
  expect(calls.starts).toEqual([{ returnTo: '/#account', leaveGuest: false, signup: true }]);
  expect(calls.completions).toEqual([{ code: 'fixture', state: '1'.repeat(43) }]);
  expect(await storedNote(page)).toBeNull();
  calls.sessionFails = false;
  await page.getByRole('link', { name: 'Back to my purchase', exact: true }).click();
  await expect(page).toHaveURL(/\/#wifi$/);
  await page.goto('/#usage');
  await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
  expect(calls.signedIn).toBe(false);
  expect(calls.mutations).toEqual([]);
});

for (const staff of [false, true]) test(staff ? 'a staff sign-in never carries the note' : 'the choice still appears when an older service ignores the note', async ({ page }) => {
  const state = 'n'.repeat(43), completions: { path: string; body: unknown }[] = [];
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.endsWith('/onesa/complete')) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    completions.push({ path, body: route.request().postDataJSON() });
    return staff ? route.fulfill({ status: 401, json: { error: 'staff_sign_in_expired' } }) : route.fulfill({ status: 409, json: { error: 'guest_transfer_requires_review' } });
  });
  await page.goto('/favicon.svg');
  await page.evaluate(({ state, staff, key }) => {
    sessionStorage.setItem('pasofi-onesa-flow:' + state, JSON.stringify({ staff, returnTo: staff ? '/admin' : '/#account', expires: Date.now() + 300_000 }));
    localStorage.setItem(key, state);
  }, { state, staff, key: existingNote });
  await page.goto('/onesa-callback.html?code=fixture&state=' + state);
  await expect(page.getByRole('heading', { name: staff ? 'Staff sign-in expired' : 'You already have a PasoFi account' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign in anyway', exact: true })).toHaveCount(staff ? 0 : 1);
  expect(completions).toEqual([staff ? { path: '/api/staff/onesa/complete', body: { code: 'fixture', state } }
    : { path: '/api/onesa/complete', body: { code: 'fixture', state, openExisting: true } }]);
  expect(await storedNote(page)).toBeNull();
});
