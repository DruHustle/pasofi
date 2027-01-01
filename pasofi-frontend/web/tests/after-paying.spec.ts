import { expect, test, type Page } from '@playwright/test';
import { farm, flex, flexTerms, mini, paidPhone, routerLogin, waiting } from './paid-phone';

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

test('a balance that really could not be read is still said', async ({ page }) => {
  await paidPhone(page, { bundle: waiting(), before: (path, route) => { if (path !== '/api/usage') return false; void route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"service_unavailable"}' }); return true; } });
  await page.goto('/#wifi'); await expect(page.getByText(noBalance, { exact: false })).toBeVisible({ timeout: 15_000 });
});
