import { expect, type Page, type Route } from '@playwright/test';
import type { Capabilities, Staff } from '../src/business';

// Synthetic people, sites and bundles for the administrator's pages. No service is contacted.
export const kuwadzana = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Kuwadzana', cashSalesApproved: true, enabled: true, version: '1', kind: 'physical' };
export const goromonzi = { ...kuwadzana, id: 'dddddddd-2222-4ddd-8ddd-dddddddddddd', name: 'Goromonzi' };
const person = (staffId: string, displayName: string, changes: Partial<Staff> = {}): Staff => ({ staffId, email: `${displayName.toLowerCase()}@staff.invalid`, displayName, status: 'approved', role: 'agent', siteIds: [], version: 1, mfaVerified: true, mfaEnrolled: true, ...changes });
export const tendai = person('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Tendai'), chipo = person('bbbbbbbb-1111-4bbb-8bbb-bbbbbbbbbbbb', 'Chipo');
export const farai = person('bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb', 'Farai', { status: 'disabled' });
export const admin = person('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Owner', { role: 'admin' });
const bundle = (id: string, price_minor: number, gigabytes: number, days: number, published = true) => ({ id, price_minor, currency: 'USD', byte_limit: `${gigabytes}000000000`, validity_seconds: days * 86_400, published });
export const week = bundle('week-5gb-v2', 100, 5, 7), day = bundle('day-1gb-v1', 50, 1, 1), month = bundle('month-20gb-v1', 500, 20, 30), old = bundle('week-3gb-v1', 80, 3, 7, false);
export const capabilities: Capabilities = {
  demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, inventoryAllocation: true, invoices: true,
  paperCashReceipts: true, deliverySms: false, networkAccess: true, mobileCookies: false, stockReturns: true, cashDay: true,
};
export const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
export const answer = async (route: Route, body: unknown, status = 200) => { await json(route, body, status); return true; };
export type Handler = (route: Route, path: string, method: string) => unknown;

export async function openAdmin(page: Page, handle: Handler = () => false, caps: Partial<Capabilities> = {}) {
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (await handle(route, path, request.method()) === true) return;
    if (path === '/api/capabilities') return json(route, { ...capabilities, ...caps });
    if (path === '/api/staff/session') return json(route, admin);
    if (path === '/api/staff/users') return json(route, { users: [admin, tendai, chipo, farai], nextCursor: null });
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [kuwadzana, goromonzi] });
    if (path === '/api/bundles' || path === '/api/admin/bundles') return json(route, { products: [day, week, month, old], currencies: ['USD'] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [] });
    if (path === '/api/staff/cash-shifts') return json(route, { shifts: [], currencies: ['USD'], nextCursor: null });
    if (path === '/api/staff/cash-refunds') return json(route, { refunds: [], nextCursor: null });
    if (path === '/api/admin/cash-day') return json(route, { date: '2026-12-28', timeZone: 'Africa/Harare', totals: [], entries: [] });
    if (path === '/api/staff/administration') return json(route, { requests: [] });
    if (path === '/api/admin/network/reviews') return json(route, { reviews: [], hasMore: false, nextOffset: null });
    if (path === '/api/admin/network/connections') return json(route, { connections: [], truncated: false });
    if (path === '/api/staff/onesa/availability') return json(route, { origin: null });
    return json(route, { error: 'not_found' }, 404);
  });
  await page.goto('/admin');
}
/** Opens a page of the administration, through the menu button on a phone. */
export async function openAdminPage(page: Page, name: string) {
  const link = page.locator('#admin-nav').getByRole('button', { name, exact: true }), menu = page.getByRole('button', { name: /^Menu · / });
  await expect(link.or(menu).filter({ visible: true }).first()).toBeVisible();
  if (await menu.isVisible()) await menu.click();
  await link.click();
}
export const savedOperations = (page: Page) => page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('pamofi.operation:')));
/** The sign-in check asks at the top of the page; answering it leaves the page and comes back. */
export async function verifyAndReturn(page: Page) {
  const verify = page.getByRole('button', { name: 'Verify staff sign-in' });
  await expect(verify).toBeFocused(); await verify.click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('pasofi.staff-return'))).not.toBeNull();
  await page.reload();
}
/** Nothing scrolls sideways, and every control in this part of the page can be tapped with a thumb. */
export async function expectPhoneLayout(page: Page, part: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const small = await page.locator(part).locator('button, select, input, textarea, summary').evaluateAll(items => items.filter(item => item.checkVisibility()).filter(item => {
    const box = (item.closest('label') ?? item).getBoundingClientRect(); return box.height < 44 || box.width < 44 || box.right > innerWidth;
  }).map(item => item.outerHTML.slice(0, 160)));
  expect(small).toEqual([]);
}
