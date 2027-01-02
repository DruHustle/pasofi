import { expect, test, type Page, type Route } from '@playwright/test';
import type { Capabilities } from '../src/business';
import { printedVoucherUrl } from '../src/printed-voucher';
import { admin, kuwadzana, openAdmin, openAdminPage, tendai, type Handler } from './admin-fixture';
import { openAgentSection } from './agent-menu';

// A used voucher code opens the running bundle on any phone. So a receipt shows it only to help its customer,
// and says which way leads back: the code, signing in, or an administrator. Synthetic sales and codes only.
const code = 'ABCD-EFGH-JKLM-NPQR', soldAt = '2026-12-27T10:00:00.000Z', show = 'Show code to help the customer';
const byCard = '99999999-1111-4999-8999-999999999999', byCode = '99999999-2222-4999-8999-999999999999', fresh = '99999999-3333-4999-8999-999999999999', bySms = '99999999-4444-4999-8999-999999999999';
const sale = (id: string, delivery: string, changes = {}) => ({ id, agentId: tendai.staffId, siteId: kuwadzana.id, siteName: kuwadzana.name, bundleId: 'week-5gb-v2', priceMinor: 100, commissionMinor: 0, commissionBps: 0,
  currency: 'USD', byteLimit: '5000000000', allowanceType: 'metered', validitySeconds: 604800, soldAt, startBy: soldAt, delivery, simulation: false,
  payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 100, currency: 'USD', confirmedAt: soldAt, confirmedBy: tendai.staffId }, ...changes });
const sales = [sale(byCard, 'card', { cardSerial: '7K3Q-014' }), sale(byCode, 'receipt'), sale(fresh, 'paper'), sale(bySms, 'both')];
const json = async (route: Route, body: unknown) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }); return true; };
const service: Handler = (route, path) => {
  if (path === '/api/staff/sales') return json(route, { sales, hasMore: false, nextOffset: null });
  const opened = sales.find(item => path === `/api/staff/sales/${item.id}/receipt`);
  return opened ? json(route, { receipt: { sale: opened, voucher: { id: 'voucher', code, state: opened.id === fresh ? 'valid' : 'redeemed' } } }) : false;
};
async function open(page: Page, as: 'agent' | 'administrator', caps: Partial<Capabilities> = {}) {
  await openAdmin(page, (route, path, method) => path === '/api/staff/session' && as === 'agent' ? json(route, tendai) : service(route, path, method), caps);
  if (as === 'agent') await openAgentSection(page, 'Recent sales'); else await openAdminPage(page, 'Sales');
}
const receipt = (page: Page) => page.locator('.private-receipt'), codeField = (page: Page) => page.getByLabel('Voucher code', { exact: true });
const view = (page: Page, id: string) => page.getByRole('button', { name: 'View receipt' }).nth(sales.findIndex(item => item.id === id)).click();
const note = 'This code opens the bundle on any phone. Give it only to the person who bought it.';

for (const as of ['agent', 'administrator'] as const) test(`an ${as} sees the code of a used voucher only after asking for it`, async ({ page }) => {
  await open(page, as); await view(page, byCard);
  await expect(receipt(page)).toContainText('Used: the customer has added it to their phone or account.');
  await expect(codeField(page)).toHaveCount(0); await expect(page.getByRole('button', { name: 'Copy voucher' })).toHaveCount(0); await expect(page.locator('body')).not.toContainText(code);
  // By keyboard too: the code takes the place of the button and is read out with its note.
  const ask = receipt(page).getByRole('button', { name: show }); await ask.focus(); await page.keyboard.press('Enter');
  await expect(codeField(page)).toHaveValue(code); await expect(codeField(page)).toBeFocused(); await expect(codeField(page)).toHaveAccessibleDescription(note); await expect(ask).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Copy voucher' })).toHaveCount(as === 'agent' ? 1 : 0);
  // The customer beside the agent can scan it instead of typing sixteen characters.
  await expect(receipt(page).getByRole('img', { name: 'Voucher QR code' })).toHaveCount(as === 'agent' ? 1 : 0);
  // Every receipt starts hidden again, also the same one.
  await page.getByRole('button', { name: 'Hide receipt' }).click(); await view(page, byCard); await expect(receipt(page).getByRole('button', { name: show })).toBeVisible(); await expect(codeField(page)).toHaveCount(0);
});

test('a voucher that was not used yet shows its code at once, as before', async ({ page }) => {
  await open(page, 'agent'); await view(page, fresh);
  await expect(codeField(page)).toHaveValue(code); await expect(receipt(page).getByRole('img', { name: 'Voucher QR code' })).toBeVisible(); await expect(page.getByRole('button', { name: 'Copy voucher', exact: true })).toBeVisible();
  await expect(receipt(page).getByRole('button', { name: show })).toHaveCount(0); await expect(receipt(page)).toContainText('Not used yet. Give this only to the customer for this sale.');
  await expect(receipt(page)).not.toContainText(note); await expect(receipt(page)).not.toContainText('Connection needs review');
  await expect(page.getByRole('heading', { name: 'Customer’s receipt' })).toBeFocused();
});

test('a used voucher is still printed without showing its code first', async ({ page }) => {
  await open(page, 'agent'); await view(page, byCard); await page.evaluate(() => { window.print = () => {}; });
  await receipt(page).getByRole('button', { name: 'Print receipt', exact: true }).click(); await page.emulateMedia({ media: 'print' });
  await expect(page.locator('.agent-print-receipt')).toContainText(code.replaceAll('-', ''));
});

for (const [name, id] of [['code', byCode], ['code and an SMS', bySms]]) test(`a customer who bought with their own ${name} gets the way back from the agent`, async ({ page }) => {
  // This customer has only ever seen the ten characters on their phone, so “the same code” would send them in a circle.
  await open(page, 'agent'); await view(page, id);
  await expect(receipt(page)).toContainText('Show the code above and give it to the customer. It brings the bundle back.'); await expect(receipt(page)).not.toContainText('enter the same code again');
  const ask = receipt(page).getByRole('button', { name: show }), advice = receipt(page).getByText('Show the code above and give it to the customer.', { exact: false });
  expect((await ask.boundingBox())!.y).toBeLessThan((await advice.boundingBox())!.y); await ask.click();
  expect((await codeField(page).boundingBox())!.y).toBeLessThan((await advice.boundingBox())!.y);
});

test('a customer who holds the code is told to enter it again', async ({ page }) => {
  await open(page, 'agent'); await view(page, byCard);
  await expect(receipt(page)).toContainText('The customer can enter the same code again on the PasoFi website, or sign in if they have an account.'); await expect(receipt(page)).not.toContainText('the code above');
});

for (const [as, way] of [['agent', 'ask an administrator. The code can’t help then.'], ['administrator', 'settle that session under Wi-Fi sessions.']] as const) test(`on the receipt an ${as} reads the way out of a connection that needs review`, async ({ page }) => {
  await open(page, as);
  for (const id of [byCard, byCode]) { await view(page, id); await expect(receipt(page)).toContainText(`If the customer’s page says “Connection needs review”, ${way}`); await page.getByRole('button', { name: 'Hide receipt' }).click(); }
  // The administrator's menu calls that page by the same name.
  if (as === 'administrator') { await openAdminPage(page, 'Wi-Fi sessions'); await expect(page.getByRole('heading', { name: 'Wi-Fi sessions to review' })).toBeVisible(); }
});

// 260 px: a phone of 390 px whose browser shows everything half as large again.
for (const width of [430, 390, 320, 260]) for (const as of ['agent', 'administrator'] as const) test(`the code of a used voucher fits a phone of ${width} px for an ${as}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 740 }); await open(page, as, { salesSearch: true }); await view(page, byCard);
  const ask = receipt(page).getByRole('button', { name: show }); const at = (await ask.boundingBox())!; expect(at.height).toBeGreaterThanOrEqual(44);
  expect((await receipt(page).getByText('5 GB · 7 days · $1.00').boundingBox())!.y - at.y - at.height).toBeGreaterThanOrEqual(12); await ask.click();
  // Also the widest code there can be.
  for (const text of [code, 'WMWM-WMWM-WMWM-WMWM']) expect(await codeField(page).evaluate((input: HTMLInputElement, text) => { input.value = text; return input.scrollWidth - input.clientWidth; }, text), text).toBe(0);
  if (width >= 320) expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});

test('the scan code of a used voucher leads to the same page as the one on a card', async ({ page }) => {
  await open(page, 'agent'); await view(page, byCode); await receipt(page).getByRole('button', { name: show }).click();
  const drawn = await receipt(page).getByRole('img', { name: 'Voucher QR code' }).locator('path').last().getAttribute('d');
  await page.getByRole('button', { name: 'Hide receipt' }).click(); await view(page, fresh);
  expect(await receipt(page).getByRole('img', { name: 'Voucher QR code' }).locator('path').last().getAttribute('d')).toBe(drawn); expect(printedVoucherUrl(code)).toContain('#');
});
