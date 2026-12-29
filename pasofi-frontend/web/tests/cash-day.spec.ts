import { expect, test, type Page } from '@playwright/test';
import { answer, chipo, expectPhoneLayout, goromonzi, kuwadzana, openAdmin, openAdminPage, tendai, type Handler } from './admin-fixture';

// The administrator's day total, as GET /api/admin/cash-day answers it: decimal strings in minor units, days in Harare.
const none = { currency: 'USD', saleCount: 0, salesMinor: '0', refundCount: 0, refundsMinor: '0', netMinor: '0', uncountedMinor: '0', shortMinor: '0', overMinor: '0', closedShifts: 0, openShifts: 0, openSince: null as string | null };
type Amounts = typeof none; type Entry = Amounts & { siteId: string; siteName: string; agentId: string };
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString(), shortDay = (value: string) => new Date(value).toLocaleDateString('en-US', { day: 'numeric', month: 'short', timeZone: 'Africa/Harare' });
const total = (changes: Partial<Amounts>): Amounts => ({ ...none, ...changes });
const entry = (agent: { staffId: string }, site: { id: string; name: string }, changes: Partial<Amounts>): Entry => ({ ...none, siteId: site.id, siteName: site.name, agentId: agent.staffId, ...changes });
const today = '2026-12-28';
/** The service knows the days it was given; every other day is empty. */
const service = (days: Record<string, { totals: Amounts[]; entries?: Entry[] }>, reads: string[] = []): Handler => (route, path) => {
  if (path !== '/api/admin/cash-day') return false;
  const { search, searchParams } = new URL(route.request().url()), date = searchParams.get('date') ?? today; reads.push(search);
  return answer(route, { date, timeZone: 'Africa/Harare', entries: [], ...(days[date] ?? { totals: [] }) });
};
const card = (page: Page) => page.getByRole('region', { name: 'Cash of the day' }), headline = (page: Page) => card(page).getByRole('heading'), lines = (page: Page) => card(page).getByRole('listitem');
const previous = (page: Page) => card(page).getByRole('button', { name: 'Previous day' }), next = (page: Page) => card(page).getByRole('button', { name: 'Next day' }), field = (page: Page) => card(page).getByLabel('Day', { exact: true });
const shifts = (page: Page) => page.getByRole('heading', { name: 'Cash shifts', exact: true });

test('Cash and refunds begins with the day total and says where something is wrong', async ({ page }) => {
  const since = hoursAgo(50);
  await openAdmin(page, service({ [today]: {
    totals: [total({ saleCount: 24, salesMinor: '3150', netMinor: '3150', uncountedMinor: '1150', shortMinor: '300', overMinor: '300', closedShifts: 2, openShifts: 2, openSince: since })],
    entries: [entry(tendai, goromonzi, { saleCount: 1, salesMinor: '100', overMinor: '300', closedShifts: 1 }), entry(chipo, kuwadzana, { saleCount: 10, salesMinor: '1050', openShifts: 1, openSince: since }), entry(tendai, kuwadzana, { saleCount: 13, salesMinor: '2000', shortMinor: '300', closedShifts: 1 }),
      // An open shift that began today and sold nothing says nothing.
      entry(chipo, goromonzi, { openShifts: 1, openSince: hoursAgo(1) })] } }));
  await openAdminPage(page, 'Cash and refunds');
  await expect(headline(page)).toHaveText(['Today: 24 sales, $31.50']); await expect(card(page).getByText('$20.00 is counted and $11.50 is still in open shifts.', { exact: true })).toBeVisible(); await expect(card(page).getByText('refund')).toHaveCount(0);
  await expect(lines(page)).toHaveText(['Tendai · Goromonzi1 sale, $1.00Over $3.00', `Chipo · Kuwadzana10 sales, $10.50Not closed since ${shortDay(since)}`, 'Tendai · Kuwadzana13 sales, $20.00Short $3.00']);
  await expect(card(page).locator('.status-pill.status-pending')).toHaveCount(3);
  // It stands above the refunds and the shifts.
  const [day, below] = [await card(page).boundingBox(), await shifts(page).boundingBox()]; expect(day!.y).toBeLessThan(below!.y);
});

test('refunds are named only when cash was paid back, and an even day says that all is counted', async ({ page }) => {
  await openAdmin(page, service({
    [today]: { totals: [total({ saleCount: 3, salesMinor: '300', refundCount: 1, refundsMinor: '100', netMinor: '200', closedShifts: 1 })], entries: [entry(tendai, kuwadzana, { saleCount: 3, salesMinor: '300', refundCount: 1, refundsMinor: '100', netMinor: '200', closedShifts: 1 })] },
    '2026-12-27': { totals: [total({ saleCount: 1, salesMinor: '100', netMinor: '100', closedShifts: 1 })] },
    '2026-12-26': { totals: [total({ saleCount: 2, salesMinor: '200', netMinor: '200', uncountedMinor: '200', openShifts: 1, openSince: hoursAgo(1) })] },
    // The cash of an earlier sale handed back from a shift that sold nothing.
    '2026-12-25': { totals: [total({ refundCount: 2, refundsMinor: '200', netMinor: '-200', uncountedMinor: '-200', openShifts: 1, openSince: hoursAgo(1) })], entries: [entry(chipo, kuwadzana, { refundCount: 2, refundsMinor: '200', netMinor: '-200', uncountedMinor: '-200' })] },
    '2026-12-24': { totals: [total({ saleCount: 10, salesMinor: '1000', refundCount: 1, refundsMinor: '100', netMinor: '900', uncountedMinor: '-100', openShifts: 1, closedShifts: 1 })] } }));
  await openAdminPage(page, 'Cash and refunds'); const text = card(page).locator('.cash-day-total');
  await expect(text).toHaveText(['Today: 3 sales, $3.00' + '1 refund paid back: $1.00. $2.00 is counted.']); await expect(lines(page)).toHaveText(['Tendai · Kuwadzana3 sales, $3.00 · 1 refund, $1.00']);
  await previous(page).click(); await expect(text).toHaveText(['Yesterday: 1 sale, $1.00' + 'All of it is counted.']);
  await previous(page).click(); await expect(text).toHaveText(['Sat, Dec 26: 2 sales, $2.00' + 'All of it is still in open shifts.']);
  await previous(page).click(); await expect(text).toHaveText(['Fri, Dec 25: no sales' + '2 refunds paid back: $2.00.']); await expect(lines(page)).toHaveText(['Chipo · Kuwadzana2 refunds, $2.00']);
  await previous(page).click(); await expect(text).toHaveText(['Thu, Dec 24: 10 sales, $10.00' + '1 refund paid back: $1.00. $10.00 is counted and $1.00 was paid back from open shifts.']);
});

test('the days are chosen with two buttons and one field, and never go beyond today', async ({ page }) => {
  const reads: string[] = []; await openAdmin(page, service({ '2025-12-31': { totals: [total({ saleCount: 1, salesMinor: '50', netMinor: '50' })] } }, reads)); await openAdminPage(page, 'Cash and refunds');
  await expect(headline(page)).toHaveText(['Nothing was sold today.']); await expect(lines(page)).toHaveCount(0); await expect(field(page)).toHaveValue(today); await expect(next(page)).toBeDisabled(); await expect(field(page)).toHaveAttribute('max', today);
  await previous(page).click(); await expect(headline(page)).toHaveText(['Nothing was sold yesterday.']); await expect(field(page)).toHaveValue('2026-12-27');
  await previous(page).click(); await expect(headline(page)).toHaveText(['Nothing was sold on Sat, Dec 26.']);
  await next(page).click(); await next(page).click(); await expect(headline(page)).toHaveText(['Nothing was sold today.']); await expect(next(page)).toBeDisabled();
  await field(page).fill('2025-12-31'); await expect(headline(page)).toHaveText(['Wed, Dec 31, 2025: 1 sale, $0.50']);
  // Neither a later day nor a year that is still being typed is asked for.
  const before = reads.length; await field(page).fill('2026-12-29'); await field(page).fill('0202-12-05'); await field(page).blur(); await expect(field(page)).toHaveValue('2025-12-31'); expect(reads).toHaveLength(before);
  expect(new Set(reads)).toEqual(new Set(['', '?date=2026-12-27', '?date=2026-12-26', '?date=2025-12-31']));
});

test('each currency has its own line', async ({ page }) => {
  await openAdmin(page, service({ [today]: { totals: [total({ saleCount: 2, salesMinor: '250', netMinor: '250', closedShifts: 1 }), total({ currency: 'ZAR', saleCount: 1, salesMinor: '3000', netMinor: '3000', uncountedMinor: '3000', openShifts: 1, openSince: hoursAgo(1) })],
    entries: [entry(tendai, kuwadzana, { saleCount: 2, salesMinor: '250' }), entry(tendai, kuwadzana, { currency: 'ZAR', saleCount: 1, salesMinor: '3000' })] } }));
  await openAdminPage(page, 'Cash and refunds'); await expect(headline(page)).toHaveText(['Today: 2 sales, $2.50', /^Today: 1 sale, ZAR\s30\.00$/]); await expect(lines(page)).toHaveCount(2);
});

test('a slow answer for an earlier choice never replaces the chosen day', async ({ page }) => {
  let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; }), handle = service({ '2026-12-27': { totals: [total({ saleCount: 7, salesMinor: '700', netMinor: '700' })] }, '2026-12-26': { totals: [total({ saleCount: 1, salesMinor: '100', netMinor: '100' })] } });
  await openAdmin(page, async (route, path, method) => { if (path === '/api/admin/cash-day' && route.request().url().endsWith('2026-12-27')) await held; return handle(route, path, method); });
  await openAdminPage(page, 'Cash and refunds'); await expect(headline(page)).toHaveText(['Nothing was sold today.']); await previous(page).click(); await previous(page).click(); await expect(headline(page)).toHaveText(['Sat, Dec 26: 1 sale, $1.00']);
  const late = page.waitForResponse(response => response.url().endsWith('2026-12-27')); release(); await late; await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
  await expect(headline(page)).toHaveText(['Sat, Dec 26: 1 sale, $1.00']); await expect(field(page)).toHaveValue('2026-12-26');
});

test('the numbers of another day are dimmed until the chosen day has arrived', async ({ page }) => {
  let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; }), handle = service({ [today]: { totals: [total({ saleCount: 24, salesMinor: '3150', netMinor: '3150' })], entries: [entry(tendai, kuwadzana, { saleCount: 24, salesMinor: '3150' })] }, '2026-12-27': { totals: [total({ saleCount: 7, salesMinor: '700', netMinor: '700' })] } });
  await openAdmin(page, async (route, path, method) => { if (path === '/api/admin/cash-day' && route.request().url().endsWith('2026-12-27')) await held; return handle(route, path, method); });
  await openAdminPage(page, 'Cash and refunds'); const text = card(page).locator('.cash-day-total'); await expect(text).toHaveCSS('opacity', '1');
  await previous(page).click(); await expect(headline(page)).toHaveText(['Today: 24 sales, $31.50']); await expect(text).toHaveCSS('opacity', '0.45'); await expect(card(page).locator('.cash-day-entries')).toHaveCSS('opacity', '0.45');
  release(); await expect(headline(page)).toHaveText(['Yesterday: 7 sales, $7.00']); await expect(text).toHaveCSS('opacity', '1');
});

test('a page left open overnight does not call yesterday today', async ({ page }) => {
  let now = today; const reads: string[] = [], days = { '2026-12-29': { totals: [total({ saleCount: 1, salesMinor: '100', netMinor: '100' })] }, [today]: { totals: [total({ saleCount: 24, salesMinor: '3150', netMinor: '3150' })] } };
  await openAdmin(page, (route, path) => { if (path !== '/api/admin/cash-day') return false; const { search, searchParams } = new URL(route.request().url()), date = searchParams.get('date') ?? now; reads.push(search); return answer(route, { date, timeZone: 'Africa/Harare', entries: [], ...days[date as keyof typeof days] }); });
  await openAdminPage(page, 'Cash and refunds'); await expect(headline(page)).toHaveText(['Today: 24 sales, $31.50']); now = '2026-12-29';
  const back = () => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); }); await back();
  await expect(headline(page)).toHaveText(['Today: 1 sale, $1.00']); await expect(field(page)).toHaveValue('2026-12-29'); await expect(next(page)).toBeDisabled();
  await previous(page).click(); await expect(headline(page)).toHaveText(['Yesterday: 24 sales, $31.50']); const before = reads.length; await back(); await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50))); expect(reads).toHaveLength(before);
});

for (const failure of ['offline', 503] as const) test(`a day that cannot be read (${failure}) says so and leaves the shifts usable`, async ({ page }) => {
  let broken = true; const handle = service({ [today]: { totals: [total({ saleCount: 24, salesMinor: '3150', netMinor: '3150' })] } });
  await openAdmin(page, async (route, path, method) => {
    if (path !== '/api/admin/cash-day' || !broken) return handle(route, path, method);
    if (failure === 503) return answer(route, { error: 'unavailable' }, 503); await route.abort('internetdisconnected'); return true;
  });
  await openAdminPage(page, 'Cash and refunds'); await expect(card(page).getByText('Today’s cash could not be loaded.', { exact: true })).toBeVisible(); await expect(headline(page)).toHaveCount(0);
  await expect(shifts(page)).toBeVisible(); await expect(page.getByText('No cash shifts yet. An agent opens one before taking cash.', { exact: true })).toBeVisible();
  broken = false; await card(page).getByRole('button', { name: 'Try again' }).click(); await expect(headline(page)).toHaveText(['Today: 24 sales, $31.50']); await expect(card(page).getByRole('button', { name: 'Try again' })).toHaveCount(0);
  // Another day that fails shows neither its own nor the earlier numbers, and the choice stays.
  broken = true; await previous(page).click(); await expect(card(page).getByText('The cash of this day could not be loaded.', { exact: false })).toBeVisible(); await expect(headline(page)).toHaveCount(0); await expect(field(page)).toHaveValue('2026-12-27');
  broken = false; await next(page).click(); await expect(headline(page)).toHaveText(['Today: 24 sales, $31.50']);
});

for (const status of [401, 403]) test(`an ended access (${status}) removes the numbers`, async ({ page }) => {
  let ended = false; const handle = service({ [today]: { totals: [total({ saleCount: 24, salesMinor: '3150', netMinor: '3150' })] } });
  await openAdmin(page, (route, path, method) => ended && path === '/api/admin/cash-day' ? answer(route, { error: status === 401 ? 'not_authenticated' : 'forbidden' }, status) : handle(route, path, method));
  await openAdminPage(page, 'Cash and refunds'); await expect(headline(page)).toHaveCount(1); ended = true; await previous(page).click();
  await expect(card(page).locator('.notice')).toContainText(status === 401 ? 'Your session or verification has expired.' : 'Your account is not allowed to do this.'); await expect(headline(page)).toHaveCount(0);
});

test('Refresh shifts reads the chosen day again', async ({ page }) => {
  const reads: string[] = [], days = { '2026-12-27': { totals: [total({ saleCount: 1, salesMinor: '100', netMinor: '100' })] } }; await openAdmin(page, service(days, reads)); await openAdminPage(page, 'Cash and refunds');
  await expect(headline(page)).toHaveCount(1); await previous(page).click(); await expect(headline(page)).toHaveText(['Yesterday: 1 sale, $1.00']);
  days['2026-12-27'].totals = [total({ saleCount: 2, salesMinor: '200', netMinor: '200' })]; await page.getByRole('button', { name: 'Refresh shifts' }).click(); await expect(headline(page)).toHaveText(['Yesterday: 2 sales, $2.00']); expect(reads.at(-1)).toBe('?date=2026-12-27');
});

for (const flag of [undefined, false]) test(`an older service (cashDay ${flag}) shows refunds and shifts only`, async ({ page }) => {
  const reads: string[] = []; await openAdmin(page, service({}, reads), { cashDay: flag }); await openAdminPage(page, 'Cash and refunds');
  await expect(shifts(page)).toBeVisible(); await expect(card(page)).toHaveCount(0); await expect(page.getByText('Refunds to decide, and the agents’ cash shifts.', { exact: true })).toBeVisible(); expect(reads).toEqual([]);
});

for (const width of [360, 320]) test(`the day total fits a phone of ${width} px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 700 }); const row = { saleCount: 1234, salesMinor: '123456', refundCount: 12, refundsMinor: '1200', shortMinor: '12345', overMinor: '54321', openShifts: 1, closedShifts: 1, openSince: hoursAgo(50) };
  await openAdmin(page, (route, path, method) => path === '/api/staff/users' ? answer(route, { users: [{ ...tendai, displayName: 'Tendai Longname Nhamodzenyika' }], nextCursor: null })
    : service({ [today]: { totals: [total({ ...row, netMinor: '122256', uncountedMinor: '100000' })], entries: [entry(tendai, kuwadzana, row)] } })(route, path, method));
  await openAdminPage(page, 'Cash and refunds'); await expect(lines(page).locator('.status-pill')).toHaveCount(3); await expectPhoneLayout(page, '.cash-day');
  // The whole date can be read in its field.
  expect(await field(page).evaluate((input: HTMLInputElement) => input.scrollWidth <= input.clientWidth)).toBe(true);
});
