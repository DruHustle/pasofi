import { expect, test, type Page } from '@playwright/test';
import { farm, paidPhone, waiting } from './paid-phone';

// The Wi-Fi drops just as a customer with a paid bundle taps to connect. Many phones never say
// that the line was gone, so these tests send no online event: the next good answer tells.
const online = (page: Page) => expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 11_000 });
const connect = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
const noBalance = (page: Page) => page.getByText('We can’t confirm your balance right now', { exact: false });
test.beforeEach(({ page }) => page.setViewportSize({ width: 390, height: 844 }));

/** `down`: every request to PasoFi is lost. */
async function phoneWithLine(page: Page) {
  const line = { down: false };
  const phone = await paidPhone(page, { bundle: waiting(), before: async (_path, route) => { if (!line.down) return false; await route.abort('connectionreset'); return true; } });
  return { phone, line };
}

test('the line drops as the customer taps on the start page: once it is back the phone connects by itself', async ({ page }) => {
  const { phone, line } = await phoneWithLine(page);
  await page.goto(`/connect#wifi?nas=${farm.nasId}`); await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi' })).toBeVisible();
  await page.goto('/');
  const ready = page.getByRole('region', { name: 'Your bundle is ready' }).getByRole('button', { name: 'Connect to Wi-Fi' });
  await expect(ready).toBeVisible(); await page.waitForTimeout(2_000);
  line.down = true; await ready.click(); await page.waitForTimeout(6_000);
  expect(phone.credentials).toEqual([]);
  line.down = false; await online(page);
  expect(phone.credentials).toEqual([farm.nasId]);
});

test('the line drops with the request for this hotspot: the same request goes out once more by itself', async ({ page }) => {
  const { phone, line } = await phoneWithLine(page);
  const keys: string[] = []; page.on('request', request => { if (request.url().endsWith('/api/network/credentials')) keys.push(request.postDataJSON().requestKey); });
  await page.goto('/#wifi'); await page.getByLabel('Where are you?').selectOption(farm.nasId);
  await expect(connect(page)).toBeEnabled();
  line.down = true; await connect(page).click(); await expect.poll(() => keys.length).toBeGreaterThan(0); await page.waitForTimeout(4_000);
  await expect(noBalance(page)).toHaveCount(0);
  line.down = false; await online(page);
  expect(phone.credentials).toEqual([farm.nasId]); expect(new Set(keys).size).toBe(1);
});

test('when going on fails too, the button is there again without a wait', async ({ page }) => {
  const line = { down: false }; let refused = 0;
  const phone = await paidPhone(page, { bundle: waiting(), before: async (path, route) => {
    if (line.down) { await route.abort('connectionreset'); return true; }
    if (path !== '/api/network/credentials') return false;
    refused++; await route.abort('connectionreset'); return true;
  } });
  await page.goto('/#wifi'); await page.getByLabel('Where are you?').selectOption(farm.nasId); await expect(connect(page)).toBeEnabled();
  line.down = true; await connect(page).click(); await page.waitForTimeout(3_000); line.down = false;
  await expect.poll(() => refused, { timeout: 11_000 }).toBeGreaterThan(0);
  await expect(page.getByRole('button', { name: /^(?:Connect to Wi-Fi|Connect now|Retry connection)$/ }).last()).toBeEnabled({ timeout: 4_000 });
  // It says what to do in words that fit the button beside it.
  await expect(page.getByText('We could not connect you yet. Tap Connect now to try again.', { exact: true })).toBeVisible(); await expect(page.getByRole('button', { name: 'Connect now', exact: true })).toBeVisible();
  // One try by itself; the next one is the customer's.
  const tries = refused; await page.waitForTimeout(5_000); expect(refused).toBe(tries); expect(phone.credentials).toEqual([]);
});
