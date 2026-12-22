import { expect, test, type Page } from '@playwright/test';

const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', renewalKey = 'pamofi.guestSessionRenewedAt';
type Session = { guest?: boolean; signedOut?: boolean; renewalStatus?: number; holdRenewal?: boolean };
async function open(page: Page, session: Session) {
  const calls: { method: string; key?: string }[] = [];
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === '/api/session') {
      calls.push({ method: request.method(), key: request.headers()['idempotency-key'] });
      if (request.method() === 'POST') {
        if (session.holdRenewal) return;
        return session.renewalStatus ? json({ error: 'unavailable' }, session.renewalStatus) : json({ customerId });
      }
      return session.signedOut ? json({ error: 'not_authenticated' }, 401) : json({ customerId, ...(session.guest === undefined ? {} : { guest: session.guest }) });
    }
    if (path === '/api/bundles') return json({ products: [], candidate: false });
    if (path === '/api/access') return json({ customerId, entitlements: [], hasMore: false, nextOffset: null });
    return json({ error: 'not_found' }, 404);
  });
  await page.goto('/#account');
  await expect.poll(() => calls.some(call => call.method === 'GET')).toBe(true);
  return calls;
}
const settle = (page: Page) => page.waitForTimeout(400);
const posts = (calls: { method: string }[]) => calls.filter(call => call.method === 'POST');

test('a returning guest extends the session at most once a day, without a creation key', async ({ page }) => {
  const calls = await open(page, { guest: true });
  await expect.poll(() => posts(calls).length).toBe(1);
  expect(posts(calls)).toEqual([{ method: 'POST', key: undefined }]);
  await page.reload(); await settle(page);
  expect(posts(calls)).toHaveLength(1);
  await page.evaluate(key => localStorage.setItem(key, String(Date.now() - 86_400_001)), renewalKey);
  await page.reload();
  await expect.poll(() => posts(calls).length).toBe(2);
});

for (const [who, session] of Object.entries({ member: { guest: false }, 'signed-out browser': { signedOut: true }, 'service without a guest flag': {} })) {
  test(`no renewal is sent for a ${who}`, async ({ page }) => {
    const calls = await open(page, session); await page.reload(); await settle(page);
    expect(posts(calls)).toHaveLength(0);
    expect(await page.evaluate(key => localStorage.getItem(key), renewalKey)).toBeNull();
  });
}

test('a failed renewal is silent and is not repeated the same day', async ({ page }) => {
  const calls = await open(page, { guest: true, renewalStatus: 503 });
  await expect.poll(() => posts(calls).length).toBe(1);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.reload(); await settle(page);
  expect(posts(calls)).toHaveLength(1);
});

test('an account change in another tab drops a renewal still in flight', async ({ page, context }) => {
  const dropped: string[] = [];
  page.on('requestfailed', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/session') dropped.push(request.url()); });
  const calls = await open(page, { guest: true, holdRenewal: true });
  await expect.poll(() => posts(calls).length).toBe(1);
  const other = await context.newPage();
  await other.route('**/api/**', route => route.fulfill({ status: 404, json: { error: 'not_found' } }));
  await other.goto('/');
  const started = Date.now();
  await other.evaluate(() => new BroadcastChannel('pamofi.session').postMessage('signed_out'));
  await expect.poll(() => dropped.length).toBe(1);
  expect(Date.now() - started).toBeLessThan(3_000);
});
