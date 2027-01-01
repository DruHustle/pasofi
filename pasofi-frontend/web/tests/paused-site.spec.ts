import { expect, test, type Page } from '@playwright/test';
import type { Capabilities, Staff } from '../src/business';
import { answer, goromonzi, kuwadzana, openAdmin, tendai, week } from './admin-fixture';
import { enterCode, openAgentSection, sellingAt } from './agent-menu';

// An administrator pauses new sales at the site an agent sold at last. The service then leaves that site out
// of the agent's list. The page says so and lets the agent choose; it never sells at another site by itself.
const cardCode = 'ABCDEFGHJKLMNPQR', customerCode = 'ABCDEFGHJK', now = new Date().toISOString();
const notice = 'New sales at Kuwadzana are paused. Ask an administrator.';
const shift = (siteId: string) => ({ id: '77777777-7777-4777-8777-777777777777', agentId: tendai.staffId, siteId, currency: 'USD', openingMinor: '0', openedAt: now, closedAt: null, countedMinor: null, expectedMinor: '500',
  differenceMinor: null, closeNote: null, saleCount: '1', salesMinor: '500', commissionMinor: '0', refundsMinor: '0', commissionReversedMinor: '0' });
async function agentPhone(page: Page, start: { sites?: unknown[]; shifts?: string[]; lastUsed?: string; names?: Record<string, string>; caps?: Partial<Capabilities>; as?: Staff } = {}) {
  const state = { sites: [goromonzi] as unknown[], shifts: [] as string[], lookups: [] as unknown[], ...start };
  await page.addInitScript(([key, id, names]) => { if (sessionStorage.getItem('test.started')) return; sessionStorage.setItem('test.started', '1'); localStorage.setItem(key, id); localStorage.setItem('pasofi.siteNames', names); },
    [`pasofi.sellingSite:${tendai.staffId}`, start.lastUsed ?? kuwadzana.id, JSON.stringify(start.names ?? { [kuwadzana.id]: 'Kuwadzana' })]);
  await openAdmin(page, (route, path, method) => {
    if (path === '/api/staff/session') return answer(route, start.as ?? tendai);
    if (path === '/api/staff/sites' || path === '/api/sites') return answer(route, { sites: state.sites });
    if (path === '/api/staff/inventory') return answer(route, { inventory: [{ agentId: tendai.staffId, bundleId: week.id, quantity: 3 }] });
    if (path === '/api/staff/cash-shifts' && method === 'GET') return answer(route, { shifts: state.shifts.map(shift), currencies: ['USD'] });
    if (path === '/api/staff/sales') return answer(route, { sales: [], hasMore: false, nextOffset: null });
    if (path === '/api/staff/agent-checkouts') return answer(route, { checkouts: [], hasMore: false, nextOffset: null });
    if (path === '/api/staff/cash-references/lookup') { state.lookups.push(route.request().postDataJSON()); return answer(route, { status: 'pending', expiresAt: new Date(Date.now() + 300_000).toISOString(),
      quote: { bundleId: week.id, siteId: route.request().postDataJSON().siteId, siteName: 'Goromonzi', priceMinor: 100, currency: 'USD', byteLimit: week.byte_limit, validitySeconds: week.validity_seconds, allowanceType: 'metered' } }); }
    return false;
  }, { agentCashPairing: true, voucherCards: true, agentDigitalSales: true, agentCheckoutRecovery: true, ...start.caps });
  await expect(page.getByRole('status').filter({ hasText: 'Loading' })).toHaveCount(0);
  return state;
}
const third = { ...kuwadzana, id: 'dddddddd-3333-4ddd-8ddd-dddddddddddd', name: 'Lawfield Farm' };

for (const [others, sites] of [['one other site', [goromonzi]], ['two other sites', [goromonzi, third]]] as const) test(`with the last site paused and ${others} open, the agent chooses where they sell`, async ({ page }) => {
  const state = await agentPhone(page, { sites: [...sites] });
  await expect(page.locator('.sale-card').getByText(notice, { exact: true })).toBeVisible(); await expect(sellingAt(page)).toHaveValue('');
  // A customer's code is kept until the agent has said where they are.
  await enterCode(page, customerCode); await expect(page.getByText('The customer’s code is ready. Choose where you’re selling to check it.')).toBeVisible(); expect(state.lookups).toEqual([]);
  await sellingAt(page).selectOption(goromonzi.id);
  await expect(page.getByText(notice, { exact: true })).toHaveCount(0); await expect(page.locator('.sale-card .summary-tile')).toContainText(`Customer’s code ${customerCode}`); expect(state.lookups).toEqual([{ code: customerCode, siteId: goromonzi.id }]);
  // The choice holds from now on.
  await page.reload(); await expect(sellingAt(page)).toHaveValue(goromonzi.id); await expect(page.getByText(notice, { exact: true })).toHaveCount(0);
});

test('a site paused while the page is open is named, also when the agent had chosen it', async ({ page }) => {
  const state = await agentPhone(page, { sites: [kuwadzana, goromonzi], lastUsed: '', names: {} });
  await sellingAt(page).selectOption(kuwadzana.id); await expect(page.getByText('are paused', { exact: false })).toHaveCount(0);
  state.sites = [goromonzi]; await page.reload();
  await expect(page.locator('.sale-card').getByText(notice, { exact: true })).toBeVisible(); await expect(sellingAt(page)).toHaveValue('');
  // Opened again by the administrator, it is the agent's site again.
  state.sites = [kuwadzana, goromonzi]; await page.reload(); await expect(sellingAt(page)).toHaveValue(kuwadzana.id); await expect(page.getByText(notice, { exact: true })).toHaveCount(0);
});

test('an open shift at another site decides, and one at the paused site does not hide the pause', async ({ page }) => {
  const state = await agentPhone(page, { sites: [goromonzi, third], shifts: [goromonzi.id] });
  await expect(sellingAt(page)).toHaveValue(goromonzi.id); await expect(page.getByText(notice, { exact: true })).toHaveCount(0);
  state.shifts = [kuwadzana.id]; await page.reload(); await expect(page.locator('.sale-card').getByText(notice, { exact: true })).toBeVisible(); await expect(sellingAt(page)).toHaveValue('');
});

test('a site this phone never knew by name is not called by its number', async ({ page }) => {
  await agentPhone(page, { names: {} }); await expect(page.locator('.sale-card').getByText('New sales at the site you used last are paused. Ask an administrator.', { exact: true })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(kuwadzana.id);
});

test('a shift and a payment link do not move to another site by themselves either', async ({ page }) => {
  await agentPhone(page); await openAgentSection(page, 'Cash shifts');
  const site = page.getByRole('combobox', { name: 'Site', exact: true }); await expect(page.locator('.workspace-card').getByText(notice, { exact: true }).filter({ visible: true })).toBeVisible(); await expect(site).toHaveValue('');
  await openAgentSection(page, 'Payment links'); const links = page.getByRole('region', { name: 'Payment links', exact: true });
  await expect(links.getByText(notice, { exact: true })).toBeVisible(); await expect(links.getByRole('combobox', { name: 'Selling at' })).toHaveValue('');
  await links.getByRole('combobox', { name: 'Selling at' }).selectOption(goromonzi.id); await expect(page.getByText(notice, { exact: true })).toHaveCount(0);
});

test('the shift at a paused site keeps its name and can still be closed', async ({ page }) => {
  await agentPhone(page, { shifts: [kuwadzana.id] }); await openAgentSection(page, 'Cash shifts');
  await expect(page.locator('tbody tr').first()).toContainText('Kuwadzana'); await expect(page.locator('tbody tr strong')).not.toContainText(kuwadzana.id);
  await page.getByRole('button', { name: 'Count and close' }).click(); await expect(page.getByText('Kuwadzana · Expected $5.00')).toBeVisible();
});

test('a new agent with one open site still starts there', async ({ page }) => {
  await agentPhone(page, { lastUsed: '', names: {} }); await expect(sellingAt(page)).toHaveValue(goromonzi.id); await expect(page.getByText('are paused', { exact: false })).toHaveCount(0);
});

for (const width of [390, 320]) test(`the notice about a paused site fits a phone of ${width} px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 740 }); await agentPhone(page); await expect(page.locator('.sale-card').getByText(notice, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});
