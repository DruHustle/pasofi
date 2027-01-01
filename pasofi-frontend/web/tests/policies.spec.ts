import { accountActivity, purchaseContext } from './customer-contract-fixture';
import { test, expect, type Route } from '@playwright/test';
import { usageSnapshot, usageCustomerId } from './usage-fixture';

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

for (const width of [320, 390, 1280]) {
  test(`public policies stay readable without the API at ${width}px`, async ({ page }, testInfo) => {
    const mutations: string[] = [];
    await page.route('**/api/**', route => {
      if (route.request().method() !== 'GET') mutations.push(route.request().url());
      return json(route, { error: 'unavailable' }, 503);
    });
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/connect#terms');
    const policy = page.locator('.pasofi-policy-page');
    await expect(policy.getByRole('heading', { name: 'Service terms', exact: true })).toBeVisible();
    await expect(policy.getByText('Operated by Onesa', { exact: true })).toBeVisible();
    await expect(policy.getByText('3964 98th Crescent Kuwadzana 5', { exact: true })).toBeVisible();
    await expect(policy.getByText('Version 1.5 · Updated 2 January 2027', { exact: true })).toBeVisible();
    const refund = policy.locator('summary').filter({ hasText: 'Refunds, failed connections and complaints' });
    await refund.focus(); await page.keyboard.press('Enter');
    await expect(policy.getByText('A request is not automatic approval', { exact: false })).toBeVisible();
    await expect(policy.getByText('returned through Stripe to the original card or wallet', { exact: false })).toBeVisible();
    await policy.locator('summary').filter({ hasText: 'Paying by card' }).click();
    await expect(policy.getByText('PasoFi never receives your full card number or security code', { exact: false })).toBeVisible();
    await expect(policy.getByText('reopen the same order instead of starting a new purchase', { exact: false })).toBeVisible();
    await expect(policy.getByRole('link', { name: 'Submit a POTRAZ complaint (opens a new tab)', exact: true })).toHaveAttribute('href', 'https://www.potraz.gov.zw/?page_id=987');
    await expect(policy).not.toContainText('finalized before service launch');
    await expect(policy.getByText('Sign in with the same account to use it on another device', { exact: false })).toHaveCount(1);
    await expect(policy.getByText('Each bundle says how many phones can be online at once. Where it says nothing, it is one. A laptop or tablet counts as a phone.', { exact: false })).toHaveCount(1);
    await expect(policy).not.toContainText(/one (active )?(hotspot )?connection/i);
    await expect(policy).not.toContainText(/recovery key|account reference|recovery details/i);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`terms-${width}.png`), fullPage: true });
    await page.getByRole('link', { name: 'Privacy', exact: true }).click();
    await expect(policy.getByRole('heading', { name: 'Privacy information', exact: true })).toBeVisible();
    await policy.getByText('Who receives information and where', { exact: true }).click();
    await expect(policy.getByText('Frankfurt, Germany', { exact: false })).toBeVisible();
    await expect(policy.getByText('Amsterdam, Netherlands', { exact: false })).toBeVisible();
    await expect(policy.getByText('Stripe processes your card or wallet details', { exact: false })).toBeVisible();
    await expect(policy.getByText('Sign in to keep your purchases.', { exact: false })).toHaveCount(1);
    await expect(policy.getByText('sign-in and device records', { exact: false })).toHaveCount(1);
    await expect(policy.getByText('while your account or purchases remain active', { exact: false })).toHaveCount(1);
    await expect(policy.getByText('only to bring your own bundle back online by itself and to count how many phones use it at once. It cannot open your account or buy anything. We delete it 30 days after the phone’s last connection. It also stops when you sign out on that phone, when you take your other phones offline, when nobody is signed in with that bundle any more, or when you delete your account. A connection that is running then ends by itself within 24 hours. After you tap Disconnect, the phone does not come back by itself; it stays offline until someone taps Connect on it.', { exact: false })).toHaveCount(1);
    // Another window or phone can still be signed in with the same bundle, so signing out here promises nothing about this phone.
    await expect(policy.getByText('Signing out ends the current session; it does not erase your account, purchases or usage history.', { exact: false })).toHaveCount(1);
    await expect(policy).not.toContainText(/no longer recognises this phone|stops working when you sign out/);
    await expect(policy).not.toContainText(/recovery key|account reference|recovery details/i);
    await page.reload();
    await expect(policy.getByRole('heading', { name: 'Privacy information', exact: true })).toBeVisible();
    expect(mutations).toEqual([]);
  });
}

test('reading inline policies preserves a saved cash request and its safe retry', async ({ page }) => {
  const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', pairingId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const attempts: { key: string; payload: unknown }[] = [];
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true, deliverySms: false, networkAccess: false, mobileCookies: false });
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '10000000000', validity_seconds: 604800 }], candidate: false });
    if (path === '/api/sites') return json(route, { sites: [{ id: siteId, name: 'Test location' }], purchaseContext: purchaseContext([{ id: siteId, name: 'Test location' }]) });
    if (path === '/api/network/session') return json(route, { customerId: usageCustomerId, session: null, purchaseContext: purchaseContext([{ id: siteId, name: 'Test location' }]) });
    if (path === '/api/session') return json(route, { customerId: usageCustomerId });
    if (path === '/api/usage' && new URL(route.request().url()).searchParams.get('view') === 'activity') return json(route, accountActivity(usageCustomerId));
    if (path === '/api/usage') return json(route, usageSnapshot());
    if (path === '/api/access') return json(route, { customerId: usageCustomerId, entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/receipt-pairings' && route.request().method() === 'POST') {
      attempts.push({ key: route.request().headers()['idempotency-key'], payload: route.request().postDataJSON() });
      if (attempts.length === 1) return route.abort('failed');
      return json(route, { pairing: { id: pairingId, code: 'ABCD234567', expiresAt: new Date(Date.now() + 600_000).toISOString(), status: 'pending' } });
    }
    if (path === `/api/receipt-pairings/${pairingId}`) return json(route, { status: 'pending' });
    return json(route, { error: 'unexpected_request' }, 500);
  });
  await page.goto('/#receipt?bundle=flex');
  await page.getByRole('button', { name: 'Get a code for the agent', exact: false }).click();
  await expect(page.getByText('We could not get your code. Do not pay yet. Check your connection and try again.', { exact: true })).toBeVisible();
  const saved = await page.evaluate(() => JSON.stringify(sessionStorage));
  const notice = page.locator('.pasofi-policy-notice');
  await notice.locator(':scope > summary').click();
  await notice.getByText('Read service terms and refunds', { exact: true }).click();
  await notice.getByText('Refunds, failed connections and complaints', { exact: true }).click();
  await expect(notice.getByText('Approval is not proof of payout.', { exact: false })).toBeVisible();
  expect(attempts).toHaveLength(1);
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).toBe(saved);
  await expect(page).toHaveURL(/#receipt\?bundle=flex$/);
  await notice.locator(':scope > summary').click();
  await page.getByRole('button', { name: 'Get my code again', exact: false }).click();
  await expect(page.getByText('ABCD234567', { exact: true })).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
});

test('help retains a local policy and complaint route when help articles fail', async ({ page }) => {
  await page.route('**/api/**', route => json(route, { error: 'unavailable' }, 503));
  await page.goto('/#help');
  await expect(page.getByText('Help is temporarily unavailable.', { exact: true })).toBeVisible();
  await page.locator('.pf-faq').getByText('How do I request access, correction or deletion of my information?', { exact: true }).click();
  await expect(page.locator('.pf-faq').getByText('Requests are handled manually', { exact: false })).toBeVisible();
  const notice = page.locator('.pasofi-policy-notice');
  await notice.locator(':scope > summary').click();
  await notice.getByText('Read privacy information', { exact: true }).click();
  await notice.getByText('Your requests and complaints', { exact: true }).click();
  await expect(notice.getByText('Requests are reviewed manually', { exact: false })).toBeVisible();
  await expect(notice.getByRole('link', { name: '+263 715 092 221', exact: true })).toHaveAttribute('href', 'tel:+263715092221');
});

test('Help tells customers who showed an agent their own code where the voucher code is', async ({ page }) => {
  await page.route('**/api/**', route => json(route, { error: 'unavailable' }, 503));
  await page.goto('/#help');
  await page.getByLabel('Find a quick answer').fill('usage page');
  const faq = page.locator('.pf-faq');
  await faq.getByText('I lost the connection, or my bundle is gone from my phone. How do I get it back?', { exact: true }).click();
  await expect(faq.getByText('If an agent used a code from your phone to sell you the bundle, your voucher code is on your Usage page, and the agent can show it to you from your receipt.', { exact: false })).toBeVisible();
});

test('iPhone Wi-Fi answers stay in help when help articles fail', async ({ page }) => {
  await page.route('**/api/**', route => json(route, { error: 'unavailable' }, 503));
  await page.goto('/#help');
  await expect(page.getByText('Policy and iPhone Wi-Fi answers are available below.', { exact: true })).toBeVisible();
  const faq = page.locator('.pf-faq');
  await page.getByLabel('Find a quick answer').fill('private relay');
  await faq.getByText('Connect now does not open on my iPhone, or it mentions iCloud Private Relay. What do I do?', { exact: true }).click();
  await expect(faq.getByText('Turn off Private Relay for PasoFi: open Settings › Wi-Fi, tap ⓘ next to PasoFi and turn off Limit IP Address Tracking', { exact: false })).toBeVisible();
  await expect(faq.getByText('tap Use Without Private Relay, which does the same', { exact: false })).toBeVisible();
  await page.getByLabel('Find a quick answer').fill('forget');
  await faq.getByText('My welcome time ended and my iPhone says it is not connected. What do I do?', { exact: true }).click();
  await expect(faq.getByText('tap Forget This Network, then join PasoFi again', { exact: false })).toBeVisible();
});

test('frontend policy answers supersede older API copy and searches stay local', async ({ page }) => {
  const requests: string[] = [];
  await page.route('**/api/**', route => {
    requests.push(route.request().url());
    if (new URL(route.request().url()).pathname === '/api/help') return json(route, { articles: [
      { id: 'bundle-start', question: 'An older start question', answer: 'Outdated policy text must not be shown.' },
      { question: 'Will my bundle renew automatically?', answer: 'An older answer must not be shown.' },
      { question: 'I forgot my password. What do I do?', answer: 'Open Account and choose Forgot password.' },
    ] });
    return json(route, { error: 'unavailable' }, 503);
  });
  await page.goto('/#help');
  await expect(page.locator('.pf-faq').getByText('I forgot my password. What do I do?', { exact: true })).toBeVisible();
  await expect(page.locator('.pf-faq')).not.toContainText('An older');
  await page.getByLabel('Find a quick answer').fill('refund');
  await expect(page.locator('.pf-faq').getByText('How do I request a cash refund or report a connection problem?', { exact: true })).toBeVisible();
  await expect(page.locator('.pf-faq').getByText('I forgot my password. What do I do?', { exact: true })).toHaveCount(0);
  expect(requests.some(url => url.includes('refund'))).toBe(false);
});
