import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { paidPhone, waiting } from './paid-phone';
import { usageSnapshot } from './usage-fixture';

// Synthetic evidence only, and made-up codes. The service hands a customer the voucher code of an unfinished
// bundle under `returnCode`. Whoever paid in cash never saw that code, and it is the way back to the bundle.
const customerId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', code = 'ABCD-EFGH-JKLM-NPQR', later = 'STUV-WXYZ-2345-6789';
const first = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1', second = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2';
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const inDays = (days: number) => new Date(Date.now() + days * 86400_000).toISOString();
const bundle = (id: string, returnCode?: string, more: object = {}) => ({ id, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, purchased_at: inDays(-1), activated_at: null, revoked_at: null, start_by: inDays(30), ...returnCode && { returnCode }, ...more });
type Bundle = ReturnType<typeof bundle>;

async function phone(page: Page, { guest = true, bundles = [] as Bundle[], vouchers = true } = {}) {
  await page.setViewportSize({ width: 390, height: 760 });
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname.replace('/api/v2/', '/api/');
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'production', paymentCheckout: false, vouchers, receiptPairing: true, agentCashPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 500, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }], candidate: false });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/network/sites') return json(route, { accessPoints: [] });
    if (path === '/api/session') return json(route, { customerId, guest, email: guest ? undefined : 'customer@example.invalid' });
    if (path === '/api/recovery/status') return json(route, { configured: false });
    if (path === '/api/orders') return json(route, { customerId, orders: [] });
    if (path === '/api/customer/invoices') return json(route, { invoices: [], hasMore: false, nextOffset: null });
    if (path === '/api/access') return json(route, { customerId, entitlements: bundles, hasMore: false, nextOffset: null });
    if (path === '/api/usage') return json(route, usageSnapshot('0', { customerId, allowanceBytes: bundles.length ? '5000000000' : '0', queuedBytes: '0' }));
    return json(route, { error: 'not_found' }, 404);
  });
}
/** Enlarges every text, as a phone set to large text does, and names the parts that are then cut or wider than the phone. */
const spoiltAt = (part: Locator, scale: number) => part.evaluate((part, scale) => {
  const all = [part, ...part.querySelectorAll<HTMLElement>('*')] as HTMLElement[], sizes = all.map(item => parseFloat(getComputedStyle(item).fontSize));
  all.forEach((item, index) => { item.style.fontSize = `${sizes[index] * scale}px`; });
  return all.filter(item => item instanceof HTMLElement && item.clientWidth > 0 && (item.scrollWidth > item.clientWidth + 1 || item.getBoundingClientRect().right > innerWidth)).map(item => item.textContent);
}, scale);
const line = (page: Page) => page.getByTestId('return-code');

test('Usage shows the code of a bundle in one line, to copy or to scan', async ({ page, context }, info) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await phone(page, { bundles: [bundle(first, code, { activated_at: inDays(-1) })] });
  await page.goto('/#usage');
  await expect(line(page).locator('p').first()).toHaveText(`Your code ${code}`);
  await expect(line(page)).toContainText('Keep it. It opens your bundle on any phone.');
  // One bundle stands here once.
  await expect(page.locator('.customer-bundle-list')).toHaveCount(0);
  // By keyboard as well.
  await line(page).getByRole('button', { name: 'Copy code' }).focus(); await page.keyboard.press('Enter');
  await expect(line(page).getByRole('status')).toHaveText('Code copied.'); expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code);
  await expect(line(page).getByRole('img')).toHaveCount(0);
  const qr = line(page).getByRole('button', { name: 'Show QR code' }); await expect(qr).toHaveAttribute('aria-expanded', 'false');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 760 }); await line(page).scrollIntoViewIfNeeded();
    expect((await line(page).locator('strong').boundingBox())!.height, 'the code stays in one piece').toBeLessThan(30);
    await page.screenshot({ path: info.outputPath(`usage-code-${width}.png`) });
  }
  await qr.focus(); await page.keyboard.press('Enter');
  await expect(line(page).getByRole('img', { name: 'QR code of your voucher code' })).toBeVisible(); await expect(line(page).getByRole('button', { name: 'Hide QR code' })).toHaveAttribute('aria-expanded', 'true');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 760 }); await line(page).getByRole('img').scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath(`usage-code-qr-${width}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
  // The phone keeps the code nowhere, and no address carries it.
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, performance.getEntriesByType('resource').map(entry => entry.name)]))).not.toContain('ABCD');
  for (const hash of ['wifi', 'home', 'account', 'history']) { await page.evaluate(to => { location.hash = to; }, hash); await expect(line(page), hash).toHaveCount(0); }
});

for (const scale of [1.5, 2]) test(`the code and its QR stay whole with letters at ${scale * 100} percent`, async ({ page }, info) => {
  await phone(page, { bundles: [bundle(first, code, { activated_at: inDays(-1) })] }); await page.setViewportSize({ width: 320, height: 760 });
  await page.goto('/#usage'); await line(page).getByRole('button', { name: 'Show QR code' }).click(); await expect(line(page).getByRole('img')).toBeVisible();
  expect(await spoiltAt(line(page), scale)).toEqual([]);
  await line(page).scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath(`usage-code-large-${scale}.png`) });
});

test('with several bundles it is one code: the one that lasts longest', async ({ page }) => {
  await phone(page, { bundles: [bundle(first, code, { activated_at: inDays(-1) }), bundle(second, later)] });
  await page.goto('/#usage'); await expect(line(page)).toHaveCount(1); await expect(line(page)).toContainText(later);
});

test('next to a bundle without a code, the page does not promise that the code is enough', async ({ page }) => {
  await phone(page, { bundles: [bundle(first, code, { activated_at: inDays(-1) }), bundle(second)] });
  await page.goto('/#usage'); await expect(line(page)).toContainText('Lost your bundle? Call PasoFi with this code.');
  await expect(line(page)).not.toContainText('It opens your bundle');
  await expect(page.locator('.customer-bundle-list')).toBeVisible();
});

for (const [what, options] of Object.entries({
  'an older service, or a bundle paid by card': { bundles: [bundle(first)] },
  'an account, which comes back by signing in': { guest: false, bundles: [bundle(first, code)] },
  'a bundle that is over': { bundles: [bundle(first, code, { consumed_bytes: '5000000000', activated_at: inDays(-1) }), bundle(second, later, { activated_at: inDays(-8) })] },
  'something that is no code': { bundles: [bundle(first, '<b>none</b>')] },
  'vouchers that are switched off': { vouchers: false, bundles: [bundle(first, code)] },
})) test(`there is no line for ${what}`, async ({ page }) => {
  await phone(page, options as Parameters<typeof phone>[1]);
  const bundles = page.waitForResponse(response => /\/api\/(v2\/)?access/.test(response.url()));
  await page.goto('/#usage'); await bundles; await page.waitForLoadState('networkidle'); await expect(page.getByTestId('usage-remaining')).toBeVisible();
  await expect(line(page)).toHaveCount(0); await expect(page.getByText('Your code', { exact: false })).toHaveCount(0);
});

for (const older of [false, true]) test(older ? 'after a cash sale an older service shows no code, and nothing is missing' : 'once after a cash sale the code is there without asking', async ({ page }, info) => {
  const sale = await paidPhone(page); await page.setViewportSize({ width: 390, height: 760 });
  await page.goto('/#receipt?bundle=flex'); await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.locator('.pairing-card')).toContainText('CODEAAAAAA');
  sale.codes[0].status = 'ready'; sale.bundle = { ...waiting(), ...!older && { returnCode: code } };
  await expect(page.locator('.feedback-success')).toBeVisible({ timeout: 20_000 }); await expect(page.locator('.connection-state')).toBeVisible();
  expect(sale.posts.filter(path => path === '/api/vouchers/redeem')).toHaveLength(1);
  if (older) { await page.waitForTimeout(500); await expect(line(page)).toHaveCount(0); return; }
  await expect(line(page)).toContainText(code); await page.waitForTimeout(800);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 760 }); await page.evaluate(() => scrollTo(0, 0)); await page.screenshot({ path: info.outputPath(`after-cash-sale-${width}.png`) });
    await page.screenshot({ path: info.outputPath(`after-cash-sale-${width}-whole-page.png`), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
  // Once: afterwards it is under Usage.
  await page.evaluate(() => { location.hash = 'usage'; }); await expect(line(page)).toContainText(code);
  await page.evaluate(() => { location.hash = 'wifi'; }); await expect(page.locator('.connection-state')).toBeVisible(); await expect(line(page)).toHaveCount(0);
});
