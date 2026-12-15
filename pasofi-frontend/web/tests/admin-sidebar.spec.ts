import { test, expect, type Page, type Route } from '@playwright/test';

// Administration sidebar: bold group headers in Onesa blue, readable at every width (owner feedback, 2026-12-11).
const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Example site' };
const admin = { staffId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'admin@staff.invalid', displayName: 'admin member', status: 'approved', role: 'admin', siteIds: [], version: 1, mfaVerified: true, mfaEnrolled: true };
const product = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800, published: true };
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function openAdmin(page: Page, sites = [site], users = [admin]) {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'live', paymentCheckout: true, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/staff/session') return json(route, admin);
    if (path === '/api/staff/users') return json(route, { users, nextCursor: null });
    if (path === '/api/staff/sites' || path === '/api/sites' || path === '/api/admin/sites') return json(route, { sites });
    if (path === '/api/admin/bundles' || path === '/api/bundles') return json(route, { products: [product], currencies: ['USD'] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [] });
    if (path === '/api/help') return json(route, { articles: [] });
    return json(route, { error: 'not_authenticated' }, 401);
  });
  await page.goto('/admin');
  await expect(page.locator('#admin-nav')).toBeAttached();
  const toggle = page.getByRole('button', { name: /^Menu · / });
  if (await toggle.isVisible()) await toggle.click();
  await expect(page.getByRole('group', { name: 'Selling' })).toBeVisible();
}

function contrastOf(page: Page, selector: string) {
  return page.locator(selector).first().evaluate(el => {
    const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
    const lum = (c: string) => { const [r, g, b] = rgb(c).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
    let bg = 'rgb(255, 255, 255)';
    for (let e: Element | null = el; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (c !== 'transparent' && !/,\s*0\)$/.test(c)) { bg = c; break; } }
    const [hi, lo] = [lum(getComputedStyle(el).color), lum(bg)].sort((a, b) => b - a);
    const style = getComputedStyle(el);
    return { ratio: (hi + .05) / (lo + .05), weight: Number(style.fontWeight), size: parseFloat(style.fontSize), color: style.color };
  });
}

for (const width of [1440, 375, 320]) test(`group headers are bold, blue and pass AA at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await openAdmin(page);
  for (const name of ['Selling', 'Setup', 'Network']) await expect(page.locator('.admin-nav-label', { hasText: name })).toHaveCSS('text-transform', 'uppercase');
  const label = await contrastOf(page, '.admin-nav-label');
  expect(label.weight).toBeGreaterThanOrEqual(800);
  expect(label.size).toBeGreaterThanOrEqual(12);
  expect(label.color).toBe('rgb(0, 87, 217)');
  expect(label.ratio).toBeGreaterThanOrEqual(4.5);
  const selected = await contrastOf(page, '#admin-nav button[aria-current="page"]');
  expect(selected.ratio).toBeGreaterThanOrEqual(4.5);
  const marker = await page.locator('#admin-nav button[aria-current="page"]').evaluate(el => getComputedStyle(el, '::before').backgroundColor);
  expect(marker).toBe('rgb(106, 166, 255)');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('the Administration title matches the bold headers on wide screens', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openAdmin(page);
  const title = await contrastOf(page, '.admin-nav-title');
  expect(title.weight).toBeGreaterThanOrEqual(800);
  expect(title.ratio).toBeGreaterThanOrEqual(7);
});

test('hovering a menu item turns it Onesa blue and stays readable', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openAdmin(page);
  await page.getByRole('button', { name: 'Sales', exact: true }).hover();
  await expect(page.getByRole('button', { name: 'Sales', exact: true })).toHaveCSS('color', 'rgb(0, 87, 217)');
  const hovered = await contrastOf(page, '#admin-nav button:hover');
  expect(hovered.ratio).toBeGreaterThanOrEqual(4.5);
});

const shift = { agentId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', currency: 'USD', openedAt: '2026-12-15T07:00:00Z', closedAt: null, openingMinor: '500',
    salesMinor: '700', saleCount: '6', refundsMinor: '0', commissionMinor: '70', commissionReversedMinor: '0', expectedMinor: '1200',
    countedMinor: null, differenceMinor: null, closeNote: null };

for (const width of [1280, 390]) test(`cash drawers and refunds are independent administration views at ${width}px`, async ({ page }, info) => {
  const sites = [{ ...site, name: 'Kuwadzana' }, { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Goromonzi' }];
  const agent = { ...admin, staffId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', displayName: 'Counter agent', role: 'agent' };
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await openAdmin(page, sites, [admin, agent]);
  const reads: string[] = [], writes: string[] = [];

  const refundId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== 'GET') { writes.push(path); return json(route, {}, 405); }
    if (path.endsWith('/cash-shifts')) {
      reads.push('drawers');
      return json(route, { shifts: [{ ...shift, id: 'f0000001-bbbb-4bbb-8bbb-bbbbbbbbbbbb', siteId: sites[0].id },
        { ...shift, id: 'f0000002-bbbb-4bbb-8bbb-bbbbbbbbbbbb', siteId: sites[1].id, closedAt: '2026-12-15T10:30:00Z', countedMinor: '1200', differenceMinor: '0' }], currencies: ['USD'], nextCursor: null });
    }
    if (path.endsWith('/cash-refunds')) {
      reads.push('refunds');
      return json(route, { refunds: [{ id: refundId, saleId: 'f0000003-bbbb-4bbb-8bbb-bbbbbbbbbbbb', siteName: sites[1].name, bundleId: 'mini',
        amountMinor: 50, currency: 'USD', reason: 'Customer requested a refund for an unused voucher.', state: 'requested', requestedAt: '2026-12-15T08:15:00Z', events: [] }], nextCursor: null });
    }
    await route.fallback();
  });
  async function capture(name: string) {
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      window.scrollTo({top: 0, behavior: 'instant'});
    });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await page.screenshot({ path: info.outputPath(`${name}-${width}.png`), fullPage: true, animations: 'disabled' });
  }
  const nav = page.locator('#admin-nav');
  const toggle = page.getByRole('button', { name: /^Menu · / });
  const open = async (name: string) => {
    if (!(await nav.isVisible())) await toggle.press('Enter');
    await nav.getByRole('button', { name, exact: true }).press('Enter');
    const heading = page.locator('.admin-panel').getByRole('heading', { name, exact: true });
    await expect(heading).toBeVisible();
    if (await toggle.isVisible()) {
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(heading).toBeFocused();
    } else await expect(nav.getByRole('button', { name, exact: true })).toHaveAttribute('aria-current', 'page');
  };
  await open('Cash drawers');
  await expect(page.getByRole('row', { name: /Kuwadzana/ })).toContainText('USD 12.00');
  await expect(page.getByRole('row', { name: /Goromonzi/ })).toContainText('Closed');
  await expect(page.getByRole('button', { name: 'Refresh refunds' })).toHaveCount(0);
  expect(reads).not.toContain('refunds');
  const drawer = page.getByRole('row', { name: /Kuwadzana/ });
  if (width === 390) {
    const details = drawer.locator('summary');
    await expect(drawer.getByText('Awaiting count')).toBeVisible();
    await expect(details).toBeVisible();
    await expect(drawer.getByText('Sales: USD 7.00 · 6 sales')).not.toBeVisible();
    await details.press('Enter');
    await expect(drawer.getByText('Sales: USD 7.00 · 6 sales')).toBeVisible();
    await expect(drawer.getByText('Commission: USD 0.70 · Reversed: USD 0.00')).toBeVisible();
    await expect(drawer.getByText('Agent: Counter agent').first()).toBeVisible();
    await capture('cash-drawer-details');
    await details.press('Enter');
    expect(await drawer.evaluate(row => row.scrollWidth <= row.clientWidth)).toBe(true);
  } else {
    await expect(page.getByRole('columnheader', { name: 'Commission' })).toBeVisible();
    await expect(drawer.locator('summary')).toBeHidden();
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await capture('cash-drawers');
  await open('Refunds');
  await expect(page.getByText('Customer requested a refund for an unused voucher.')).toBeVisible();
  await expect(page.getByRole('row', { name: /Kuwadzana/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Review approval' })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await capture('refunds');
  // An unresolved decision is recovered when its view reopens. Navigation never submits it.
  await page.evaluate(({staffId,refundId}) => {
    const payload = JSON.stringify({path:`/api/admin/cash-refunds/${refundId}/decision`,body:{decision:'approved',note:'Reviewed original sale.'}});
    sessionStorage.setItem(`pamofi.operation:staff:${staffId}:cash-refund`,JSON.stringify({key:crypto.randomUUID(),payload}));
  }, {staffId:admin.staffId,refundId});
  await open('Cash drawers');
  await open('Refunds');
  await expect(page.getByRole('button', { name:'Retry saved refund request' })).toBeDisabled();
  expect(writes).toEqual([]);
});

test('drawers distinguish the first load, failed refresh, access loss and confirmed empty result', async ({ page }) => {
  await openAdmin(page);
  let response: { body: unknown; status: number } = {
    body: { shifts:[{...shift,id:'f0000004-bbbb-4bbb-8bbb-bbbbbbbbbbbb',siteId:site.id}], currencies:['USD'], nextCursor:null }, status:200,
  };
  let allowRead!: () => void;
  const holdRead = () => new Promise<void>(resolve => { allowRead = resolve; });
  let gate = holdRead();
  await page.route('**/api/staff/cash-shifts*', async route => {
    const { body, status } = response;
    await gate;
    await json(route, body, status);
  });
  const nav = page.locator('#admin-nav');
  await nav.getByRole('button', { name:'Cash drawers', exact:true }).click();
  const refresh = page.getByRole('button', { name:'Refresh shifts' });
  const empty = page.getByText('No cash shifts recorded.', {exact:false});
  const populated = page.getByRole('row', { name:/Example site/ });
  await expect(page.getByText('Loading cash shifts…')).toBeVisible();
  await expect(empty).toHaveCount(0);
  allowRead();
  await expect(populated).toBeVisible();
  response = { body:{error:'service_unavailable'}, status:503 };
  gate = holdRead();
  await refresh.click();
  await expect(page.getByText('Refreshing cash shifts…')).toBeVisible();
  await expect(populated).toBeVisible();
  allowRead();
  await expect(page.getByText('Showing the last confirmed records.', { exact:false })).toBeVisible();
  await expect(populated).toBeVisible();
  response = { body:{error:'forbidden'}, status:403 };
  await refresh.click();
  await expect(populated).toHaveCount(0);
  await expect(empty).toHaveCount(0);
  await expect(page.getByText('Cash shifts are unavailable.', {exact:false})).toBeVisible();
  response = { body:{shifts:[],currencies:['USD'],nextCursor:null}, status:200 };
  await refresh.click();
  await expect(empty).toBeVisible();
});
