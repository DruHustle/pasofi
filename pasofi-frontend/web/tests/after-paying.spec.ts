import { expect, test, type Page } from '@playwright/test';
import { farm, flex, flexTerms, mini, paidPhone, routerLogin, waiting } from './paid-phone';
import { voucherField } from './voucher-field';

// Somebody who has paid is told so, is never asked to pay again, and gets online without more taps than needed.
const card = (page: Page) => page.getByRole('region', { name: 'Your bundle is ready' });
const connect = (page: Page) => card(page).getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
const online = (page: Page) => expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 20_000 });
const getCode = (page: Page) => page.getByRole('button', { name: 'Get a code for the agent' });
const shownCode = (page: Page) => page.locator('.pairing-card');
const nav = (page: Page, name: string) => page.getByRole('navigation', { name: 'Main navigation' }).filter({ visible: true }).getByRole('button', { name, exact: true });
const atFarm = `nas=${farm.nasId}`;
test.beforeEach(({ page }) => page.setViewportSize({ width: 390, height: 844 }));

/** The same browser after all of PasoFi was closed: what only one tab knew is gone. */
async function openAgain(page: Page, address: string) {
  await page.evaluate(() => sessionStorage.clear()); await page.goto('about:blank'); await page.goto(address);
}

for (const guest of [true, false]) test(`cash taken while PasoFi was closed is the first thing ${guest ? 'a guest' : 'a customer with an account'} sees, and one tap connects`, async ({ page }) => {
  const phone = await paidPhone(page, { guest });
  await page.goto(`/connect#wifi?${atFarm}`); await page.goto('/#receipt?bundle=flex');
  await getCode(page).click(); await expect(shownCode(page)).toContainText('CODEAAAAAA');
  await page.goto('about:blank'); phone.codes[0].status = 'ready';
  await page.goto('/'); await openAgain(page, '/');
  await expect(card(page)).toContainText(flexTerms);
  // At the very top of the start page, in view without scrolling.
  await expect(connect(page)).toBeInViewport();
  expect((await card(page).boundingBox())!.y).toBeLessThan((await page.getByRole('heading', { level: 1 }).boundingBox())!.y);
  // Asked once: nothing keeps asking while the page is open.
  const asked = phone.asked.filter(path => path === '/api/customer/invoices').length; await page.waitForTimeout(3_000);
  expect(phone.asked.filter(path => path === '/api/customer/invoices')).toHaveLength(asked);
  await nav(page, 'Bundles').click(); await expect(card(page)).toBeVisible();
  // Buying another one stays possible, with the waiting bundle above it.
  await page.locator('[data-bundle-id="mini"]').getByRole('button', { name: /^Buy/ }).click();
  await expect(card(page)).toContainText(flexTerms); await expect(getCode(page)).toBeEnabled();
  await connect(page).click(); await online(page);
  expect(phone.posts.filter(path => path === '/api/vouchers/redeem')).toHaveLength(1); expect(phone.credentials).toEqual([farm.nasId]);
});

test('a second code that nobody has sold yet does not hold up the bundle that is paid', async ({ page }) => {
  const phone = await paidPhone(page);
  await page.goto(`/connect#wifi?${atFarm}`); await page.goto('/#receipt?bundle=flex');
  await getCode(page).click(); await expect(shownCode(page)).toContainText('CODEAAAAAA');
  await page.goto('/favicon.svg'); phone.codes[0].status = 'ready';
  await openAgain(page, '/#receipt?bundle=mini'); await expect(card(page)).toContainText(flexTerms);
  await getCode(page).click(); await expect(shownCode(page)).toContainText('CODEBBBBBB');
  await nav(page, 'Home').click(); await connect(page).click(); await online(page);
  expect(phone.credentials).toEqual([farm.nasId]); expect(phone.codes.map(code => [code.status, code.redeemed])).toEqual([['ready', true], ['pending', false]]);
});

/** Notes whether one of these texts was on the page, even for a moment. */
async function watchFor(page: Page, texts: string[]) {
  const told: string[] = []; page.on('console', message => { if (message.text().startsWith('told ')) told.push(message.text()); });
  await page.addInitScript(list => { const look = () => { for (const text of list) if (document.body?.innerText.includes(text)) console.info(`told ${text}`); requestAnimationFrame(look); }; look(); }, texts);
  return told;
}
for (const guest of [true, false]) test(`on the way from the card to the Wi-Fi nobody is told to buy a bundle (${guest ? 'guest' : 'account'})`, async ({ page }) => {
  // A slow line, so that every step in between can be seen.
  let slow = false;
  const phone = await paidPhone(page, { guest, before: async path => { if (slow && !path.endsWith('/capabilities')) await new Promise(done => setTimeout(done, 700)); return false; } });
  const told = await watchFor(page, ['You have no bundle left', 'You have no data left', 'Sign up if you are new']);
  await page.goto(`/connect#wifi?${atFarm}`); await expect(page.getByText('You have no bundle left', { exact: false }).or(page.getByText('You have no data left', { exact: false })).first()).toBeVisible();
  await page.goto('/#receipt?bundle=flex'); await getCode(page).click(); await expect(shownCode(page)).toContainText('CODEAAAAAA');
  await openAgain(page, '/favicon.svg'); phone.codes[0].status = 'ready';
  await openAgain(page, '/'); await expect(card(page)).toBeVisible(); told.length = 0; slow = true;
  await connect(page).click(); await online(page);
  expect(told).toEqual([]); expect(phone.credentials).toEqual([farm.nasId]);
});

test('a check that gets no answer on the way from the card says nothing against the bundle', async ({ page }) => {
  let lost = 0; const phone = await paidPhone(page, { before: (path, route) => { if (!lost || path !== '/api/customer/invoices') return false; lost--; void route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"service_unavailable"}' }); return true; } });
  const told = await watchFor(page, ['You have no bundle left', 'You have no data left', 'Sign up if you are new']);
  await page.goto(`/connect#wifi?${atFarm}`); await page.goto('/#receipt?bundle=flex'); await getCode(page).click(); await expect(shownCode(page)).toContainText('CODEAAAAAA');
  await openAgain(page, '/favicon.svg'); phone.codes[0].status = 'ready';
  await openAgain(page, '/'); await expect(card(page)).toBeVisible(); told.length = 0; lost = 1;
  // It looks again after a few seconds, not after a minute.
  await connect(page).click(); await expect.poll(() => lost).toBe(0); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 16_000 });
  expect(told).toEqual([]); expect(phone.credentials).toEqual([farm.nasId]);
});

test('a card payment that arrived while PasoFi was closed leads straight to connecting', async ({ page }) => {
  const phone = await paidPhone(page);
  await page.goto(`/connect#wifi?${atFarm}`); await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi' })).toBeVisible();
  phone.bundle = waiting(); await openAgain(page, '/#checkout?bundle=flex');
  await expect(card(page)).toContainText(flexTerms);
  await connect(page).click(); await online(page);
  expect(phone.credentials).toEqual([farm.nasId]);
});

test('coming back to the open page shows a bundle paid for meanwhile', async ({ page }) => {
  const phone = await paidPhone(page);
  await page.goto('/#account'); await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
  await nav(page, 'Home').click(); await page.waitForTimeout(1_500); await expect(card(page)).toHaveCount(0);
  phone.bundle = waiting();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(card(page)).toContainText(flexTerms);
});

test('nobody else sees the card: not while a bundle runs, not without a bundle, and a visitor is never asked about', async ({ page }) => {
  const phone = await paidPhone(page, { signedIn: false });
  const settled = async (address: string) => { await page.goto(address); await expect(page.locator('[data-bundle-id="flex"]')).toBeVisible(); await page.waitForTimeout(1_000); await expect(card(page)).toHaveCount(0); };
  await settled('/'); expect(phone.asked).not.toContain('/api/usage');
  phone.signedIn = true; await page.goto('/#account'); await expect.poll(() => phone.asked.includes('/api/session')).toBe(true); await page.waitForTimeout(500);
  await settled('/'); expect(phone.asked).toContain('/api/usage');
  phone.bundle = { ...waiting(), running: true };
  await settled('/#bundles');
});

test('after signing out nothing tells of the last customer’s bundle', async ({ page }) => {
  const phone = await paidPhone(page, { guest: false, bundle: waiting() });
  await page.goto('/#account'); await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
  await nav(page, 'Home').click(); await expect(card(page)).toBeVisible();
  await page.evaluate(() => new BroadcastChannel('pamofi.session').postMessage('signed_out')); phone.signedIn = false;
  await expect(page.getByText('Signed out in another tab.', { exact: false })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
});

for (const closed of [false, true]) test(`Buy shows the unsold code for the same bundle again ${closed ? 'after PasoFi was closed' : 'in the same tab'}`, async ({ page }) => {
  const phone = await paidPhone(page);
  await page.goto('/#receipt?bundle=flex'); await getCode(page).click(); await expect(shownCode(page)).toContainText('CODEAAAAAA');
  if (closed) await openAgain(page, '/'); else await nav(page, 'Home').click();
  await page.locator('[data-bundle-id="flex"]').getByRole('button', { name: /^Buy/ }).click();
  await expect(shownCode(page)).toContainText('CODEAAAAAA'); expect(phone.codes).toHaveLength(1);
  // The browser never keeps the code itself, and another bundle still gets its own.
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain('CODEAAAAAA');
  await openAgain(page, `/#receipt?bundle=${mini.id}`);
  await expect(getCode(page)).toBeEnabled(); await expect(shownCode(page)).toHaveCount(0);
});

test('a code that was sold and added meanwhile does not come back: buying the same bundle again gets a new one', async ({ page }) => {
  const phone = await paidPhone(page);
  await page.goto(`/connect#wifi?${atFarm}`); await page.goto('/#receipt?bundle=flex');
  await getCode(page).click(); await expect(shownCode(page)).toContainText('CODEAAAAAA');
  await openAgain(page, '/favicon.svg'); phone.codes[0].status = 'ready';
  await openAgain(page, '/'); await connect(page).click(); await online(page);
  phone.bundle = null; await page.goto('/favicon.svg'); await openAgain(page, '/#receipt?bundle=flex');
  await expect(getCode(page)).toBeEnabled(); await page.waitForTimeout(1_500);
  // Nothing of the earlier sale is asked for or said again.
  expect(phone.posts.filter(path => path === '/api/receipt-pairings')).toHaveLength(1);
  await expect(page.getByText('Payment received', { exact: false })).toHaveCount(0);
  await getCode(page).click(); await expect(shownCode(page)).toContainText('CODEBBBBBB');
});

const pay = async (page: Page) => {
  await page.goto(`/connect#wifi?${atFarm}`); await page.goto('/#checkout?bundle=flex');
  await page.getByRole('button', { name: /^Continue to pay/ }).click();
  await page.getByRole('button', { name: 'Pay $5.00', exact: true }).click();
};
const cancel = (page: Page) => page.getByRole('button', { name: 'Cancel this unpaid checkout' }), again = (page: Page) => page.getByRole('button', { name: 'Continue saved checkout' });
const confirming = (page: Page) => expect(page.getByText('Confirming your payment. This page updates by itself; do not pay again.', { exact: true })).toBeVisible();

test('a card payment connects by itself, as after cash or a voucher', async ({ page }) => {
  const phone = await paidPhone(page);
  await pay(page); await confirming(page);
  phone.order = 'paid'; await online(page);
  expect(phone.credentials).toEqual([farm.nasId]); expect(phone.router).toEqual(['POST']);
});

for (const reducedMotion of ['reduce', 'no-preference'] as const) test(`the success sign of a card payment comes into view (${reducedMotion})`, async ({ page }) => {
  // The router's page never led here, so nobody knows which hotspot this is, and one button is left.
  await page.emulateMedia({ reducedMotion });
  const phone = await paidPhone(page);
  await page.addInitScript(() => { const seen: unknown[] = []; (window as unknown as { scrolls: unknown[] }).scrolls = seen; const real = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (options) { if (this.matches('.feedback-success')) seen.push((options as ScrollIntoViewOptions).behavior); real.call(this, options); }; });
  await page.goto('/#checkout?bundle=flex');
  await page.getByRole('button', { name: /^Continue to pay/ }).click(); await page.getByRole('button', { name: 'Pay $5.00', exact: true }).click(); await confirming(page);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); phone.order = 'paid';
  const success = page.getByText('Payment received. Your bundle is ready; its time starts when you first connect.', { exact: true });
  await expect(success).toBeInViewport({ ratio: 1, timeout: 15_000 }); await expect(success).toBeFocused();
  await expect(page.locator('.feedback-success svg')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { scrolls: string[] }).scrolls)).toEqual([reducedMotion === 'reduce' ? 'auto' : 'smooth']);
  await expect(page.getByRole('button', { name: 'Connect now', exact: true }).or(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).first()).toBeVisible();
  expect(phone.credentials).toEqual([]);
});

test('a card payment leaves somebody who has moved on where they are', async ({ page }) => {
  const phone = await paidPhone(page);
  await pay(page); await confirming(page);
  await nav(page, 'History').click(); await expect(page.getByRole('heading', { name: 'History', exact: true })).toBeVisible();
  phone.order = 'paid'; await expect.poll(() => !!phone.bundle, { timeout: 15_000 }).toBe(true);
  await page.waitForTimeout(1_500); await expect(page.getByRole('heading', { name: 'History', exact: true })).toBeVisible(); expect(phone.credentials).toEqual([]);
});

test('a payment that is being confirmed is neither paid again nor cancelled, also after a reload', async ({ page }) => {
  const phone = await paidPhone(page);
  await page.goto('/#checkout?bundle=flex'); await page.getByRole('button', { name: /^Continue to pay/ }).click();
  await expect(cancel(page)).toBeVisible();
  await page.getByRole('button', { name: 'Pay $5.00', exact: true }).click(); await confirming(page);
  await expect(cancel(page)).toHaveCount(0); await expect(again(page)).toHaveCount(0);
  await page.reload(); await confirming(page); await expect(cancel(page)).toHaveCount(0); await expect(again(page)).toHaveCount(0);
  expect(phone.posts.filter(path => path.endsWith('/checkout'))).toHaveLength(1);
});

test('a payment that turned out unpaid can be tried again or cancelled', async ({ page }) => {
  await page.clock.install(); const phone = await paidPhone(page);
  await page.goto('/#checkout?bundle=flex'); await page.getByRole('button', { name: /^Continue to pay/ }).click();
  await page.evaluate(() => { (window as unknown as { stripeLost: boolean }).stripeLost = true; });
  await page.getByRole('button', { name: 'Pay $5.00', exact: true }).click();
  await expect(page.getByText('We could not tell whether this payment went through.', { exact: false })).toBeVisible(); await expect(cancel(page)).toHaveCount(0);
  // It asks to wait, so the same payment cannot be sent once more meanwhile.
  const pay = page.getByRole('button', { name: 'Pay $5.00', exact: true }); await expect(pay).toBeDisabled();
  await page.clock.runFor(4 * 60_000); await expect(cancel(page)).toBeVisible(); await expect(pay).toBeEnabled();
  // Nothing tells the customer to wait beside a button that tries again.
  await expect(page.getByText('wait for it before you try again', { exact: false })).toHaveCount(0); await expect(page.getByText('We have not received this payment yet.', { exact: true })).toBeVisible(); await expect(page.getByText('Checking payment', { exact: true })).toHaveCount(0);
  await expect(again(page).or(page.getByRole('button', { name: 'Pay $5.00', exact: true })).first()).toBeVisible();
  expect(phone.posts.filter(path => path === '/api/orders')).toHaveLength(1);
});

test('an old warning about cancelling goes as soon as the payment is there', async ({ page }) => {
  const phone = await paidPhone(page, { before: (path, route) => {
    if (!path.endsWith('/expire-unused')) return false;
    void route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'order_not_cancellable' }) }); return true;
  } });
  await page.goto('/#checkout?bundle=flex'); await page.getByRole('button', { name: /^Continue to pay/ }).click();
  await cancel(page).click(); const warning = page.locator('.feedback-problem, .feedback-failed'); await expect(warning).toBeVisible();
  const text = (await warning.textContent())!;
  await page.getByRole('button', { name: 'Pay $5.00', exact: true }).click(); phone.order = 'paid';
  await expect(page.getByText('Payment received. Your bundle is ready;', { exact: false })).toBeVisible({ timeout: 15_000 }); await expect(page.getByText(text, { exact: true })).toHaveCount(0);
});

for (const late of [false, true]) test(`a checkout that cannot be cancelled because it is paid ${late ? 'a moment later' : 'already'} leads to the Wi-Fi by itself`, async ({ page }) => {
  const phone = await paidPhone(page, { before: (path, route) => {
    if (!path.endsWith('/expire-unused')) return false;
    if (!late) phone.order = 'paid';
    void route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'payment_in_progress' }) }); return true;
  } });
  await page.goto(`/connect#wifi?${atFarm}`); await page.goto('/#checkout?bundle=flex');
  await page.getByRole('button', { name: /^Continue to pay/ }).click(); await cancel(page).click();
  if (late) {
    // The service says that money is on its way, so nothing here offers to pay or cancel it once more.
    await expect(page.getByText('This payment has already started, so it cannot be cancelled.', { exact: false })).toBeVisible(); await confirming(page);
    await expect(cancel(page)).toHaveCount(0); await expect(again(page)).toHaveCount(0); await expect(page.getByRole('button', { name: 'Pay $5.00', exact: true })).toHaveCount(0);
    phone.order = 'paid';
  }
  await online(page); expect(phone.credentials).toEqual([farm.nasId]); expect(phone.posts.filter(path => path.endsWith('/checkout'))).toHaveLength(1);
});

test('a payment that never began is not taken for one that was sent when the page opens again', async ({ page }) => {
  let began = true, down = false;
  const phone = await paidPhone(page, { before: (path, route) => {
    if (!path.endsWith('/status') || !path.startsWith('/api/orders/') || began && !down) return false;
    void (down ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"service_unavailable"}' }) : route.fulfill({ contentType: 'application/json', body: JSON.stringify({ order: { id: path.split('/')[3], bundle_id: flex.id, price_minor: flex.price_minor, currency: 'USD', status: 'awaiting_payment', quote_expires_at: new Date(Date.now() + 86400_000).toISOString(), purchase_mode: 'checkout' },
      attempts: [{ id: 'abababab-abab-4bab-8bab-abababababab', state: 'failed', failureCode: null }], entitlementId: null, entitlementRevokedAt: null, fulfillmentState: 'unconfirmed', simulation: false }) }));
    return true;
  } });
  await page.goto('/#checkout?bundle=flex'); await page.getByRole('button', { name: /^Continue to pay/ }).click();
  await page.evaluate(() => { (window as unknown as { stripeLost: boolean }).stripeLost = true; });
  await page.getByRole('button', { name: 'Pay $5.00', exact: true }).click(); await expect(page.getByText('We could not tell whether this payment went through.', { exact: false })).toBeVisible();
  // The attempt was given up, and the service knows of none that reached the bank.
  await page.evaluate(() => { for (const key of Object.keys(sessionStorage)) if (key.includes(':checkout:')) sessionStorage.removeItem(key); }); began = false;
  await expect(page.getByText('The payment did not go through. Nothing was charged.', { exact: false })).toBeVisible({ timeout: 15_000 });
  down = true; await page.reload(); await expect(cancel(page)).toBeVisible();
  await expect(page.getByText('We could not tell whether this payment went through.', { exact: false })).toHaveCount(0); expect(phone.order).toBe('open');
});

const noBalance = 'We can’t confirm your balance right now';
test('a balance that is being read again is not called a failure', async ({ page }) => {
  let slow = false;
  await paidPhone(page, { bundle: waiting(), before: async path => { if (slow && path === '/api/usage') await new Promise(done => setTimeout(done, 2_500)); return false; } });
  await page.addInitScript(text => { const look = () => { if (document.body?.innerText.includes(text)) (window as unknown as { told: boolean }).told = true; requestAnimationFrame(look); }; look(); }, noBalance);
  await page.goto('/#usage'); await expect(page.getByText('Ready · time starts when you connect', { exact: true })).toBeVisible();
  await page.goto('/#history'); await expect(page.getByRole('heading', { name: 'History', exact: true })).toBeVisible();
  // What was read on Usage is out of date as Connect opens, and the next answer takes its time.
  slow = true; await page.goto('/#wifi'); await expect(page.getByText('Checking your connection', { exact: true })).toBeVisible();
  await expect(page.getByText('Not connected', { exact: true })).toBeVisible({ timeout: 10_000 });
  expect(await page.evaluate(() => (window as unknown as { told?: boolean }).told ?? false)).toBe(false);
});

test('while the balance cannot be read after a voucher, nothing beside that sentence says that it connects', async ({ page }) => {
  let down = false; const connecting = page.getByText('Connecting you to PasoFi Wi-Fi…', { exact: true });
  const phone = await paidPhone(page, { before: (path, route) => {
    if (path === '/api/vouchers/redeem') down = true;
    if (!down || path !== '/api/usage') return false;
    void route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"service_unavailable"}' }); return true;
  } });
  await page.goto(`/connect#voucher?${atFarm}`); await (await voucherField(page)).fill('ABCDEFGHJKLMNPQR'); await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByText(noBalance, { exact: false })).toBeVisible({ timeout: 15_000 }); await expect(connecting).toHaveCount(0); expect(phone.credentials).toEqual([]);
  // It was only waiting: with the balance it connects without another tap.
  down = false; await online(page); expect(phone.credentials).toEqual([farm.nasId]);
});

test('a balance request that stops because the phone goes to the router is not called a failure', async ({ page }) => {
  let held = false, form = false;
  const phone = await paidPhone(page, { bundle: waiting(), before: async path => { if (path === '/api/network/credentials') held = true; if (held && path === '/api/usage') await new Promise(() => {}); return false; } });
  await page.addInitScript(text => { const look = () => { if (document.body?.innerText.includes(text)) console.error('told'); requestAnimationFrame(look); }; look(); }, noBalance);
  const told: string[] = []; page.on('console', message => { if (message.text() === 'told') told.push(message.text()); });
  await page.route(routerLogin, async route => { form = true; await new Promise(done => setTimeout(done, 2_000)); await route.fulfill({ contentType: 'text/html', body: '<h1>You are online</h1>' }); });
  await page.goto(`/connect#wifi?${atFarm}`); await page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await online(page); expect(form).toBe(true); expect(phone.credentials).toHaveLength(1); expect(told).toEqual([]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a router page that never answers does not leave Safari with a page that cannot read anything', async ({ page }) => {
  // On mobile data the way to the router's page hangs, and Safari refuses every request of this page until it ends.
  const phone = await paidPhone(page, { bundle: waiting() }), told = await watchFor(page, [noBalance]);
  await page.addInitScript(() => {
    let going = false; const ask = window.fetch.bind(window), stop = window.stop.bind(window);
    addEventListener('submit', event => { going ||= (event.target as HTMLFormElement).action.endsWith('/login'); }); window.stop = () => { going = false; stop(); };
    window.fetch = (...request) => going ? Promise.reject(new TypeError('Load failed')) : ask(...request);
  });
  let asked = 0; await page.route(routerLogin, () => { asked++; });
  await page.goto(`/connect#wifi?${atFarm}`); await page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await expect.poll(() => asked).toBe(1); await page.waitForTimeout(1_000); const before = phone.asked.filter(path => path === '/api/usage').length;
  await expect.poll(() => phone.asked.filter(path => path === '/api/usage').length, { timeout: 16_000 }).toBeGreaterThan(before);
  await expect(page.getByRole('button', { name: 'Connect now →' })).toBeEnabled(); await expect(page.getByText('Not connected', { exact: true })).toBeVisible(); expect(told).toEqual([]);
  // What is missing is the Wi-Fi, so that is said instead of a sign-in that goes nowhere.
  await expect(page.getByText('Join PasoFi Wi-Fi on this phone and turn off mobile data, then tap Connect now.', { exact: true })).toBeVisible(); await expect(page.getByText('Signing you in to PasoFi Wi-Fi…', { exact: true })).toHaveCount(0);
});

test('a router link that names no hotspot leaves one step, and it is said once', async ({ page }) => {
  const phone = await paidPhone(page, { bundle: waiting() });
  await page.goto('/connect#wifi?reconnect=1');
  await expect(page.getByText('One more step: choose your hotspot, then tap Connect now.', { exact: true })).toBeVisible(); await expect(page.getByText('Your phone has to be on the PasoFi Wi-Fi.', { exact: true })).toBeVisible();
  await expect(page.getByText(/choose your (?:PasoFi )?hotspot/i)).toHaveCount(1); expect(phone.credentials).toEqual([]);
});

test('a balance that really could not be read is still said', async ({ page }) => {
  await paidPhone(page, { bundle: waiting(), before: (path, route) => { if (path !== '/api/usage') return false; void route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"service_unavailable"}' }); return true; } });
  await page.goto('/#wifi'); await expect(page.getByText(noBalance, { exact: false })).toBeVisible({ timeout: 15_000 });
});

for (const [name, bought, sentence] of [
  ['voucher', false, 'This voucher has expired. It had to be started within 30 days.'],
  ['bundle', true, 'This bundle has expired. It had to be started within 30 days.'],
] as const) test(`Usage says in one clear sentence that a ${name} was not started in time`, async ({ page }) => {
  const purchasedAt = new Date(Date.now() - 31 * 86400_000).toISOString();
  await paidPhone(page, { invoices: bought ? [{ paidAt: purchasedAt }] : [], bundle: { terms: flex, running: false, purchasedAt, startBy: new Date(Date.now() - 86400_000).toISOString() } });
  await page.goto('/#usage');
  await expect(page.getByText(sentence, { exact: true })).toHaveCount(1); await expect(page.getByText('No active bundle', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
