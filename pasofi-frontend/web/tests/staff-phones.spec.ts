import { expect, test, type Page } from '@playwright/test';
import type { Capabilities, Staff } from '../src/business';
import { answer, day, expectPhoneLayout, json, kuwadzana, month, openAdmin, openAdminPage, tendai, week, type Handler } from './admin-fixture';
import { codeEntry, sellingAt } from './agent-menu';

// Several phones per bundle on the staff pages. The number comes from the service; without it nothing here mentions phones.
const now = new Date().toISOString(), soon = new Date(Date.now() + 300_000).toISOString();
const phoneWords = /phones? at once|phones online|online now|other phones?|each phone/i;
const listed = [{ ...day, phones: 1 }, { ...week, phones: 3 }, { ...month, phones: 5 }];
const catalogue = (sent: unknown[], products: object[]): Handler => (route, path, method) => {
  if (path === '/api/admin/bundles' && method === 'POST') { sent.push(route.request().postDataJSON()); return answer(route, { product: {} }, 201); }
  if (path === '/api/admin/bundles') return answer(route, { products, currencies: ['USD'] });
  if (path === `/api/admin/bundles/${week.id}` && method === 'PATCH') { const body = route.request().postDataJSON(); sent.push(body); return answer(route, { product: { id: week.id, published: true, phones: body.phones ?? 3 } }); }
  return false;
};
const row = (page: Page, id: string) => page.getByRole('row').filter({ hasText: id });
async function draft(page: Page) {
  await page.getByLabel('Unique version ID').fill('week-v3'); await page.getByLabel('Price', { exact: true }).fill('3'); await page.getByLabel('Data allowance in GB').fill('10');
  await page.getByLabel('Validity in days').fill('7'); await page.locator('.bundle-draft-form').getByLabel('Reason').fill('New weekly bundle');
}

test('an administrator sees, sets and changes how many phones a bundle allows', async ({ page }) => {
  const sent: Record<string, unknown>[] = [];
  await openAdmin(page, catalogue(sent, listed)); await openAdminPage(page, 'Bundles');
  await expect(row(page, day.id).locator('td[data-label="Phones at once"]')).toHaveText('1'); await expect(row(page, month.id).locator('td[data-label="Phones at once"]')).toHaveText('5');
  await page.getByRole('button', { name: `Change phones ${week.id}`, exact: true }).click();
  const form = page.locator('.publication-confirm'), number = form.getByLabel('Phones at once'), save = form.getByRole('button', { name: 'Save number' });
  await expect(number).toBeFocused(); await expect(number).toHaveValue('3'); await expect(number.locator('option')).toHaveText(['1', '2', '3', '4', '5']);
  await expect(number).toHaveAccessibleDescription('A new number counts for new sales. Bundles already sold keep theirs or get more.');
  await form.getByLabel('Reason').fill('Families asked for it'); await expect(save).toBeDisabled();
  await number.selectOption('4'); await save.click();
  await expect(page.getByText('Saved. New sales: 4 phones at once.', { exact: true })).toBeFocused(); await expect(row(page, week.id).first().locator('td[data-label="Phones at once"]')).toHaveText('4');
  // Going off sale is a request of its own, and names what is taken off sale.
  await page.getByRole('button', { name: `Unpublish ${week.id}`, exact: true }).click(); await expect(form.getByRole('heading')).toHaveText('Unpublish 5 GB · 7 days · 4 phones at once · $1.00'); await expect(form.getByLabel('Phones at once')).toHaveCount(0);
  await form.getByLabel('Publication reason').fill('Replaced by another'); await form.getByRole('button', { name: 'Unpublish bundle' }).click(); await expect(page.getByRole('button', { name: `Publish ${week.id}`, exact: true })).toBeVisible();
  await draft(page); await page.locator('.bundle-draft-form').getByLabel('Phones at once').selectOption('2'); await page.getByRole('button', { name: 'Save draft bundle' }).click(); await expect(page.getByText('Draft saved.', { exact: false })).toBeVisible();
  expect(sent).toEqual([{ phones: 4, reason: 'Families asked for it' }, { published: false, reason: 'Replaced by another' },
    { id: 'week-v3', priceMinor: 300, currency: 'USD', byteLimit: '10000000000', validitySeconds: 604800, phones: 2, published: false, reason: 'New weekly bundle' }]);
});

test('a service without the number shows no field and is sent none', async ({ page }) => {
  const sent: Record<string, unknown>[] = [];
  await openAdmin(page, catalogue(sent, [day, week, month])); await openAdminPage(page, 'Bundles');
  await expect(page.getByRole('columnheader')).toHaveText(['Bundle', 'Price', 'Publication']); await expect(page.getByLabel('Phones at once')).toHaveCount(0); await expect(page.getByRole('button', { name: /Change phones/ })).toHaveCount(0);
  await page.getByRole('button', { name: `Unpublish ${week.id}`, exact: true }).click(); await expect(page.locator('.publication-confirm').getByRole('heading')).toHaveText('Unpublish 5 GB · 7 days · $1.00');
  await draft(page); await page.getByRole('button', { name: 'Save draft bundle' }).click(); await expect(page.getByText('Draft saved.', { exact: false })).toBeVisible();
  expect(sent).toHaveLength(1); expect(sent[0]).not.toHaveProperty('phones'); expect(await page.locator('.admin-panel').innerText()).not.toMatch(phoneWords);
});

const connection = { id: '11111111-1111-4111-8111-111111111111', siteName: 'Kuwadzana', startedAt: now, lastAccountingAt: now, chargedBytes: '1000', recent: true };
const review = { id: '22222222-2222-4222-8222-222222222222', customerId: 'one', siteId: kuwadzana.id, nasId: 'x', state: 'uncertain', version: '3', uploadHigh: '0', downloadHigh: '700000000', chargedBytes: '0', reservedBytes: null, absentVerifiedAt: now, credentialFencedAt: now, reason: 'usage_requires_reconciliation', accountingAnomaly: false };
const network = (connections: object[], reviews: object[]): Handler => (route, path) => path === '/api/admin/network/connections' ? answer(route, { connections, truncated: false })
  : path === '/api/admin/network/reviews' ? answer(route, { reviews, hasMore: false, nextOffset: null }) : false;

test('connections count the phones of a bundle, and a review says that the others stay online', async ({ page }) => {
  await openAdmin(page, network([{ ...connection, phonesAllowed: 3, phonesOnline: 2 }, { ...connection, id: '33333333-1111-4111-8111-111111111111', phonesAllowed: 1, phonesOnline: 1 }], [{ ...review, otherPhonesOnline: 2 }]));
  // The customer is not cut off, so the overview does not say so.
  await expect(page.getByText('1 customer to review', { exact: true })).toBeVisible();
  await openAdminPage(page, 'Wi-Fi sessions'); const connections = page.getByRole('list', { name: 'Open hotspot connections' }).getByRole('listitem');
  await expect(connections.nth(0)).toContainText('2 of 3 phones online'); await expect(connections.nth(1)).not.toContainText('phones online');
  await expect(page.locator('tbody tr').getByText('The customer’s other phones stay online.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Review final accounting' }).click(); await expect(page.locator('.network-review-form p').first()).toHaveText('The customer’s other phones stay online. Last recorded use: 700 MB.');
});

for (const more of [{}, { otherPhonesOnline: 0 }]) test(`without another phone online the customer cannot connect${'otherPhonesOnline' in more ? '' : ' (older service)'}`, async ({ page }) => {
  await openAdmin(page, network([connection], [{ ...review, ...more }]));
  await expect(page.getByText('1 customer cannot connect', { exact: true })).toBeVisible(); await openAdminPage(page, 'Wi-Fi sessions'); await page.getByRole('button', { name: 'Review final accounting' }).click();
  await expect(page.locator('.network-review-form p').first()).toHaveText('This customer cannot connect. Last recorded use: 700 MB.'); expect(await page.locator('.admin-panel').innerText()).not.toMatch(phoneWords);
});

// The agent's phone.
const agent: Staff = tendai, saleId = '99999999-9999-4999-8999-999999999999', cardCode = 'ABCDEFGHJKLMNPQR', customerCode = 'ABCDEFGHJK';
const capabilities: Capabilities = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, paperCashReceipts: true, voucherCards: true, deliverySms: false, networkAccess: true, mobileCookies: false };
/** `offer` is what a new voucher allows, `kept` what the printed card or the customer's code was made with. */
async function agentPhone(page: Page, offer?: number, kept = offer) {
  const phones = (value?: number) => value === undefined ? {} : { phones: value }, terms = { bundleId: week.id, priceMinor: 100, currency: 'USD', byteLimit: week.byte_limit, allowanceType: 'metered', validitySeconds: week.validity_seconds };
  const sale = { ...terms, ...phones(offer), id: saleId, agentId: agent.staffId, siteId: kuwadzana.id, siteName: 'Kuwadzana', commissionMinor: 0, commissionBps: 0, soldAt: now, startBy: soon, delivery: 'paper', simulation: false,
    payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 100, currency: 'USD', confirmedAt: now, confirmedBy: agent.staffId } };
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/staff/session') return json(route, agent);
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [kuwadzana] });
    if (path === '/api/bundles') return json(route, { products: [{ ...day, ...phones(offer && 1) }, { ...week, ...phones(offer) }] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [{ agentId: agent.staffId, bundleId: week.id, quantity: 4 }, { agentId: agent.staffId, bundleId: day.id, quantity: 4 }] });
    if (path === '/api/staff/cash-shifts') return json(route, { currencies: ['USD'], shifts: [{ id: '77777777-7777-4777-8777-777777777777', agentId: agent.staffId, siteId: kuwadzana.id, currency: 'USD', openingMinor: '0', openedAt: now, closedAt: null, countedMinor: null, expectedMinor: '0', differenceMinor: null, closeNote: null, saleCount: '0', salesMinor: '0', commissionMinor: '0', refundsMinor: '0', commissionReversedMinor: '0' }] });
    if (path === '/api/staff/cash-refunds') return json(route, { refunds: [] });
    if (path === '/api/staff/voucher-cards/lookup') return json(route, { ...terms, ...phones(kept), serial: '7K3Q-001', state: 'printed', published: true });
    if (path === '/api/staff/cash-references/lookup') return json(route, { status: 'pending', expiresAt: soon, quote: { ...terms, ...phones(kept), siteId: kuwadzana.id, siteName: 'Kuwadzana' } });
    if (path === '/api/staff/sales') return json(route, { sales: [{ ...sale, ...(offer === undefined ? {} : { phonesOnline: 2 }) }], hasMore: false, nextOffset: null });
    if (path === `/api/staff/sales/${saleId}/receipt`) return json(route, { receipt: { sale, voucher: { id: saleId, code: cardCode, state: 'redeemed' } } });
    return json(route, { error: 'not_found' }, 404);
  });
  await page.goto('/admin'); await expect(sellingAt(page)).toHaveValue(kuwadzana.id);
}
const tile = (page: Page) => page.locator('.sale-card .summary-tile'), choice = (page: Page) => page.getByLabel('Or sell a new voucher');
const openSales = async (page: Page) => { await page.getByRole('button', { name: /^Menu · / }).click(); await page.locator('#agent-nav').getByRole('button', { name: 'Recent sales' }).click(); await page.getByRole('button', { name: 'View receipt' }).click(); };

for (const phones of [2, 3, 4, 5]) test(`an agent sees ${phones} phones at the choice, beside the price and on the receipt`, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 }); await agentPhone(page, phones);
  await expect(choice(page).locator('option')).toHaveText(['Choose a bundle', '1 GB · 1 day · $0.50', `5 GB · 7 days · ${phones} phones at once · $1.00`]);
  await choice(page).selectOption(week.id); await expect(tile(page).getByText(`${phones} phones at once`, { exact: true })).toBeVisible(); await expectPhoneLayout(page, '.sale-card');
  // One phone is the rule and is not mentioned.
  await choice(page).selectOption(day.id); await expect(tile(page)).toContainText('1 GB · 1 day'); await expect(tile(page)).not.toContainText('phone');
  await openSales(page); const receipt = page.locator('.private-receipt'); await expect(receipt.getByText(`5 GB · 7 days · ${phones} phones at once · $1.00`, { exact: true })).toBeVisible(); await expect(receipt.getByText('2 online now', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a card and a customer’s code show the number they were made with', async ({ page }) => {
  await agentPhone(page, 2, 3);
  for (const code of [cardCode, customerCode]) {
    await codeEntry(page).fill(code); await page.getByRole('button', { name: 'Check code' }).click(); await expect(tile(page).getByText('3 phones at once', { exact: true })).toBeVisible();
    await page.reload(); await expect(sellingAt(page)).toHaveValue(kuwadzana.id);
  }
});

test('without the number the agent’s pages say what they always said', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 }); await agentPhone(page);
  await expect(choice(page).locator('option')).toHaveText(['Choose a bundle', '1 GB · 1 day · $0.50', '5 GB · 7 days · $1.00']);
  await choice(page).selectOption(week.id); await expect(tile(page)).toHaveText('Take exactly$1.005 GB · 7 days4 in stock'); expect(await page.locator('.admin-panel').innerText()).not.toMatch(phoneWords);
  await openSales(page); await expect(page.locator('.private-receipt').getByText('5 GB · 7 days · $1.00', { exact: true })).toBeVisible(); expect(await page.locator('.private-receipt').innerText()).not.toMatch(phoneWords);
});
