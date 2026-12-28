import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { build, preview, type PreviewServer } from 'vite';
import type { Capabilities, Product } from '../src/business';

const plans = [
  { name: 'mini', data: 2, days: 3, cents: 50, price: '$0.50' },
  { name: 'flex', data: 5, days: 7, cents: 100, price: '$1.00' },
  { name: 'week', data: 20, days: 7, cents: 300, price: '$3.00' },
  { name: 'fortnight', data: 35, days: 14, cents: 500, price: '$5.00' },
  { name: 'three-week', data: 60, days: 21, cents: 800, price: '$8.00' },
  { name: 'month', data: 75, days: 30, cents: 1000, price: '$10.00' },
];
const products: Product[] = plans.map(plan => ({
  id: `${plan.name}-v1`,
  byte_limit: String(plan.data * 1_000_000_000),
  validity_seconds: plan.days * 86400,
  price_minor: plan.cents,
  currency: 'USD',
}));

let outputDir: string;
let server: PreviewServer;
let origin: string;
test.beforeAll(async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  outputDir = await mkdtemp(join(tmpdir(), 'pasofi-captive-bundles-'));
  // Build the actual captive assets and use fixture APIs without a router or live services.
  const previousFlag = process.env.VITE_PASOFI_HOTSPOT_PORTAL;
  process.env.VITE_PASOFI_HOTSPOT_PORTAL = '1';
  try {
    await build({ root, build: { outDir: outputDir }, logLevel: 'error' });
  } finally {
    if (previousFlag === undefined) delete process.env.VITE_PASOFI_HOTSPOT_PORTAL;
    else process.env.VITE_PASOFI_HOTSPOT_PORTAL = previousFlag;
  }
  server = await preview({
    root, configFile: false, build: { outDir: outputDir }, logLevel: 'error',
    preview: { host: '127.0.0.1', port: 0 },
  });
  const address = server.httpServer.address();
  if (!address || typeof address === 'string') throw Error('Captive fixture did not bind to loopback');
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => {
  await server?.close();
  if (outputDir) await rm(outputDir, { force: true, recursive: true });
});

async function fixture(page: Page) {
  const capabilities: Capabilities = {
    demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: false,
    receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false,
  };
  const mutations: string[] = [];
  await page.route('**/portal-api/**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') {
      mutations.push(`${request.method()} ${path}`);
      return route.fulfill({ status: 405, json: { error: 'unexpected_mutation' } });
    }
    if (path === '/portal-api/bundles') return route.fulfill({ json: { products, candidate: false } });
    if (path === '/portal-api/capabilities') return route.fulfill({ json: capabilities });
    if (path === '/portal-api/onesa/availability') return route.fulfill({ json: { origin: 'https://pasofi.example.invalid', hotspotOrigin: origin } });
    if (path === '/portal-api/help') return route.fulfill({ json: { articles: [] } });
    if (path === '/portal-api/sites') return route.fulfill({ json: { sites: [] } });
    if (path === '/portal-api/payments/methods') return route.fulfill({ json: { methods: [] } });
    if (path === '/portal-api/session') return route.fulfill({ status: 401, json: { error: 'not_authenticated' } });
    return route.fulfill({ status: 404, json: { error: 'unexpected_read' } });
  });
  return { capabilities, mutations };
}

test.describe('narrow hotspot catalogue', () => {
  test.use({ isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  for (const { width, cash } of [{ width: 320, cash: false }, { width: 390, cash: true }]) {
    test(`keeps all six bundles and shared controls usable at ${width}×700`, async ({ page }, testInfo) => {
      const { capabilities, mutations } = await fixture(page);
      await page.setViewportSize({ width, height: 700 });
      await page.goto(`${origin}/connect`);
      await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
      await expect(page).toHaveURL(/\/#bundles$/);
      await expect(page.getByRole('heading', { name: 'Find your fit.', exact: true })).toBeFocused();

      const catalogue = page.getByRole('region', { name: 'Find your fit.', exact: true });
      const tabBoxes = await catalogue.getByRole('tablist', { name: 'Bundle type' }).getByRole('tab').evaluateAll(tabs => tabs.map(tab => {
        const box = tab.getBoundingClientRect(); return { width: box.width, height: box.height };
      }));
      expect(Math.abs(tabBoxes[0].width - tabBoxes[1].width)).toBeLessThanOrEqual(1);
      expect(tabBoxes[0].height).toBe(tabBoxes[1].height);
      const rows = catalogue.getByRole('article');
      const pause = catalogue.getByRole('button', { name: 'Refresh availability' });
      await expect(catalogue.getByText('Purchases paused', { exact: true })).toBeVisible();
      await expect(pause).toHaveCount(1);
      await expect(rows).toHaveCount(plans.length);
      await expect(rows.getByRole('button')).toHaveCount(0);
      for (const plan of plans) {
        const row = rows.filter({ hasText: plan.price });
        await expect(row).toHaveAccessibleName(`${plan.data} GB ${plan.days} days`);
        await expect(row.getByRole('heading')).toHaveText(`${plan.data} GB`);
        await expect(row.getByText(`${plan.days} days`, { exact: true })).toBeVisible();
        await expect(row.locator('.pf-bundle-price')).toHaveText(plan.price);
        expect(await row.locator('.pf-bundle-price strong > span').evaluateAll(parts => parts.every(part =>
          part.getBoundingClientRect().height <= parseFloat(getComputedStyle(part).lineHeight) + 1)), 'price digits must stay on one line').toBe(true);
      }

      const expectScrollableCards = async (cards: Locator) => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        const bounds = await cards.evaluateAll(items => items.map(item => {
          const box = item.getBoundingClientRect();
          return { top: box.top, bottom: box.bottom, height: box.height,
            radius: parseFloat(getComputedStyle(item).borderTopLeftRadius), overflow: item.scrollWidth - item.clientWidth };
        }));
        expect(bounds).toHaveLength(plans.length);
        for (const [index, card] of bounds.entries()) {
          expect(card.height).toBeGreaterThanOrEqual(76);
          expect(card.radius).toBeGreaterThanOrEqual(12);
          expect(card.overflow).toBeLessThanOrEqual(0);
          if (index > 0) expect(card.top - bounds[index - 1].bottom).toBeGreaterThanOrEqual(8);
        }
        await cards.last().evaluate(card => card.scrollIntoView({ block: 'center' }));
        const last = await cards.last().boundingBox();
        const nav = await page.getByRole('navigation', { name: 'Main navigation' }).boundingBox();
        expect(last!.y).toBeGreaterThanOrEqual(0);
        expect(last!.y + last!.height).toBeLessThanOrEqual(nav!.y);
        await page.evaluate(() => window.scrollTo(0, 0));
      };
      await expectScrollableCards(rows);
      await page.screenshot({ path: testInfo.outputPath(`captive-bundles-${width}.png`) });
      await catalogue.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
      const timedCards = catalogue.getByRole('list', { name: 'Unlimited bundles' }).getByRole('listitem');
      await expect(timedCards.getByText('Coming soon', { exact: true })).toHaveCount(plans.length);
      await expectScrollableCards(timedCards);
      await page.screenshot({ path: testInfo.outputPath(`captive-unlimited-${width}.png`) });
      await catalogue.getByRole('tab', { name: 'Fixed Bundles', exact: true }).click();

      const options = catalogue.locator('summary');
      const sort = catalogue.getByRole('combobox', { name: 'Sort bundles', exact: true });
      await expect(sort).toBeHidden();
      await options.focus();
      await page.keyboard.press('Enter');
      await expect(sort).toBeVisible();
      await sort.selectOption('price-desc');
      await expect(rows.first()).toHaveAccessibleName('75 GB 30 days');
      await catalogue.getByRole('button', { name: 'Weekly', exact: true }).click();
      await expect(rows).toHaveCount(2);
      const disclosure = await catalogue.locator('.pf-catalogue-options').elementHandle();
      const sharedSort = await sort.elementHandle();
      const filterLabels = await catalogue.getByRole('group', { name: 'Bundle duration' }).getByRole('button').allTextContents();
      await catalogue.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
      expect(await disclosure!.evaluate(element => element.isConnected && (element as HTMLDetailsElement).open)).toBe(true);
      expect(await sharedSort!.evaluate(element => element.isConnected)).toBe(true);
      await expect(sort).toBeVisible();
      await expect(sort).toHaveValue('price-desc');
      expect(await catalogue.getByRole('group', { name: 'Bundle duration' }).getByRole('button').allTextContents()).toEqual(filterLabels);
      await expect(catalogue.locator('.pf-result-count')).toHaveText('Showing 1 of 6 bundles');
      await expect(catalogue.getByRole('listitem', { name: '7 days', exact: true })).toBeVisible();
      await expect(pause).toHaveCount(1);
      await catalogue.getByRole('tab', { name: 'Fixed Bundles', exact: true }).click();
      await expect(rows).toHaveCount(2);
      await catalogue.getByRole('button', { name: 'All bundles', exact: true }).click();
      await options.click();

      capabilities.staffSales = cash;
      capabilities.receiptPairing = cash;
      capabilities.paymentCheckout = !cash;
      capabilities.paymentMode = cash ? 'disabled' : 'sandbox';
      await pause.click();
      const action = catalogue.getByRole('button', { name: cash ? 'Buy 2 GB for 3 days from an agent' : 'Buy 2 GB for 3 days online' });
      await expect(action).toBeEnabled();
      await expect(rows.getByRole('button')).toHaveCount(plans.length);
      await expectScrollableCards(rows);
      await page.screenshot({ path: testInfo.outputPath(`captive-fixed-sales-${width}.png`) });
      const target = await action.boundingBox();
      expect(target!.width).toBeGreaterThanOrEqual(44);
      expect(target!.height).toBeGreaterThanOrEqual(44);
      await action.click();
      await expect(page).toHaveURL(cash ? /#receipt\?bundle=mini-v1$/ : /#checkout\?bundle=mini-v1$/);
      expect(mutations).toEqual([]);
    });
  }
});

test('wide hotspot screens retain the full comparison controls and existing availability state', async ({ page }) => {
  const { mutations } = await fixture(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${origin}/connect`);
  await expect(page.locator('html')).toHaveCSS('scrollbar-width', 'auto');
  await expect(page.getByRole('article', { name: '2 GB 3 days', exact: true }).locator('.pf-bundle-price')).toHaveText('$0.50');
  // Connecting comes first. The bundles follow right below, and help stays in the header.
  const actions = page.getByRole('region', { name: 'Quick actions' }).getByRole('button');
  await expect(actions).toHaveText(['Connect to Wi-Fi', 'Vouchers paused']);
  await expect(actions.nth(0)).toBeEnabled(); await expect(actions.nth(1)).toBeDisabled();
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Find your fit.', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Sort bundles', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '2 GB for 3 days purchasing is not available' })).toBeDisabled();

  await page.goto(`${origin}/#home`);
  const photo = page.getByRole('img', { name: 'Three friends sharing a happy moment around a smartphone' });
  await expect(photo).toBeVisible();
  await expect.poll(() => photo.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  const story = page.locator('.pasofi-home-guide + .pasofi-home-story');
  await expect(story.getByRole('heading', { name: 'More from every connection.' })).toBeVisible();
  const laptopPhoto = story.getByRole('img', { name: 'Two adults working together on a laptop at a shared table' });
  await laptopPhoto.scrollIntoViewIfNeeded();
  await expect.poll(() => laptopPhoto.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  expect(mutations).toEqual([]);
});
