import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type { Capabilities, Staff } from '../src/business';
import type { Receipt } from '../src/staff/AgentWorkspace';
import type { Printer, PrintJob } from '../src/staff/receipt-printing';
import { openAgentSection } from './agent-menu';

const staffId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Bench outlet', cashSalesApproved: true };
const printerId = '11111111-1111-4111-8111-111111111111';
const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const saleId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const voucherId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const voucherCode = 'ABCD-EFGH-JKLM-NPQR';
const capabilities: Capabilities = {
  demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true,
  receiptPairing: true, staffSales: true, paperCashReceipts: true, receiptPrinting: true,
  deliverySms: false, networkAccess: false, mobileCookies: false,
};
const staff: Staff = {
  staffId, email: 'agent@example.invalid', displayName: 'Test agent', status: 'approved', role: 'agent',
  siteIds: [site.id], version: 1, mfaVerified: true, mfaEnrolled: true,
};
const now = new Date().toISOString();
const receipt: Receipt = {
  sale: {
    id: saleId, agentId: staffId, siteId: site.id, siteName: site.name, bundleId: 'flex', priceMinor: 100,
    commissionMinor: 10, commissionBps: 1000, currency: 'USD', byteLimit: '5000000000', allowanceType: 'metered',
    validitySeconds: 604800, soldAt: now, startBy: '2027-01-02T18:00:00.000Z', delivery: 'paper', simulation: false,
    payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 100, currency: 'USD', confirmedAt: now, confirmedBy: staffId },
  },
  voucher: { id: voucherId, code: voucherCode, state: 'valid' },
};

const nativeTicket = 't'.repeat(43);

async function setup(page: Page, overrides: Partial<Printer> = {}, options: { printer?: boolean; printFails?: boolean; native?: boolean; android?: boolean; sale?: Partial<typeof receipt.sale> & { phones?: number } } = {}) {
  const sold = { ...receipt.sale, ...options.sale };
  const printer: Printer = {
    id: printerId, siteId: site.id, name: 'Test printer', transport: 'system', address: null,
    paperWidth: 58, copies: 1, autoPrint: false, isDefault: true, enabled: true,
    lastSeenAt: null, deviceStatus: null, deviceStatusAt: null, ...overrides,
  };
  const printers = options.printer === false ? [] : [printer];
  const jobs: PrintJob[] = [];
  const actions: string[] = [];
  const queueRequests: { printerId: string; saleId: string; reprint: boolean; kind: PrintJob['kind'] }[] = [];
  const outcomes: unknown[] = [];
  let recorded = false;
  await page.addInitScript(({ printFails }) => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (value: string) => { document.body.dataset.clipboard = value; },
    } });
    window.print = () => {
      if (printFails) throw new Error('test print failure');
      const slips = [...document.querySelectorAll('.agent-print-receipt article')].map(slip => {
        const bounds = slip.getBoundingClientRect();
        const code = slip.querySelector('.thermal-voucher-code');
        const groups = [...(code?.querySelectorAll('span') ?? [])];
        const qr = slip.querySelector('.thermal-voucher svg');
        const fits = (element: Element) => {
          const box = element.getBoundingClientRect();
          return box.width > 0 && box.height > 0 && box.left >= bounds.left && box.right <= bounds.right
            && box.top >= bounds.top && box.bottom <= bounds.bottom;
        };
        return {
          text: slip.textContent,
          // Words that reach over the edge of the paper are lost.
          cutOff: [...slip.querySelectorAll('*')].filter(item => item.getBoundingClientRect().right > bounds.right + 0.5).map(item => item.textContent),
          width: slip.classList.contains('thermal-receipt-58') ? 58 : 80,
          codeText: code?.getAttribute('aria-label'),
          qrLabel: qr?.querySelector('title')?.textContent,
          receiptWidthMm: bounds.width * 25.4 / 96,
          groupsFit: groups.length > 0 && groups.every(fits),
          qrFits: qr !== null && fits(qr),
        };
      });
      document.body.dataset.printed = JSON.stringify(slips);
      window.dispatchEvent(new Event('afterprint'));
    };
  }, { printFails: options.printFails });

  await page.route('**/api/**', route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname, method = request.method();
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (path === '/api/capabilities') return send({ ...capabilities, nativeReceiptPrinting: options.native === true, nativeReceiptPrintingAndroid: options.android === true });
    if (path === '/api/staff/session') return send(staff);
    if (path === '/api/staff/sites' || path === '/api/sites') return send({ sites: [site] });
    if (path === '/api/bundles') return send({ products: [{ id: 'flex', byte_limit: '5000000000', price_minor: 100, currency: 'USD', validity_seconds: 604800 }] });
    if (path === '/api/staff/inventory') return send({ inventory: [{
      agentId: staffId, siteId: site.id, siteName: site.name, bundleId: 'flex', quantity: recorded ? 0 : 1,
    }] });
    if (path === '/api/staff/cash-shifts') return send({ shifts: [], currencies: ['USD'] });
    if (path === '/api/staff/cash-refunds') return send({ refunds: [] });
    if (path === '/api/staff/sales' && method === 'POST') {
      actions.push('sale');
      expect(request.postDataJSON()).toEqual({
        siteId: site.id, bundleId: 'flex', delivery: 'paper',
        payment: { method: 'cash', confirmed: true, amountMinor: 100, currency: 'USD' },
      });
      recorded = true;
      return send({ sale: sold, replayed: false }, 201);
    }
    if (path === '/api/staff/sales') return send({ sales: recorded ? [sold] : [], hasMore: false, nextOffset: null });
    if (path === `/api/staff/sales/${saleId}/receipt`) return send({ receipt: { ...receipt, sale: sold } });
    if (path === '/api/staff/printers' && method === 'POST') {
      const printerSettings = request.postDataJSON();
      expect(request.headers()['idempotency-key']).toMatch(/^[a-f0-9-]{36}$/);
      printers.push({ ...printer, ...printerSettings });
      return send({ printer: printers[0] }, 201);
    }
    if (path === '/api/staff/printers') return send({ printers });
    if (/^\/api\/staff\/print-jobs\/[^/]+\/native-handoff$/.test(path) && method === 'POST' && options.native) {
      expect(jobs[0]).toMatchObject({ status: 'queued', paperWidth: 58, transport: 'system' });
      expect(request.postDataJSON()).toEqual({});
      actions.push('native-handoff');
      return send({ ticket: nativeTicket }, 201);
    }
    if (path === '/api/staff/print-jobs' && method === 'POST') {
      const body = request.postDataJSON();
      expect(request.headers()['idempotency-key']).toMatch(/^[a-f0-9-]{36}$/);
      if (body.kind === 'receipt') expect(recorded).toBe(true);
      actions.push('queue');
      queueRequests.push(body);
      const job: PrintJob = {
        id: `66666666-6666-4666-8666-66666666666${jobs.length}`, siteId: site.id, printerId,
        saleId: body.saleId ?? null, voucherId: body.saleId ? voucherId : null, requestedBy: staffId,
        kind: body.kind, status: 'queued', reprint: body.reprint ?? false, paperWidth: printers[0].paperWidth,
        copies: printers[0].copies, transport: printers[0].transport, createdAt: now,
        startedAt: null, completedAt: null, errorCode: null,
      };
      jobs.unshift(job);
      return send({ job }, 201);
    }
    if (path === '/api/staff/print-jobs') return send({ jobs, hasMore: false, nextOffset: null });
    if (path.endsWith('/begin')) {
      actions.push('begin');
      expect(request.headers()['idempotency-key']).toMatch(/^[a-f0-9-]{36}$/);
      const job = jobs.find(item => path.endsWith(`/${item.id}/begin`))!;
      expect(job.status).toBe('queued');
      Object.assign(job, { status: 'printing', startedAt: now });
      return send({ job, receipt: job.kind === 'receipt' ? { ...receipt, sale: sold } : null });
    }
    if (path.endsWith('/result')) {
      actions.push('result');
      const outcome = request.postDataJSON();
      outcomes.push(outcome);
      const job = jobs.find(item => path.endsWith(`/${item.id}/result`))!;
      Object.assign(job, { status: outcome.status, completedAt: now, errorCode: outcome.code });
      return send({ job });
    }
    return send({ error: 'not_found' }, 404);
  });
  return { actions, queueRequests, outcomes, jobs, printers };
}

async function confirmPaperSale(page: Page, queueReceipt = false) {
  await page.goto('/admin');
  // SMS is off, so there is no delivery to choose.
  await expect(page.getByRole('checkbox', { name: /received.*cash/i })).toBeVisible();
  await expect(page.getByLabel('Customer delivery')).toHaveCount(0);
  await expect(page.getByLabel('Customer mobile number')).toHaveCount(0);
  if (queueReceipt) {
    const optIn = page.getByRole('checkbox', { name: 'Queue receipt print after this sale' });
    await expect(optIn).not.toBeChecked();
    await optIn.check();
  }
  await page.getByRole('checkbox', { name: /received.*cash/i }).check();
  await page.getByRole('button', { name: 'Confirm cash and issue voucher' }).click();
  await expect(page.getByText('Sale confirmed', { exact: false })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Customer’s receipt' })).toBeFocused();
  await expect(page.getByLabel('Voucher code', { exact: true })).toHaveValue(voucherCode);
}

test('paid walk-in voucher is available without printing or sharing', async ({ page }) => {
  const state = await setup(page, {}, { printer: false });
  await page.setViewportSize({ width: 320, height: 800 });
  await confirmPaperSale(page);
  await expect(page.getByText('Add a printer for this site', { exact: false })).toBeVisible();
  const delivery = page.getByRole('group', { name: 'Voucher delivery', exact: true });
  const email = delivery.getByRole('checkbox', { name: 'Email voucher', exact: true });
  const download = delivery.getByRole('checkbox', { name: 'Download voucher', exact: true });
  const whatsapp = delivery.getByRole('checkbox', { name: 'Send voucher to WhatsApp', exact: true });
  await expect(email).not.toBeChecked();
  await expect(download).not.toBeChecked();
  await expect(whatsapp).not.toBeChecked();
  await expect(delivery.getByRole('button')).toHaveCount(0);
  await whatsapp.check();
  await page.getByLabel('Customer WhatsApp number').fill('077 123 4567');
  await expect(page.getByRole('link', { name: 'Open WhatsApp chat' })).toHaveAttribute('href', 'https://wa.me/263771234567');
  await page.getByRole('button', { name: 'Copy voucher message' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-clipboard', new RegExp(voucherCode)); await expect(page.locator('body')).not.toHaveAttribute('data-clipboard', /phones/);
  await email.check();
  await page.getByLabel('Customer email', { exact: true }).fill('buyer@example.invalid');
  await expect(page.getByRole('link', { name: 'Open email draft' })).toHaveAttribute('href', 'mailto:buyer@example.invalid?subject=PasoFi%20voucher');
  await download.check();
  const [file] = await Promise.all([
    page.waitForEvent('download'), delivery.getByRole('button', { name: 'Save voucher file' }).click(),
  ]);
  expect(file.suggestedFilename()).toBe('pasofi-voucher.txt');
  expect(await readFile(await file.path(), 'utf8')).toContain(`\n${voucherCode}\n`);
  await email.uncheck();
  await expect(page.getByLabel('Customer email', { exact: true })).toHaveCount(0);
  await expect(whatsapp).toBeChecked();
  await expect(download).toBeChecked();
  expect(state.actions).toEqual(['sale']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('58 mm system print and reprint reuse the same receipt and report unconfirmed output', async ({ page }) => {
  const state = await setup(page);
  await confirmPaperSale(page);
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByRole('button', { name: 'Print receipt', exact: true })).toBeEnabled();
  expect(state.actions).toEqual(['sale']);
  await page.getByRole('button', { name: 'Print receipt', exact: true }).click();
  await expect(page.getByText('Printing is unconfirmed.', { exact: false })).toBeVisible();
  await expect(page.locator('.agent-print-receipt')).toHaveCount(0);
  const first = await page.locator('body').getAttribute('data-printed');
  const firstSlips = JSON.parse(first!);
  expect(firstSlips).toEqual([expect.objectContaining({
    width: 58, codeText: voucherCode, qrLabel: expect.stringContaining('Scan'), groupsFit: true, qrFits: true,
  })]);
  expect(firstSlips[0].receiptWidthMm).toBeCloseTo(48, 1);
  expect(first).not.toContain('Duplicate copy');
  expect(state.outcomes).toEqual([{ status: 'unknown', code: 'submission_unverified' }]);
  await page.getByRole('button', { name: 'Reprint receipt', exact: true }).click();
  await expect(page.getByText('Check whether the previous copy came out.', { exact: false })).toBeVisible();
  expect(state.queueRequests).toHaveLength(1);
  await page.getByRole('button', { name: 'Confirm duplicate copy' }).click();
  await expect.poll(() => state.outcomes.length).toBe(2);
  await expect(page.locator('body')).toHaveAttribute('data-printed', /Duplicate copy/);
  expect(state.queueRequests.map(job => [job.saleId, job.reprint])).toEqual([[saleId, false], [saleId, true]]);
  expect(state.actions.filter(action => action === 'sale')).toHaveLength(1);
});

for (const phones of [undefined, 1, 2, 3, 5]) for (const paperWidth of [58, 80] as const) test(`a ${paperWidth} mm receipt for ${phones ?? 'no number of'} phones`, async ({ page }) => {
  await setup(page, { paperWidth }, phones === undefined ? {} : { sale: { phones } });
  await confirmPaperSale(page); await page.emulateMedia({ media: 'print' }); await page.getByRole('button', { name: 'Print receipt', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-printed', /./); const [slip] = JSON.parse((await page.locator('body').getAttribute('data-printed'))!);
  expect(slip).toMatchObject({ width: paperWidth, groupsFit: true, qrFits: true, cutOff: [] }); expect(slip.text).toContain('5 GB · 7 days');
  if (phones && phones > 1) { expect(slip.text).toContain(`5 GB · 7 days${phones} phones at once`); expect(slip.text).toContain('Enter the same code on each phone.'); }
  else expect(slip.text).not.toMatch(/phone/i);
});

test('the message an agent sends says on how many phones the same code works', async ({ page }) => {
  await setup(page, {}, { printer: false, sale: { phones: 3 } }); await confirmPaperSale(page);
  const delivery = page.getByRole('group', { name: 'Voucher delivery', exact: true }); await delivery.getByRole('checkbox', { name: 'Send voucher to WhatsApp', exact: true }).check();
  await page.getByRole('button', { name: 'Copy voucher message' }).click(); await expect(page.locator('body')).toHaveAttribute('data-clipboard', /Same code on up to 3 phones\./);
});

test.describe('on a phone far from Zimbabwe', () => {
  test.use({ timezoneId: 'Pacific/Auckland' });
  test('the printed receipt has the time in Zimbabwe', async ({ page }) => {
    await setup(page); await confirmPaperSale(page); await page.emulateMedia({ media: 'print' });
    await page.getByRole('button', { name: 'Print receipt', exact: true }).click();
    // 18:00 UTC: 8 in the evening in Harare, already the next morning in Auckland.
    await expect(page.locator('body')).toHaveAttribute('data-printed', /Jan 2, 2027, 8:00\sPM/);
  });
});

test.describe('iOS receipt handoff', () => {
  test.use({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1' });

  test('a paid 58 mm receipt opens the verified PasoFi link only after the agent chooses printing', async ({ page }) => {
    const state = await setup(page, {}, { native: true });
    await confirmPaperSale(page);
    expect(state.actions).toEqual(['sale']);
    await page.getByRole('button', { name: 'Print with PasoFi', exact: true }).click();
    const link = page.getByRole('link', { name: 'Open PasoFi to print', exact: true });
    await expect(link).toHaveAttribute('href', `https://hotspot.pasofi.mobile.onesa.eu/native/receipt-print.html#ticket=${nativeTicket}`);
    await expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(state.actions).toEqual(['sale', 'queue', 'native-handoff']);
    expect(state.outcomes).toEqual([]);
    await expect(page.getByLabel('Voucher code', { exact: true })).toHaveValue(voucherCode);
  });

  test('the separate Android gate does not change iOS', async ({ page }) => {
    await setup(page, {}, { native: true, android: false });
    await confirmPaperSale(page);
    await expect(page.getByRole('button', { name: 'Print with PasoFi', exact: true })).toBeVisible();
  });
});

test.describe('Android receipt handoff', () => {
  test.use({ userAgent: 'Mozilla/5.0 (Linux; Android 15; SM-X210) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36' });

  test('a paid 58 mm receipt opens the verified PasoFi App Link when the Android app is enabled', async ({ page }) => {
    const state = await setup(page, {}, { native: true, android: true });
    await confirmPaperSale(page);
    expect(state.actions).toEqual(['sale']);
    await page.getByRole('button', { name: 'Print with PasoFi', exact: true }).click();
    const link = page.getByRole('link', { name: 'Open PasoFi to print', exact: true });
    await expect(link).toHaveAttribute('href', `https://hotspot.pasofi.mobile.onesa.eu/native/receipt-print.html#ticket=${nativeTicket}`);
    await expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(state.actions).toEqual(['sale', 'queue', 'native-handoff']);
    expect(state.outcomes).toEqual([]);
  });

  test('Android keeps the browser print path until its own gate is on', async ({ page }) => {
    const state = await setup(page, {}, { native: true, android: false });
    await confirmPaperSale(page);
    await expect(page.getByRole('button', { name: 'Print receipt', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Print with PasoFi', exact: true })).toHaveCount(0);
    expect(state.actions).toEqual(['sale']);
  });
});

test('printer failure leaves a paid voucher available', async ({ page }) => {
  const state = await setup(page, { paperWidth: 80 }, { printFails: true });
  await confirmPaperSale(page);
  await page.getByRole('button', { name: 'Print receipt', exact: true }).click();
  await expect(page.getByText('Printing failed.', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Voucher code', { exact: true })).toHaveValue(voucherCode);
  expect(state.outcomes).toEqual([{ status: 'failed', code: 'platform_unavailable' }]);
  expect(state.actions.filter(action => action === 'sale')).toHaveLength(1);
});

test('a configured Epson printer still needs explicit opt-in for this sale', async ({ page }) => {
  const state = await setup(page, { paperWidth: 80, transport: 'epson_epos', autoPrint: true, address: '192.168.10.20' });
  await confirmPaperSale(page);
  await expect(page.getByRole('button', { name: 'Print receipt', exact: true })).toBeVisible();
  expect(state.actions).toEqual(['sale']);
});

test('per-sale opt-in queues an Epson job only after payment and leaves the browser quiet', async ({ page }) => {
  const state = await setup(page, { paperWidth: 80, transport: 'epson_epos', autoPrint: true, address: '192.168.10.20' });
  await confirmPaperSale(page, true);
  await expect(page.getByText('Queued for the site printer.', { exact: false })).toBeVisible();
  expect(state.actions).toEqual(['sale', 'queue']);
  await expect(page.locator('body')).not.toHaveAttribute('data-printed', /./);
});

for (const configured of [true, false]) test(`a receipt says what to do when ${configured ? 'the printer is switched off' : 'the site has no printer'}`, async ({ page }) => {
  await setup(page, { enabled: false }, { printer: configured });
  await confirmPaperSale(page);
  await expect(page.getByText(configured ? 'The printer for this site is switched off. Choose Connect under Printer.' : 'Add a printer for this site under Printer.', { exact: false })).toBeVisible();
});

test('a first printer is ready to use at once and a test receipt contains no voucher', async ({ page }) => {
  const state = await setup(page, {}, { printer: false });
  await page.goto('/admin');
  await openAgentSection(page, 'Printer');
  await expect(page.getByRole('checkbox', { name: /Offer automatic queuing/ })).not.toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Use this printer at this site' })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Default printer' })).toBeChecked();
  await expect(page.getByLabel('Paper width')).toHaveValue('58');
  await page.getByLabel('Printer name').fill('New desktop printer');
  await page.getByLabel('Paper width').selectOption('80');
  await page.getByLabel('Copies', { exact: true }).fill('2');
  await page.getByRole('button', { name: 'Add printer' }).click();
  // A second one leaves the first as the default unless somebody chooses otherwise.
  await expect(page.getByText('New desktop printer · Default')).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Default printer' })).not.toBeChecked();
  await page.getByRole('button', { name: 'Print test receipt' }).click();
  await expect.poll(() => state.outcomes.length).toBe(1);
  const slips = JSON.parse((await page.locator('body').getAttribute('data-printed'))!);
  expect(slips).toHaveLength(2);
  expect(slips.every((slip: { width: number; codeText?: string }) => slip.width === 80 && !slip.codeText)).toBe(true);
  expect(state.actions).not.toContain('sale');
  expect(state.printers[0]).toMatchObject({ transport: 'system', paperWidth: 80, autoPrint: false, enabled: true, isDefault: true });
});

test('QR opens a private voucher form and waits for consent before guest redemption', async ({ page }) => {
  const submitted: unknown[] = [];
  let guestCreated = false;
  const leaked: string[] = [];
  await page.route(/\/(?:portal-)?api\//, route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const apiPath = path.replace(/^\/portal-api\//, '/api/');
    if (/ABCD|EFGH|JKLM|NPQR/.test(request.url())) leaked.push(request.url());
    if (apiPath === '/api/capabilities') return route.fulfill({ json: capabilities });
    if (apiPath === '/api/session') {
      if (request.method() === 'POST') guestCreated = true;
      return guestCreated ? route.fulfill({ json: { customerId, guest: true } })
        : route.fulfill({ status: 401, json: { error: 'not_authenticated' } });
    }
    if (apiPath === '/api/vouchers/redeem') {
      submitted.push(request.postDataJSON());
      return route.fulfill({ json: { entitlementId: voucherId } });
    }
    if (apiPath === '/api/bundles') return route.fulfill({ json: { products: [] } });
    if (apiPath === '/api/access') return route.fulfill({ json: { customerId, entitlements: [], hasMore: false } });
    return route.fulfill({ status: 404, json: { error: 'not_found' } });
  });
  await page.goto(`/connect#voucher?code=${voucherCode}`);
  await expect(page.getByLabel('Voucher code', { exact: true })).toHaveValue('ABCDEFGHJKLMNPQR');
  await expect(page).toHaveURL(/\/connect#voucher$/);
  expect(submitted).toHaveLength(0);
  expect(guestCreated).toBe(false);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('ABCDEFGHJKLMNPQR');
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByText('Voucher redeemed.', { exact: false })).toBeVisible();
  expect(guestCreated).toBe(true);
  expect(submitted).toEqual([{ code: 'ABCDEFGHJKLMNPQR', reopen: true }]);
  expect(leaked).toEqual([]);
});
