import { accountActivity, purchaseContext } from './customer-contract-fixture';
import { readFile } from 'node:fs/promises';
import { test, expect, type Page, type Route } from '@playwright/test';
import { usageSnapshot } from './usage-fixture';

const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const staffId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const agentId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const nasId = '11111111-1111-4111-8111-111111111111';
const saleId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const orderId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const future = () => new Date(Date.now() + 900_000).toISOString();
const product = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
const site = { id: siteId, name: 'Example site' };
const capabilities = { demo: true, paymentMode: 'mock', paymentCheckout: true, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true, deliverySms: true, networkAccess: false, mobileCookies: false };
const staff = (role = 'agent', status = 'approved', id = staffId) => ({ staffId: id, email: `${role}@staff.invalid`, displayName: `${role} member`, status, role: status === 'pending' ? null : role, siteIds: role === 'admin' ? [] : [siteId], version: 1, mfaVerified: true, mfaEnrolled: true });
const sale = () => ({ id: saleId, agentId: staffId, siteId, siteName: site.name, bundleId: 'flex', priceMinor: 100, commissionMinor: 10, commissionBps: 1000, currency: 'USD', byteLimit: '5000000000', validitySeconds: 604800, soldAt: new Date().toISOString(), startBy: future(), delivery: 'receipt', simulation: true });
const cashRecorded = () => ({ method: 'cash', evidence: 'agent_attestation', receivedMinor: 100, currency: 'USD', confirmedAt: new Date().toISOString(), confirmedBy: staffId });
const order = (status = 'awaiting_payment') => ({ id: orderId, bundle_id: 'flex', price_minor: 100, currency: 'USD', status, quote_expires_at: future() });
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body && typeof body === 'object' && ('entitlements' in body || 'orders' in body) ? { customerId, ...body } : body) });
async function mock(page: Page, handle?: (route: Route, path: string, method: string) => Promise<boolean>) {
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname, method = route.request().method();
    if (await handle?.(route, path, method)) return;
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/bundles') return json(route, { products: [product], candidate: true });
    if (path === '/api/sites' || path === '/api/staff/sites') return json(route, { sites: [site], purchaseContext: purchaseContext([site]) });
    if (path === '/api/network/session') return json(route, { customerId: customerId, session: null, purchaseContext: purchaseContext([site]) });
    if (path === '/api/staff/cash-refunds') return json(route, { refunds: [] });
    if (path === '/api/staff/cash-shifts') return json(route, { shifts: [], currencies: ['USD'] });
    if (path === '/api/staff/cash-references/lookup') return json(route, { status: 'pending', expiresAt: future(), quote: { bundleId: product.id, siteId, siteName: site.name, priceMinor: product.price_minor, currency: product.currency, byteLimit: product.byte_limit, validitySeconds: product.validity_seconds } });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/session') return json(route, { customerId });
    if (path === '/api/usage' && new URL(route.request().url()).searchParams.get('view') === 'activity') return json(route, accountActivity(customerId));
    if (path === '/api/usage') return json(route, usageSnapshot('0', { allowanceBytes: '0' }));
    if (path === '/api/access') return json(route, { entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/recovery/status') return json(route, { configured: false });
    if (path === '/api/payments/methods') return json(route, { enabled: true, mode: 'mock', simulation: true, methods: [{ code: 'mock', name: 'Mock provider', currency: 'USD', minMinor: 1, maxMinor: 100000 }] });
    return json(route, { error: 'unexpected_request' }, 500);
  });
}
async function openStaff(page: Page) { await page.goto('/'); await page.getByRole('button', { name: 'Staff', exact: true }).click(); }
async function openCustomer(page: Page) { await page.goto('/'); await page.goto('/#usage'); await expect(page.getByRole('heading', { name: 'Your internet', exact: true })).toBeVisible(); }

test('staff application enrolls MFA, remains pending, and exposes no sales or administration', async ({ page }, testInfo) => {
  let authenticated = false;
  await mock(page, async (route, path) => {
    if (path === '/api/staff/session') { await json(route, authenticated ? staff('agent', 'pending') : { error: 'not_authenticated' }, authenticated ? 200 : 401); return true; }
    if (path === '/api/staff/register') { expect(route.request().postDataJSON().password.length).toBeGreaterThanOrEqual(18); await json(route, { status: 'pending', next: 'login' }, 202); return true; }
    if (path === '/api/staff/login') { await json(route, { next: 'mfa_setup', expiresIn: 300, staffId }); return true; }
    if (path === '/api/staff/mfa/setup') { await json(route, { secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://totp/PasoFi%20staff%3Atest?secret=JBSWY3DPEHPK3PXP&issuer=PasoFi%20staff', expiresIn: 300, staffId }); return true; }
    if (path === '/api/staff/mfa/confirm') { authenticated = true; await json(route, staff('agent', 'pending')); return true; }
    return false;
  });
  await page.setViewportSize({ width: 320, height: 850 }); await openStaff(page);
  await page.getByRole('button', { name: 'New team member? Apply for access' }).click();
  await page.getByLabel('Your name').fill('New agent'); await page.getByLabel('Email', { exact: true }).fill('new@staff.invalid'); await page.getByLabel('Password', { exact: true }).fill('passwordpasswordpassword');
  await expect(page.getByRole('button', { name: 'Submit staff application' })).toBeDisabled();
  await page.getByLabel('Password', { exact: true }).fill('long unique password here');
  await expect(page.getByRole('button', { name: 'Submit staff application' })).toBeEnabled({ timeout: 30000 });
  await page.getByRole('button', { name: 'Submit staff application' }).click(); await expect(page.getByText('Your application has been received.', { exact: false })).toBeVisible();
  await page.getByLabel('Password', { exact: true }).fill('long unique password here'); await page.getByRole('button', { name: 'Continue to verification' }).click();
  await page.getByRole('button', { name: 'Create authenticator setup key' }).click(); await expect(page.getByTestId('mfa-setup-key')).toBeVisible(); await expect(page.getByRole('img', { name: 'Authenticator setup QR code' })).toBeVisible();
  await page.getByLabel('Authenticator code').fill('123456'); await page.getByRole('button', { name: 'Verify authenticator' }).click();
  await expect(page.getByRole('heading', { name: 'Waiting for administrator approval' })).toBeVisible(); await expect(page.getByTestId('mfa-setup-key')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Confirm demo sale' })).toHaveCount(0); await expect(page.getByRole('heading', { name: 'Administration', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('staff-pending-320.png'), fullPage: true });
});

test('MFA success cannot accept a different pre-existing staff cookie', async ({ page }) => {
  let afterMfa = false;
  await mock(page, async (route, path) => {
    if (path === '/api/staff/session') { await json(route, afterMfa ? staff('admin', 'approved', agentId) : { error: 'not_authenticated' }, afterMfa ? 200 : 401); return true; }
    if (path === '/api/staff/login') { await json(route, { next: 'mfa_verify', expiresIn: 300, staffId }); return true; }
    if (path === '/api/staff/mfa/verify') { afterMfa = true; await json(route, staff()); return true; }
    return false;
  });
  await openStaff(page); await page.getByLabel('Email', { exact: true }).fill('agent@staff.invalid'); await page.getByLabel('Password', { exact: true }).fill('long unique password here'); await page.getByRole('button', { name: 'Continue to verification' }).click();
  await page.getByLabel('Authenticator code').fill('123456'); await page.getByRole('button', { name: 'Verify authenticator' }).click();
  await expect(page.getByText('no staff account has been accepted', { exact: false })).toBeVisible(); await expect(page.getByRole('heading', { name: 'Administration', exact: true })).toHaveCount(0);
});

test('a lost agent sale response restores the exact intent and cannot debit stock twice', async ({ page }) => {
  const keys: string[] = []; let sold = false;
  await mock(page, async (route, path, method) => {
    if (path === '/api/staff/session') { await json(route, staff()); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [{ agentId: staffId, bundleId: 'flex', quantity: sold ? 0 : 1 }] }); return true; }
    if (path === '/api/staff/sales') {
      if (method === 'POST') { keys.push(route.request().headers()['idempotency-key']); expect(route.request().postDataJSON()).toEqual({ siteId, bundleId: 'flex', delivery: 'receipt', pairingCode: 'ABCD234567', payment: { method: 'cash', confirmed: true, amountMinor: 100, currency: 'USD' } }); if (!sold) { sold = true; await route.abort('failed'); } else await json(route, { sale: sale(), replayed: true }); }
      else await json(route, { sales: sold ? [sale()] : [], hasMore: false, nextOffset: null }); return true;
    }
    if (path === `/api/staff/sales/${saleId}/receipt`) { await json(route, { receipt: { sale: { ...sale(), payment: cashRecorded() }, voucher: { id: saleId, code: 'PRIVATEVOUCHER234567', state: 'issued' } }, simulation: true }); return true; }
    return false;
  });
  await openStaff(page); await page.getByLabel('Customer pairing code').fill('ABCD234567'); await page.getByRole('button', { name: 'Look up cash reference' }).click(); await page.getByRole('checkbox', { name: /simulated sale/ }).check(); await page.getByRole('button', { name: 'Confirm demo sale' }).click();
  await expect(page.getByText('Retry the saved request', { exact: false })).toBeVisible();
  await page.reload(); await page.getByRole('button', { name: 'Staff', exact: true }).click(); await expect(page.getByLabel('Customer pairing code')).toHaveValue('ABCD234567');
  await page.getByRole('checkbox', { name: /simulated sale/ }).check(); await page.getByRole('button', { name: 'Retry saved sale safely' }).click();
  await expect(page.getByText('stock was not debited twice', { exact: false })).toBeVisible(); expect(keys).toHaveLength(2); expect(new Set(keys).size).toBe(1);
  await page.getByRole('link', { name: 'Sales & receipts', exact: true }).click();
  await expect(page.getByText(`Sale reference: ${saleId}`)).toBeVisible();
  await page.getByRole('button', { name: 'View private receipt' }).click(); await expect(page.getByLabel('Voucher code', { exact: true })).toHaveValue('PRIVATEVOUCHER234567');
  await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { document.body.dataset.copiedVoucher = value; } } }); window.print = () => {}; });
  await page.getByRole('button', { name: 'Copy voucher' }).click(); await expect(page.locator('body')).toHaveAttribute('data-copied-voucher', 'PRIVATEVOUCHER234567');
  await page.getByRole('button', { name: 'Print receipt' }).click(); await page.emulateMedia({ media: 'print' });
  await expect(page.locator('.agent-print-receipt')).toContainText('PRIVATEVOUCHER234567'); await expect(page.locator('#root')).toBeHidden();
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint'))); await page.emulateMedia({ media: 'screen' }); await expect(page.locator('.agent-print-receipt')).toHaveCount(0);
  await page.getByRole('button', { name: 'Hide receipt' }).click(); await expect(page.getByLabel('Voucher code', { exact: true })).toHaveCount(0);
});

test('paper cash receipt is deliberate, needs no customer app, and recovers the exact sale before authorized printing', async ({ page }) => {
  const keys: string[] = [], payloads: unknown[] = [];
  let sold = false, paperEnabled = true, receiptReads = 0, deliveryReads = 0;
  await mock(page, async (route, path, method) => {
    if (path === '/api/capabilities') { await json(route, { ...capabilities, paperCashReceipts: paperEnabled, invoices: true, invoiceEmail: true }); return true; }
    if (path === '/api/staff/session') { await json(route, staff()); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [{ agentId: staffId, bundleId: 'flex', quantity: sold ? 0 : 1 }] }); return true; }
    if (path === '/api/staff/sales') {
      if (method === 'POST') {
        keys.push(route.request().headers()['idempotency-key']); payloads.push(route.request().postDataJSON());
        expect(route.request().postDataJSON()).toEqual({ siteId, bundleId: 'flex', delivery: 'paper', invoiceDelivery: { channel: 'download' }, payment: { method: 'cash', confirmed: true, amountMinor: 100, currency: 'USD' } });
        if (!sold) { sold = true; await route.abort('failed'); } else await json(route, { sale: { ...sale(), delivery: 'paper' }, replayed: true });
      } else await json(route, { sales: sold ? [{ ...sale(), delivery: 'paper' }] : [], hasMore: false, nextOffset: null });
      return true;
    }
    if (path === `/api/staff/sales/${saleId}/receipt`) { receiptReads++; await json(route, { receipt: { sale: { ...sale(), delivery: 'paper', payment: cashRecorded() }, voucher: { id: saleId, code: 'PAPERONLYVOUCHER2345', state: 'issued' } } }); return true; }
    if (path === `/api/staff/sales/${saleId}/delivery`) { deliveryReads++; await json(route, { error: 'no_sms' }, 404); return true; }
    return false;
  });
  await page.setViewportSize({ width: 320, height: 844 }); await openStaff(page);
  await expect(page.getByLabel('Customer delivery')).toHaveValue('receipt');
  await page.getByLabel('Customer delivery').selectOption('paper');
  await expect(page.getByRole('combobox', { name: 'Invoice copy', exact: true })).toHaveValue('download');
  await expect(page.getByLabel('Invoice email', { exact: true })).toHaveCount(0);
  await expect(page.getByText('No customer app, pairing code or phone is needed.', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Customer pairing code')).toHaveCount(0);
  await expect(page.getByLabel('Customer mobile number')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Confirm demo sale', exact: true })).toBeDisabled();
  await page.getByRole('checkbox', { name: /simulated sale/ }).check(); await page.getByRole('button', { name: 'Confirm demo sale', exact: true }).click();
  await expect(page.getByText('Retry the saved request', { exact: false })).toBeVisible();
  paperEnabled = false; await page.reload(); await page.getByRole('button', { name: 'Staff', exact: true }).click();
  await expect(page.getByLabel('Customer delivery')).toHaveValue('paper'); await expect(page.getByLabel('Customer delivery')).toBeDisabled();
  await page.getByRole('checkbox', { name: /simulated sale/ }).check(); await page.getByRole('button', { name: 'Retry saved sale safely', exact: true }).click();
  await expect(page.getByText('stock was not debited twice', { exact: false })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Invoice copy', exact: true })).toHaveValue('download');
  await expect(page.getByLabel('Invoice email', { exact: true })).toHaveCount(0);
  expect(keys).toHaveLength(2); expect(new Set(keys).size).toBe(1); expect(payloads[0]).toEqual(payloads[1]);
  await expect(page.getByLabel('Voucher code', { exact: true })).toHaveValue('PAPERONLYVOUCHER2345'); expect(receiptReads).toBe(1);
  await page.getByRole('button', { name: 'Hide receipt', exact: true }).click();
  await page.getByRole('link', { name: 'Sales & receipts', exact: true }).click();
  await page.getByRole('button', { name: 'Delivery status', exact: true }).click();
  await expect(page.getByText('This sale uses a paper receipt.', { exact: false })).toBeVisible();
  expect(deliveryReads).toBe(0); await expect(page.getByRole('button', { name: 'Request SMS resend' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close delivery status', exact: true }).click();
  await page.getByRole('button', { name: 'View private receipt', exact: true }).click();
  await expect(page.getByLabel('Voucher code', { exact: true })).toHaveValue('PAPERONLYVOUCHER2345'); expect(receiptReads).toBe(2);
  await page.evaluate(() => { window.print = () => {}; });
  await page.getByRole('button', { name: 'Print receipt', exact: true }).click(); await page.emulateMedia({ media: 'print' });
  await expect(page.locator('.agent-print-receipt')).toContainText('PAPERONLYVOUCHER2345');
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint'))); await page.emulateMedia({ media: 'screen' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('link', { name: 'Sell', exact: true }).click();
  await page.getByRole('combobox', { name: 'Invoice copy', exact: true }).selectOption('email');
  await page.getByLabel('Invoice email', { exact: true }).fill('paper.customer@example.invalid');
  await page.getByRole('button', { name: 'Refresh inventory and sales', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Invoice copy', exact: true })).toHaveValue('email');
  await expect(page.getByLabel('Invoice email', { exact: true })).toHaveValue('paper.customer@example.invalid');
});

test('a confirmed walk-in receipt offers optional voucher delivery and downloads the voucher', async ({ page }) => {
  const confirmedSale = { ...sale(), delivery: 'paper', simulation: false, payment: {
    method: 'cash', evidence: 'agent_attestation', receivedMinor: 100, currency: 'USD',
    confirmedAt: new Date().toISOString(), confirmedBy: staffId,
  } };
  const voucherCode = 'WALK-IN-TEST-VOUCHER';
  let refunded = false;
  await mock(page, async (route, path) => {
    if (path === '/api/staff/session') { await json(route, staff()); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [] }); return true; }
    if (path === '/api/staff/sales') { await json(route, { sales: [confirmedSale], hasMore: false, nextOffset: null }); return true; }
    if (path === `/api/staff/sales/${saleId}/receipt`) {
      await json(route, { receipt: { sale: confirmedSale, voucher: {
        id: saleId, code: refunded ? '' : voucherCode, state: refunded ? 'refunded' : 'valid',
      } } });
      return true;
    }
    return false;
  });
  await page.addInitScript(() => {
    window.print = () => { document.body.dataset.printed = 'yes'; };
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (value: string) => { document.body.dataset.copiedVoucher = value; },
    } });
  });
  await page.setViewportSize({ width: 320, height: 844 });
  await openStaff(page);
  await page.getByRole('link', { name: 'Sales & receipts', exact: true }).click();
  await page.getByRole('button', { name: 'View private receipt', exact: true }).click();

  const delivery = page.getByRole('group', { name: 'Voucher delivery', exact: true });
  const email = delivery.getByRole('checkbox', { name: 'Email voucher', exact: true });
  const download = delivery.getByRole('checkbox', { name: 'Download voucher', exact: true });
  const whatsapp = delivery.getByRole('checkbox', { name: 'Send voucher to WhatsApp', exact: true });
  await expect(email).not.toBeChecked();
  await expect(download).not.toBeChecked();
  await expect(whatsapp).not.toBeChecked();
  await expect(delivery.getByRole('button')).toHaveCount(0);
  await email.check();
  await whatsapp.check();
  await download.check();
  await delivery.getByLabel('Customer email', { exact: true }).fill('buyer@example.invalid');
  await delivery.getByLabel('Customer WhatsApp number', { exact: true }).fill('077 123 4567');
  await expect(delivery.getByRole('link', { name: 'Open email draft' })).toHaveAttribute('href',
    'mailto:buyer@example.invalid?subject=PasoFi%20voucher');
  await expect(delivery.getByRole('link', { name: 'Open WhatsApp chat' })).toHaveAttribute('href', 'https://wa.me/263771234567');
  await delivery.getByRole('button', { name: 'Copy voucher message' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-copied-voucher', new RegExp(voucherCode));
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    delivery.getByRole('button', { name: 'Save voucher file' }).click(),
  ]);
  expect(file.suggestedFilename()).toBe('pasofi-voucher.txt');
  expect(await readFile(await file.path(), 'utf8')).toContain(`\n${voucherCode}\n`);
  expect(await page.locator('body').getAttribute('data-printed')).toBeNull();
  await expect(page.getByRole('button', { name: 'Print receipt', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await email.uncheck();
  await expect(delivery.getByLabel('Customer email', { exact: true })).toHaveCount(0);
  await expect(whatsapp).toBeChecked();
  await expect(download).toBeChecked();
  await page.getByRole('button', { name: 'Hide receipt' }).click();
  refunded = true;
  await page.getByRole('button', { name: 'View private receipt', exact: true }).click();
  await expect(page.getByText('State: refunded.', { exact: false })).toBeVisible();
  await expect(delivery).toHaveCount(0);
});

test('unavailable walk-in and SMS delivery keep the paired default', async ({ page }) => {
  const mutations: string[] = [];
  await mock(page, async (route, path, method) => {
    if (method === 'POST') mutations.push(path);
    if (path === '/api/capabilities') { await json(route, { ...capabilities, paperCashReceipts: false, deliverySms: false }); return true; }
    if (path === '/api/staff/session') { await json(route, staff()); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [] }); return true; }
    if (path === '/api/staff/sales') { await json(route, { sales: [], hasMore: false, nextOffset: null }); return true; }
    return false;
  });
  await openStaff(page);
  await expect(page.getByLabel('Customer delivery')).toHaveValue('receipt');
  await expect(page.getByRole('option', { name: 'Walk-in voucher · no customer app needed · not enabled', exact: true })).toHaveJSProperty('disabled', true);
  await expect(page.getByLabel('Customer delivery').locator('option[value="sms"], option[value="both"]')).toHaveCount(0);
  await expect(page.getByLabel('Customer pairing code')).toBeVisible();
  expect(mutations).toEqual([]);
});

for (const savedDelivery of ['sms', 'both'] as const) {
  test(`saved ${savedDelivery} sale still retries unchanged when SMS becomes unavailable`, async ({ page }) => {
    const key = '12345678-1234-4123-8123-123456789abc';
    const legacy = { siteId, bundleId: 'flex', delivery: savedDelivery, phone: '263771234567',
      ...(savedDelivery === 'both' ? { pairingCode: 'ABCD234567' } : {}) };
    await page.addInitScript(({ staffId, key, legacy }) => sessionStorage.setItem(
      `pamofi.operation:staff:${staffId}:sale`, JSON.stringify({ key, payload: JSON.stringify(legacy) }),
    ), { staffId, key, legacy });
    await mock(page, async (route, path, method) => {
      if (path === '/api/capabilities') { await json(route, { ...capabilities, deliverySms: false }); return true; }
      if (path === '/api/staff/session') { await json(route, staff()); return true; }
      if (path === '/api/staff/inventory') { await json(route, { inventory: [] }); return true; }
      if (path === '/api/staff/sales' && method === 'POST') {
        expect(route.request().headers()['idempotency-key']).toBe(key);
        expect(route.request().postDataJSON()).toEqual(legacy);
        await json(route, { sale: { ...sale(), delivery: savedDelivery }, replayed: true });
        return true;
      }
      if (path === '/api/staff/sales') { await json(route, { sales: [], hasMore: false, nextOffset: null }); return true; }
      return false;
    });
    await openStaff(page);
    const delivery = page.getByLabel('Customer delivery');
    await expect(delivery).toHaveValue(savedDelivery);
    await expect(delivery).toBeDisabled();
    await expect(page.getByLabel('Customer mobile number')).toHaveValue(legacy.phone);
    await page.getByRole('checkbox', { name: /without collecting payment again/ }).check();
    await page.getByRole('button', { name: 'Retry saved sale safely' }).click();
    await expect(page.getByText('stock was not debited twice', { exact: false })).toBeVisible();
    await expect(delivery).toHaveValue('receipt');
    await expect(delivery.locator('option[value="sms"], option[value="both"]')).toHaveCount(0);
    await expect(page.getByLabel('Customer mobile number')).toHaveCount(0);
  });
}

test('support sees scoped delivery evidence but cannot expose vouchers or resend SMS', async ({ page }) => {
  await mock(page, async (route, path) => {
    if (path === '/api/staff/session') { await json(route, staff('support')); return true; }
    if (path === '/api/staff/sales') { await json(route, { sales: [{ ...sale(), delivery: 'sms' }], hasMore: false, nextOffset: null }); return true; }
    if (path.endsWith('/delivery')) { await json(route, { state: 'unknown', simulation: true, attempts: [{ id: saleId, state: 'unknown', createdAt: new Date().toISOString(), deliveredAt: null, chargeAmount: null, chargeScale: null, chargeCurrency: null }] }); return true; }
    return false;
  });
  await openStaff(page); await page.getByRole('button', { name: 'Delivery status', exact: true }).click(); await expect(page.getByText('Simulated SMS: Delivery outcome unknown')).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Commission' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'View private receipt' })).toHaveCount(0); await expect(page.getByRole('button', { name: 'Request SMS resend' })).toHaveCount(0);
});

test('administrators can reconcile recorded commission with the agent and sale reference', async ({ page }) => {
  await mock(page, async (route, path) => {
    if (path === '/api/staff/session') { await json(route, staff('admin')); return true; }
    if (path === '/api/staff/users') { await json(route, { users: [staff('admin'), staff('agent', 'approved', agentId)], nextCursor: null }); return true; }
    if (path === '/api/admin/bundles') { await json(route, { products: [{ ...product, published: false }] }); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [] }); return true; }
    if (path === '/api/staff/sales') { await json(route, { sales: [{ ...sale(), agentId, priceMinor: 50, commissionMinor: 2, commissionBps: 500, simulation: false }], hasMore: false, nextOffset: null }); return true; }
    return false;
  });
  await openStaff(page);
  await page.getByRole('button', { name: 'Sales', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: saleId });
  await expect(row).toContainText(agentId);
  await expect(row).toContainText('agent member');
  await expect(row).toContainText('0.50');
  await expect(row).toContainText('0.02');
  await expect(row.getByRole('button', { name: 'View private receipt' })).toBeVisible();
  await expect(page.getByLabel('Voucher code', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Bundles', exact: true }).click();
  await expect(page.getByLabel('Publication reason')).toHaveCount(0);
  await page.getByRole('button', { name: 'Publish flex', exact: true }).click();
  await expect(page.getByLabel('Publication reason')).toHaveAccessibleDescription('At least 10 characters. It is saved in the audit history.');
  await expect(page.getByLabel('Publication reason')).toBeFocused();
  await expect(page.getByRole('button', { name: 'Publish bundle', exact: true })).toBeDisabled();
  await page.getByLabel('Publication reason').fill('Ready for customers');
  await expect(page.getByRole('button', { name: 'Publish bundle', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByLabel('Publication reason')).toHaveCount(0);
});

test('administrator can refresh, view and clear reported hotspot connections', async ({ page }) => {
  let connected = true;
  await mock(page, async (route, path) => {
    if (path === '/api/staff/session') { await json(route, staff('admin')); return true; }
    if (path === '/api/admin/network/reviews') { await json(route, { reviews: [], hasMore: false }); return true; }
    if (path !== '/api/admin/network/connections') return false;
    const at = new Date().toISOString();
    await json(route, { connections: connected ? [{ id: saleId, siteName: site.name, startedAt: at, lastAccountingAt: at, chargedBytes: '300', recent: true }] : [], truncated: false });
    return true;
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin');
  const menu = page.getByRole('button', { name: 'Menu · Overview', exact: true });
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('button', { name: 'Wi-Fi sessions', exact: true })).toBeHidden();
  await menu.click();
  await page.getByRole('button', { name: 'Wi-Fi sessions', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Menu · Wi-Fi sessions', exact: true })).toHaveAttribute('aria-expanded', 'false');
  const connections = page.getByRole('region', { name: 'Hotspot connections' });
  await expect(connections.getByRole('list', { name: 'Open hotspot connections' })).toContainText(site.name);
  await expect(connections.getByText('Recent accounting', { exact: true })).toBeVisible();
  connected = false;
  await connections.getByRole('button', { name: 'Refresh connections' }).click();
  await expect(connections.getByText('No open hotspot connections have been reported.')).toBeVisible();
});

test('administrator reviews exact over-quota router counters while the customer charge remains capped', async ({ page }) => {
  let submissions = 0;
  await mock(page, async (route, path) => {
    if (path === '/api/staff/session') { await json(route, staff('admin')); return true; }
    if (path === '/api/admin/network/connections') { await json(route, {connections:[],truncated:false}); return true; }
    if (path === '/api/admin/network/reviews') {
      const at = new Date().toISOString();
      await json(route, {reviews:[{id:saleId,customerId,siteId,nasId,state:'uncertain',version:'3',
        uploadHigh:'1000000',downloadHigh:'7388896',chargedBytes:'8388608',reservedBytes:'8388608',
        absentVerifiedAt:at,credentialFencedAt:at,reason:'usage_requires_reconciliation',accountingAnomaly:true}],hasMore:false});
      return true;
    }
    if (path === `/api/admin/network/reviews/${saleId}/resolve`) {
      submissions++;
      expect(route.request().postDataJSON()).toMatchObject({expectedVersion:'3',finalUpload:'1000000',finalDownload:'7388896'});
      await json(route,{state:'closed',grantId:saleId,chargedBytes:'8388608',additionalBytes:'0',replayed:false});
      return true;
    }
    return false;
  });
  await page.goto('/admin');
  await page.getByRole('button',{name:'Wi-Fi sessions',exact:true}).click();
  await page.getByRole('button',{name:'Review final accounting'}).click();
  await expect(page.getByText(/maximum customer charge is 8388608 bytes/)).toBeVisible();
  await page.getByLabel('Verified final upload bytes').fill('1000000');
  await page.getByLabel('Verified final download bytes').fill('7388896');
  await page.getByLabel('Evidence reference',{exact:true}).fill('Local test evidence');
  await page.getByLabel('Resolution reason').fill('Compared both final counters.');
  await page.getByRole('checkbox').check();
  await page.getByRole('button',{name:'Resolve using verified final counts'}).click();
  await expect(page.getByText(/Review closed with 8388608 cumulative bytes charged/)).toBeVisible();
  expect(submissions).toBe(1);
});

test('administrator approval uses the reviewed version and allocation excludes unpublished bundles', async ({ page }) => {
  let applicant = staff('agent', 'pending', agentId); let allocation: unknown, decision: unknown;
  await mock(page, async (route, path, method) => {
    if (path === '/api/staff/session') { await json(route, staff('admin')); return true; }
    if (path === '/api/staff/users') { await json(route, { users: [staff('admin'), applicant], nextCursor: null }); return true; }
    if (path === `/api/staff/users/${agentId}/decision`) { decision = route.request().postDataJSON(); applicant = { ...staff('agent', 'approved', agentId), version: 2 }; await json(route, applicant); return true; }
    if (path === '/api/admin/bundles') { await json(route, { products: [{ ...product, published: true }, { ...product, id: 'draft', published: false }] }); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [] }); return true; }
    if (path === '/api/admin/inventory/allocations' && method === 'POST') { allocation = route.request().postDataJSON(); expect(route.request().headers()['idempotency-key']).toMatch(/^[a-f0-9-]{36}$/); await json(route, { allocated: true }, 201); return true; }
    return false;
  });
  await openStaff(page); await page.getByRole('button', { name: 'Team', exact: true }).click(); await page.getByRole('button', { name: 'Review access' }).click(); await page.getByRole('checkbox', { name: site.name, exact: true }).check(); await page.getByLabel('Reason', { exact: true }).fill('Verified staff application and assigned site'); await page.getByRole('button', { name: 'Save staff decision' }).click();
  await expect(page.getByText('Staff decision saved.', { exact: false })).toBeVisible();
  expect(decision).toEqual({ expectedVersion: 1, status: 'approved', role: 'agent', siteIds: [siteId], reason: 'Verified staff application and assigned site' });
  await page.getByRole('button', { name: 'Agent stock', exact: true }).click(); await page.getByRole('combobox', { name: 'Agent', exact: true }).selectOption(agentId); await page.getByRole('combobox', { name: 'Bundle', exact: true }).selectOption('flex');
  await expect(page.getByRole('combobox', { name: 'Bundle', exact: true }).locator('option')).toHaveCount(2); await expect(page.getByLabel('Reason', { exact: true })).toHaveAttribute('minlength', '10'); await page.getByLabel('Quantity').fill('3'); await page.getByLabel('Reason', { exact: true }).fill('Three bundles for the reviewed pilot'); await page.getByRole('button', { name: 'Allocate inventory' }).click(); await expect(page.getByText('Inventory allocation confirmed.', { exact: false })).toBeVisible();
  expect(allocation).toEqual({ agentId, bundleId: 'flex', quantity: 3, reason: 'Three bundles for the reviewed pilot' });
});

test('private pairing delivers a receipt and voucher redemption queues access without claiming connectivity', async ({ page }) => {
  let paired = false, redeemed = false; const receipt = { sale: { ...sale(), siteName: 'Goromonzi agent' }, voucher: { id: saleId, code: 'PRIVATEVOUCHER234567', state: 'issued' } };
  await mock(page, async (route, path, method) => {
    if (path === '/api/receipt-pairings' && method === 'POST') { expect(route.request().postDataJSON()).toEqual({ bundleId: 'flex' }); paired = true; await json(route, { pairing: { id: saleId, code: 'ABCD234567', expiresAt: future() } }, 201); return true; }
    if (path === `/api/receipt-pairings/${saleId}`) { await json(route, { status: 'ready', receipt }); return true; }
    if (path === '/api/vouchers/redeem') { expect(route.request().postDataJSON()).toEqual({ code: receipt.voucher.code }); redeemed = true; await json(route, { entitlementId: saleId, replayed: false }); return true; }
    if (path === '/api/access') { await json(route, { entitlements: redeemed ? [{ id: saleId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: null, revoked_at: null, start_by: future() }] : [], hasMore: false, nextOffset: null }); return true; }
    return false;
  });
  await openCustomer(page); await page.goto('/#receipt'); await page.getByRole('button', { name: 'Get a code for the agent' }).click(); await expect(page.getByLabel('Private voucher')).toHaveValue(receipt.voucher.code); await expect(page.locator('.private-receipt')).toContainText('Goromonzi agent'); expect(paired).toBe(true);
  const saved = await page.evaluate(() => ({ ...sessionStorage }));
  expect(JSON.stringify(saved)).not.toContain(receipt.voucher.code);
  expect(saved[`pamofi.operation:customer:${customerId}:paid-receipt`]).toBe(saleId);
  await page.reload();
  await expect(page.getByLabel('Private voucher')).toHaveValue(receipt.voucher.code);
  await page.getByRole('button', { name: "Redeem this receipt's voucher" }).click(); await expect(page.getByText('Queued · not connected', { exact: true })).toBeVisible(); await expect(page.getByLabel('Private voucher')).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => /:(receipt-pairing|paid-receipt)$/.test(key)))).toEqual([]);
});

test('checkout survives a lost response and only authoritative fulfillment unlocks a new purchase', async ({ page }) => {
  const keys: string[] = []; let paid = false, lost = true;
  await mock(page, async (route, path, method) => {
    if (path === '/api/orders' && method === 'POST') { keys.push(route.request().headers()['idempotency-key']); if (lost) { lost = false; await route.abort('failed'); } else await json(route, { order: order() }, 201); return true; }
    if (path === '/api/orders' && method === 'GET') { const lookupKey = new URL(route.request().url()).searchParams.get('requestKey'); expect(lookupKey).toBe(keys[0]); await json(route, { lookupKey, orders: [] }); return true; }
    if (path === `/api/orders/${orderId}/checkout`) { await json(route, { attemptId: saleId, state: 'pending', redirectUrl: 'https://payments.example.test/checkout', simulation: true }); return true; }
    if (path === `/api/orders/${orderId}/status`) { await json(route, { order: order(paid ? 'payment_confirmed' : 'awaiting_payment'), attempts: [{ id: saleId, state: paid ? 'verified_success' : 'pending' }], entitlementId: paid ? saleId : null, entitlementRevokedAt: null, fulfillmentState: paid ? 'fulfilled' : 'unconfirmed', simulation: true }); return true; }
    if (path === `/api/orders/${orderId}/mock-payment`) { paid = true; await json(route, { state: 'fulfilled', simulation: true }); return true; }
    return false;
  });
  await openCustomer(page); await page.goto('/#checkout'); await page.getByRole('checkbox', { name: /reviewed the price/ }).check(); await page.getByRole('button', { name: 'Prepare checkout' }).click(); await expect(page.getByText('Checkout could not be confirmed.', { exact: false })).toBeVisible();
  await page.reload(); await page.goto('/#usage'); await expect(page.getByText('Your checkout is still saved. Its order could not be loaded.', { exact: false })).toBeVisible(); expect(keys).toHaveLength(1); await expect(page.getByRole('button', { name: 'Check saved checkout status' })).toBeVisible(); await page.getByRole('checkbox', { name: /reviewed the price/ }).check(); await page.getByRole('button', { name: 'Retry this checkout safely' }).click(); await expect(page.getByRole('link', { name: /Continue to payment provider/ })).toHaveAttribute('href', 'https://payments.example.test/checkout');
  expect(keys).toHaveLength(2); expect(new Set(keys).size).toBe(1); await page.getByRole('button', { name: 'Check verified payment status' }).click(); await expect(page.getByText('Payment not confirmed.', { exact: false })).toBeVisible(); await expect(page.getByRole('button', { name: 'Review another bundle' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Simulate successful payment' }).click(); await expect(page.getByText('Simulated payment verified.', { exact: false })).toBeVisible(); await page.getByRole('button', { name: 'Review another bundle' }).click(); await expect(page.getByRole('button', { name: 'Prepare checkout' })).toBeVisible(); expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.includes('purchase-details') || key.includes(':checkout:') || key.includes(':order:')))).toEqual([]);
});

test('network credentials are private and prepared access stays unconnected until accounting confirms it', async ({ page }) => {
  let prepared = false, connected = false, disconnect = false;
  await mock(page, async (route, path) => {
    if (path === '/api/capabilities') { await json(route, { ...capabilities, networkAccess: true }); return true; }
    if (path === '/api/network/sites') { await json(route, { accessPoints: [{ siteId, nasId, siteName: site.name, name: 'Test router', loginUrl: 'https://hotspot.example.test/login' }] }); return true; }
    if (path === '/api/usage' && new URL(route.request().url()).searchParams.get('view') === 'activity') return json(route, accountActivity(customerId));
    if (path === '/api/usage') { const snapshot = usageSnapshot('0', { queuedBytes: connected ? '0' : '5000000000' }); snapshot.session = prepared ? { grantId: saleId, entitlementId: saleId, siteId, nasId, state: connected ? 'active' : 'pending', connected: connected && !disconnect, issuedAt: new Date().toISOString(), lastAccountingAt: connected ? new Date().toISOString() : null, deadline: future(), reservedBytes: '5000000000', chargedBytes: '0', reservationOutstandingBytes: '5000000000', disconnectRequested: disconnect, accountingAnomaly: false, accountingStale: false } : null; snapshot.connectivity = prepared ? connected ? 'recent_accounting' : 'pending' : 'none'; await json(route, snapshot); return true; }
    if (path === '/api/network/credentials') { prepared = true; await json(route, { siteId, nasId, username: 'short-lived-user', password: 'short-lived-password', expiresAt: future(), loginUrl: 'https://hotspot.example.test/login' }); return true; }
    if (path === '/api/network/disconnect') { disconnect = true; await json(route, { state: 'disconnect_pending' }, 202); return true; }
    return false;
  });
  await openCustomer(page); await page.getByRole('button', { name: 'Connect to Wi-Fi' }).click(); await expect(page.getByText('Sign-in pending · not confirmed connected', { exact: true })).toBeVisible(); await page.getByText('Manual connection details', { exact: true }).click(); await expect(page.getByRole('link', { name: /Open registered hotspot sign-in/ })).toHaveAttribute('href', 'https://hotspot.example.test/login'); await expect(page.getByRole('button', { name: 'Connect now →' })).toHaveCount(0);
  expect(await page.evaluate(() => JSON.stringify({ local: localStorage, session: sessionStorage })) ).not.toContain('short-lived-password');
  connected = true;
  await page.getByRole('button', { name: 'Check connection', exact: true }).click();
  await expect(page.getByText('Connected · recent router report', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Disconnect this hotspot session' }).click(); await expect(page.getByText('Disconnect awaiting confirmation', { exact: true })).toBeVisible(); await expect(page.getByText('No active hotspot session', { exact: true })).toHaveCount(0);
});

test('the customer account omits device transfer but keeps the explicit app sign-in fallback', async ({ page }) => {
  const code = 'p'.repeat(43); let created = 0;
  await mock(page, async (route, path) => {
    if (path !== '/api/handoff') return false;
    created++;
    await json(route, { handoffCode: code, expiresIn: 120 });
    return true;
  });
  await page.goto('/#account');
  await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Continue on another device', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create one-time handoff code', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Accept handoff', exact: true })).toHaveCount(0);
  await page.goto('/handoff');
  await page.getByRole('button', { name: 'Create a code for the PasoFi app', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'App sign-in code', exact: true })).toBeVisible();
  expect(created).toBe(0);
  await page.getByRole('button', { name: 'Create one-time handoff code', exact: true }).click();
  await expect(page.getByLabel('One-time handoff code')).toHaveValue(code);
  expect(created).toBe(1);
  expect(page.url()).not.toContain(code);
});

test('handoff requires explicit consent and refuses a mismatched or blocked resulting cookie', async ({ page }) => {
  const code = 'h'.repeat(43); let requests = 0;
  await mock(page, async (route, path) => { if (path === '/api/handoff/redeem') { requests++; expect(route.request().postDataJSON()).toEqual({ handoffCode: code }); await json(route, { customerId: agentId }); return true; } return false; });
  await page.goto('/handoff'); await page.getByLabel('One-time handoff code').fill(code); await expect(page.getByRole('button', { name: 'Confirm sign-in' })).toBeDisabled(); expect(requests).toBe(0); await page.getByRole('checkbox', { name: /my own PasoFi account/ }).check(); await page.getByRole('button', { name: 'Confirm sign-in' }).click(); await expect(page.getByRole('alert')).toContainText('did not keep the transferred session'); expect(page.url()).not.toContain(code);
});

for (const phase of ['initial session', 'MFA confirmation'] as const) {
  test(`a held ${phase} response cannot restore staff access after another tab signs out`, async ({ page }) => {
    let release!: () => void, requested!: () => void, mfaAccepted = false;
    const gate = new Promise<void>(resolve => { release = resolve; }), held = new Promise<void>(resolve => { requested = resolve; });
    await mock(page, async (route, path) => {
      if (path === '/api/staff/session') {
        if (phase === 'initial session' || mfaAccepted) { requested(); await gate; await json(route, staff('agent', 'pending')); }
        else await json(route, { error: 'not_authenticated' }, 401);
        return true;
      }
      if (path === '/api/staff/login') { await json(route, { next: 'mfa_setup', expiresIn: 300, staffId }); return true; }
      if (path === '/api/staff/mfa/setup') { await json(route, { secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://totp/PasoFi%20staff%3Atest?secret=JBSWY3DPEHPK3PXP&issuer=PasoFi%20staff', expiresIn: 300, staffId }); return true; }
      if (path === '/api/staff/mfa/confirm') { mfaAccepted = true; await json(route, staff('agent', 'pending')); return true; }
      return false;
    });
    await openStaff(page);
    if (phase === 'MFA confirmation') {
      await page.getByLabel('Email', { exact: true }).fill('agent@staff.invalid'); await page.getByLabel('Password', { exact: true }).fill('long unique password here'); await page.getByRole('button', { name: 'Continue to verification' }).click(); await page.getByRole('button', { name: 'Create authenticator setup key' }).click(); await expect(page.getByTestId('mfa-setup-key')).toBeVisible(); await expect(page.getByRole('img', { name: 'Authenticator setup QR code' })).toBeVisible(); await page.getByLabel('Authenticator code').fill('123456'); await page.getByRole('button', { name: 'Verify authenticator' }).click();
    }
    await held;
    await page.evaluate(() => { const channel = new BroadcastChannel('pamofi.staff-session'); channel.postMessage({ kind: 'signed_out' }); channel.close(); });
    await expect(page.getByText('The staff account changed in another tab.', { exact: false })).toBeVisible();
    const response = page.waitForResponse(result => new URL(result.url()).pathname === '/api/staff/session' && result.status() === 200); release(); await (await response).finished();
    await page.getByLabel('Email', { exact: true }).fill('still-signed-out@staff.invalid');
    await expect(page.getByRole('button', { name: 'Continue to verification' })).toBeEnabled(); await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0); await expect(page.getByRole('heading', { name: 'Waiting for administrator approval' })).toHaveCount(0); await expect(page.getByTestId('mfa-setup-key')).toHaveCount(0);
  });
}

test('staff can filter and page open shifts and pending refunds', async ({ page }) => {
  const shift = (id:string) => ({id,agentId:staffId,siteId,currency:'USD',openingMinor:'0',openedAt:future(),closedAt:null,countedMinor:null,expectedMinor:'0',differenceMinor:null,saleCount:'0',salesMinor:'0',commissionMinor:'0',refundsMinor:'0',commissionReversedMinor:'0'});
  const refund = (id:string) => ({id,saleId:id,siteName:site.name,bundleId:'mini',amountMinor:50,currency:'USD',reason:'Controlled refund history',state:'paying',requestedAt:future(),events:[]});
  await mock(page, async (route,path) => {
    if(path==='/api/staff/session'){await json(route,staff());return true;}
    if(path==='/api/staff/inventory'){await json(route,{inventory:[]});return true;}
    if(path==='/api/staff/sales'){await json(route,{sales:[],hasMore:false});return true;}
    if(path!=='/api/staff/cash-shifts' && path!=='/api/staff/cash-refunds')return false;
    const query=new URL(route.request().url()).searchParams, before=query.get('before');
    if(before)expect(query.get('active')).toBe('true');
    const id=before?orderId:saleId;
    const nextCursor=query.get('active')==='true'&&!before?saleId:null;
    await json(route,path.endsWith('shifts')?{shifts:[shift(id)],currencies:['USD'],nextCursor}:{refunds:[refund(id)],nextCursor});
    return true;
  });
  await openStaff(page);
  await page.getByRole('link', { name: 'Cash drawer', exact: true }).click();
  await page.getByLabel('Open shifts only').check();
  await page.getByRole('button',{name:'Load more shifts'}).click();
  await expect(page.getByRole('button',{name:'Count and close'})).toHaveCount(2);
  await expect(page.getByRole('button',{name:'Load more shifts'})).toHaveCount(0);
  await page.getByRole('link', { name: 'Refunds', exact: true }).click();
  await page.getByLabel('Pending refunds only').check();
  await page.getByRole('button',{name:'Load more refunds'}).click();
  await expect(page.getByRole('button',{name:'Record returned cash'})).toHaveCount(2);
  await expect(page.getByRole('button',{name:'Load more refunds'})).toHaveCount(0);
});

test('only a serialized rolled-back sale rejection unlocks the form; ambiguous gateway errors retain its key', async ({ page }) => {
  const keys: string[] = []; let attempts = 0, sold = false;
  await mock(page, async (route, path, method) => {
    if (path === '/api/staff/session') { await json(route, staff()); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [{ agentId: staffId, bundleId: 'flex', quantity: sold ? 0 : 1 }] }); return true; }
    if (path === '/api/staff/sales') {
      if (method === 'POST') {
        keys.push(route.request().headers()['idempotency-key']); attempts++;
        if (attempts === 1) await json(route, { error: 'cash_sale_site_unavailable' }, 409);
        // Older servers may return this before checking whether the sale committed.
        else if (attempts === 2) await json(route, { error: 'site_unavailable' }, 409);
        else { sold = true; await json(route, { sale: sale(), replayed: true }); }
      } else await json(route, { sales: sold ? [sale()] : [], hasMore: false, nextOffset: null });
      return true;
    }
    return false;
  });
  await openStaff(page); await page.getByLabel('Customer pairing code').fill('ABCD234567'); await page.getByRole('button', { name: 'Look up cash reference' }).click(); await page.getByRole('checkbox', { name: /simulated sale/ }).check(); await page.getByRole('button', { name: 'Confirm demo sale' }).click();
  await expect(page.getByText('Return any cash received for this sale to the customer.', { exact: false })).toBeVisible();
  await expect(page.getByText('This request did not record a sale or debit inventory.', { exact: false })).toBeVisible(); await expect(page.getByLabel('Customer pairing code')).toBeEnabled(); expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':sale')))).toEqual([]);
  await page.getByLabel('Customer pairing code').fill('JKLM234567'); await page.getByRole('button', { name: 'Look up cash reference' }).click(); await page.getByRole('checkbox', { name: /simulated sale/ }).check(); await page.getByRole('button', { name: 'Confirm demo sale' }).click(); await expect(page.getByRole('button', { name: 'Retry saved sale safely' })).toBeEnabled(); await expect(page.getByLabel('Customer pairing code')).toBeDisabled();
  expect(keys).toHaveLength(2); expect(keys[1]).not.toBe(keys[0]); await page.getByRole('button', { name: 'Retry saved sale safely' }).click(); await expect(page.getByText('stock was not debited twice', { exact: false })).toBeVisible(); expect(keys[2]).toBe(keys[1]);
});

test('an expired unused quote clears retry state only after verified idempotent server closure', async ({ page }) => {
  const keys: string[] = []; let closed = false, closeCalls = 0;
  await mock(page, async (route, path, method) => {
    if (path === '/api/orders' && method === 'POST') { keys.push(route.request().headers()['idempotency-key']); await json(route, { order: { ...order(), id: keys.length > 1 ? agentId : orderId, quote_expires_at: keys.length > 1 ? future() : new Date(Date.now() - 60_000).toISOString() } }, 201); return true; }
    if (path === `/api/orders/${orderId}/checkout`) { await json(route, { error: 'order_not_payable' }, 409); return true; }
    if (path === `/api/orders/${agentId}/checkout`) { await json(route, { attemptId: saleId, state: 'pending', redirectUrl: null, simulation: true }); return true; }
    if (path === `/api/orders/${orderId}/expire-unused`) {
      expect(method).toBe('POST'); expect(route.request().postDataJSON()).toEqual({}); closeCalls++;
      if (!closed) { closed = true; await route.abort('failed'); }
      else await json(route, { orderId, state: 'expired_unused', safeToRequote: true, replayed: true });
      return true;
    }
    return false;
  });
  await openCustomer(page); await page.goto('/#checkout'); await page.getByRole('checkbox', { name: /reviewed the price/ }).check(); await page.getByRole('button', { name: 'Prepare checkout' }).click(); await expect(page.getByText('This order cannot begin payment.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel this unpaid checkout' }).click(); await expect(page.getByText('Quote closure could not be verified.', { exact: false })).toBeVisible(); expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':purchase-details')).length)).toBe(1); await expect(page.getByRole('combobox', { name: 'Purchase site', exact: true })).toHaveCount(0); await expect(page.locator('.purchase-location')).toHaveCount(0);
  await page.getByRole('button', { name: 'Cancel this unpaid checkout' }).click(); await expect(page.getByText('Your unpaid checkout was cancelled.', { exact: false })).toBeVisible(); expect(closeCalls).toBe(2); expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.includes('purchase-details') || key.includes(':checkout:') || key.includes(':order:')))).toEqual([]);
  await expect(page.locator('.purchase-location')).toHaveCount(0);
  await page.getByRole('checkbox', { name: /reviewed the price/ }).check(); await page.getByRole('button', { name: 'Prepare checkout' }).click(); await expect(page.getByText('Simulation checkout prepared.', { exact: false })).toBeVisible(); expect(keys).toHaveLength(2); expect(keys[1]).not.toBe(keys[0]);
});

test('published cash-only bundles open private pairing and require the exact agent cash confirmation', async ({ page }) => {
  let received: unknown;
  await mock(page, async (route, path, method) => {
    if (path === '/api/capabilities') { await json(route, { ...capabilities, demo: false, paymentMode: 'disabled', paymentCheckout: false, deliverySms: false }); return true; }
    if (path === '/api/bundles') { await json(route, { products: [product], candidate: false }); return true; }
    // A live cash sale is allowed only at a site that has passed commissioning.
    // Other tests keep the default site unapproved to exercise the fail-closed path.
    if (path === '/api/staff/sites') { await json(route, { sites: [{ ...site, cashSalesApproved: true }] }); return true; }
    if (path === '/api/staff/session') { await json(route, staff()); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [{ agentId: staffId, bundleId: 'flex', quantity: 1 }] }); return true; }
    if (path === '/api/staff/sales') { if (method === 'POST') { received = route.request().postDataJSON(); await json(route, { sale: { ...sale(), simulation: false, payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 100, currency: 'USD', confirmedAt: new Date().toISOString(), confirmedBy: staffId } }, replayed: false }); } else await json(route, { sales: [], hasMore: false, nextOffset: null }); return true; }
    return false;
  });
  await page.goto('/#bundles'); await page.getByRole('button', { name: 'Buy 5 GB for 7 days from an agent' }).click(); await expect(page.getByRole('heading', { name: 'Receive a private agent receipt' })).toBeVisible(); const summary = page.getByRole('complementary').filter({ has: page.getByRole('heading', { name: 'Data bundle', exact: true }) }); await expect(summary.getByText('$1.00', { exact: true })).toBeVisible(); await expect(summary).not.toContainText('FLEX'); await expect(page.getByRole('button', { name: 'Prepare checkout' })).toHaveCount(0); await expect(page.getByRole('button', { name: 'Get a code for the agent' })).toBeEnabled();
  await page.getByRole('button', { name: 'Back to bundles', exact: true }).click(); await page.getByRole('button', { name: 'Staff', exact: true }).click(); await page.getByLabel('Customer pairing code').fill('ABCD234567'); await page.getByRole('button', { name: 'Look up cash reference' }).click(); await expect(page.getByRole('button', { name: 'Confirm cash and issue voucher' })).toBeDisabled(); await page.getByRole('checkbox', { name: 'I have received $1.00 in cash from this customer.', exact: true }).check(); await page.getByRole('button', { name: 'Confirm cash and issue voucher' }).click();
  await page.getByRole('link', { name: 'Sales & receipts', exact: true }).click();
  await expect(page.getByText('Cash received: $1.00 · confirmed by agent', { exact: true })).toBeVisible(); expect(received).toEqual({ siteId, bundleId: 'flex', delivery: 'receipt', pairingCode: 'ABCD234567', payment: { method: 'cash', confirmed: true, amountMinor: 100, currency: 'USD' } });
});

test('an agent can switch from a paused cash site to an approved site without enabling sales at the paused site', async ({ page }) => {
  const pausedSite = { id: '22222222-2222-4222-8222-222222222222', name: 'Paused sales location', cashSalesApproved: false };
  let received: unknown;
  await mock(page, async (route, path, method) => {
    if (path === '/api/capabilities') { await json(route, { ...capabilities, demo: false, paymentMode: 'disabled', paymentCheckout: false, deliverySms: false }); return true; }
    if (path === '/api/staff/session') { await json(route, { ...staff(), siteIds: [pausedSite.id, siteId] }); return true; }
    if (path === '/api/staff/sites') { await json(route, { sites: [pausedSite, { ...site, cashSalesApproved: true }] }); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [{ agentId: staffId, bundleId: 'flex', quantity: 1 }] }); return true; }
    if (path === '/api/staff/sales') {
      if (method === 'POST') { received = route.request().postDataJSON(); await json(route, { sale: { ...sale(), simulation: false }, replayed: false }); }
      else await json(route, { sales: [], hasMore: false, nextOffset: null });
      return true;
    }
    return false;
  });
  await openStaff(page);
  const location = page.getByRole('combobox', { name: 'Sale site', exact: true });
  await expect(location).toHaveValue(siteId);
  await expect(location).toBeEnabled();
  await location.selectOption(pausedSite.id);
  await expect(page.getByRole('button', { name: 'Confirm cash and issue voucher' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Look up cash reference' })).toBeDisabled();
  await location.selectOption(siteId);
  await page.getByLabel('Customer pairing code').fill('ABCD234567');
  await page.getByRole('button', { name: 'Look up cash reference' }).click();
  await page.getByRole('checkbox', { name: 'I have received $1.00 in cash from this customer.', exact: true }).check();
  await expect(page.getByRole('button', { name: 'Confirm cash and issue voucher' })).toBeEnabled();
  await location.selectOption(pausedSite.id);
  await expect(page.getByRole('button', { name: 'Confirm cash and issue voucher' })).toBeDisabled();
  await expect(page.getByRole('checkbox', { name: 'I have received $1.00 in cash from this customer.', exact: true })).not.toBeChecked();
  expect(received).toBeUndefined();
  await location.selectOption(siteId);
  await page.getByRole('button', { name: 'Look up cash reference' }).click();
  await page.getByRole('checkbox', { name: 'I have received $1.00 in cash from this customer.', exact: true }).check();
  await page.getByRole('button', { name: 'Confirm cash and issue voucher' }).click();
  await expect(page.getByText('Sale confirmed: $1.00.', { exact: false })).toBeVisible();
  expect(received).toMatchObject({ siteId, bundleId: 'flex', payment: { method: 'cash', confirmed: true, amountMinor: 100, currency: 'USD' } });
});

test('a legacy committed sale retries its exact saved body without inventing cash evidence', async ({ page }) => {
  const key = '12345678-1234-4123-8123-123456789abc', legacy = { siteId, bundleId: 'flex', delivery: 'receipt', pairingCode: 'ABCD234567' };
  await page.addInitScript(({ staffId, key, legacy }) => sessionStorage.setItem(`pamofi.operation:staff:${staffId}:sale`, JSON.stringify({ key, payload: JSON.stringify(legacy) })), { staffId, key, legacy });
  await mock(page, async (route, path, method) => {
    if (path === '/api/staff/session') { await json(route, staff()); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [{ agentId: staffId, bundleId: 'flex', quantity: 0 }] }); return true; }
    if (path === '/api/staff/sales') { if (method === 'POST') { expect(route.request().headers()['idempotency-key']).toBe(key); expect(route.request().postDataJSON()).toEqual(legacy); await json(route, { sale: sale(), replayed: true }); } else await json(route, { sales: [], hasMore: false, nextOffset: null }); return true; }
    return false;
  });
  await openStaff(page); await expect(page.getByText('Do not collect cash again.', { exact: false })).toBeVisible(); await page.getByRole('checkbox', { name: /without collecting payment again/ }).check(); await page.getByRole('button', { name: 'Retry saved sale safely' }).click(); await expect(page.getByText('stock was not debited twice', { exact: false })).toBeVisible(); await page.getByRole('link', { name: 'Sales & receipts', exact: true }).click(); await expect(page.getByText('Cash confirmation was not recorded for this earlier sale.', { exact: true })).toBeVisible();
});

test('managed staff can be approved when unrelated commerce reads fail', async ({ page }) => {
  let decided = false;
  await mock(page, async (route, path) => {
    if (path === '/api/capabilities') { await json(route, { ...capabilities, staffSales: false, vouchers: false, receiptPairing: false, paymentCheckout: false }); return true; }
    if (path === '/api/staff/session') { await json(route, staff('admin')); return true; }
    if (path === '/api/staff/users') { await json(route, { users: [staff('admin'), { ...staff('agent', 'pending', agentId), mfaEnrolled: false, managedSignIn: true, siteIds: [] }], nextCursor: null }); return true; }
    if (path === '/api/admin/bundles' || path === '/api/staff/inventory') { await json(route, { error: 'unavailable' }, 503); return true; }
    if (path === `/api/staff/users/${agentId}/decision`) {
      expect(route.request().postDataJSON()).toMatchObject({ status: 'approved', role: 'agent', siteIds: [siteId] });
      decided = true; await json(route, { ...staff('agent', 'approved', agentId), mfaEnrolled: false, managedSignIn: true, version: 2 }); return true; }
    return false;
  });
  await openStaff(page); await page.getByRole('button', { name: 'Team', exact: true }).click(); await page.getByRole('button', { name: 'Review access' }).click();
  await page.getByRole('checkbox', { name: site.name, exact: true }).check(); await page.getByLabel('Reason', { exact: true }).fill('Reviewed assigned-site agent application');
  await page.getByRole('button', { name: 'Save staff decision' }).click(); await expect(page.getByText('Staff decision saved.', { exact: false })).toBeVisible(); expect(decided).toBe(true);
  await page.getByRole('button', { name: 'Bundles', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Bundles could not be loaded.');
  await expect(page.getByRole('button', { name: 'Retry unavailable sections' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Save draft bundle' })).toHaveCount(0);
});

test('paused commerce allows administrator onboarding and stock preparation without collecting cash', async ({ page }) => {
  let draft: unknown, allocated: unknown;
  await mock(page, async (route, path, method) => {
    if (path === '/api/capabilities') { await json(route, { ...capabilities, staffSales: false, inventoryAllocation: true, vouchers: false, receiptPairing: false, paymentCheckout: false }); return true; }
    if (path === '/api/staff/session') { await json(route, staff('admin')); return true; }
    if (path === '/api/staff/users') { await json(route, { users: [staff('admin'), staff('agent', 'approved', agentId)], nextCursor: null }); return true; }
    if (path === '/api/admin/inventory/allocations') { allocated = route.request().postDataJSON(); await json(route, { allocationId: saleId, replayed: false }, 201); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [] }); return true; }
    if (path === '/api/admin/bundles') {
      if (method === 'POST') { draft = route.request().postDataJSON(); await json(route, { product: { ...product, published: false } }, 201); }
      else await json(route, { products: [{ ...product, published: true }], currencies: ['USD', 'ZWG'] });
      return true;
    }
    return false;
  });
  await openStaff(page); await page.getByRole('button', { name: 'Team', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Onboard your agents' })).toBeVisible();
  await expect(page.getByLabel('Agent application link')).toHaveValue(new URL('/#staff?apply=1', page.url()).href);
  await page.getByRole('button', { name: 'Bundles', exact: true }).click();
  await page.getByLabel('Unique version ID').fill('review-draft'); await page.getByRole('combobox', { name: 'Currency', exact: true }).selectOption('ZWG'); await page.getByLabel('Price', { exact: true }).fill('1.50'); await page.getByLabel('Data allowance in GB').fill('3'); await page.getByLabel('Validity in days').fill('2'); await page.getByLabel('Reason', { exact: true }).fill('Prepare reviewed draft before launch');
  await page.getByRole('button', { name: 'Save draft bundle' }).click(); await expect(page.getByText('A new draft bundle version is saved.', { exact: false })).toBeVisible();
  expect(draft).toEqual({ id: 'review-draft', priceMinor: 150, currency: 'ZWG', byteLimit: '3000000000', validitySeconds: 172800, published: false, reason: 'Prepare reviewed draft before launch' });
  await page.getByRole('button', { name: 'Agent stock', exact: true }).click();
  await expect(page.getByText('Customer sales are paused.', { exact: false })).toBeVisible();
  await page.getByRole('combobox', { name: 'Agent', exact: true }).selectOption(agentId); await page.getByRole('combobox', { name: 'Bundle', exact: true }).selectOption('flex');
  await page.getByLabel('Quantity', { exact: true }).fill('5'); await page.getByLabel('Reason', { exact: true }).fill('Prepare chosen agent before launch');
  await page.getByRole('button', { name: 'Allocate inventory', exact: true }).click();
  await expect(page.getByText('Inventory allocation confirmed.', { exact: false })).toBeVisible();
  expect(allocated).toEqual({ agentId, bundleId: 'flex', quantity: 5, reason: 'Prepare chosen agent before launch' });
});

test('new sales omit SMS when it is off and an invalid paired reference stays editable before sale', async ({ page }) => {
  const requests: unknown[] = [];
  await mock(page, async (route, path, method) => {
    if (path === '/api/capabilities') { await json(route, { ...capabilities, deliverySms: false }); return true; }
    if (path === '/api/staff/session') { await json(route, staff()); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [{ agentId: staffId, bundleId: 'flex', quantity: 1 }] }); return true; }
    if (path === '/api/staff/sales') {
      if (method === 'POST') { requests.push(route.request().postDataJSON()); await json(route, { sale: sale(), replayed: false }, 201); }
      else await json(route, { sales: [], hasMore: false, nextOffset: null });
      return true;
    }
    return false;
  });
  await openStaff(page);
  const delivery = page.getByLabel('Customer delivery');
  await expect(delivery).toHaveValue('receipt');
  await expect(delivery.locator('option[value="sms"], option[value="both"]')).toHaveCount(0);
  await expect(page.getByLabel('Customer mobile number')).toHaveCount(0);
  const pairingCode = page.getByLabel('Customer pairing code');
  await pairingCode.fill('ABC');
  await page.getByRole('button', { name: 'Look up cash reference' }).click();
  await expect(page.getByRole('button', { name: 'Confirm demo sale' })).toBeDisabled();
  await expect(page.getByText(/complete customer reference/)).toBeVisible();
  await expect(pairingCode).toBeEnabled();
  expect(requests).toHaveLength(0);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':sale')))).toEqual([]);
  await pairingCode.fill('ABCD-234 567');
  await page.getByRole('button', { name: 'Look up cash reference' }).click();
  await page.getByRole('checkbox', { name: /simulated sale/ }).check();
  await page.getByRole('button', { name: 'Confirm demo sale' }).click();
  await expect(page.getByText('Demo sale confirmed:', { exact: false })).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ delivery: 'receipt', pairingCode: 'ABCD234567' });
});

for (const confirmed of [false, true]) {
  test(`with SMS off, a saved SMS sale replays unchanged and clears legacy delivery after ${confirmed ? 'confirmation' : 'rejection'}`, async ({ page }) => {
    const key = '12345678-1234-4123-8123-123456789abc';
    const draft = confirmed
      ? { siteId, bundleId: 'flex', delivery: 'both', pairingCode: 'ABCD234567', phone: '263771234567' }
      : { siteId, bundleId: 'flex', delivery: 'sms', phone: '+263 12' };
    const storageKey = `pamofi.operation:staff:${staffId}:sale`;
    const saved = JSON.stringify({ key, payload: JSON.stringify(draft) });
    const requests: { key: string; body: unknown }[] = [];
    await page.addInitScript(({ storageKey, saved }) => sessionStorage.setItem(storageKey, saved), { storageKey, saved });
    await mock(page, async (route, path, method) => {
      if (path === '/api/capabilities') { await json(route, { ...capabilities, deliverySms: false }); return true; }
      if (path === '/api/staff/session') { await json(route, staff()); return true; }
      if (path === '/api/staff/inventory') { await json(route, { inventory: [{ agentId: staffId, bundleId: 'flex', quantity: 1 }] }); return true; }
      if (path !== '/api/staff/sales') return false;
      if (method === 'POST') {
        requests.push({ key: route.request().headers()['idempotency-key'], body: route.request().postDataJSON() });
        if (requests.length === 1) await json(route, { error: 'unavailable' }, 503);
        else if (confirmed) await json(route, { sale: { ...sale(), delivery: draft.delivery }, replayed: true });
        else await json(route, { error: 'invalid_sale' }, 400);
      } else await json(route, { sales: [], hasMore: false, nextOffset: null });
      return true;
    });

    await openStaff(page);
    const delivery = page.getByLabel('Customer delivery');
    const phone = page.getByLabel('Customer mobile number');
    const retry = page.getByRole('button', { name: 'Retry saved sale safely' });
    await expect(delivery).toHaveValue(draft.delivery);
    await expect(delivery).toBeDisabled();
    await expect(phone).toHaveValue(draft.phone);
    await expect(phone).toBeDisabled();
    await page.getByRole('checkbox', { name: /without collecting payment again/ }).check();
    await retry.click();
    await expect(page.getByText(/The service is temporarily unavailable/)).toBeVisible();
    await expect(retry).toBeEnabled();
    await expect(phone).toBeDisabled();
    expect(await page.evaluate(storageKey => sessionStorage.getItem(storageKey), storageKey)).toBe(saved);

    await retry.click();
    await expect(page.getByText(confirmed ? /stock was not debited twice/ : /This request did not record a sale or debit inventory/)).toBeVisible();
    expect(requests).toEqual([{ key, body: draft }, { key, body: draft }]);
    expect(await page.evaluate(storageKey => sessionStorage.getItem(storageKey), storageKey)).toBeNull();
    await expect(delivery).toHaveValue('receipt');
    await expect(delivery.locator('option[value="sms"], option[value="both"]')).toHaveCount(0);
    await expect(phone).toHaveCount(0);
    await expect(page.getByLabel('Customer pairing code')).toBeEnabled();
    await expect(page.getByLabel('Customer pairing code')).toHaveValue('');
  });
}

test('an old malformed pending sale is editable after its authoritative validation rejection', async ({ page }) => {
  const key = '12345678-1234-4123-8123-123456789abc', invalid = { siteId, bundleId: 'flex', delivery: 'receipt', pairingCode: 'ABC' };
  await page.addInitScript(({ staffId, key, invalid }) => sessionStorage.setItem(`pamofi.operation:staff:${staffId}:sale`, JSON.stringify({ key, payload: JSON.stringify(invalid) })), { staffId, key, invalid });
  await mock(page, async (route, path, method) => {
    if (path === '/api/staff/session') { await json(route, staff()); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [{ agentId: staffId, bundleId: 'flex', quantity: 1 }] }); return true; }
    if (path === '/api/staff/sales') {
      if (method === 'POST') { expect(route.request().headers()['idempotency-key']).toBe(key); expect(route.request().postDataJSON()).toEqual(invalid); await json(route, { error: 'invalid_sale' }, 400); }
      else await json(route, { sales: [], hasMore: false, nextOffset: null });
      return true;
    }
    return false;
  });
  await openStaff(page); await page.getByRole('checkbox', { name: /without collecting payment again/ }).check(); await page.getByRole('button', { name: 'Retry saved sale safely' }).click();
  await expect(page.getByText('This request did not record a sale or debit inventory.', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Customer pairing code')).toBeEnabled();
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':sale')))).toEqual([]);
});

test('allocation rollbacks permit correction while legacy rejection and lost responses preserve the original request', async ({ page }) => {
  const keys: string[] = [];
  await mock(page, async (route, path, method) => {
    if (path === '/api/staff/session') { await json(route, staff('admin')); return true; }
    if (path === '/api/staff/users') { await json(route, { users: [staff('admin'), staff('agent', 'approved', agentId)], nextCursor: null }); return true; }
    if (path === '/api/admin/bundles') { await json(route, { products: [{ ...product, published: true }] }); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [] }); return true; }
    if (path === '/api/admin/inventory/allocations' && method === 'POST') {
      keys.push(route.request().headers()['idempotency-key']);
      if (keys.length <= 3) await json(route, { error: ['allocation_agent_not_eligible', 'site_or_bundle_unavailable', 'agent_not_eligible'][keys.length - 1] }, 409);
      else if (keys.length === 4) await route.abort('failed');
      else await json(route, { allocationId: saleId, replayed: true });
      return true;
    }
    return false;
  });
  await openStaff(page); await page.getByRole('button', { name: 'Agent stock', exact: true }).click();
  await page.getByRole('combobox', { name: 'Agent', exact: true }).selectOption(agentId); await page.getByRole('combobox', { name: 'Bundle', exact: true }).selectOption('flex'); await page.getByLabel('Reason', { exact: true }).fill('Allocate reviewed stock to assigned site');
  await page.getByRole('button', { name: 'Allocate inventory' }).click(); await expect(page.getByText('The selected agent is no longer approved', { exact: false })).toBeVisible(); await expect(page.getByLabel('Quantity')).toBeEnabled();
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':allocation')))).toEqual([]);
  await page.getByRole('button', { name: 'Allocate inventory' }).click(); await expect(page.getByText('The selected site or bundle is no longer available.', { exact: false })).toBeVisible(); await expect(page.getByLabel('Quantity')).toBeEnabled();
  await page.getByRole('button', { name: 'Allocate inventory' }).click(); await expect(page.getByRole('button', { name: 'Retry saved allocation safely' })).toBeEnabled(); await expect(page.getByLabel('Quantity')).toBeDisabled();
  await page.getByRole('button', { name: 'Retry saved allocation safely' }).click(); await expect.poll(() => keys.length).toBe(4); await expect(page.getByRole('button', { name: 'Retry saved allocation safely' })).toBeEnabled(); await expect(page.getByLabel('Quantity')).toBeDisabled();
  await page.getByRole('button', { name: 'Retry saved allocation safely' }).click(); await expect(page.getByText('Inventory allocation confirmed.', { exact: false })).toBeVisible();
  expect(keys).toHaveLength(5); expect(new Set(keys.slice(0, 3)).size).toBe(3); expect(keys[3]).toBe(keys[2]); expect(keys[4]).toBe(keys[2]);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':allocation')))).toEqual([]);
});

test('administrator must confirm identity verification before recovering another authenticator', async ({ page }) => {
  let payload: unknown;
  await mock(page, async (route, path) => {
    if (path === '/api/staff/session') { await json(route, staff('admin')); return true; }
    if (path === '/api/staff/users') { await json(route, { users: [staff('admin'), staff('agent', 'approved', agentId)], nextCursor: null }); return true; }
    if (path === '/api/admin/bundles') { await json(route, { products: [] }); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [] }); return true; }
    if (path === `/api/staff/users/${agentId}/recover-mfa`) {
      payload = route.request().postDataJSON();
      await json(route, { ...staff('agent', 'pending', agentId), siteIds: [], version: 2, mfaEnrolled: false }); return true;
    }
    return false;
  });
  await openStaff(page); await page.getByRole('button', { name: 'Team', exact: true }).click();
  await page.getByRole('button', { name: 'Review access' }).click();
  await page.getByLabel('Decision').selectOption('recover_mfa');
  await page.getByLabel('Reason', { exact: true }).fill('Verified identity by independent process');
  await expect(page.getByRole('button', { name: 'Save staff decision' })).toBeDisabled();
  await page.getByRole('checkbox', { name: /I verified this person/ }).check();
  await page.getByRole('button', { name: 'Save staff decision' }).click();
  await expect(page.getByText('Authenticator recovery started.', { exact: false })).toBeVisible();
  expect(payload).toEqual({ expectedVersion: 1, reason: 'Verified identity by independent process' });
});

test('staff password recovery remains honestly unavailable without qualified delivery', async ({ page }) => {
  await mock(page, async (route, path) => {
    if (path === '/api/staff/session') { await json(route, { error: 'not_authenticated' }, 401); return true; }
    if (path === '/api/staff/password-reset/availability') { await json(route, { enabled: false }); return true; }
    return false;
  });
  await openStaff(page); await page.getByText('Need help signing in?').click();
  await expect(page.getByText('Staff password reset by email is not available yet.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reset staff password' })).toHaveCount(0);
});

test('qualified staff password reset uses a generic request and retains the authenticator', async ({ page }) => {
  const resetCode = 'A'.repeat(43), requests: unknown[] = [];
  await mock(page, async (route, path) => {
    if (path === '/api/staff/session') { await json(route, { error: 'not_authenticated' }, 401); return true; }
    if (path === '/api/staff/password-reset/availability') { await json(route, { enabled: true }); return true; }
    if (path === '/api/staff/password-reset/request') { requests.push(route.request().postDataJSON()); await json(route, { status: 'accepted' }, 202); return true; }
    if (path === '/api/staff/password-reset/confirm') { requests.push(route.request().postDataJSON()); await json(route, { status: 'password_reset', mfaUnchanged: true }); return true; }
    return false;
  });
  await openStaff(page); await page.getByText('Need help signing in?').click(); await page.getByRole('button', { name: 'Reset staff password' }).click();
  await page.getByLabel('Staff email').fill('staff@example.test'); await page.getByRole('button', { name: 'Send recovery code' }).click();
  await expect(page.getByText('If this address is eligible', { exact: false })).toBeVisible();
  await page.getByLabel('Recovery code').fill(resetCode); await page.getByLabel('New password', { exact: true }).fill('A new synthetic passphrase'); await page.getByLabel('Confirm new password').fill('A different synthetic passphrase');
  await page.getByRole('button', { name: 'Change password' }).click(); await expect(page.getByText('The new passwords do not match.')).toBeVisible(); expect(requests).toHaveLength(1);
  await page.getByLabel('Confirm new password').fill('A new synthetic passphrase'); await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByText('Password changed. Sign in with your new password and existing authenticator.')).toBeVisible();
  expect(requests).toEqual([{ email: 'staff@example.test' }, { email: 'staff@example.test', code: resetCode, password: 'A new synthetic passphrase' }]);
});

test('refund cash reservation survives a lost response and cash is returned only after explicit confirmation',async({page})=>{
 const refundId='12345678-1234-4123-8123-123456789abc';let state='approved';const prepared:string[]=[];let payouts=0;
 const refund=()=>({id:refundId,saleId,siteName:site.name,bundleId:'flex',amountMinor:100,currency:'USD',reason:'Unused bundle returned by customer',state,requestedAt:future(),decisionNote:'Approved by a separate supervisor',auditHead:'a'.repeat(64),events:[]});
 await mock(page,async(route,path,method)=>{
  if(path==='/api/staff/session'){await json(route,staff());return true;}
  if(path==='/api/staff/inventory'){await json(route,{inventory:[]});return true;}
  if(path==='/api/staff/sales'){await json(route,{sales:[],hasMore:false,nextOffset:null});return true;}
  if(path==='/api/staff/cash-refunds'){await json(route,{refunds:[refund()]});return true;}
  if(path===`/api/staff/cash-refunds/${refundId}/prepare-payout`){expect(method).toBe('POST');prepared.push(route.request().headers()['idempotency-key']);state='paying';if(prepared.length===1)await route.abort();else await json(route,{refund:refund(),replayed:true});return true;}
  if(path===`/api/staff/cash-refunds/${refundId}/payout`){expect(route.request().postDataJSON()).toEqual({confirmed:true});payouts++;state='paid';await json(route,{refund:refund()});return true;}
  return false;
 });
 await openStaff(page);await page.getByRole('link', { name: 'Cash drawer', exact: true }).click(); await page.getByRole('link', { name: 'Refunds', exact: true }).click(); await page.getByRole('button',{name:'Prepare cash return',exact:true}).click();
 await page.getByRole('checkbox',{name:'The customer is present and I am ready to return the approved amount.'}).check();await page.getByRole('button',{name:'Reserve cash for refund'}).click();
 await expect(page.getByRole('button',{name:'Retry saved refund request'})).toBeEnabled();expect(payouts).toBe(0);
 await page.reload();await page.getByRole('button',{name:'Staff',exact:true}).click();
 await page.getByRole('checkbox',{name:'I am recovering the saved request and will not return cash a second time.'}).check();await page.getByRole('button',{name:'Retry saved refund request'}).click();
 await expect(page.getByText('Cash reserved.',{exact:false})).toBeVisible();expect(new Set(prepared).size).toBe(1);expect(prepared.length).toBe(2);expect(payouts).toBe(0);
 await page.getByRole('button',{name:'Record returned cash'}).click();await expect(page.getByRole('button',{name:'Confirm cash returned'})).toBeDisabled();
 await page.getByRole('checkbox',{name:'I have returned $1.00 in cash to this customer.'}).check();await page.getByRole('button',{name:'Confirm cash returned'}).click();
 await expect(page.getByText('Cash return recorded.',{exact:false})).toBeVisible();expect(payouts).toBe(1);await expect(page.getByRole('button',{name:'Record returned cash'})).toHaveCount(0);
});

for(const requiresMfa of [false,true])test(requiresMfa?'fresh MFA returns to the saved shift count for explicit confirmation':'a lost shift-close response restores the original count and key after reload',async({page})=>{
 const shiftId='12345678-1234-4123-8123-123456789abc';let closed=false;const requests:{key:string;body:unknown}[]=[];
 const shift=()=>({id:shiftId,agentId:staffId,siteId,currency:'USD',openingMinor:'100',openedAt:future(),closedAt:closed?future():null,countedMinor:closed?'190':null,expectedMinor:'200',differenceMinor:closed?'-10':null,closeNote:closed?'Ten cents short after count':null,saleCount:'1',salesMinor:'100',commissionMinor:'10',refundsMinor:'0',pendingRefundsMinor:'0',commissionReversedMinor:'0'});
 await mock(page,async(route,path)=>{
  if(path==='/api/staff/onesa/complete'){await json(route,{authenticated:true});return true;}
  if(path==='/api/staff/session'){await json(route,staff());return true;}
  if(path==='/api/staff/inventory'){await json(route,{inventory:[]});return true;}
  if(path==='/api/staff/sales'){await json(route,{sales:[],hasMore:false,nextOffset:null});return true;}
  if(path==='/api/staff/cash-shifts'){await json(route,{shifts:[shift()],currencies:['USD']});return true;}
  if(path===`/api/staff/cash-shifts/${shiftId}/close`){requests.push({key:route.request().headers()['idempotency-key'],body:route.request().postDataJSON()});if(requests.length===1 && requiresMfa)await json(route,{error:'staff_mfa_required'},428);else {closed=true;if(requests.length===1)await route.abort();else await json(route,{shift:shift(),replayed:!requiresMfa});}return true;}
  return false;
 });
 await openStaff(page);await page.getByRole('link', { name: 'Cash drawer', exact: true }).click(); await page.getByRole('button',{name:'Count and close'}).click();await page.getByLabel('Counted cash').fill('1.90');await page.getByLabel('Reconciliation note').fill('Ten cents short after count');await page.getByRole('checkbox',{name:'I have counted the cash and confirm this amount.'}).check();await page.getByRole('button',{name:'Confirm counted cash and close'}).click();
 if(requiresMfa){
  await expect(page.getByRole('button',{name:'Verify staff sign-in'})).toBeFocused();
  await expect(page.getByRole('button',{name:'Retry saved shift request'})).toBeDisabled();
 }else await expect(page.getByRole('button',{name:'Retry saved shift request'})).toBeEnabled();
 if(requiresMfa){
  const state='s'.repeat(43);
  await page.evaluate(state=>sessionStorage.setItem('pasofi-onesa-flow:'+state,JSON.stringify({staff:true,returnTo:'/admin',expires:Date.now()+300_000})),state);
  await page.goto('/onesa-callback.html?code=synthetic-step-up&state='+state);
  await expect(page).toHaveURL(/\/admin$/);
 }else await page.goto('/admin');
 await expect(page.getByRole('heading',{name:'Recover saved shift request'})).toBeFocused();
 await expect(page.getByText('Saved closing count for '+site.name+': USD 1.90.',{exact:false})).toBeVisible();
 expect(requests).toHaveLength(1);
 await page.getByRole('checkbox',{name:'I am retrying the saved request without changing the cash count.'}).check();await page.getByRole('button',{name:'Retry saved shift request'}).click();await expect(page.getByText('Cash shift saved.',{exact:false})).toBeVisible();await expect(page.getByText('Difference: USD -0.10')).toBeVisible();expect(requests).toHaveLength(2);expect(requests[1]).toEqual(requests[0]);
});


test('agent application link opens registration but preserves an authenticated staff session', async ({ page }) => {
  let authenticated = false;
  await mock(page, async (route, path) => {
    if (path === '/api/staff/session') { await json(route, authenticated ? staff('agent', 'pending') : { error: 'not_authenticated' }, authenticated ? 200 : 401); return true; }
    return false;
  });
  await page.goto('/#staff?apply=1');
  await expect(page.getByRole('heading', { name: 'Apply for staff access' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Submit staff application' })).toBeVisible();
  await page.reload(); await expect(page.getByRole('heading', { name: 'Apply for staff access' })).toBeVisible();
  authenticated = true; await page.reload();
  await expect(page.getByRole('heading', { name: 'Waiting for administrator approval' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Submit staff application' })).toHaveCount(0);
});

test('an approved agent can inspect assigned stock before sales are enabled', async ({ page }) => {
  const writes: string[] = [];
  await mock(page, async (route, path, method) => {
    if (method !== 'GET') writes.push(path);
    if (path === '/api/capabilities') { await json(route, { ...capabilities, demo: false, staffSales: false, vouchers: false, receiptPairing: false, paymentCheckout: false }); return true; }
    if (path === '/api/staff/session') { await json(route, staff()); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [{ agentId: staffId, bundleId: 'flex', quantity: 5 }] }); return true; }
    if (path === '/api/staff/sales') { await json(route, { sales: [], hasMore: false, nextOffset: null }); return true; }
    return false;
  });
  await openStaff(page);
  await expect(page.getByText('Voucher sales are not enabled in this environment.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm cash and issue voucher', exact: true })).toBeDisabled();
  await expect(page.getByRole('combobox', { name: 'Sale site', exact: true })).toHaveValue(siteId);
  await page.getByRole('link', { name: 'Stock', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Available inventory' }).locator('..')).toContainText('5');
  expect(writes).toEqual([]);
});

for (const hostname of ['login.pasofi.mobile.onesa.eu', 'wifi.pasofi.mobile.onesa.eu'])
test(`registered PasoFi hotspot ${hostname} connects by HTTPS POST without exposing secrets in URLs`, async ({ page }) => {
  const loginUrl = `https://${hostname}/login`;
  await mock(page, async (route, path) => {
    if (path === '/api/capabilities') { await json(route, { ...capabilities, networkAccess: true }); return true; }
    if (path === '/api/usage' && new URL(route.request().url()).searchParams.get('view') === 'activity') return json(route, accountActivity(customerId));
    if (path === '/api/usage') { await json(route, usageSnapshot('0', { queuedBytes: '5000000000' })); return true; }
    if (path === '/api/network/sites') { await json(route, { accessPoints: [{ siteId, nasId, siteName: site.name, name: 'Test router', loginUrl }] }); return true; }
    if (path === '/api/network/credentials') { await json(route, { siteId, nasId, username: 'private-connection-user', password: 'private-connection-password', expiresAt: future(), loginUrl }); return true; }
    return false;
  });
  let posted = false;
  await page.route(loginUrl, async route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().url()).toBe(loginUrl);
    const form = new URLSearchParams(route.request().postData()!);
    expect(form.get('username')).toBe('private-connection-user');
    expect(form.get('password')).toBe('private-connection-password');
    posted = true;
    await route.fulfill({ contentType: 'text/html', body: '<h1>Hotspot confirmed</h1>' });
  });
  await openCustomer(page);
  await expect(page.getByRole('combobox', { name: /location|Hotspot site/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Connect to Wi-Fi' }).click();
  await expect(page.getByLabel('Hotspot username', { exact: true })).not.toBeVisible();
  await expect(page.getByLabel('Hotspot password', { exact: true })).not.toBeVisible();
  await page.getByRole('button', { name: 'Connect now →' }).click();
  await expect(page.getByRole('heading', { name: 'Hotspot confirmed' })).toBeVisible();
  expect(posted).toBe(true);
  expect(page.url()).toBe(loginUrl);
});

test('a rejected shift close releases the old count before the agent settles a refund', async ({page}) => {
  const shiftId = '12345678-1234-4123-8123-123456789abc';
  let closed = false;
  const requests: {key: string; counted: number}[] = [];
  const shift = () => ({id:shiftId,agentId:staffId,siteId,currency:'USD',openingMinor:'100',openedAt:future(),closedAt:closed?future():null,countedMinor:closed?'50':null,expectedMinor:closed?'50':'100',differenceMinor:closed?'0':null,closeNote:closed?'Counted after the refund':null,saleCount:'0',salesMinor:'0',commissionMinor:'0',refundsMinor:closed?'50':'0',commissionReversedMinor:'0'});
  await mock(page, async (route,path) => {
    if (path === '/api/staff/session') { await json(route,staff()); return true; }
    if (path === '/api/staff/cash-shifts') { await json(route,{shifts:[shift()],currencies:['USD']}); return true; }
    if (path === `/api/staff/cash-shifts/${shiftId}/close`) {
      requests.push({key:route.request().headers()['idempotency-key'],counted:route.request().postDataJSON().countedMinor});
      if (requests.length === 1) await json(route,{error:'refund_payout_pending'},409);
      else {closed=true;await json(route,{shift:shift()});}
      return true;
    }
    if (path === '/api/staff/inventory') {await json(route,{inventory:[]});return true;}
    if (path === '/api/staff/sales') {await json(route,{sales:[],hasMore:false,nextOffset:null});return true;}
    return false;
  });
  await openStaff(page);
  await page.getByRole('link', { name: 'Cash drawer', exact: true }).click();
  for (const count of ['1.00','0.50']) {
    await page.getByRole('button',{name:'Count and close'}).click();
    await page.getByLabel('Counted cash').fill(count);
    await page.getByLabel('Reconciliation note').fill('Counted after the refund');
    await page.getByRole('checkbox',{name:'I have counted the cash and confirm this amount.'}).check();
    await page.getByRole('button',{name:'Confirm counted cash and close'}).click();
    if (count === '1.00') {
      await expect(page.getByText('A cash refund is reserved', {exact:false})).toBeVisible();
      await expect(page.getByRole('button',{name:'Retry saved shift request'})).toHaveCount(0);
    }
  }
  await expect(page.getByText('Difference: USD 0.00')).toBeVisible();
  expect(requests.map(item=>item.counted)).toEqual([100,50]);
  expect(requests[1].key).not.toBe(requests[0].key);
});

test('an agent can open a refund drawer while sales and all sale locations are paused', async ({page})=>{
  const posts: unknown[]=[];
  await mock(page, async (route,path,method)=>{
    if(path==='/api/capabilities'){await json(route,{...capabilities,staffSales:false});return true;}
    if(path==='/api/staff/session'){await json(route,staff());return true;}
    if(path==='/api/staff/sites'){await json(route,{sites:[]});return true;}
    if(path==='/api/staff/inventory'){await json(route,{inventory:[]});return true;}
    if(path==='/api/staff/sales'){await json(route,{sales:[],hasMore:false,nextOffset:null});return true;}
    if(path==='/api/staff/cash-shifts'){
      if(method==='POST'){posts.push(route.request().postDataJSON());await json(route,{replayed:false},201);}
      else await json(route,{shifts:[],currencies:['USD'],refundOptions:posts.length?[]:[{siteId,siteName:'Paused site',currency:'ZWG'}]});
      return true;
    }
    return false;
  });
  await openStaff(page);
  await page.getByRole('link', { name: 'Cash drawer', exact: true }).click();
  await expect(page.getByRole('button',{name:'Open shift',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'Open refund shift for Paused site · ZWG'}).click();
  await page.getByLabel('Opening cash float').fill('2.50');
  await page.getByRole('checkbox',{name:'I have counted the cash and confirm this amount.'}).check();
  await page.getByRole('button',{name:'Confirm refund-only shift'}).click();
  await expect(page.getByText('Cash shift saved.',{exact:false})).toBeVisible();
  expect(posts).toEqual([{siteId,currency:'ZWG',openingMinor:250,refundOnly:true}]);
  await expect(page.getByRole('button',{name:'Open shift',exact:true})).toBeDisabled();
});

test('production staff invitations and requests can be managed from PasoFi admin', async ({ page }) => {
  const invitationUrl = 'https://account.onesa.eu/register?invite=fixture-opaque';
  const writes: unknown[] = [];
  let staffRequest = { id: agentId, revision: 1, email: 'seller@example.test', kind: 'staff', status: 'pending' };
  await mock(page, async (route, path, method) => {
    if (path === '/api/capabilities') { await json(route, { ...capabilities, demo: false, staffSales: false }); return true; }
    if (path === '/api/staff/session') { await json(route, staff('admin')); return true; }
    if (path === '/api/staff/users') { await json(route, { users: [staff('admin')], nextCursor: null }); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [] }); return true; }
    if (path === '/api/admin/bundles') { await json(route, { products: [{ ...product, published: true }] }); return true; }
    if (path !== '/api/staff/administration') return false;
    if (method === 'GET') await json(route, { requests: [staffRequest] });
    else {
      const body = route.request().postDataJSON();
      writes.push(body);
      if (body.action === 'invite') await json(route, { invitationUrl }, 201);
      else { staffRequest = { ...staffRequest, revision: staffRequest.revision + 1, status: body.status }; await json(route, { saved: true }); }
    }
    return true;
  });

  await page.goto('/admin'); await page.getByRole('button', { name: 'Team', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Staff invitations and requests' })).toBeVisible();
  await page.getByLabel('Seller email').fill('new-agent@example.test');
  await page.getByRole('button', { name: 'Create seller invitation' }).click();
  await expect(page.getByLabel('One-time invitation link')).toHaveValue(invitationUrl);
  await page.getByRole('button', { name: 'Approve staff access', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Revoke staff access' })).toBeVisible();
  await expect(page).toHaveURL(/\/admin$/);
  // Removed access stays listed and comes back in one step.
  await page.getByRole('button', { name: 'Revoke staff access' }).click();
  await expect(page.getByText('Staff access removed. They can no longer sign in to PasoFi Staff.', { exact: false })).toBeVisible();
  await expect(page.getByText('Staff access removed', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Restore staff access' }).click();
  await expect(page.getByText('Staff access restored. They can sign in to PasoFi Staff again.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Revoke staff access' })).toBeVisible();
  expect(writes).toEqual([
    { action: 'invite', email: 'new-agent@example.test' },
    { action: 'review', kind: 'staff', id: agentId, revision: 1, status: 'active' },
    { action: 'review', kind: 'staff', id: agentId, revision: 2, status: 'revoked' },
    { action: 'review', kind: 'staff', id: agentId, revision: 3, status: 'active' },
  ]);
});

// One sign-out ends every PasoFi sign-in in this browser. A guest's purchases
// belong to no account, so they stay.
async function signInStates(page: Page, customer: 'member' | 'guest' | 'lapsed' | 'none') {
  const state = { staff: true, customer, staffDeletes: 0, customerDeletes: 0 };
  await mock(page, async (route, path, method) => {
    const url = new URL(route.request().url());
    if (path === '/api/staff/session') {
      if (method === 'DELETE') { state.staffDeletes++; state.staff = false; await route.fulfill({ status: 204 }); return true; }
      await json(route, state.staff ? staff() : { error: 'not_authenticated' }, state.staff ? 200 : 401); return true;
    }
    if (path === '/api/session') {
      if (method === 'DELETE') { state.customerDeletes++; state.customer = 'none'; await route.fulfill({ status: 204 }); return true; }
      if (state.customer === 'none') { if (url.searchParams.get('restore') === '1') await route.fulfill({ status: 204 }); else await json(route, { error: 'not_authenticated' }, 401); return true; }
      if (state.customer === 'lapsed') { await json(route, { error: 'onesa_sign_in_required' }, 401); return true; }
      await json(route, { customerId, guest: state.customer === 'guest', ...(state.customer === 'member' ? { email: 'member@example.invalid' } : {}) }); return true;
    }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [] }); return true; }
    if (path === '/api/staff/sales' && method === 'GET') { await json(route, { sales: [], hasMore: false, nextOffset: null }); return true; }
    return false;
  });
  return state;
}
const accountButton = (page: Page) => page.getByRole('banner').getByRole('button', { name: 'Your account', exact: true });

for (const customer of ['member', 'lapsed'] as const) test(`signing out of staff also signs out a ${customer === 'member' ? 'signed-in' : 'lapsed'} customer account`, async ({ page }) => {
  const state = await signInStates(page, customer);
  await openStaff(page);
  if (customer === 'member') await expect(accountButton(page)).toHaveAttribute('data-session', 'member');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByText('Signed out. No PasoFi account is signed in on this browser.')).toBeVisible();
  expect(state).toMatchObject({ staffDeletes: 1, customerDeletes: 1 });
  await expect(accountButton(page)).toHaveAttribute('data-session', 'signed-out');
  await accountButton(page).click();
  await expect(page.getByRole('menu', { name: 'Your account' }).getByRole('menuitem', { name: 'Sign out' })).toHaveCount(0);
});

test('signing out of staff keeps a guest’s purchases in this browser', async ({ page }) => {
  const state = await signInStates(page, 'guest');
  await openStaff(page);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByText('Signed out. No PasoFi account is signed in on this browser.')).toBeVisible();
  expect(state).toMatchObject({ staffDeletes: 1, customerDeletes: 0 });
});

test('a customer’s sign-out also ends the staff sign-in in this browser', async ({ page }) => {
  const state = await signInStates(page, 'member');
  await openStaff(page);
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  await accountButton(page).click();
  await page.getByRole('menu', { name: 'Your account' }).getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.getByText('You have signed out of PasoFi on this device.')).toBeVisible();
  expect(state).toMatchObject({ staffDeletes: 1, customerDeletes: 1 });
  await page.getByRole('button', { name: 'Staff', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Administration', exact: true })).toHaveCount(0);
});

test('cancelling a staff sign-in leaves a customer account signed in', async ({ page }) => {
  const state = { customerDeletes: 0, staffDeletes: 0 };
  await mock(page, async (route, path, method) => {
    if (path === '/api/staff/session') { if (method === 'DELETE') { state.staffDeletes++; await route.fulfill({ status: 204 }); } else await json(route, { error: 'not_authenticated' }, 401); return true; }
    if (path === '/api/staff/login') { await json(route, { next: 'mfa_verify', expiresIn: 300, staffId }); return true; }
    if (path === '/api/session') { if (method === 'DELETE') { state.customerDeletes++; await route.fulfill({ status: 204 }); } else await json(route, { customerId, guest: false, email: 'member@example.invalid' }); return true; }
    return false;
  });
  await openStaff(page); await page.getByLabel('Email', { exact: true }).fill('agent@staff.invalid'); await page.getByLabel('Password', { exact: true }).fill('long unique password here'); await page.getByRole('button', { name: 'Continue to verification' }).click();
  await page.getByRole('button', { name: 'Cancel sign-in' }).click();
  await expect(page.getByText('Staff sign-in cancelled.')).toBeVisible();
  expect(state).toEqual({ customerDeletes: 0, staffDeletes: 1 });
  await expect(accountButton(page)).toHaveAttribute('data-session', 'member');
});

for (const width of [320, 390, 1280]) test(`cashier task navigation preserves work at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 850 });
  await mock(page, async (route, path) => {
    if (path === '/api/staff/session') { await json(route, staff()); return true; }
    if (path === '/api/staff/inventory') { await json(route, { inventory: [{agentId: staffId, bundleId: product.id, quantity: 8}] }); return true; }
    if (path === '/api/staff/cash-shifts') {
      await json(route, { shifts: [{ id: orderId, siteId, agentId: staffId, currency: 'USD', openedAt: '2026-12-15T10:00:00Z',
        closedAt: null, openingMinor: '50', salesMinor: '100', saleCount: '2', expectedMinor: '150', countedMinor: null,
        commissionMinor: '10', commissionReversedMinor: '0', refundsMinor: '0' }], currencies: ['USD'] });
      return true;
    }
    if (path === '/api/staff/sales') { await json(route, { sales: [], hasMore: false }); return true; }
    return false;
  });
  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Counter tasks' });
  await expect(nav.getByRole('link')).toHaveCount(3);
  await page.getByLabel('Customer pairing code').fill('ABCD234567');
  await nav.getByRole('link', { name: 'Cash drawer' }).click();
  await expect(page.getByLabel('Customer pairing code')).toBeHidden();
  await page.getByRole('button', { name: 'Open another shift' }).click();
  await page.getByLabel('Opening cash float').fill('2.00');
  await nav.getByRole('link', { name: 'Sell' }).click();
  await expect(page.getByLabel('Customer pairing code')).toHaveValue('ABCD234567');
  await page.goBack();
  await expect(page.getByLabel('Opening cash float')).toHaveValue('2.00');
  await nav.getByRole('link', { name: 'Sales & receipts' }).click();
  await page.reload();
  await expect(nav.getByRole('link', { name: 'Sales & receipts' })).toHaveAttribute('aria-current','page');
  await expect(page.getByRole('heading', { name: 'Recent sales' })).toBeVisible();
  await expect(page.getByLabel('Opening cash float')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await nav.getByRole('link', { name: 'Sell' }).click();
  await page.getByLabel('Customer pairing code').fill('');
  if (width <= 390) {
    await nav.getByRole('link', {name: 'Cash drawer'}).click();
    await expect(page.getByRole('button', {name: 'Count and close'})).toBeVisible();
    const row = page.getByRole('row').filter({has: page.getByRole('button', {name: 'Count and close'})});
    await expect(row.getByText('USD 1.50', {exact:true})).toBeVisible();
    const reference = row.getByText('Reference: ' + orderId, {exact:true});
    await expect(reference).toBeHidden();
    await row.locator('summary').click();
    await expect(reference).toBeVisible();
    await row.locator('summary').click();
  }
  const heading=page.getByRole('heading', {name:'Sales counter'});
  await heading.click();
  await heading.evaluate(element=>window.scrollTo({top:window.scrollY+element.getBoundingClientRect().top-100,behavior:'instant'}));
  await page.screenshot({path:info.outputPath(`cashier-sell-${width}.png`)});
});
