import { test, expect, type Page, type Route } from '@playwright/test';

// Administration sidebar: bold group headers in Onesa blue, readable at every width (owner feedback, 2026-12-11).
const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Example site' };
const admin = { staffId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'admin@staff.invalid', displayName: 'admin member', status: 'approved', role: 'admin', siteIds: [], version: 1, mfaVerified: true, mfaEnrolled: true };
const product = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800, published: true };
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function openAdmin(page: Page) {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'live', paymentCheckout: true, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/staff/session') return json(route, admin);
    if (path === '/api/staff/users') return json(route, { users: [admin], nextCursor: null });
    if (path === '/api/staff/sites' || path === '/api/sites' || path === '/api/admin/sites') return json(route, { sites: [site] });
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
