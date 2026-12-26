import { expect, test, type Page } from '@playwright/test';

// A guest signs in with a login that already has a PasoFi account, from the
// Account screen through the return page (public/onesa-callback.js) and back.
// Two accounts are never merged, so the guest's own things decide what happens.
const guestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', memberId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const existingNote = 'pasofi-onesa-open-existing';
const capabilities = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: false, receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false };
const bundle = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 86400 };
const held = (startBy: number) => ({ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0',
  validity_seconds: 86400, activated_at: null, revoked_at: null, start_by: new Date(startBy).toISOString() });

async function guestWithAnAccount(page: Page, baseURL: string, entitlements: object[]) {
  const calls = { starts: [] as Record<string, unknown>[], completions: [] as Record<string, unknown>[], mutations: [] as string[], signedIn: false };
  await page.route('**/api/**', route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (path === '/api/onesa/start') {
      calls.starts.push(request.postDataJSON());
      // Every sign-in has its own state: 111…, 222…, 333…
      return route.fulfill({ json: { authorizationUrl: 'https://auth.example.invalid/authorize?state=' + String(calls.starts.length).repeat(43), expiresIn: 900 } });
    }
    if (path === '/api/onesa/complete') {
      const body = request.postDataJSON();
      calls.completions.push(body);
      // As the identity service answers: a claimed guest is refused unless the
      // browser said that nothing would be lost.
      if (calls.starts.at(-1)!.claimGuest === true && body.openExisting !== true) return route.fulfill({ status: 409, json: { error: 'guest_transfer_requires_review' } });
      calls.signedIn = true;
      return route.fulfill({ json: { authenticated: true, customerId: memberId, returnTo: '/#account' } });
    }
    const customerId = calls.signedIn ? memberId : guestId;
    // A guest session renews itself; that keeps the same guest.
    if (path === '/api/session' && request.method() !== 'DELETE') return route.fulfill({ json: { customerId, guest: !calls.signedIn } });
    if (request.method() !== 'GET') { calls.mutations.push(request.method() + ' ' + path); return route.fulfill({ status: 503, json: { error: 'unavailable' } }); }
    if (path === '/api/onesa/availability') return route.fulfill({ json: { origin: url.origin, signup: true } });
    if (path === '/api/access') return route.fulfill({ json: { customerId, entitlements: calls.signedIn ? [] : entitlements, hasMore: false, nextOffset: null } });
    if (path === '/api/orders') return route.fulfill({ json: { customerId, orders: [] } });
    if (path === '/api/capabilities') return route.fulfill({ json: capabilities });
    if (path === '/api/bundles') return route.fulfill({ json: { products: [bundle], candidate: false } });
    if (path === '/api/help') return route.fulfill({ json: { articles: [] } });
    return route.fulfill({ status: 404, json: { error: 'not_found' } });
  });
  // The sign-in page sends the browser straight back with a code.
  const callback = new URL('/onesa-callback.html?code=fixture&state=', baseURL).href;
  await page.route('https://auth.example.invalid/**', route => route.fulfill({ contentType: 'text/html',
    body: '<script>location.replace(' + JSON.stringify(callback) + '+new URLSearchParams(location.search).get("state"))</script>' }));
  return calls;
}
async function signIn(page: Page) {
  await page.goto('/#account');
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
}
const signedIn = (page: Page) => expect(page.getByRole('main').getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
const storedNote = (page: Page) => page.evaluate(key => sessionStorage.getItem(key), existingNote);

test('a guest with nothing left goes straight into the account that already exists', async ({ page, baseURL }) => {
  // The only bundle was not started in time.
  const calls = await guestWithAnAccount(page, baseURL!, [held(Date.now() - 3600_000)]);
  await signIn(page);
  await signedIn(page);
  await expect(page).toHaveURL(/\/#account$/);
  expect(calls.starts).toEqual([{ returnTo: '/#account', claimGuest: true }]);
  expect(calls.completions).toEqual([{ code: 'fixture', state: '1'.repeat(43), openExisting: true }]);
  expect(await storedNote(page)).toBeNull();
  expect(calls.mutations).toEqual([]);
});

test('a guest with a bundle goes back to it, or signs in anyway and leaves it behind', async ({ page, baseURL }) => {
  const calls = await guestWithAnAccount(page, baseURL!, [held(Date.now() + 86400_000)]);
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  expect(calls.completions).toEqual([{ code: 'fixture', state: '1'.repeat(43) }]);
  await page.getByRole('link', { name: 'Back to my bundle', exact: true }).click();
  await expect(page).toHaveURL(/\/#usage$/);
  await expect(page.getByRole('heading', { name: 'Your internet', exact: true })).toBeVisible();
  // Still the same guest: nothing was signed in, ended or given up.
  expect(calls.signedIn).toBe(false);
  expect(calls.mutations).toEqual([]);

  await signIn(page);
  await page.getByRole('link', { name: 'Sign in anyway', exact: true }).click();
  await signedIn(page);
  await expect(page).toHaveURL(/\/#account$/);
  // Signing in anyway is an ordinary sign-in. It neither claims the guest nor carries the note.
  expect(calls.starts).toEqual([{ returnTo: '/#account', claimGuest: true }, { returnTo: '/#account', claimGuest: true }, { returnTo: '/#account' }]);
  expect(calls.completions.slice(1)).toEqual([{ code: 'fixture', state: '2'.repeat(43) }, { code: 'fixture', state: '3'.repeat(43) }]);
  expect(await storedNote(page)).toBeNull();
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
    sessionStorage.setItem(key, state);
  }, { state, staff, key: existingNote });
  await page.goto('/onesa-callback.html?code=fixture&state=' + state);
  await expect(page.getByRole('heading', { name: staff ? 'Staff sign-in expired' : 'You already have a PasoFi account' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign in anyway', exact: true })).toHaveCount(staff ? 0 : 1);
  expect(completions).toEqual([staff ? { path: '/api/staff/onesa/complete', body: { code: 'fixture', state } }
    : { path: '/api/onesa/complete', body: { code: 'fixture', state, openExisting: true } }]);
  expect(await storedNote(page)).toBeNull();
});
