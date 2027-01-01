import { expect, test, type Page } from '@playwright/test';
import { answer, expectPhoneLayout, goromonzi, kuwadzana, openAdmin, openAdminPage, week, type Handler } from './admin-fixture';

// Customers who cannot connect: which row belongs to whom, and what the form says first.
const now = new Date().toISOString(), bought = '2026-12-27T12:10:00Z', time = new Date(bought).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Africa/Harare' });
const first = '11111111-1111-4111-8111-111111111111', second = '11111111-2222-4111-8111-111111111111', third = '11111111-3333-4111-8111-111111111111';
const plain = { customerId: 'one', siteId: kuwadzana.id, nasId: 'x', state: 'uncertain', version: '3', uploadHigh: '86000000', downloadHigh: '700000000', chargedBytes: '0', reservedBytes: '5000000000', absentVerifiedAt: now, credentialFencedAt: now, reason: 'usage_requires_reconciliation', accountingAnomaly: false };
const invoice = { ...plain, id: first, bundleId: week.id, purchasedAt: bought, invoiceNumber: 'PFI-0000000123', cardSerial: null }, card = { ...invoice, id: second, siteId: goromonzi.id, uploadHigh: '0', downloadHigh: '1240000000', cardSerial: '7K3Q-014' };
const service = (reviews: unknown[]): Handler => (route, path, method) => path === '/api/admin/network/reviews' ? answer(route, { reviews, hasMore: false, nextOffset: null })
  : path === `/api/admin/network/reviews/${second}/resolve` && method === 'POST' ? answer(route, { state: 'closed', grantId: second, chargedBytes: '1240000000', additionalBytes: '0', replayed: false }) : false;
const rows = (page: Page) => page.locator('.workspace-card').filter({ has: page.getByRole('heading', { name: 'Wi-Fi sessions to review' }) }).locator('tbody tr'), form = (page: Page) => page.locator('.network-review-form');

test('each row begins with what the customer bought, and the session number waits under details', async ({ page }) => {
  await openAdmin(page, service([invoice, card, { ...invoice, id: third, bundleId: 'gone-1gb-v1', purchasedAt: null, invoiceNumber: null }])); await openAdminPage(page, 'Wi-Fi sessions');
  const who = rows(page).locator('td:first-child > strong');
  await expect(who).toHaveText([`5 GB · 7 days, bought ${time}, invoice PFI-0000000123`, `5 GB · 7 days, bought ${time}, card 7K3Q-014`, 'GONE']);
  await expect(rows(page).nth(0).locator('td').first().getByText('Kuwadzana', { exact: true })).toBeVisible(); await expect(rows(page).nth(1)).toContainText('Goromonzi');
  await expect(page.getByText(first, { exact: false })).toBeHidden(); await rows(page).nth(1).getByText('Session details').click();
  // The invoice of a card sale is there too, for a customer who reads that number out.
  await expect(rows(page).nth(1).getByText(`Invoice PFI-0000000123. Session ${second}, record version 3.`, { exact: true })).toBeVisible();
});

test('the form begins with one plain sentence and still needs the final counters', async ({ page }) => {
  await openAdmin(page, service([invoice, card])); await openAdminPage(page, 'Wi-Fi sessions'); const open = (row: number) => rows(page).nth(row).getByRole('button', { name: 'Review final accounting' }).click();
  await open(0); await expect(form(page).getByRole('heading')).toBeFocused(); await expect(form(page).locator('p').first()).toHaveText(`This customer cannot connect. Last recorded use: 786 MB.5 GB · 7 days, bought ${time}, invoice PFI-0000000123`);
  await expect(form(page).getByText(first, { exact: false })).toBeHidden(); await form(page).getByText('Session details').click(); await expect(form(page).getByText(`Why it’s here: the final usage was never confirmed. Session ${first}, record version 3.`, { exact: true })).toBeVisible();
  await open(1); await expect(form(page).locator('p').first()).toContainText('Last recorded use: 1.2 GB.'); await expect(form(page).locator('p').first()).toContainText('card 7K3Q-014');
  const resolve = page.getByRole('button', { name: 'Resolve using verified final counts' }); await expect(resolve).toBeDisabled();
  await page.getByLabel('Verified final upload bytes').fill('0'); await page.getByLabel('Verified final download bytes').fill('1240000000'); await page.getByLabel('Evidence reference', { exact: true }).fill('Router log entry'); await page.getByLabel('Resolution reason').fill('Compared both counters.');
  await page.getByRole('checkbox').check(); await resolve.click(); await expect(page.getByText('Session closed. 1240.0 MB', { exact: false }).or(page.getByText('Session closed. 1,240.0 MB', { exact: false }))).toBeVisible(); await expect(rows(page)).toHaveCount(1);
});

test('the sign-in check keeps the counters and the tick, so the button works right after it', async ({ page }) => {
  let recent = false; const sent: string[] = [];
  await openAdmin(page, (route, path, method) => {
    if (path !== `/api/admin/network/reviews/${second}/resolve` || method !== 'POST') return service([invoice, card])(route, path, method);
    sent.push(route.request().headers()['idempotency-key']);
    return recent ? service([invoice, card])(route, path, method) : answer(route, { error: 'staff_mfa_required' }, 428);
  });
  await openAdminPage(page, 'Wi-Fi sessions'); await rows(page).nth(1).getByRole('button', { name: 'Review final accounting' }).click();
  await page.getByLabel('Verified final upload bytes').fill('0'); await page.getByLabel('Verified final download bytes').fill('1240000000'); await page.getByLabel('Evidence reference', { exact: true }).fill('Router log entry'); await page.getByLabel('Resolution reason').fill('Compared both counters.');
  const resolve = page.getByRole('button', { name: 'Resolve using verified final counts' }); await page.getByRole('checkbox').check(); await resolve.click();
  await expect(page.getByText('Confirm it’s you at the top of this page, then press the button again.', { exact: true })).toBeVisible();
  await expect(page.getByRole('checkbox')).toBeChecked(); await expect(page.getByLabel('Verified final download bytes')).toHaveValue('1240000000');
  recent = true; await resolve.click(); await expect(page.getByText('Session closed.', { exact: false })).toBeVisible();
  expect(sent).toHaveLength(2); expect(sent[1]).toBe(sent[0]);
});

test('an older service that names no purchase shows the site first', async ({ page }) => {
  await openAdmin(page, service([{ ...plain, id: first, uploadHigh: '0', downloadHigh: '0' }])); await openAdminPage(page, 'Wi-Fi sessions');
  await expect(rows(page).locator('td:first-child > strong')).toHaveText(['Kuwadzana']); await expect(rows(page).locator('td').first()).toHaveAttribute('data-label', 'Site'); await expect(page.getByText(first, { exact: false })).toBeHidden();
  await rows(page).getByRole('button', { name: 'Review final accounting' }).click(); await expect(form(page).locator('p').first()).toHaveText('This customer cannot connect. Last recorded use: 0 MB.'); await expect(page.getByText('undefined')).toHaveCount(0);
});

// One customer can have several sessions without final numbers. They stay blocked until the last one is settled.
const review = (id: string, customerOpenSessions?: number, changes = {}) => ({ ...card, id, ...(customerOpenSessions ? { customerOpenSessions } : {}), ...changes }), other = { ...invoice, customerId: 'two', customerOpenSessions: 1 };
const settling = (list: { id: string }[], left: (number | undefined)[]): Handler => (route, path, method) => path === '/api/admin/network/reviews' ? answer(route, { reviews: list, hasMore: false, nextOffset: null })
  : path.endsWith('/resolve') && method === 'POST' ? answer(route, { state: 'closed', grantId: path.split('/').at(-2), chargedBytes: '1240000000', additionalBytes: '0', replayed: false, ...(left[0] === undefined ? {} : { customerOpenSessions: left.shift() }) }) : false;
const settle = async (page: Page, row: number) => {
  await rows(page).nth(row).getByRole('button', { name: 'Review final accounting' }).click(); await page.getByLabel('Verified final upload bytes').fill('0'); await page.getByLabel('Verified final download bytes').fill('1240000000');
  await page.getByLabel('Evidence reference', { exact: true }).fill('Router log entry'); await page.getByLabel('Resolution reason').fill('Compared both counters.'); await page.getByRole('checkbox').check(); await page.getByRole('button', { name: 'Resolve using verified final counts' }).click();
};
test('the administrator sees how many sessions still keep a customer from connecting', async ({ page }) => {
  await openAdmin(page, settling([other, review(second, 3), review(third, 3), review('11111111-4444-4111-8111-111111111111', 3)], [2, 1, 0])); await openAdminPage(page, 'Wi-Fi sessions');
  await expect(rows(page).nth(0)).not.toContainText('of this customer'); await expect(rows(page).nth(1).getByText('2 other sessions of this customer are open.', { exact: true })).toBeVisible();
  // The service settles the last of them only when the ones above are settled.
  await expect(rows(page).nth(2).getByText('2 other sessions of this customer are open.', { exact: true })).toBeVisible(); await expect(rows(page).nth(3).getByText('2 other sessions of this customer are open. Review the others above first.', { exact: true })).toBeVisible();
  await rows(page).nth(3).getByRole('button', { name: 'Review final accounting' }).click(); await expect(form(page).getByText('This customer’s other sessions have to be reviewed first. They are above this one in the list.', { exact: true })).toBeVisible();
  await rows(page).nth(2).getByRole('button', { name: 'Review final accounting' }).click(); await expect(form(page).getByText('to be reviewed first', { exact: false })).toHaveCount(0);
  await settle(page, 1); await expect(page.getByText('2 more sessions to review before the customer can connect.', { exact: false })).toBeVisible(); await expect(page.getByText('no longer stops them', { exact: false })).toHaveCount(0);
  await expect(rows(page).nth(1).getByText('1 other session of this customer is open.', { exact: true })).toBeVisible(); await expect(rows(page).nth(2).getByText('1 other session of this customer is open. Review the one above first.', { exact: true })).toBeVisible(); await expect(rows(page).nth(0)).not.toContainText('of this customer');
  await settle(page, 1); await expect(page.getByText('One more session to review before the customer can connect.', { exact: false })).toBeVisible(); await expect(rows(page).nth(1)).not.toContainText('of this customer');
  await settle(page, 1); await expect(page.getByText('The customer can connect again.', { exact: false })).toBeVisible(); await expect(rows(page)).toHaveCount(1);
});
test('another session that is not listed is counted without a false hint', async ({ page }) => {
  // It is still running, or on the next page.
  await openAdmin(page, settling([review(second, 2)], [1])); await openAdminPage(page, 'Wi-Fi sessions');
  await expect(rows(page).getByText('1 other session of this customer is open.', { exact: true })).toBeVisible(); await settle(page, 0); await expect(page.getByText('One more session to review before the customer can connect.', { exact: false })).toBeVisible();
});
test('an older service that does not count sessions keeps today’s sentence', async ({ page }) => {
  await openAdmin(page, settling([review(second), review(third)], [undefined])); await openAdminPage(page, 'Wi-Fi sessions'); await expect(rows(page).getByText('of this customer', { exact: false })).toHaveCount(0);
  await settle(page, 0); await expect(page.getByText('Session closed.', { exact: false })).toContainText('This session no longer stops them connecting.'); await expect(page.getByText('undefined')).toHaveCount(0);
});

for (const width of [360, 320]) test(`the review fits a phone of ${width} px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 700 }); await openAdmin(page, service([{ ...invoice, customerOpenSessions: 2 }, { ...card, customerOpenSessions: 2 }])); await openAdminPage(page, 'Wi-Fi sessions'); await rows(page).nth(1).getByRole('button', { name: 'Review final accounting' }).click();
  for (const details of await page.locator('.session-details summary').all()) await details.click(); await expectPhoneLayout(page, '.workspace-card');
});
