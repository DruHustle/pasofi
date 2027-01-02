import { test, expect, type Page, type Route } from '@playwright/test';
import { accountActivity } from './customer-contract-fixture';
import { usageSnapshot, usageCustomerId as customerId, usageEntitlementId as entitlementId } from './usage-fixture';
import { voucherField } from './voucher-field';

const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const nasId = '11111111-1111-4111-8111-111111111111';
const secondNasId = '22222222-2222-4222-8222-222222222222';
const accessPoint = (id = nasId, name = 'Test hotspot', host = 'hotspot.example.test') => ({ nasId: id, siteId, siteName: 'Test site', name, loginUrl: `https://${host}/login` });
const otherCustomer = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const future = () => new Date(Date.now() + 86400_000).toISOString();
const entitlement = () => ({ id: entitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: new Date().toISOString(), revoked_at: null, start_by: future() });
const json = (route: Route, body: unknown, status = 200, headers: Record<string, string> = {}) => route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(body) });
async function mock(page: Page, handle: (route: Route, path: string) => Promise<boolean>) {
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (await handle(route, path)) return;
    if (path === '/api/capabilities') return json(route, { demo: true, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: false, mobileCookies: false });
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }], candidate: true });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/session') return json(route, { customerId });
    if (path === '/api/access') return json(route, { customerId, entitlements: [entitlement()], hasMore: false, nextOffset: null });
    return json(route, { error: 'unexpected_request' }, 500);
  });
}
async function open(page: Page) { await page.goto('/'); await page.goto('/#usage'); await expect(page.getByTestId('live-usage')).toBeVisible(); }
async function openWifi(page: Page) { await page.goto('/'); await page.goto('/#wifi'); await expect(page.getByRole('heading', { name: 'Connection', exact: true })).toBeVisible(); }

test('hotspot preparation respects exhausted data and explains server-side eligibility changes', async ({ page }) => {
  let used = '5000000000', attempts = 0;
  await mock(page, async (route, path) => {
    if (path === '/api/capabilities') { await json(route, { demo: true, networkAccess: true }); return true; }
    if (path === '/api/network/sites') { await json(route, { accessPoints: [accessPoint()] }); return true; }
    if (path === '/api/usage') { await json(route, usageSnapshot(used)); return true; }
    if (path === '/api/network/credentials') { attempts++; await json(route, { error: 'no_usable_entitlement' }, 409); return true; }
    return false;
  });
  await openWifi(page);
  const connect = page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
  await expect(page.getByText('You have no data left.', { exact: false })).toBeVisible();
  await expect(connect).toBeDisabled();
  expect(attempts).toBe(0);
  used = '0';
  await page.getByRole('button', { name: 'Check connection' }).click();
  await expect(connect).toBeEnabled();
  await connect.click();
  await expect(page.getByText('Your account has no bundle eligible for a new hotspot session.', { exact: false })).toBeVisible();
  expect(attempts).toBe(1);
});

test('remaining data updates automatically from the whole-account ledger and synchronizes visible bundle cards', async ({ page }, testInfo) => {
  let used = '1000000000', historyReads = 0, networkReads = 0; const requestedIds: string[] = [];
  await page.clock.install();
  await mock(page, async (route, path) => {
    if (path === '/api/usage') {
      requestedIds.push(new URL(route.request().url()).searchParams.get('entitlementIds') ?? '');
      const snapshot = usageSnapshot(used, { allowanceBytes: '600000000000', queuedBytes: '595000000000' }); snapshot.queued.bundleCount = 119; snapshot.totals.bundleCount = 120;
      await json(route, snapshot); return true;
    }
    if (path === '/api/access') { historyReads++; return false; }
    if (path === '/api/network/session') { networkReads++; return false; }
    return false;
  });
  await open(page); await expect(page.getByTestId('usage-remaining')).toHaveText('599.000 GB'); await expect(page.getByTestId('usage-queued')).toHaveText('595.000 GB');
  const initialReads = historyReads; used = '2000000000'; await page.clock.runFor(5_000);
  await expect(page.getByTestId('usage-remaining')).toHaveText('598.000 GB'); await expect(page.getByTestId('usage-used')).toHaveText('2.000 GB'); await expect(page.getByTestId('usage-active')).toHaveText('3.000 GB');
  await expect(page.locator(`[data-entitlement-id="${entitlementId}"]`)).toContainText('2.000 GB used'); expect(historyReads).toBe(initialReads); expect(networkReads).toBe(0); expect(requestedIds.some(ids => ids.includes(entitlementId))).toBe(true);
  await expect(page.getByRole('progressbar', { name: 'Data allowance used' })).toHaveAttribute('aria-valuetext', /2\.000 GB used of 600\.000 GB/);
  await expect(page.getByTestId('live-usage')).not.toHaveAttribute('aria-live');
  for (const width of [320, 360, 1280]) {
    await page.setViewportSize({ width, height: 1000 }); await page.getByTestId('live-usage').scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.getByTestId('live-usage').screenshot({ path: testInfo.outputPath(`live-usage-${width}.png`) });
  }
});

test('exhausted valid data stays at 100 percent and malformed updates retain the last good balance', async ({ page }) => {
  let malformed = false; const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.clock.install(); await mock(page, async (route, path) => { if (path !== '/api/usage') return false; const snapshot = usageSnapshot('5000000000'); await json(route, malformed ? { ...snapshot, totals: { ...snapshot.totals, usedBytes: 'broken' } } : snapshot); return true; });
  await open(page); await expect(page.getByTestId('usage-remaining')).toHaveText('0.000 GB'); await expect(page.getByRole('progressbar')).toHaveAttribute('value', '100');
  malformed = true; await page.clock.runFor(5_000); await expect(page.getByText('Update delayed · showing the last confirmed balance')).toBeVisible(); await expect(page.getByTestId('usage-used')).toHaveText('5.000 GB'); await expect(page.getByRole('progressbar')).toHaveAttribute('value', '100'); expect(errors).toEqual([]);
});

test('offline and hidden views pause polls; reconnect refreshes immediately and rate limits back off', async ({ page, context }) => {
  let used = '1000000000', reads = 0, limited = false;
  await page.clock.install(); await mock(page, async (route, path) => { if (path !== '/api/usage') return false; reads++; await json(route, limited ? { error: 'rate_limited' } : usageSnapshot(used), limited ? 429 : 200, limited ? { 'Retry-After': '30' } : {}); return true; });
  await open(page); await expect(page.getByTestId('usage-remaining')).toHaveText('4.000 GB');
  await context.setOffline(true); await expect(page.getByText('Offline · showing the last confirmed balance')).toBeVisible(); const beforeOffline = reads; used = '2000000000'; await page.clock.runFor(20_000); expect(reads).toBe(beforeOffline); await expect(page.getByTestId('usage-remaining')).toHaveText('4.000 GB');
  await context.setOffline(false); await expect(page.getByTestId('usage-remaining')).toHaveText('3.000 GB');
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); }); const beforeHidden = reads; await page.clock.runFor(15_000); expect(reads).toBe(beforeHidden); await expect(page.getByText('Updates paused while this view is inactive')).toBeVisible();
  await page.evaluate(() => { delete (document as unknown as { hidden?: boolean }).hidden; document.dispatchEvent(new Event('visibilitychange')); }); await expect(page.getByText('Updates automatically every 5 seconds')).toBeVisible();
  limited = true; await page.clock.runFor(5_000); await expect(page.getByText('Update delayed · showing the last confirmed balance')).toBeVisible(); const atLimit = reads; await page.clock.runFor(20_000); expect(reads).toBe(atLimit);
  limited = false; used = '3000000000'; await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await expect(page.getByTestId('usage-remaining')).toHaveText('2.000 GB');
});

for (const changed of ['expired', 'different owner'] as const) {
  test(`a ${changed} usage session clears private state and fences a held history response`, async ({ page }) => {
    let invalidate = false, reads = 0, release!: () => void, held!: () => void;
    const waiting = new Promise<void>(resolve => { held = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    await page.clock.install(); await mock(page, async (route, path) => {
      if (path === '/api/usage') { reads++; await json(route, invalidate ? changed === 'expired' ? { error: 'not_authenticated' } : usageSnapshot('0', { customerId: otherCustomer }) : usageSnapshot('1000000000'), invalidate && changed === 'expired' ? 401 : 200); return true; }
      if (path === '/api/access') { held(); await gate; await json(route, { customerId, entitlements: [entitlement()], hasMore: false, nextOffset: null }); return true; }
      return false;
    });
    await open(page); await waiting; await expect(page.getByTestId('usage-remaining')).toHaveText('4.000 GB'); invalidate = true; await page.clock.runFor(5_000);
    await expect(page.getByText('You are signed out. Sign in to see your bundles.', { exact: true })).toBeVisible(); await expect(page.getByTestId('live-usage')).toHaveCount(0);
    const response = page.waitForResponse(result => new URL(result.url()).pathname === '/api/access'); release(); await (await response).finished(); await page.clock.runFor(20_000); const stoppedAt = reads; await page.clock.runFor(10_000); expect(reads).toBe(stoppedAt); await expect(page.locator('[data-entitlement-id]')).toHaveCount(0);
  });
}

test('a held old-account usage read cannot replace the account reopened after cross-tab logout', async ({ page }) => {
  let owner = customerId, release!: () => void, held!: () => void, finished!: () => void;
  const waiting = new Promise<void>(resolve => { held = resolve; }), gate = new Promise<void>(resolve => { release = resolve; }), done = new Promise<void>(resolve => { finished = resolve; });
  await mock(page, async (route, path) => {
    if (path === '/api/session') { await json(route, { customerId: owner }); return true; }
    if (path === '/api/access') { await json(route, { customerId: owner, entitlements: [], hasMore: false, nextOffset: null }); return true; }
    if (path === '/api/usage') { const captured = owner; if (captured === customerId) { held(); await gate; } await json(route, usageSnapshot(captured === customerId ? '1000000000' : '3000000000', { customerId: captured })).catch(() => {}); if (captured === customerId) finished(); return true; }
    return false;
  });
  await open(page); await waiting; owner = otherCustomer; await page.evaluate(() => { const channel = new BroadcastChannel('pamofi.session'); channel.postMessage('signed_out'); channel.close(); });
  await expect(page.getByRole('heading', { name: 'Your usage', exact: true })).toHaveCount(0); await page.goto('/#usage'); await expect(page.getByTestId('usage-remaining')).toHaveText('2.000 GB'); release(); await done; await expect(page.getByTestId('usage-remaining')).toHaveText('2.000 GB'); await expect(page.getByTestId('usage-used')).toHaveText('3.000 GB');
});

test('a slow history response cannot roll back newer verified usage counters', async ({ page }) => {
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  await mock(page, async (route, path) => {
    if (path === '/api/usage') { await json(route, usageSnapshot('2000000000')); return true; }
    if (path === '/api/access') { await gate; await json(route, { customerId, entitlements: [entitlement()], hasMore: false, nextOffset: null }); return true; }
    return false;
  });
  await open(page); await expect(page.getByTestId('usage-used')).toHaveText('2.000 GB'); release(); await expect(page.locator(`[data-entitlement-id="${entitlementId}"]`)).toContainText('2.000 GB used');
});

test('credentials arriving after a failed usage check stay hidden until a new verified preparation', async ({ page }) => {
  let unavailable = false, prepared = false, calls = 0, release!: () => void, held!: () => void;
  const keys: string[] = [], gate = new Promise<void>(resolve => { release = resolve; }), waiting = new Promise<void>(resolve => { held = resolve; });
  await page.clock.install(); await mock(page, async (route, path) => {
    if (path === '/api/capabilities') { await json(route, { demo: true, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false }); return true; }
    if (path === '/api/network/sites') { await json(route, { accessPoints: [accessPoint()] }); return true; }
    if (path === '/api/usage') { const snapshot = usageSnapshot('0', { queuedBytes: '5000000000' }); if (prepared) { snapshot.connectivity = 'pending'; snapshot.session = { grantId: entitlementId, entitlementId, siteId, nasId, state: 'pending', connected: false, issuedAt: new Date().toISOString(), deadline: future(), lastAccountingAt: null, reservedBytes: '5000000000', chargedBytes: '0', reservationOutstandingBytes: '5000000000', disconnectRequested: false, accountingStale: false, accountingAnomaly: false }; } await json(route, unavailable ? { error: 'usage_unavailable' } : snapshot, unavailable ? 503 : 200); return true; }
    if (path === '/api/network/credentials') { keys.push(route.request().postDataJSON().requestKey); calls++; prepared = true; if (calls === 1) { held(); await gate; } await json(route, { siteId, nasId, username: 'private-hotspot-user', password: 'private-hotspot-password', expiresAt: future(), loginUrl: 'https://hotspot.example.test/login' }); return true; }
    return false;
  });
  await openWifi(page); await page.getByRole('button', { name: 'Connect to Wi-Fi' }).click(); await waiting; unavailable = true; await page.clock.runFor(5_000); await expect(page.getByText('Checking your connection', { exact: true })).toBeVisible(); release(); await expect(page.getByText('Account status changed while preparing sign-in.', { exact: false })).toBeVisible(); await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveCount(0);
  unavailable = false; await page.getByRole('button', { name: 'Check connection', exact: true }).click(); await expect(page.getByRole('button', { name: 'Retry connection' })).toBeEnabled(); await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveCount(0); await page.getByRole('button', { name: 'Retry connection' }).click(); await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('private-hotspot-password'); expect(new Set(keys).size).toBe(1);
});

for (const initial of ['hidden details', 'lost response'] as const) {
  test(`expired hotspot credentials recover after ${initial} without repeating an uncertain request under a new key`, async ({ page }) => {
    const keys: string[] = [];
    await mock(page, async (route, path) => {
      if (path === '/api/capabilities') { await json(route, { demo: true, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false }); return true; }
      if (path === '/api/network/sites') { await json(route, { accessPoints: [accessPoint()] }); return true; }
      if (path === '/api/usage') { await json(route, usageSnapshot('0', { queuedBytes: '5000000000' })); return true; }
      if (path === '/api/network/credentials') {
        keys.push(route.request().postDataJSON().requestKey);
        if (keys.length === 1 && initial === 'lost response') await json(route, { error: 'network_unavailable' }, 503);
        else if (keys.length === 2) await json(route, { error: 'credential_expired' }, 409);
        else await json(route, { siteId, nasId, username: 'private-hotspot-user', password: 'private-hotspot-password', expiresAt: future(), loginUrl: 'https://hotspot.example.test/login' });
        return true;
      }
      return false;
    });
    await openWifi(page);
    const connect = page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
    await connect.click();
    if (initial === 'hidden details') {
      await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('private-hotspot-password');
      await page.getByRole('button', { name: 'Hide connection details' }).click();
    } else await expect(page.getByText('The service is temporarily unavailable.', { exact: false })).toBeVisible();
    await expect(connect).toBeEnabled();
    await connect.click();
    await expect(page.getByText('Your prepared hotspot sign-in expired. Connect again to get fresh details.', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveCount(0);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    await expect(connect).toBeEnabled();
    await connect.click();
    await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('private-hotspot-password');
    expect(keys).toHaveLength(3);
    expect(keys[2]).not.toBe(keys[0]);
  });
}

test('a legacy deduplicated site list cannot silently choose a physical router', async ({ page }) => {
  let credentialCalls = 0;
  await mock(page, async (route, path) => {
    if (path === '/api/capabilities') { await json(route, { demo: true, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false }); return true; }
    if (path === '/api/network/sites') { await json(route, { sites: [{ id: siteId, name: 'Ambiguous legacy site', loginUrl: 'https://hotspot.example.test/login' }] }); return true; }
    if (path === '/api/usage') { await json(route, usageSnapshot('0', { queuedBytes: '5000000000' })); return true; }
    if (path === '/api/network/credentials') { credentialCalls++; await json(route, { error: 'unexpected_request' }, 500); return true; }
    return false;
  });
  await openWifi(page); await expect(page.getByRole('alert')).toHaveText('Hotspot locations could not be loaded. Try again to choose where to connect.');
  await expect(page.getByRole('button', { name: 'Retry locations' })).toBeVisible(); await expect(page.getByRole('button', { name: 'Connect to Wi-Fi' })).toHaveCount(0); expect(credentialCalls).toBe(0);
});

for (const pendingNas of [nasId, null] as const) {
  test('same-site hotspots retry the chosen router and block a pending ' + (pendingNas === null ? 'unknown' : 'different') + ' router', async ({ page }) => {
    const points = [accessPoint(nasId, 'Router A'), accessPoint(secondNasId, 'Router B', 'second.example.test')];
    const requests: { siteId: string; nasId: string; requestKey: string }[] = [];
    let pendingElsewhere = false;
    await mock(page, async (route, path) => {
      if (path === '/api/capabilities') { await json(route, { demo: true, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false }); return true; }
      if (path === '/api/network/sites') { await json(route, { sites: [], accessPoints: points }); return true; }
      if (path === '/api/usage') {
        const snapshot = usageSnapshot('0', { queuedBytes: '5000000000' });
        if (pendingElsewhere) { snapshot.connectivity = 'pending'; snapshot.session = { grantId: entitlementId, entitlementId, siteId, nasId: pendingNas, state: 'pending', connected: false, issuedAt: new Date().toISOString(), deadline: future(), lastAccountingAt: null, reservedBytes: '5000000000', chargedBytes: '0', reservationOutstandingBytes: '5000000000', disconnectRequested: false, accountingStale: false, accountingAnomaly: false }; }
        await json(route, snapshot); return true;
      }
      if (path === '/api/network/credentials') {
        requests.push(route.request().postDataJSON());
        await json(route, requests.length === 1 ? { error: 'network_unavailable' } : { siteId, nasId: secondNasId, username: 'router-b-user', password: 'router-b-password', expiresAt: future(), loginUrl: points[1].loginUrl }, requests.length === 1 ? 503 : 200); return true;
      }
      return false;
    });
    await openWifi(page);
    const choice = page.getByRole('combobox', { name: 'Where are you?' });
    const connect = page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
    await expect(choice).toHaveValue(''); await expect(connect).toBeDisabled();
    await choice.selectOption(secondNasId); await connect.click();
    await expect(page.getByText('The service is temporarily unavailable.', { exact: false })).toBeVisible();
    await expect(choice).toHaveValue(secondNasId); await connect.click();
    await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('router-b-password');
    expect(requests).toHaveLength(2); expect(requests[0]).toEqual(requests[1]); expect(requests[0]).toEqual({ siteId, nasId: secondNasId, requestKey: expect.any(String) });
    pendingElsewhere = true; await page.getByRole('button', { name: 'Check connection', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Finish connecting' })).toBeVisible();
    await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveCount(0);
    await expect(choice).toHaveCount(0); await expect(connect).toHaveCount(0); await expect(page.getByRole('button', { name: 'Retry connection' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Disconnect' })).toBeEnabled(); expect(requests).toHaveLength(2);
  });
}

for (const mismatch of ['router', 'login URL'] as const) {
  test('credentials for a different ' + mismatch + ' stay hidden and keep the original retry key', async ({ page }) => {
    const points = [accessPoint(nasId, 'Router A'), accessPoint(secondNasId, 'Router B', 'second.example.test')];
    const requests: { siteId: string; nasId: string; requestKey: string }[] = [];
    await mock(page, async (route, path) => {
      if (path === '/api/capabilities') { await json(route, { demo: true, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false }); return true; }
      if (path === '/api/network/sites') { await json(route, { accessPoints: points }); return true; }
      if (path === '/api/usage') { await json(route, usageSnapshot('0', { queuedBytes: '5000000000' })); return true; }
      if (path === '/api/network/credentials') {
        requests.push(route.request().postDataJSON());
        await json(route, { siteId, nasId: mismatch === 'router' ? nasId : secondNasId, username: 'wrong-user', password: 'wrong-password', expiresAt: future(), loginUrl: mismatch === 'login URL' ? points[0].loginUrl : points[1].loginUrl }); return true;
      }
      return false;
    });
    await openWifi(page); await page.getByRole('combobox', { name: 'Where are you?' }).selectOption(secondNasId);
    const connect = page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }); await connect.click();
    await expect(page.getByText('We could not connect you yet. Tap Connect to Wi-Fi to try again.', { exact: true })).toBeVisible(); await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveCount(0);
    await connect.click(); await expect(connect).toBeEnabled(); expect(requests).toHaveLength(2); expect(requests[0]).toEqual(requests[1]);
    await expect(page.getByRole('link', { name: /registered hotspot sign-in/ })).toHaveCount(0);
  });
}

const preparedRequestStorage = 'pamofi.networkRequest.v1';
type RecoveryRequest = { siteId: string; nasId: string; requestKey: string };
async function mockNetworkRecovery(page: Page) {
  const points = [accessPoint(nasId, 'Router A'), accessPoint(secondNasId, 'Router B', 'second.example.test')];
  const state = { owner: customerId, pending: false, networkEnabled: true, points, requests: [] as RecoveryRequest[], expiresAt: new Date(Date.now() + 120_000).toISOString() };
  await mock(page, async (route, path) => {
    if (path === '/api/capabilities') { await json(route, { demo: true, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: state.networkEnabled, mobileCookies: false }); return true; }
    if (path === '/api/session') { await json(route, { customerId: state.owner }); return true; }
    if (path === '/api/access') { await json(route, { customerId: state.owner, entitlements: [entitlement()], hasMore: false, nextOffset: null }); return true; }
    if (path === '/api/network/sites') { await json(route, { accessPoints: state.points }); return true; }
    if (path === '/api/usage') {
      const snapshot = usageSnapshot('0', { customerId: state.owner, queuedBytes: '5000000000' });
      if (state.pending) {
        snapshot.connectivity = 'pending';
        snapshot.session = { grantId: entitlementId, entitlementId, siteId, nasId: secondNasId, state: 'pending', connected: false, issuedAt: new Date().toISOString(), deadline: future(), lastAccountingAt: null, reservedBytes: '5000000000', chargedBytes: '0', reservationOutstandingBytes: '5000000000', disconnectRequested: false, accountingStale: false, accountingAnomaly: false };
      }
      await json(route, snapshot); return true;
    }
    if (path === '/api/network/credentials') {
      const input = route.request().postDataJSON() as RecoveryRequest; state.requests.push(input);
      // A pending server reservation allows only its original browser key/NAS.
      if (state.pending && JSON.stringify(input) !== JSON.stringify(state.requests[0])) { await json(route, { error: 'network_unavailable' }, 503); return true; }
      const point = state.points.find(item => item.nasId === input.nasId);
      await json(route, { ...input, username: 'test-only-hotspot-user', password: 'test-only-hotspot-password', expiresAt: state.expiresAt, loginUrl: point!.loginUrl });
      return true;
    }
    return false;
  });
  return state;
}
async function prepareRecoveryRequest(page: Page) {
  await page.getByRole('combobox', { name: 'Where are you?' }).selectOption(secondNasId);
  await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('test-only-hotspot-password');
}
for (const transition of ['page reload', 'workspace remount'] as const) {
  test('pending hotspot preparation survives ' + transition + ' with its original router request', async ({ page }) => {
    const state = await mockNetworkRecovery(page); await openWifi(page); await prepareRecoveryRequest(page);
    state.pending = true; await page.getByRole('button', { name: 'Check connection', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Finish connecting' })).toBeVisible();
    if (transition === 'page reload') await page.reload();
    else await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Home', exact: true }).click();
    await page.goto('/#wifi');
    await expect(page.getByRole('combobox', { name: 'Where are you?' })).toHaveValue(secondNasId);
    const retry = page.getByRole('button', { name: 'Retry connection', exact: true }); await expect(retry).toBeEnabled(); await retry.click();
    await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('test-only-hotspot-password');
    expect(state.requests).toHaveLength(2); expect(state.requests[1]).toEqual(state.requests[0]);
    const stored = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!), preparedRequestStorage);
    expect(stored).toEqual({ customerId, siteId, nasId: secondNasId, key: state.requests[0].requestKey, preparedAt: expect.any(Number) });
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toMatch(/test-only-hotspot-(user|password)/);
  });
}

test('a finished hotspot grant clears its prepared password and request key', async ({ page }) => {
  const state = await mockNetworkRecovery(page);
  await openWifi(page);
  await prepareRecoveryRequest(page);
  state.pending = true;
  const refresh = page.getByRole('button', { name: 'Check connection', exact: true });
  await refresh.click();
  await expect(page.getByRole('status').filter({ hasText: 'Finish connecting' })).toBeVisible();
  state.pending = false;
  await refresh.click();
  await expect(page.getByText('Not connected', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(key => sessionStorage.getItem(key), preparedRequestStorage)).toBeNull();
  expect(state.requests).toHaveLength(1);
});

for (const invalid of ['malformed', 'different owner', 'invalid key', 'extra credential'] as const) {
  test('invalid saved hotspot preparation: ' + invalid, async ({ page }) => {
    const state = await mockNetworkRecovery(page); state.pending = true;
    const saved: Record<string, unknown> = { customerId, siteId: siteId, nasId: secondNasId, key: '44444444-4444-4444-8444-444444444444' };
    if (invalid === 'different owner') saved.customerId = '99999999-9999-4999-8999-999999999999';
    if (invalid === 'invalid key') saved.key = 'invalid';
    if (invalid === 'extra credential') saved.password = 'test-only-forbidden-field';
    await page.addInitScript(({ key, value }) => sessionStorage.setItem(key, value), { key: preparedRequestStorage, value: invalid === 'malformed' ? '{invalid-json' : JSON.stringify(saved) });
    await openWifi(page);
    await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Retry connection', exact: true })).toHaveCount(0);
    await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), preparedRequestStorage)).toBeNull();
    expect(state.requests).toHaveLength(0);
  });
}
// The phone's clock can be wrong by minutes. Only the server knows whether a saved request has run out.
for (const saved of ['by this version', 'by this version, an hour ago', 'by an earlier version', 'by an earlier version, looking expired', 'by an earlier version, looking far ahead'] as const) {
  test('a hotspot preparation saved ' + saved + ' still continues its own connection', async ({ page }) => {
    const state = await mockNetworkRecovery(page), key = '44444444-4444-4444-8444-444444444444'; state.pending = true;
    const end = saved.endsWith('expired') ? { expiresAt: Date.now() - 300_000 } : saved.endsWith('ahead') ? { expiresAt: Date.now() + 300_000 } : saved.endsWith('ago') ? { preparedAt: Date.now() - 3_600_000 } : saved.endsWith('version') && saved.includes('earlier') ? {} : { preparedAt: Date.now() };
    await page.addInitScript(({ name, value }) => sessionStorage.setItem(name, value), { name: preparedRequestStorage, value: JSON.stringify({ customerId, siteId, nasId: secondNasId, key, ...end }) });
    await openWifi(page);
    await page.getByRole('button', { name: 'Retry connection', exact: true }).click();
    await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('test-only-hotspot-password');
    expect(state.requests).toEqual([{ siteId, nasId: secondNasId, requestKey: key }]);
  });
}

test('a hotspot preparation that ran out before a reload is replaced in the same tap', async ({ page }) => {
  const state = await mockNetworkRecovery(page), key = '44444444-4444-4444-8444-444444444444', keys: string[] = [];
  await page.route('**/api/network/credentials', async route => {
    const input = route.request().postDataJSON() as RecoveryRequest; keys.push(input.requestKey);
    if (input.requestKey === key) return json(route, { error: 'credential_expired' }, 409);
    return route.fallback();
  });
  await page.addInitScript(({ name, value }) => { if (!sessionStorage.getItem(name)) sessionStorage.setItem(name, value); }, { name: preparedRequestStorage, value: JSON.stringify({ customerId, siteId, nasId: secondNasId, key, preparedAt: Date.now() }) });
  await openWifi(page);
  await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('test-only-hotspot-password');
  await expect(page.getByText('Your prepared hotspot sign-in expired.', { exact: false })).toHaveCount(0);
  expect(keys).toHaveLength(2); expect(keys[1]).not.toBe(key); expect(state.requests).toHaveLength(1);
});

for (const [when, minutesAgo, hint, chosen] of [['a moment ago', 0, null, secondNasId], ['days ago', 4320, null, ''], ['a moment ago, before the phone joined another hotspot', 1, nasId, nasId], ['days ago, before the phone joined another hotspot', 4320, nasId, nasId]] as const) test(`a hotspot sign-in prepared ${when} ${chosen === secondNasId ? 'keeps' : 'no longer chooses'} its hotspot`, async ({ page }) => {
  const state = await mockNetworkRecovery(page), key = '44444444-4444-4444-8444-444444444444', preparedAt = Date.now() - minutesAgo * 60_000;
  await page.addInitScript(({ name, value, hint }) => { sessionStorage.setItem(name, value); if (hint) localStorage.setItem('pasofi.hotspotHint.v1', hint); }, { name: preparedRequestStorage, value: JSON.stringify({ customerId, siteId, nasId: secondNasId, key, preparedAt }), hint: hint && JSON.stringify({ nas: hint, at: Date.now() - 1_000 }) });
  await openWifi(page);
  const choice = page.getByRole('combobox', { name: 'Where are you?' }), connect = page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
  await expect(choice).toBeEnabled(); await expect(choice).toHaveValue(chosen);
  if (!chosen) { await expect(page.getByText('One more step: choose your hotspot, then tap Connect to Wi-Fi.', { exact: true })).toBeVisible(); await expect(connect).toBeDisabled(); return; }
  await connect.click(); await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('test-only-hotspot-password');
  expect(state.requests.map(request => request.nasId)).toEqual([chosen]);
});

test('details that are over take their sentence with them', async ({ page }) => {
  await page.addInitScript(() => { HTMLFormElement.prototype.requestSubmit = () => {}; });
  await page.clock.install(); const state = await mockNetworkRecovery(page);
  state.points.splice(0, 2, accessPoint(secondNasId, 'Router B', 'login.pasofi.mobile.onesa.eu')); await openWifi(page);
  await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  // The router's page never opens, for example because the phone has left its Wi-Fi.
  const sentence = page.getByText(/^(Signing you in to PasoFi Wi-Fi…|Your Wi-Fi is ready for this phone\..*)$/);
  await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('test-only-hotspot-password'); await expect(sentence).toBeVisible();
  await page.clock.runFor(125_000);
  await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveCount(0);
  await expect(sentence).toHaveCount(0); await expect(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toBeEnabled();
});

for (const minutes of [5, -5]) test(`hotspot details stay for their two minutes on a phone whose clock is five minutes ${minutes > 0 ? 'fast' : 'slow'}`, async ({ page }) => {
  await page.clock.install({ time: Date.now() + minutes * 60_000 });
  const state = await mockNetworkRecovery(page); await openWifi(page); await prepareRecoveryRequest(page);
  const password = page.getByLabel('Hotspot password', { exact: true });
  await expect(page.getByText('These details work for up to two minutes.', { exact: true })).toBeVisible();
  await page.clock.runFor(100_000);
  await expect(password).toHaveValue('test-only-hotspot-password');
  await page.clock.runFor(25_000);
  await expect(password).toHaveCount(0);
  expect(await page.evaluate(key => sessionStorage.getItem(key), preparedRequestStorage)).toBeNull();
  await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await expect(password).toHaveValue('test-only-hotspot-password');
  expect(state.requests).toHaveLength(2); expect(state.requests[1].requestKey).not.toBe(state.requests[0].requestKey);
});

for (const change of ['removed router', 'changed site', 'paused network'] as const) {
  test('restored hotspot preparation respects a ' + change, async ({ page }) => {
    const state = await mockNetworkRecovery(page); await openWifi(page); await prepareRecoveryRequest(page);
    state.pending = true;
    if (change === 'removed router') state.points = state.points.filter(point => point.nasId !== secondNasId);
    if (change === 'changed site') state.points = state.points.map(point => point.nasId === secondNasId ? { ...point, siteId: '99999999-9999-4999-8999-999999999999' } : point);
    if (change === 'paused network') state.networkEnabled = false;
    await page.reload(); await page.goto('/#wifi');
    await expect(page.getByRole('status').filter({ hasText: 'Finish connecting' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry connection', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toHaveCount(0);
    await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), preparedRequestStorage)).toBeNull();
    expect(state.requests).toHaveLength(1);
  });
}
for (const change of ['signed_out', 'recovered'] as const) {
  test('saved hotspot preparation is cleared after ' + change + ' and cannot follow another customer', async ({ page }) => {
    const state = await mockNetworkRecovery(page); await openWifi(page); await prepareRecoveryRequest(page);
    const firstKey = state.requests[0].requestKey;
    state.owner = '99999999-9999-4999-8999-999999999999';
    await page.evaluate(change => { const channel = new BroadcastChannel('pamofi.session'); channel.postMessage(change); channel.close(); }, change);
    await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), preparedRequestStorage)).toBeNull();
    await page.goto('/#wifi');
    await expect(page.getByRole('combobox', { name: 'Where are you?' })).toHaveValue('');
    await prepareRecoveryRequest(page);
    expect(state.requests).toHaveLength(2); expect(state.requests[1].requestKey).not.toBe(firstKey);
    expect(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!).customerId, preparedRequestStorage)).toBe(state.owner);
  });
}
test('hotspot preparation handles unavailable tab storage without issuing a replacement for a pending session', async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(window, 'sessionStorage', { configurable: true, get() { throw new DOMException('Storage unavailable', 'SecurityError'); } }); });
  const state = await mockNetworkRecovery(page); await openWifi(page); await prepareRecoveryRequest(page);
  await page.getByRole('button', { name: 'Hide connection details' }).click();
  state.pending = true; await page.getByRole('button', { name: 'Check connection', exact: true }).click();
  await page.getByRole('button', { name: 'Retry connection', exact: true }).click();
  await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('test-only-hotspot-password');
  expect(state.requests).toHaveLength(2); expect(state.requests[1]).toEqual(state.requests[0]);
  await page.reload(); await page.goto('/#wifi');
  await expect(page.getByRole('button', { name: 'Retry connection', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toHaveCount(0);
  expect(state.requests).toHaveLength(2);
});

test('queued data keeps the full percentage inside the ring and Usage offers nothing to connect, buy or redeem', async ({ page }) => {
  let prepares = 0;
  await mock(page, async (route, path) => {
    if (path === '/api/capabilities') { await json(route, { demo: true, networkAccess: true }); return true; }
    if (path === '/api/network/sites') { await json(route, { accessPoints: [accessPoint(), accessPoint(secondNasId, 'Second hotspot')] }); return true; }
    if (path === '/api/usage' && route.request().url().includes('view=activity')) { await json(route, accountActivity(customerId)); return true; }
    if (path === '/api/usage') { await json(route, usageSnapshot('0', { queuedBytes: '5000000000' })); return true; }
    if (path === '/api/network/credentials') prepares++;
    return false;
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(page.getByTestId('usage-bundle-time')).toHaveText('Not started');
  await expect(page.locator('.customer-bundles-panel')).toBeVisible();
  // One bundle that has not started is told once, not again as "In use now 0" and "Not started yet".
  await expect(page.locator('.usage-allowances')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Usage history', exact: true })).toBeVisible();
  // Usage is only about usage. The balance and the bundles update by themselves, so they have no buttons.
  await expect(page.locator('.customer-workspace').getByRole('button')).toHaveText(['Purchases', 'Usage', 'Refresh history']);
  await expect(page.locator('.customer-workspace').getByText(/connection|hotspot|voucher|buy/i).filter({ visible: true })).toHaveCount(0);

  for (const [width, height, textScale] of [[414, 896, 100], [414, 896, 200], [375, 568, 200], [360, 640, 100], [320, 568, 200], [1280, 800, 100]]) {
    await page.evaluate(scale => {
      document.documentElement.style.fontSize = scale + '%';
      document.documentElement.style.webkitTextSizeAdjust = scale + '%';
    }, textScale);
    await page.setViewportSize({ width, height });
    const ring = page.locator('.usage-ring');
    if (width >= 360) {
      await expect(ring.locator('text').first()).toHaveText('100%');
      // Every label corner must lie inside the painted circle's inner edge.
      const inside = await ring.locator('text').evaluateAll(labels => labels.every(label => {
        const { x, y, width, height } = (label as SVGGraphicsElement).getBBox();
        return [x, x + width].every(left => [y, y + height].every(top => Math.hypot(left - 60, top - 60) < 48.5));
      }));
      expect(inside).toBe(true);
    } else {
      await expect(page.getByTestId('usage-remaining')).toBeVisible();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Home', exact: true }).click();
  await page.getByRole('region', { name: 'Quick actions' }).getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await expect(page).toHaveURL(/#wifi$/);
  await expect(page.getByRole('combobox', { name: 'Where are you?' })).toBeVisible();
  await expect(page.getByText('Not connected', { exact: true })).toBeVisible();
  expect(prepares).toBe(0);
});

test('an unconfirmed balance is never called confirmed and Connect to Wi-Fi explains why connecting waits', async ({ page }) => {
  let available = false, prepares = 0;
  await mock(page, async (route, path) => {
    if (path === '/api/capabilities') { await json(route, { demo: true, networkAccess: true }); return true; }
    if (path === '/api/network/sites') { await json(route, { accessPoints: [accessPoint()] }); return true; }
    if (path === '/api/usage') { await json(route, available ? usageSnapshot('0') : { error: 'usage_unavailable' }, available ? 200 : 503); return true; }
    if (path === '/api/network/credentials') { prepares++; return false; }
    return false;
  });
  await page.goto('/'); await page.goto('/#wifi');
  const hint = page.getByText('We can’t confirm your balance right now, so connecting has to wait.', { exact: false });
  const connect = page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
  await expect(hint).toBeVisible();
  await expect(connect).toBeDisabled();
  await page.goto('/#usage');
  await expect(page.getByText('Balance check delayed · retrying automatically', { exact: true })).toBeVisible();
  await expect(page.getByText('showing the last confirmed balance', { exact: false })).toHaveCount(0);
  available = true; await page.goto('/#wifi');
  await page.getByRole('button', { name: 'Check connection', exact: true }).click();
  await expect(hint).toHaveCount(0);
  await expect(connect).toBeEnabled();
  expect(prepares).toBe(0);
});

test('Connect to Wi-Fi without a usable bundle leads to bundles instead of a disabled dead end', async ({ page }) => {
  await mock(page, async (route, path) => {
    if (path === '/api/capabilities') { await json(route, { demo: true, networkAccess: true }); return true; }
    if (path === '/api/network/sites') { await json(route, { accessPoints: [accessPoint()] }); return true; }
    if (path === '/api/usage') { await json(route, usageSnapshot('5000000000')); return true; }
    return false;
  });
  await open(page);
  // Usage only shows that the data is used up; the way forward is on Connect to Wi-Fi and Bundles.
  await expect(page.getByTestId('usage-remaining')).toHaveText('0.000 GB');
  await expect(page.getByRole('button', { name: 'Browse bundles', exact: true })).toHaveCount(0);
  await page.goto('/#wifi');
  await expect(page.getByText('You have no data left.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Browse bundles', exact: true }).click();
  await expect(page).toHaveURL(/#bundles$/);
});

for (const guest of [true, false]) test(`a ${guest ? 'guest' : 'member'} who redeems a voucher lands on Connect to Wi-Fi, ready to connect`, async ({ page }) => {
  let redeemed = false;
  const starts: unknown[] = [];
  await mock(page, async (route, path) => {
    if (path === '/api/capabilities') { await json(route, { demo: true, vouchers: true, networkAccess: true }); return true; }
    if (path === '/api/onesa/start') { starts.push(route.request().postDataJSON()); await json(route, { error: 'unavailable' }, 503); return true; }
    if (path === '/api/session') { await json(route, { customerId, guest }); return true; }
    if (path === '/api/onesa/availability') { await json(route, { origin: new URL(route.request().url()).origin, signup: true }); return true; }
    if (path === '/api/network/sites') { await json(route, { accessPoints: [accessPoint()] }); return true; }
    if (path === '/api/vouchers/redeem') { redeemed = true; await json(route, { entitlementId, replayed: false }); return true; }
    if (path === '/api/usage') { await json(route, usageSnapshot('0', redeemed ? { queuedBytes: '5000000000' } : { allowanceBytes: '0' })); return true; }
    if (path === '/api/access' && !redeemed) { await json(route, { customerId, entitlements: [], hasMore: false, nextOffset: null }); return true; }
    return false;
  });
  await page.goto('/#voucher');
  await (await voucherField(page)).fill('ABCD-EFGH-JKLM-NPQR');
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page).toHaveURL(/#wifi$/);
  await expect(page.getByText('Voucher redeemed. Your bundle is ready;', { exact: false })).toBeVisible();
  // PasoFi does not know where this phone is, so the phone says that it is not online yet.
  await expect(page.locator('.connection-state')).toHaveText('Not connected yet'); await expect(page.getByRole('button', { name: 'Connect now', exact: true })).toBeEnabled();
  // The reminder to sign up is for guests, once, and never on Usage.
  const reminder = page.locator('.customer-recovery-reminder');
  await expect(reminder).toHaveCount(guest ? 1 : 0);
  if (guest) {
    // Signing up from here comes back to the screen that connects.
    await reminder.getByRole('button', { name: 'Sign up', exact: true }).click();
    await expect.poll(() => starts).toEqual([{ returnTo: '/#wifi', claimGuest: true, signup: true }]);
  }
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'History', exact: true }).click();
  await page.getByRole('navigation', { name: 'History sections' }).getByRole('button', { name: 'Usage', exact: true }).click();
  await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
  await expect(reminder).toHaveCount(0);
  // Past usage belongs to an account, so a guest sees only the balance and the bundles.
  await expect(page.getByRole('heading', { name: 'Usage history', exact: true })).toHaveCount(guest ? 0 : 1);
});

test('an ordinary disconnect does not send the customer to an agent; a connection under review does', async ({ page }) => {
  let anomaly = false, reference: Record<string, unknown> | undefined;
  await mock(page, async (route, path) => {
    if (path === '/api/capabilities') { await json(route, { demo: true, vouchers: true, networkAccess: true }); return true; }
    if (path === '/api/network/sites') { await json(route, { accessPoints: [accessPoint()] }); return true; }
    if (path === '/api/usage') {
      const snapshot = usageSnapshot('1000000000');
      snapshot.connectivity = 'uncertain';
      snapshot.session = { grantId: entitlementId, entitlementId, siteId, nasId, state: 'uncertain', connected: false, issuedAt: new Date().toISOString(), deadline: future(), lastAccountingAt: snapshot.asOf, reservedBytes: '1000000000', chargedBytes: '1000000000', reservationOutstandingBytes: '0', disconnectRequested: !anomaly, accountingAnomaly: anomaly, accountingStale: false };
      await json(route, { ...snapshot, hold: { ...snapshot.hold, ...(reference && { reference }) } }); return true;
    }
    return false;
  });
  await openWifi(page);
  const review = page.getByText('A previous connection needs review', { exact: false });
  await expect(page.locator('.connection-state')).toHaveText('Disconnecting…');
  await expect(review).toHaveCount(0);
  // A service that does not name the purchase yet: the notice stays as it is.
  const check = page.getByRole('button', { name: 'Check connection', exact: true });
  anomaly = true; await check.click();
  await expect(review).toBeVisible(); await expect(review).not.toContainText('Tell them');
  // Otherwise the customer reads out what administrators see in their review list.
  const bought = { bundleId: 'flex', purchasedAt: '2026-12-28T10:00:00.000Z', invoiceNumber: null, cardSerial: null };
  reference = { ...bought, invoiceNumber: 'PFI-20261228-0007', cardSerial: '2026-A-001' }; await check.click();
  await expect(review).toContainText('Tell them: invoice PFI-20261228-0007.');
  reference = { ...bought, cardSerial: '2026-A-001' }; await check.click();
  await expect(review).toContainText('Tell them: card 2026-A-001.');
  reference = bought; await check.click();
  await expect(review).toContainText(/Tell them: the bundle from .*2026/);
});

test('the usage history is read again when the first data of a connection is counted', async ({ page }) => {
  let counted = false;
  const started = new Date().toISOString();
  await mock(page, async (route, path) => {
    if (path === '/api/session') { await json(route, { customerId, guest: false, email: 'customer@example.test' }); return true; }
    if (path !== '/api/usage') return false;
    const chargedBytes = counted ? '1000000' : '0';
    if (route.request().url().includes('view=activity')) {
      await json(route, { customerId, asOf: new Date().toISOString(), scope: 'account', lifetimeAccountedBytes: chargedBytes, hasMore: false, nextOffset: null,
        sessions: [{ grantId: secondNasId, siteId, siteName: 'Garden hotspot', state: 'active', issuedAt: started, closedAt: null, lastAccountingAt: started, chargedBytes, connected: true }] });
      return true;
    }
    const snapshot = usageSnapshot(chargedBytes); snapshot.connectivity = 'recent_accounting'; snapshot.lastAccountingAt = snapshot.asOf;
    snapshot.session = { grantId: secondNasId, entitlementId, siteId, nasId, state: 'active', connected: true, issuedAt: started, deadline: future(), lastAccountingAt: snapshot.asOf, reservedBytes: '1000000000', chargedBytes, reservationOutstandingBytes: String(1000000000 - Number(chargedBytes)), disconnectRequested: false, accountingAnomaly: false, accountingStale: false };
    await json(route, snapshot); return true;
  });
  await open(page);
  await expect(page.getByText('No usage yet.', { exact: true })).toBeVisible();
  counted = true;
  await expect(page.getByText('Garden hotspot', { exact: true })).toBeVisible({ timeout: 12_000 });
  await expect(page.getByText('No usage yet.', { exact: true })).toHaveCount(0);
});

test('a bundle added on another device appears on Usage by itself, and earlier pages stay open', async ({ page }) => {
  const bundle = (index: number) => ({ id: `eeeeeeee-eeee-4eee-8eee-${String(index).padStart(12, '0')}`, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: null, revoked_at: null, start_by: future() });
  const state = { owned: [bundle(1), bundle(2)], fails: false, reads: [] as string[] };
  await page.clock.install();
  await mock(page, async (route, path) => {
    if (path === '/api/usage') { const snapshot = usageSnapshot('0', { allowanceBytes: `${state.owned.length * 5}000000000`, queuedBytes: `${state.owned.length * 5}000000000` }); snapshot.queued.bundleCount = snapshot.totals.bundleCount = state.owned.length; await json(route, snapshot); return true; }
    if (path === '/api/access') {
      const offset = Number(new URL(route.request().url()).searchParams.get('offset') ?? 0); state.reads.push(String(offset));
      if (state.fails) { await json(route, { error: 'service_unavailable' }, 503); return true; }
      const more = offset + 1 < state.owned.length;
      await json(route, { customerId, entitlements: state.owned.slice(offset, offset + 1), hasMore: more, nextOffset: more ? offset + 1 : null }); return true;
    }
    return false;
  });
  await open(page);
  const rows = page.locator('[data-entitlement-id]'), refresh = page.getByRole('button', { name: 'Refresh bundles', exact: true });
  await page.getByRole('button', { name: 'Show more bundles', exact: true }).click();
  await expect(rows).toHaveCount(2);
  const settled = state.reads.length;
  await page.clock.runFor(10_000);
  expect(state.reads).toHaveLength(settled);
  // Bought on another phone. The newest one comes first.
  state.owned.unshift(bundle(3)); await page.clock.runFor(5_000);
  await expect(page.getByTestId('usage-remaining')).toHaveText('15.000 GB');
  await expect(rows).toHaveCount(3);
  expect(await rows.evaluateAll(items => items.map(item => (item as HTMLElement).dataset.entitlementId))).toEqual(state.owned.map(item => item.id));
  await expect(refresh).toHaveCount(0); await expect(page.getByRole('button', { name: 'Show more bundles', exact: true })).toHaveCount(0);
  // Only when that reading fails is there something to tap.
  state.fails = true; state.owned.unshift(bundle(4)); await page.clock.runFor(5_000);
  await expect(page.getByText('Your bundle list could not be refreshed.', { exact: false })).toBeVisible();
  state.fails = false; await refresh.click();
  await expect(rows).toHaveCount(4); await expect(refresh).toHaveCount(0);
});

for (const start of ['History', 'Usage'] as const) test(`a bundle added while ${start} was open and the balance was not read is still listed on Usage`, async ({ page }) => {
  const bundle = (index: number) => ({ ...entitlement(), id: `eeeeeeee-eeee-4eee-8eee-${String(index).padStart(12, '0')}`, activated_at: null });
  const state = { owned: [bundle(1)], down: start === 'Usage', reads: 0 };
  await page.clock.install();
  await mock(page, async (route, path) => {
    if (path === '/api/usage') {
      if (state.down) { await json(route, { error: 'usage_unavailable' }, 503); return true; }
      const snapshot = usageSnapshot('0', { allowanceBytes: `${state.owned.length * 5}000000000`, queuedBytes: `${state.owned.length * 5}000000000` }); snapshot.queued.bundleCount = snapshot.totals.bundleCount = state.owned.length;
      snapshot.entitlementUpdates = []; await json(route, snapshot); return true;
    }
    if (path === '/api/access') { state.reads++; await json(route, { customerId, entitlements: state.owned, hasMore: false, nextOffset: null }); return true; }
    return false;
  });
  await page.goto('/'); await page.goto(`/#${start.toLowerCase()}`);
  const rows = page.locator('[data-entitlement-id]'); await expect.poll(() => state.reads).toBeGreaterThan(0);
  if (start === 'Usage') await expect(rows).toHaveCount(1);
  const before = state.reads;
  state.owned.unshift(bundle(2)); state.down = false;
  if (start === 'History') await page.getByRole('navigation', { name: 'History sections' }).getByRole('button', { name: 'Usage', exact: true }).click();
  else await page.clock.runFor(35_000);
  await expect(page.getByTestId('usage-remaining')).toHaveText('10.000 GB');
  await expect(rows).toHaveCount(2);
  // Read once, not with every balance.
  await page.clock.runFor(20_000); expect(state.reads).toBe(before + 1);
});

for (const screen of ['usage', 'wifi']) test(`the notice about a failed opening goes with the first good balance (${screen})`, async ({ page }) => {
  let down = true; await page.clock.install();
  await mock(page, async (route, path) => {
    if (down && ['/api/access', '/api/usage', '/api/network', '/api/orders'].includes(path)) { await json(route, { error: 'unavailable' }, 502); return true; }
    if (path === '/api/usage') { await json(route, usageSnapshot('0')); return true; }
    return false;
  });
  await page.goto('/#' + screen);
  const notice = page.getByText('PasoFi could not be reached. Trying again…', { exact: true }); await expect(notice).toBeVisible();
  await expect(page.getByText(/A request may still have completed/)).toHaveCount(0);
  down = false; await page.clock.runFor(11_000);
  await expect(notice).toHaveCount(0);
  if (screen === 'usage') await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
});

test('Usage offers to refresh the balance only after an update has failed', async ({ page }) => {
  let fails = false; await page.clock.install();
  await mock(page, async (route, path) => {
    if (path === '/api/usage') { await json(route, fails ? { error: 'usage_unavailable' } : usageSnapshot('0'), fails ? 503 : 200); return true; }
    return false;
  });
  await open(page);
  const refresh = page.getByRole('button', { name: 'Refresh data balance', exact: true });
  await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB'); await expect(refresh).toHaveCount(0);
  // Coming back to the page checks the balance again without calling that a failure.
  await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await expect(refresh).toHaveCount(0);
  fails = true; await page.clock.runFor(5_000);
  await expect(refresh).toBeEnabled();
  fails = false; await refresh.click();
  await expect(refresh).toHaveCount(0); await expect(page.getByText('Updates automatically every 5 seconds', { exact: true })).toBeVisible();
});
