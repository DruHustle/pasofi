import { test, expect, type Page, type Route } from '@playwright/test';
import { purchaseContext } from './customer-contract-fixture';
import { usageSnapshot } from './usage-fixture';
import { confirmPayment } from './confirm-payment';
import { approvalCodeToSend, findApprovalCode, pendingEcoCashOrder, validEcoCashManual } from '../src/ecocash-manual';

const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', staffId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const orderId = 'ffffffff-ffff-4fff-8fff-ffffffffffff', attemptId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const code = 'PP261226.1327.P50037', now = () => new Date().toISOString();
// An EcoCash message carries the customer's name and balance, so only the code may leave the phone.
const sms = `You have sent USD 1.00 to PASOFI. Approval Code: ${code}. New wallet balance: USD 7.42. Thank you T CHIPO.`;
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const capabilities = { demo: true, paymentMode: 'sandbox', paymentCheckout: true, ecocashManual: true, ecocashManualReview: true, vouchers: true, receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false };
type Manual = { state: string; code: string | null; reason: string | null; submittedAt: string | null; submissionsLeft: number; open: boolean };

async function customer(page: Page, options: { overrides?: object; manual?: Partial<Manual>; existing?: boolean; ageHours?: number } = {}) {
  const manual: Manual = { state: 'awaiting_code', code: null, reason: null, submittedAt: null, submissionsLeft: 5, open: true, ...options.manual };
  const codes: unknown[] = [], checkouts: unknown[] = []; let created = !!options.existing, statusReads = 0;
  const order = () => ({ id: orderId, bundle_id: 'flex', price_minor: 100, currency: 'USD', status: manual.state === 'confirmed' ? 'payment_confirmed' : 'awaiting_payment', quote_expires_at: new Date(Date.now() + 900_000).toISOString(), purchase_mode: 'checkout', created_at: new Date(Date.now() - (options.ageHours ?? 0) * 3_600_000).toISOString(), ecocash_manual_state: created ? manual.state : null });
  const dto = () => ({ ...manual, amountMinor: 100, currency: 'USD', number: '0771234567', name: 'PasoFi Example', hours: { from: '07:00', to: '21:00' } });
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname, site = [{ id: siteId, name: 'Synthetic site' }];
    if (path === '/api/capabilities') return json(route, { ...capabilities, ...options.overrides });
    if (path === '/api/session') return json(route, { customerId });
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }, { id: 'mini', price_minor: 50, currency: 'USD', byte_limit: '1000000000', validity_seconds: 86400 }] });
    if (path === '/api/sites') return json(route, { sites: site, purchaseContext: purchaseContext(site) });
    if (path === '/api/network/session') return json(route, { customerId, session: null, purchaseContext: purchaseContext(site) });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/recovery/status') return json(route, { configured: false });
    if (path === '/api/usage') return json(route, usageSnapshot('0', { allowanceBytes: '0' }));
    if (path === '/api/access') return json(route, { customerId, entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/payments/methods') return json(route, { enabled: true, mode: 'sandbox', simulation: true, methods: [], manualMethods: [{ code: 'ECOCASH_MANUAL', name: 'EcoCash', currency: 'USD', minMinor: 50, maxMinor: 50000 }] });
    if (path === '/api/orders' && request.method() === 'POST') { created = true; return json(route, { order: order() }); }
    if (path === '/api/orders') return json(route, { customerId, lookupKey: url.searchParams.get('requestKey'), orders: created ? [order()] : [] });
    if (path === `/api/orders/${orderId}/checkout`) { checkouts.push(request.postDataJSON()); return json(route, { attemptId, state: 'pending', redirectUrl: null, simulation: true, ecocashManual: dto() }); }
    if (path === `/api/orders/${orderId}/ecocash-code`) { codes.push(request.postDataJSON()); Object.assign(manual, { state: 'to_check', code: request.postDataJSON().code, reason: null, submittedAt: now(), submissionsLeft: manual.submissionsLeft - 1 }); return json(route, { ecocashManual: dto() }); }
    if (path === `/api/orders/${orderId}/expire-unused`) { manual.state = 'cancelled'; return json(route, { orderId, state: 'expired_unused', safeToRequote: true, replayed: false }); }
    if (path === `/api/orders/${orderId}/status`) { statusReads++; const paid = manual.state === 'confirmed'; return json(route, { order: order(), attempts: [{ id: attemptId, provider: 'ecocash_manual_test', state: paid ? 'succeeded' : 'pending' }], entitlementId: paid ? '11111111-1111-4111-8111-111111111111' : null, entitlementRevokedAt: null, fulfillmentState: paid ? 'fulfilled' : 'unconfirmed', simulation: true, ecocashManual: dto() }); }
    return json(route, { error: 'unexpected_request' }, 500);
  });
  return { manual, codes, checkouts, reads: () => statusReads };
}
async function pay(page: Page) { await page.goto('/#checkout?bundle=flex'); await page.getByRole('button', { name: /^Continue to pay/ }).click(); }
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test('reads the approval code from what a customer types or pastes, and nothing else', () => {
  expect(findApprovalCode(sms)).toBe(code);
  for (const text of [code, 'pp261226.1327.p50037', 'PP261226 1327 P50037', 'PP2612261327P50037', `  ${code}. `]) expect(approvalCodeToSend(text), text).toBe(code);
  for (const text of ['', '1234', 'hello', '0771234567', 'USD 1.00', 'my balance is 7.42 dollars and 1234 cents', 'PIN 1234 A12345', 'balance 7.42 A1234']) expect(approvalCodeToSend(text), text).toBeNull();
  expect(approvalCodeToSend('MP2612.99.X7')).toBe('MP2612.99.X7');
  const answer = { state: 'awaiting_code', amountMinor: 100, currency: 'USD', number: '0771234567', name: 'PasoFi Example', open: true, hours: null, code: null, reason: null, submittedAt: null, submissionsLeft: 5 };
  expect(validEcoCashManual(answer)).toBe(true);
  for (const wrong of [{ number: '' }, { number: '+15551234567' }, { name: '' }, { amountMinor: 0 }, { currency: 'ZWG' }, { state: 'paid' }]) expect(validEcoCashManual({ ...answer, ...wrong }), JSON.stringify(wrong)).toBe(false);
  const at = Date.now(), old = new Date(at - 2 * 86_400_000).toISOString();
  expect(pendingEcoCashOrder([{ created_at: old, ecocash_manual_state: 'awaiting_code' }], at)).toBeNull();
  expect(pendingEcoCashOrder([{ created_at: old, ecocash_manual_state: 'to_check' }], at)).not.toBeNull();
});

test('a customer sends EcoCash, enters the code and gets the bundle once it is checked', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 760 });
  const f = await customer(page); await pay(page);
  await expect(page.getByText('Send $1.00 with EcoCash')).toBeVisible();
  await expect(page.getByText('077 123 4567')).toBeVisible();
  await expect(page.getByText('EcoCash must show the name PasoFi Example before you enter your PIN.')).toBeVisible();
  await expect(page.getByText('Payments are checked every day from 07:00 to 21:00.', { exact: false })).toBeVisible();
  await expect(page.getByText(/do not pay again|is checking/i).filter({ visible: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check payment now' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Continue/ })).toHaveCount(0);
  expect(f.checkouts).toEqual([{ siteId, methodCode: 'ECOCASH_MANUAL' }]);
  expect(await noOverflow(page)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('ecocash-send-320.png'), fullPage: true });
  const field = page.getByLabel('Approval code');
  await field.fill('1234'); await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByRole('alert')).toContainText('Enter the approval code from your EcoCash message');
  expect(f.codes).toHaveLength(0);
  await field.fill(sms); await expect(field).toHaveValue(code);
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByText('We are checking your payment.')).toBeVisible();
  expect(f.codes).toEqual([{ code }]);
  await expect(page.getByRole('button', { name: /Cancel/ })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('ecocash-checking-320.png'), fullPage: true });
  f.manual.state = 'confirmed'; await confirmPayment(page);
  await expect(page.getByText('Simulated payment received. Your bundle’s time starts when you first connect.', { exact: true })).toBeVisible();
  await expect(page.getByText('We are checking your payment.')).toHaveCount(0);
});

test('a code that was not found can be corrected, and a smaller amount goes to support', async ({ page }, testInfo) => {
  const f = await customer(page); await pay(page);
  await page.getByLabel('Approval code').fill('PP261226.1327.P50038'); await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByText('We are checking your payment.')).toBeVisible();
  Object.assign(f.manual, { state: 'not_found', reason: 'code_not_found' }); await page.getByRole('button', { name: 'Check payment now' }).click();
  await expect(page.getByText('No payment was found with this code.')).toBeVisible();
  await expect(page.getByLabel('Approval code')).toHaveValue('PP261226.1327.P50038');
  await expect(page.getByText('+263 715 092 221', { exact: false }).first()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('ecocash-not-found.png'), fullPage: true });
  await page.getByLabel('Approval code').fill(code); await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByText('We are checking your payment.')).toBeVisible(); expect(f.codes).toHaveLength(2);
  Object.assign(f.manual, { state: 'not_found', reason: 'wrong_amount' }); await page.getByRole('button', { name: 'Check payment now' }).click();
  await expect(page.getByText('The payment we found was less than $1.00.')).toBeVisible();
  await expect(page.getByLabel('Approval code')).toHaveCount(0);
  Object.assign(f.manual, { reason: 'code_not_found', submissionsLeft: 0 }); await page.getByRole('button', { name: 'Check payment now' }).click();
  await expect(page.getByText('You have used all your tries for this order.')).toBeVisible(); await expect(page.getByLabel('Approval code')).toHaveCount(0);
});

test('a customer who closed the page finds the order again and can enter the code', async ({ page }) => {
  const f = await customer(page, { existing: true }); await page.goto('/#usage');
  await page.getByRole('button', { name: /Paid with EcoCash\?/ }).click();
  await expect(page.getByText('Send $1.00 with EcoCash')).toBeVisible();
  await page.getByLabel('Approval code').fill(code); await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByText('We are checking your payment.')).toBeVisible();
  expect(f.checkouts).toHaveLength(0); expect(f.codes).toEqual([{ code }]);
  // Reloading keeps the status one tap away, and another bundle can be bought meanwhile.
  await page.goto('/#usage'); await page.reload();
  await page.getByRole('button', { name: /We are checking your EcoCash payment/ }).click();
  await expect(page.getByText('We are checking your payment.')).toBeVisible();
  await page.getByRole('button', { name: 'Buy another bundle' }).click();
  await expect(page.getByRole('button', { name: /We are checking your EcoCash payment/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Continue to pay/ })).toBeEnabled();
});

test('an old order without a code is not offered again, and cancelling explains what to do', async ({ page }) => {
  await customer(page, { existing: true, ageHours: 30 }); await page.goto('/#usage');
  await expect(page.getByRole('heading', { name: 'Your usage', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Paid with EcoCash\?/ })).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' }); await customer(page); await page.goto('about:blank'); await pay(page);
  await expect(page.getByText('Cancel only if you have not sent the money.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel this order' }).click();
  await expect(page.getByText('Your order was cancelled. If you already sent the money, choose the same bundle again', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Continue to pay/ })).toBeVisible();
});

test('a paused EcoCash account asks for no money but still accepts a code', async ({ page }) => {
  const f = await customer(page, { existing: true, manual: { open: false }, overrides: { ecocashManual: false, paymentCheckout: false } }); await page.goto('/#usage');
  await page.getByRole('button', { name: /Paid with EcoCash\?/ }).click();
  await expect(page.getByText('Do not send money for this order.')).toBeVisible();
  await expect(page.getByText('077 123 4567')).toHaveCount(0);
  await page.getByLabel('Approval code').fill(code); await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByText('We are checking your payment.')).toBeVisible(); expect(f.codes).toHaveLength(1);
});

test('nothing about sending EcoCash appears while it is switched off', async ({ page }) => {
  await customer(page, { existing: true, overrides: { ecocashManual: false, ecocashManualReview: false } }); await page.goto('/#usage');
  await expect(page.getByRole('heading', { name: 'Your usage', exact: true })).toBeVisible();
  await expect(page.getByText('Paid with EcoCash?')).toHaveCount(0);
});

const payment = (over = {}) => ({ id: attemptId, orderId, state: 'to_check', code, submission: 1, submittedAt: new Date(Date.now() - 720_000).toISOString(), amountMinor: 100, currency: 'USD', number: '0771234567', name: 'PasoFi Example', bundleId: 'flex', byteLimit: '5000000000', validitySeconds: 604800, allowanceType: 'metered', siteName: 'Synthetic site', codeUsed: false, sameCodeWaiting: 0, reason: null, receivedMinor: null, checkedAt: null, checkedByYou: null, checkedBy: null, reversalKind: null, reversalNote: null, reversedAt: null, bundleAdded: false, ...over });
async function staffPage(page: Page, role: 'admin' | 'support' | 'agent', options: { review?: boolean; rows?: ReturnType<typeof payment>[] } = {}) {
  let rows = options.rows ?? [payment()]; const decisions: { path: string; key: string; body: Record<string, unknown> }[] = []; let fail = '', reads = 0;
  const member = { staffId, email: `${role}@staff.invalid`, displayName: `${role} member`, status: 'approved', role, siteIds: role === 'admin' ? [] : [siteId], version: 1, mfaVerified: true, mfaEnrolled: true };
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (path === '/api/capabilities') return json(route, { ...capabilities, ecocashManualReview: options.review !== false });
    if (path === '/api/staff/session') return json(route, member);
    if (path === '/api/staff/users') return json(route, { users: [member], nextCursor: null });
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [{ id: siteId, name: 'Synthetic site' }] });
    if (path === '/api/admin/bundles' || path === '/api/bundles') return json(route, { products: [], currencies: ['USD'] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [] });
    if (path === '/api/staff/sales') return json(route, { sales: [], hasMore: false, nextOffset: null });
    if (path === '/api/staff/ecocash-payments') {
      reads++; const search = url.searchParams.get('code'), waiting = rows.filter(row => row.state === 'to_check');
      return json(route, { open: true, simulation: true, hours: null, waitingCount: waiting.length, payments: search ? rows.filter(row => row.code === search) : url.searchParams.get('view') === 'waiting' ? waiting : rows.filter(row => row.checkedAt), nextCursor: null, ...(url.searchParams.get('view') === 'checked' ? { days: [{ day: '2026-12-26', payments: 1, receivedMinor: '100', returnedMinor: '0' }] } : {}) });
    }
    const match = /^\/api\/(staff|admin)\/ecocash-payments\/([^/]+)\/(confirm|not-found|reverse)$/.exec(path);
    if (match) {
      decisions.push({ path, key: request.headers()['idempotency-key'], body: request.postDataJSON() });
      if (fail === 'lost') { fail = ''; return route.abort(); }
      if (fail) { const error = fail; fail = ''; return json(route, { error }, 409); }
      const change = match[3] === 'confirm' ? { state: 'confirmed', receivedMinor: request.postDataJSON().receivedMinor, bundleAdded: true } : match[3] === 'reverse' ? { state: 'reversed', reversalKind: request.postDataJSON().kind, reversalNote: request.postDataJSON().note, reversedAt: now(), bundleAdded: false } : { state: 'not_found', reason: request.postDataJSON().reason };
      rows = rows.map(row => row.id === match[2] ? { ...row, checkedAt: now(), checkedBy: staffId, checkedByYou: true, ...change } : row) as typeof rows;
      return json(route, { payment: rows.find(row => row.id === match[2]), replayed: false });
    }
    return json(route, { error: 'unexpected_request' }, 500);
  });
  await page.goto('/admin');
  return { decisions, failNext: (value: string) => { fail = value; }, set: (next: ReturnType<typeof payment>[]) => { rows = next; }, reads: () => reads };
}

test('an administrator compares the amount, confirms, sees the daily total and can reverse', async ({ page }, testInfo) => {
  const f = await staffPage(page, 'admin');
  await expect(page.getByText('1 EcoCash payment to check')).toBeVisible(); await page.getByRole('button', { name: 'Check payments' }).click();
  await expect(page.getByText(code)).toBeVisible(); await expect(page.getByText('12 min ago', { exact: false })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('ecocash-checks.png'), fullPage: true });
  await page.getByRole('button', { name: 'Found it' }).click();
  const amount = page.getByLabel('Amount in the EcoCash history (USD)'), confirm = page.getByRole('button', { name: 'Confirm payment' });
  await expect(amount).toBeFocused(); await expect(confirm).toBeDisabled();
  await amount.fill('0.50'); await expect(page.getByText('This is less than $1.00.', { exact: false })).toBeVisible(); await expect(confirm).toBeDisabled();
  await amount.fill('one'); await expect(confirm).toBeDisabled();
  await amount.fill('1.5'); await expect(page.getByText('This is $0.50 more than the price.', { exact: false })).toBeVisible();
  await amount.fill('1'); await confirm.click();
  await expect(page.getByText(`${code} is confirmed. The customer has the bundle.`)).toBeVisible();
  await expect(page.getByText('Nothing to check.', { exact: false })).toBeVisible();
  expect(f.decisions[0].path).toBe(`/api/staff/ecocash-payments/${attemptId}/confirm`); expect(f.decisions[0].body).toEqual({ submission: 1, receivedMinor: 100, confirmed: true }); expect(f.decisions[0].key).toMatch(/^[0-9a-f-]{36}$/);
  await page.getByRole('button', { name: 'Checked', exact: true }).click();
  await expect(page.getByRole('cell', { name: '$1.00' })).toBeVisible(); await expect(page.getByText('Checked by you', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Reverse', exact: true }).click(); await page.getByLabel('I have already sent the money back with EcoCash').check(); await page.getByLabel('Note').fill('Sent back, code PP261226.1400.P11111');
  await page.screenshot({ path: testInfo.outputPath('ecocash-reverse.png'), fullPage: true });
  await page.getByRole('button', { name: 'Reverse payment' }).click(); await expect(page.getByText(`${code} is reversed.`, { exact: false })).toBeVisible();
  expect(f.decisions[1].path).toBe(`/api/admin/ecocash-payments/${attemptId}/reverse`); expect(f.decisions[1].body.kind).toBe('money_returned');
});

test('support can reject a code but cannot reverse, and agents never see the page', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  const f = await staffPage(page, 'support', { rows: [payment({ sameCodeWaiting: 1 }), payment({ id: '99999999-9999-4999-8999-999999999999', code: 'PP261226.1327.P50099', codeUsed: true })] });
  // Support does not get the bundle list, so the payment says what was bought.
  await expect(page.getByText('5 GB · 7 days', { exact: false })).toHaveCount(2); await expect(page.getByText('FLEX', { exact: false })).toHaveCount(0);
  await expect(page.getByText('Another order was sent with the same code.', { exact: false })).toBeVisible(); await expect(page.getByText('This code has already paid for another bundle.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Found it' })).toHaveCount(1); expect(await noOverflow(page)).toBe(true);
  await page.getByRole('button', { name: 'Not found' }).first().click(); await expect(page.getByRole('button', { name: 'Tell the customer' })).toBeDisabled();
  await page.getByLabel('No payment with this code').check(); await page.getByRole('button', { name: 'Tell the customer' }).click();
  await expect(page.getByText(`The customer has been told that ${code} was not accepted.`)).toBeVisible(); expect(f.decisions[0].body).toEqual({ submission: 1, reason: 'code_not_found' });
  await page.getByRole('button', { name: 'Checked', exact: true }).click(); await expect(page.getByRole('button', { name: 'Found it after all' })).toBeVisible(); await expect(page.getByRole('button', { name: 'Reverse', exact: true })).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' }); const agent = await staffPage(page, 'agent');
  await expect(page.getByText('agent member')).toBeVisible(); await expect(page.getByText('EcoCash to check')).toHaveCount(0); expect(agent.reads()).toBe(0);
});

test('a lost answer is sent again with the same key, and a refused one is cleared', async ({ page }) => {
  const f = await staffPage(page, 'support'); f.failNext('lost');
  await page.getByRole('button', { name: 'Found it' }).click(); await page.getByLabel('Amount in the EcoCash history (USD)').fill('1.00'); await page.getByRole('button', { name: 'Confirm payment' }).click();
  await expect(page.getByText(`PasoFi has not confirmed your decision on ${code} yet.`, { exact: false })).toBeVisible();
  await page.reload(); await page.getByRole('button', { name: 'Send again' }).click();
  await expect(page.getByText(`${code} is confirmed.`, { exact: false })).toBeVisible(); expect(f.decisions).toHaveLength(2); expect(f.decisions[1].key).toBe(f.decisions[0].key);
  f.set([payment({ submission: 2 })]); await page.getByRole('button', { name: 'Refresh payments' }).click(); f.failNext('ecocash_code_changed');
  await page.getByRole('button', { name: 'Found it' }).click(); await page.getByLabel('Amount in the EcoCash history (USD)').fill('1.00'); await page.getByRole('button', { name: 'Confirm payment' }).click();
  await expect(page.getByText('The customer has sent a different code since you opened this.', { exact: false })).toBeVisible(); await expect(page.getByRole('button', { name: 'Send again' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Found it' }).click(); await page.getByLabel('Amount in the EcoCash history (USD)').fill('1.00'); await page.getByRole('button', { name: 'Confirm payment' }).click();
  await expect(page.getByText(`${code} is confirmed.`, { exact: false })).toBeVisible(); expect(f.decisions[3].key).not.toBe(f.decisions[2].key);
});
