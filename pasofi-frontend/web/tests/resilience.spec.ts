import { test, expect, type Page, type Route } from '@playwright/test';

const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const orderId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const bundle = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
const order = () => ({ id: orderId, bundle_id: 'flex', price_minor: 100, currency: 'USD', status: 'awaiting_payment', quote_expires_at: new Date(Date.now() + 900_000).toISOString() });
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body && typeof body === 'object' && ('entitlements' in body || 'orders' in body) ? { customerId, ...body } : body) });
async function mockApi(page: Page, handle?: (route: Route, path: string) => Promise<boolean>) {
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (await handle?.(route, path)) return;
    if (path === '/api/bundles') return json(route, { products: [bundle], candidate: true });
    if (path === '/api/help') return json(route, { articles: [{ question: 'What data counts?', answer: 'Uploads and downloads both count.' }, { question: 'How do I sign out?', answer: 'Open Account and choose Sign out.' }] });
    if (path === '/api/session') return json(route, { customerId });
    if (path === '/api/orders') return json(route, { orders: [] });
    if (path === '/api/access') return json(route, { entitlements: [], hasMore: false, nextOffset: null });
    return json(route, { error: 'unexpected_request' }, 500);
  });
}

test('malformed catalogue recovers with Retry and an unpublished catalogue has an explicit empty state', async ({ page }) => {
  let broken = true, empty = false;
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await mockApi(page, async (route, path) => {
    if (path !== '/api/bundles') return false;
    await json(route, broken ? { products: null } : { products: empty ? [] : [bundle], candidate: true }); return true;
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Retry bundles' })).toBeVisible();
  broken = false;
  await page.getByRole('button', { name: 'Retry bundles' }).click();
  await expect(page.getByRole('button', { name: 'Try 5 GB for 7 days demo bundle' })).toBeEnabled();
  empty = true; await page.reload();
  await expect(page.getByText('No bundles are published yet. Check back when PasoFi launches.')).toBeVisible();
  expect(errors).toEqual([]);
});

for (const told of [true, false]) test(`a bundle list that was lost comes back by itself ${told ? 'as soon as the phone is online again' : 'although the phone never says that it was offline'}`, async ({ page }) => {
  await page.clock.install(); let down = true, reads = 0;
  await mockApi(page, async (route, path) => {
    if (path !== '/api/bundles') return false;
    reads++; await (down ? route.abort('failed') : json(route, { products: [bundle], candidate: true })); return true;
  });
  await page.goto('/'); const retry = page.getByRole('button', { name: 'Retry bundles' }), buy = page.getByRole('button', { name: 'Try 5 GB for 7 days demo bundle' });
  await expect(async () => { await page.clock.runFor(1_000); await expect(retry).toBeVisible({ timeout: 200 }); }).toPass({ timeout: 15_000 });
  // While the line is away it is asked for now and then, without the page flickering.
  const before = reads, button = await retry.elementHandle(); await page.clock.runFor(21_000); await expect.poll(() => reads).toBe(before + 1);
  await expect(retry).toBeVisible(); expect(await button!.evaluate(element => element.isConnected)).toBe(true);
  down = false; await (told ? page.evaluate(() => dispatchEvent(new Event('online'))) : page.clock.runFor(21_000));
  await expect(buy).toBeEnabled(); await expect(retry).toHaveCount(0);
  // With a good list nobody is asked any more.
  const good = reads; await page.clock.runFor(60_000); expect(reads).toBe(good);
});

test('read-only help searches reviewed answers and never sends the typed question', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => { if (request.url().includes('/api/')) requests.push(request.url()); });
  await mockApi(page); await page.goto('/');
  await page.getByRole('banner').getByRole('button', { name: 'Help', exact: true }).click();
  await page.getByLabel('Find a quick answer').fill('uploads');
  await expect(page.locator('summary').filter({ hasText: 'What data counts?' })).toBeVisible();
  await expect(page.locator('summary').filter({ hasText: 'How do I sign out?' })).toHaveCount(0);
  await page.getByLabel('Find a quick answer').fill('secret-not-to-transmit');
  await expect(page.getByText(/No reviewed answer matches/)).toBeVisible();
  expect(requests.some(url => url.includes('secret-not-to-transmit') || url.includes('uploads'))).toBe(false);
});

test('a lost create-order response keeps the same idempotency key across reload', async ({ page }) => {
  const keys: string[] = [], created = order();
  let drop = true;
  await mockApi(page, async (route, path) => {
    if (path !== '/api/orders') return false;
    if (route.request().method() === 'POST') {
      keys.push(route.request().headers()['idempotency-key']);
      if (drop) { drop = false; await route.abort('failed'); }
      else await json(route, { order: created });
    } else await json(route, { orders: keys.length ? [created] : [] });
    return true;
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Try 5 GB for 7 days demo bundle' }).click();
  await page.getByRole('button', { name: 'Create demo order' }).click();
  await expect(page.getByRole('alert')).toContainText('response could not be verified');
  await page.reload();
  await page.getByRole('button', { name: 'Try 5 GB for 7 days demo bundle' }).click();
  await page.getByRole('button', { name: 'Resume demo order' }).click();
  await expect(page.getByRole('heading', { name: 'Awaiting simulated payment' })).toBeVisible();
  expect(keys).toHaveLength(2); expect(new Set(keys).size).toBe(1);
});

test('a finished sign-in cannot claim success when the browser rejects or swaps the new session', async ({ page }) => {
  const state = 'r'.repeat(43), other = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  await page.addInitScript(state => sessionStorage.setItem('pasofi-onesa-flow:' + state,
    JSON.stringify({ staff: false, returnTo: '/#account', expires: Date.now() + 300_000 })), state);
  let answer: { status: number; body: unknown } = { status: 401, body: { error: 'not_authenticated' } };
  let completions = 0;
  await mockApi(page, async (route, path) => {
    if (path === '/api/onesa/complete') { completions++; await json(route, { authenticated: true, customerId: other, returnTo: '/#account' }); return true; }
    if (path === '/api/session') { await json(route, answer.body, answer.status); return true; }
    return false;
  });
  // The cookie was not kept, then another account answers for it.
  for (const next of [answer, { status: 200, body: { customerId } }]) {
    answer = next;
    await page.goto('/onesa-callback.html?code=fixture&state=' + state);
    await expect(page.getByRole('heading', { name: 'Sign-in could not be confirmed' })).toBeVisible();
    await expect(page.getByRole('status')).toHaveText('Return to PasoFi and open Account. If you are not signed in, try again.');
    await expect(page.getByRole('link', { name: 'Return to PasoFi', exact: true })).toHaveAttribute('href', '/#account');
    await expect(page).toHaveURL(/\/onesa-callback\.html$/);
  }
  // The same answer is accepted once it belongs to the account that signed in.
  answer = { status: 200, body: { customerId: other, guest: false } };
  await page.goto('/onesa-callback.html?code=fixture&state=' + state);
  await expect(page).toHaveURL(/\/#account$/);
  expect(completions).toBe(3);
});

test('expired quotes cannot be confirmed and stale sessions do not silently create an empty account', async ({ page }) => {
  let expiredSession = false, createdSessions = 0;
  const expired = { ...order(), quote_expires_at: new Date(Date.now() - 1_000).toISOString() };
  await mockApi(page, async (route, path) => {
    if (path === '/api/session') {
      if (route.request().method() === 'POST') createdSessions++;
      await json(route, expiredSession ? { error: 'not_authenticated' } : { customerId }, expiredSession ? 401 : 200); return true;
    }
    if (path === '/api/orders') { await json(route, { orders: [expired] }); return true; }
    return false;
  });
  await page.goto('/'); await page.getByRole('button', { name: 'My demo access' }).click();
  await expect(page.getByText('Quote expired · not paid')).toBeVisible();
  await page.getByRole('button', { name: 'Check this order' }).click();
  await expect(page.getByRole('button', { name: 'Confirm simulation' })).toHaveCount(0);
  expiredSession = true; await page.getByRole('button', { name: 'Check order' }).click();
  await expect(page.getByRole('alert')).toContainText('session has changed or expired');
  expect(createdSessions).toBe(0);
});

test('access pagination keeps current bundles and loads additional history once', async ({ page }) => {
  const offsets: string[] = [];
  const entitlement = { id: orderId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: null, revoked_at: null, start_by: new Date(Date.now() + 86400_000).toISOString() };
  await mockApi(page, async (route, path) => {
    if (path !== '/api/access') return false;
    const offset = new URL(route.request().url()).searchParams.get('offset') ?? '0'; offsets.push(offset);
    await json(route, { entitlements: [{ ...entitlement, id: offset === '0' ? orderId : 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', bundle_id: offset === '0' ? 'flex' : 'week' }], hasMore: offset === '0', nextOffset: offset === '0' ? 1 : null }); return true;
  });
  await page.goto('/'); await page.getByRole('button', { name: 'My demo access' }).click();
  await page.getByRole('button', { name: 'Show more bundles' }).click();
  await expect(page.getByText('FLEX · 5 GB', { exact: true })).toBeVisible();
  await expect(page.getByText('WEEK · 5 GB', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show more bundles' })).toHaveCount(0);
  expect(offsets.filter(offset => offset === '1')).toHaveLength(1);
});

test('failed signout preserves the account view; successful signout clears only PasoFi secrets', async ({ page }) => {
  let fail = true;
  await mockApi(page, async (route, path) => {
    if (path !== '/api/session' || route.request().method() !== 'DELETE') return false;
    if (fail) await json(route, { error: 'identity_unavailable' }, 503);
    else await route.fulfill({ status: 204 });
    return true;
  });
  await page.goto('/'); await page.getByRole('button', { name: 'My demo access' }).click();
  await page.evaluate(() => { sessionStorage.setItem('pamofi.orderRetry:test', 'private'); sessionStorage.setItem('unrelated.preference', 'keep'); });
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Sign out could not be completed');
  expect(await page.evaluate(() => sessionStorage.getItem('pamofi.orderRetry:test'))).toBe('private');
  await expect(page.getByRole('heading', { name: 'Your demo access' })).toBeVisible();
  fail = false; await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByText('Signed out of this device.', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Your demo access' })).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('pamofi.orderRetry:test'))).toBeNull();
  expect(await page.evaluate(() => sessionStorage.getItem('unrelated.preference'))).toBe('keep');
});

test('a lost confirmation can be checked without trapping future purchases on the old order', async ({ page }) => {
  let current = order();
  await mockApi(page, async (route, path) => {
    if (path === '/api/orders') { await json(route, route.request().method() === 'POST' ? { order: current } : { orders: [current] }); return true; }
    if (path.endsWith('/demo-confirm')) { current = { ...current, status: 'payment_confirmed' }; await route.abort('failed'); return true; }
    return false;
  });
  await page.goto('/'); await page.getByRole('button', { name: 'Try 5 GB for 7 days demo bundle' }).click();
  await page.getByRole('button', { name: 'Create demo order' }).click();
  await page.getByRole('button', { name: 'Confirm simulation' }).click();
  await expect(page.getByRole('alert')).toContainText('Confirmation could not be verified');
  await page.getByRole('button', { name: 'Check order' }).click();
  await expect(page.getByRole('heading', { name: 'Simulated payment confirmed' })).toBeVisible();
  await page.getByRole('button', { name: 'Close demo purchase' }).click();
  await page.getByRole('button', { name: 'Try 5 GB for 7 days demo bundle' }).click();
  await expect(page.getByRole('button', { name: 'Create demo order' })).toBeVisible();
});

test('a demo order is never placed on a different account when cross-tab messaging is unavailable', async ({ page }) => {
  let changed = false, mutations = 0;
  await page.addInitScript(() => { Object.defineProperty(window, 'BroadcastChannel', { value: undefined }); });
  await mockApi(page, async (route, path) => {
    if (path === '/api/session') { await json(route, { customerId: changed ? 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' : customerId }); return true; }
    if (path === '/api/orders' && route.request().method() === 'POST') { mutations++; await json(route, { order: order() }); return true; }
    return false;
  });
  await page.goto('/'); await page.getByRole('button', { name: 'Try 5 GB for 7 days demo bundle' }).click();
  await expect(page.getByRole('button', { name: 'Create demo order' })).toBeEnabled();
  changed = true;
  await page.getByRole('button', { name: 'Create demo order' }).click();
  await expect(page.getByRole('alert')).toHaveText('Your session has changed or expired. Close this view and start again.');
  await expect(page.getByRole('button', { name: 'Create demo order' })).toHaveCount(0);
  expect(mutations).toBe(0);
});

test('opening access without a session does not silently create a replacement account', async ({ page }) => {
  let creations = 0;
  await mockApi(page, async (route, path) => {
    if (path !== '/api/session') return false;
    if (route.request().method() === 'POST') creations++;
    await json(route, { error: 'not_authenticated' }, 401); return true;
  });
  await page.goto('/'); await page.getByRole('button', { name: 'My demo access' }).click();
  await expect(page.getByRole('alert')).toContainText('There is no active demo session');
  await expect(page.getByRole('button', { name: 'Try again', exact: true })).toHaveCount(0);
  expect(creations).toBe(0);
});

test('catalogue and session requests work without newer AbortSignal static methods', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
    Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true });
  });
  await mockApi(page, async (route, path) => {
    if (path !== '/api/orders' || route.request().method() !== 'POST') return false;
    await json(route, { order: order() }); return true;
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Try 5 GB for 7 days demo bundle' }).click();
  await page.getByRole('button', { name: 'Create demo order' }).click();
  await expect(page.getByRole('heading', { name: 'Awaiting simulated payment' })).toBeVisible();
});


test('bundle and help links can be revisited with browser history and opened directly', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Help', exact: true }).click();
  await expect(page).toHaveURL(/#help$/);
  await expect(page.getByRole('heading', { name: 'Here to help.' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Find your fit.' })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('heading', { name: 'Here to help.' })).toBeVisible();
  await page.goto('/#bundles');
  await expect(page.getByRole('heading', { name: 'Find your fit.' })).toBeVisible();
  await page.goto('/#help');
  await expect(page.getByRole('heading', { name: 'Here to help.' })).toBeVisible();
});

test('service banner reflects disabled, demo and unavailable capabilities without claiming purchases are live', async ({ page }) => {
  let state: 'disabled' | 'demo' | 'unavailable' = 'disabled';
  await mockApi(page, async (route, path) => {
    if (path !== '/api/capabilities') return false;
    if (state === 'unavailable') await json(route, { error: 'unavailable' }, 503);
    else await json(route, { demo: state === 'demo', staffSales: false, networkAccess: false });
    return true;
  });
  await page.goto('/#bundles');
  await expect(page.locator('.demo')).toContainText('SERVICE IN PREPARATION');
  await expect(page.locator('.demo')).toContainText('Purchases and connections are not yet available');
  state = 'demo'; await page.reload();
  await expect(page.locator('.demo')).toContainText('DEMONSTRATION');
  state = 'unavailable'; await page.reload();
  await expect(page.locator('.demo')).toContainText('SERVICE STATUS UNAVAILABLE');
});
