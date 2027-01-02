import { test, expect, type Page } from '@playwright/test';
import type { Capabilities, Product } from '../src/business';

const product = (id: string, price: number, bytes: string, days: number, currency = 'USD'): Product => ({
  id, price_minor: price, byte_limit: bytes, validity_seconds: days * 86400, currency,
});
const catalogue = [
  product('month', 1000, '75000000000', 30),
  product('large-low', 1500, '9007199254740992', 2),
  product('day', 25, '1000000000', 1),
  product('large-high', 2000, '9007199254740993', 14),
  product('week', 100, '5000000000', 7),
];

/** Isolated catalogue responses: no accounts, purchases or live services. */
async function fixture(page: Page, products = catalogue, capabilityOverrides: Partial<Capabilities> = {}) {
  const capabilities: Capabilities = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: false, mobileCookies: false, ...capabilityOverrides };
  const state = { products, capabilities, failed: false, reads: [] as string[], mutations: [] as string[], unexpected: [] as string[] };
  await page.route('**/api/**', async route => {
    const request = route.request(), originalPath = new URL(request.url()).pathname, path = originalPath.replace(/^\/api\/v2\//, '/api/');
    const reply = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (request.method() !== 'GET') {
      state.mutations.push(`${request.method()} ${path}`);
      return reply({ error: 'unexpected_mutation' }, 405);
    }
    state.reads.push(originalPath);
    if (path === '/api/bundles') return state.failed ? reply({ error: 'temporarily_unavailable' }, 503) : reply({
      products: originalPath.startsWith('/api/v2/') ? state.products.map(bundle => ({ ...bundle, allowance_type: bundle.allowance_type ?? 'metered' })) : state.products.filter(bundle => bundle.allowance_type !== 'time_only'), candidate: false });
    if (path === '/api/onesa/availability') return reply({ origin: null });
    if (path === '/api/capabilities') return reply(state.capabilities);
    if (path === '/api/help') return reply({ articles: [] });
    if (path === '/api/session') return reply({ error: 'not_authenticated' }, 401);
    if (path === '/api/sites') return reply({ sites: [] });
    if (path === '/api/network/sites') return reply({ accessPoints: [] });
    state.unexpected.push(`${request.method()} ${path}`);
    return reply({ error: 'unexpected_request' }, 500);
  });
  return state;
}

const fixedCards = (page: Page) => page.locator('article.pf-bundle-card');
async function expectOfferOrder(page: Page, names: readonly string[]) {
  // Distinct published IDs can display the same rounded quota and duration.
  await expect.poll(() => fixedCards(page).evaluateAll(items => items.map(item => item.getAttribute('data-bundle-id'))))
    .toEqual(names.map(name => name.replaceAll(' ', '-')));
}
const count = (page: Page) => page.locator('.pf-result-count');
const sort = (page: Page) => page.getByRole('combobox', { name: 'Sort bundles', exact: true });
const filters = (page: Page) => page.getByRole('group', { name: 'Bundle duration' });
const refresh = (page: Page) => page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();

async function expectTimedBundles(page: Page) {
  const catalogue = page.getByRole('region', { name: 'Find your fit.', exact: true });
  const tabs = catalogue.getByRole('tablist', { name: 'Bundle type', exact: true });
  const fixed = tabs.getByRole('tab', { name: 'Fixed Bundles', exact: true });
  const unlimited = tabs.getByRole('tab', { name: 'Unlimited Bundles', exact: true });
  await expect(page.getByRole('heading', { name: 'Find your fit.', exact: true })).toHaveCount(1);
  await expect(page.getByRole('region', { name: 'Unlimited Data', exact: true })).toHaveCount(0);
  await expect(fixed).toHaveAttribute('aria-selected', 'true');
  const fixedCard = (await catalogue.locator('.pf-bundle-card').first().boundingBox())!;
  const fixedQuantity = (await catalogue.locator('.pf-bundle-quantity').first().boundingBox())!;
  const quantityStyle = (element: Element) => [element, element.querySelector('span')!].map(part => {
    const style = getComputedStyle(part);
    return [style.fontFamily, style.fontSize, style.fontWeight, style.lineHeight, style.color];
  });
  const fixedType = await catalogue.locator('.pf-bundle-quantity').first().evaluate(quantityStyle);
  await expect(catalogue.locator('.pf-duration-pill')).toHaveCount(0);
  const tabBoxes = await tabs.getByRole('tab').evaluateAll(elements => elements.map(element => {
    const box = element.getBoundingClientRect(); return { width: box.width, height: box.height };
  }));
  expect(Math.abs(tabBoxes[0].width - tabBoxes[1].width)).toBeLessThanOrEqual(1);
  expect(tabBoxes[0].height).toBe(tabBoxes[1].height);
  expect(tabBoxes.every(box => box.width >= 44 && box.height >= 44)).toBe(true);
  // Keyboard selection and roving focus work without adding another tab stop.
  await fixed.focus(); await fixed.press('ArrowRight');
  await expect(unlimited).toBeFocused(); await expect(unlimited).toHaveAttribute('aria-selected', 'true');
  await expect(fixed).toHaveAttribute('tabindex', '-1');
  const section = catalogue.getByRole('tabpanel', { name: 'Unlimited Bundles', exact: true });
  await expect(section).toHaveAttribute('id', (await unlimited.getAttribute('aria-controls'))!);
  await expect(catalogue.getByRole('tabpanel', { name: 'Fixed Bundles', exact: true })).toBeHidden();
  const preview = await page.locator('.pf-catalogue--preview').count() > 0;
  await expect(catalogue.getByRole('group', { name: 'Bundle duration' })).toHaveCount(preview ? 0 : 1);
  await expect(catalogue.getByRole('combobox', { name: 'Sort bundles' })).toHaveCount(preview ? 0 : 1);
  if (!preview) await expect(count(page)).toHaveText('Showing 6 of 6 bundles');
  const row = section.getByRole('list', { name: 'Unlimited bundles', exact: true });
  await expect(catalogue.getByText('Buy once. Use it on all your devices, one at a time.', { exact: true })).toBeVisible();
  await expect(row).toHaveAttribute('aria-describedby', (await catalogue.locator('.pf-bundle-description').getAttribute('id'))!);
  expect(await row.locator('.pf-bundle-quantity').first().evaluate(quantityStyle)).toEqual(fixedType);
  await expect(row.getByRole('heading')).toHaveText(['30 mins', '1 hour', '5 hours', '1 day', '7 days', '30 days']);
  await expect(row.locator('.pf-bundle-price strong')).toHaveText(['$0.50', '$0.75', '$1.50', '$2.00', '$6.00', '$15.00']);
  const timedCard = (await row.getByRole('listitem').first().boundingBox())!;
  const timedQuantity = (await row.locator('.pf-bundle-quantity').first().boundingBox())!;
  expect(Math.abs((timedQuantity.x - timedCard.x) - (fixedQuantity.x - fixedCard.x))).toBeLessThanOrEqual(1);
  await expect(row.getByText('Coming soon', { exact: true })).toHaveCount(6);
  await expect(section.getByRole('button')).toHaveCount(0);
  await expect(section.getByRole('link')).toHaveCount(0);
  const sizes = await row.getByRole('listitem').evaluateAll(cards => cards.map(card => {
    const box = card.getBoundingClientRect(), label = card.querySelector('.pf-bundle-quantity')!;
    return { width: box.width, height: box.height, labelOverflow: label.scrollWidth - label.clientWidth };
  }));
  expect(sizes.every(box => Math.abs(box.width - fixedCard.width) <= 1)).toBe(true);
  expect(sizes.every(box => Math.abs(box.height - fixedCard.height) <= 1)).toBe(true);
  expect(sizes.every(box => box.labelOverflow <= 1)).toBe(true);
  await row.focus(); await expect(row).toBeFocused();
  if (preview && (await page.locator('.mobile-app').count() > 0 || (page.viewportSize()?.width ?? 0) < 700)) {
    expect(await row.evaluate(element => ({
      rows: new Set([...element.children].map(card => Math.round(card.getBoundingClientRect().top))).size,
      scrollable: element.scrollWidth > element.clientWidth,
    }))).toEqual({ rows: 1, scrollable: true });
    await row.getByRole('listitem').last().scrollIntoViewIfNeeded();
    await expect.poll(() => row.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
    await expect(row.getByRole('listitem').last()).toBeInViewport();
    await row.evaluate(element => { element.scrollLeft = 0; });
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  // Home/End select the endpoints, including when the same endpoint is selected.
  await unlimited.focus(); await unlimited.press('Home');
  await expect(fixed).toBeFocused(); await expect(fixed).toHaveAttribute('aria-selected', 'true');
  await fixed.press('End');
  await expect(unlimited).toBeFocused(); await expect(unlimited).toHaveAttribute('aria-selected', 'true');
  return catalogue;
}

test('customers compare exact published prices and durations with shared controls', async ({ page }) => {
  const state = await fixture(page); await page.goto('/#bundles');
  await expect(count(page)).toHaveText('Showing 5 of 5 bundles');
  await expectOfferOrder(page, ['month', 'large low', 'day', 'large high', 'week']);
  await expect(page.getByText('Our pick', { exact: true })).toHaveCount(0);

  for (const [value, expected] of [
    ['price-asc', ['day', 'week', 'month', 'large low', 'large high']],
    ['price-desc', ['large high', 'large low', 'month', 'week', 'day']],
    ['validity-asc', ['day', 'large low', 'week', 'large high', 'month']],
    ['validity-desc', ['month', 'large high', 'week', 'large low', 'day']],
    ['published', ['month', 'large low', 'day', 'large high', 'week']],
  ] as const) {
    await sort(page).selectOption(value);
    await expectOfferOrder(page, [...expected]);
  }
  await sort(page).selectOption('price-desc');
  await expect(fixedCards(page).first()).toHaveAttribute('data-bundle-id', 'large-high');
  await filters(page).getByRole('button', { name: 'Weekly', exact: true }).click();
  await expectOfferOrder(page, ['week']);
  await expect(count(page)).toHaveText('Showing 1 of 5 bundles');
  await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days from an agent', exact: true })).toBeEnabled();
  await expect(page.locator('.pf-bundle-card .pf-bundle-price')).toHaveText('$1.00');
  // The chosen duration and sort apply to both types, including planned offers.
  await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
  await expect(page.getByRole('tabpanel', { name: 'Unlimited Bundles' }).getByRole('heading')).toHaveText(['7 days']);
  await expect(count(page)).toHaveText('Showing 1 of 6 bundles');
  await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).press('ArrowLeft');
  await expect(filters(page).getByRole('button', { name: 'Weekly', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(sort(page)).toHaveValue('price-desc');
  await expect(count(page)).toHaveText('Showing 1 of 5 bundles');
  await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days from an agent', exact: true })).toBeEnabled();
  expect(state.mutations).toEqual([]); expect(state.unexpected).toEqual([]);
});

test('Unlimited uses exact published time-only terms while planned offers cannot start checkout', async ({ page }) => {
  const revised: Product = { id: 'unlimited-30m-v1', allowance_type: 'time_only', byte_limit: null, validity_seconds: 2700, price_minor: 75, currency: 'USD' };
  const extra: Product = { id: 'unlimited-2h-v1', allowance_type: 'time_only', byte_limit: null, validity_seconds: 7200, price_minor: 2500, currency: 'ZAR' };
  const state = await fixture(page, [product('day', 25, '1000000000', 1), revised, extra], { allowanceContractVersion: 2 });
  await page.goto('/#bundles');
  await expect(count(page)).toHaveText('Showing 1 of 1 bundle');
  await expectOfferOrder(page, ['day']);
  await sort(page).selectOption('validity-desc');
  await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
  const panel = page.getByRole('tabpanel', { name: 'Unlimited Bundles', exact: true });
  const revisedCard = panel.getByRole('listitem', { name: '45 mins', exact: true });
  await expect(revisedCard.locator('.pf-bundle-price strong')).toHaveText('$0.75');
  await expect(revisedCard.getByRole('heading')).toHaveText('45 mins');
  await expect(revisedCard.getByRole('heading').locator('span')).toHaveText('mins');
  await expect(panel.getByRole('listitem', { name: '2 hours', exact: true }).locator('.pf-bundle-price')).toHaveText(/ZAR\s+25\.00/);
  await expect(panel.getByRole('listitem')).toHaveCount(7);
  await expect(panel.getByText('Coming soon', { exact: true })).toHaveCount(5);
  await expect(panel.getByRole('listitem', { name: '1 day', exact: true }).getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Bundle duration' })).toBeVisible();
  await expect(sort(page)).toHaveValue('validity-desc');
  await expect(count(page)).toHaveText('Showing 7 of 7 bundles');
  await revisedCard.getByRole('button', { name: 'Buy 45 mins unlimited bundle', exact: true }).click();
  await expect(page).toHaveURL(/#receipt\?bundle=unlimited-30m-v1$/);
  expect(state.reads).toContain('/api/v2/bundles');
  expect(state.mutations).toEqual([]); expect(state.unexpected).toEqual([]);
});

test('published Unlimited prices do not override an authoritative sales pause', async ({ page }) => {
  const published: Product = { id: 'unlimited-day-v1', allowance_type: 'time_only', byte_limit: null, validity_seconds: 86400, price_minor: 200, currency: 'USD' };
  const state = await fixture(page, [published], { allowanceContractVersion: 2, staffSales: false, receiptPairing: false, paymentCheckout: false });
  await page.goto('/#bundles');
  await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
  const panel = page.getByRole('tabpanel', { name: 'Unlimited Bundles', exact: true });
  const day = panel.getByRole('listitem', { name: '1 day', exact: true });
  await expect(day.getByRole('button', { name: '1 day unlimited bundle purchasing is not available', exact: true })).toBeDisabled();
  await expect(day.getByRole('button')).toHaveText('Paused');
  await expect(panel.getByText('Coming soon', { exact: true })).toHaveCount(5);
  expect(state.mutations).toEqual([]); expect(state.unexpected).toEqual([]);
});

test('catalogue refresh preserves choices and distinguishes no matches from no published bundles', async ({ page }) => {
  const day = product('day', 25, '1000000000', 1);
  const weekLow = product('week-low', 100, '5000000000', 7);
  const weekHigh = product('week-high', 200, '10000000000', 7);
  const month = product('month', 1000, '75000000000', 30);
  const state = await fixture(page, [weekLow, day, weekHigh]); await page.goto('/#bundles');
  await filters(page).getByRole('button', { name: 'Weekly', exact: true }).click();
  await sort(page).selectOption('price-desc');
  await expectOfferOrder(page, ['week high', 'week low']);

  state.products = [day, { ...weekLow, price_minor: 75 }, weekHigh]; await refresh(page);
  await expect(filters(page).getByRole('button', { name: 'Weekly', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(sort(page)).toHaveValue('price-desc');
  await expect(count(page)).toHaveText('Showing 2 of 3 bundles');
  await expectOfferOrder(page, ['week high', 'week low']);
  await expect(page.locator('.pf-bundle-card .pf-bundle-price strong')).toHaveText(['$2.00', '$0.75']);

  state.products = [day, month]; await refresh(page);
  await expect(filters(page).getByRole('button', { name: 'Weekly', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expectOfferOrder(page, []);
  await expect(count(page)).toHaveText('Showing 0 of 2 bundles');
  await expect(page.getByRole('heading', { name: 'No bundles match this duration.', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
  await expect(count(page)).toHaveText('Showing 1 of 6 bundles');
  await expect(page.getByRole('heading', { name: '7 days', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Fixed Bundles', exact: true }).click();

  state.products = []; await refresh(page);
  await expect(count(page)).toHaveText('Showing 0 of 0 bundles');
  await expect(sort(page)).toBeEnabled();
  await expect(page.getByText('No bundles are published yet. Check back when PasoFi launches.', { exact: true })).toBeVisible();
  await expect(fixedCards(page)).toHaveCount(0);

  state.products = [day, month]; await page.getByRole('button', { name: 'Refresh availability', exact: true }).click();
  await expect(sort(page)).toHaveValue('price-desc');
  await expect(count(page)).toHaveText('Showing 0 of 2 bundles');
  await page.getByRole('button', { name: 'Show all bundles', exact: true }).click();
  await expectOfferOrder(page, ['month', 'day']);
  expect(state.mutations).toEqual([]); expect(state.unexpected).toEqual([]);
});

test('a catalogue error has a safe retry and does not leave stale results or an enabled sort', async ({ page }) => {
  const state = await fixture(page); await page.goto('/#bundles');
  await sort(page).selectOption('validity-desc');
  state.failed = true; await refresh(page);
  await expect(page.getByRole('button', { name: 'Retry bundles', exact: true })).toBeVisible();
  await expect(fixedCards(page)).toHaveCount(0); await expect(count(page)).toHaveCount(0);
  await expect(sort(page)).toBeDisabled();
  state.failed = false; await page.getByRole('button', { name: 'Retry bundles', exact: true }).click();
  await expect(sort(page)).toHaveValue('validity-desc');
  await expectOfferOrder(page, ['month', 'large high', 'week', 'large low', 'day']);
  expect(state.mutations).toEqual([]); expect(state.unexpected).toEqual([]);
});

test('Unlimited failures retain the shared retry and selections without relabeling published offers as Coming soon', async ({ page }) => {
  const revised: Product = { id: 'unlimited-30m-v1', allowance_type: 'time_only', byte_limit: null, validity_seconds: 2700, price_minor: 75, currency: 'USD' };
  const state = await fixture(page, [...catalogue, revised], { allowanceContractVersion: 2 });
  await page.goto('/#bundles');
  await filters(page).getByRole('button', { name: 'Daily', exact: true }).click();
  await sort(page).selectOption('validity-desc');
  await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Buy 45 mins unlimited bundle', exact: true })).toBeEnabled();
  const sharedSort = await sort(page).elementHandle();
  state.failed = true; await refresh(page);
  const retry = page.getByRole('button', { name: 'Retry bundles', exact: true });
  await expect(retry).toBeVisible();
  const sharedRetry = await retry.elementHandle();
  await expect(page.locator('.pf-bundle-card')).toHaveCount(0);
  await expect(page.getByText('Coming soon', { exact: true })).toHaveCount(0);
  await expect(count(page)).toHaveCount(0);
  await expect(sort(page)).toBeDisabled();
  await page.getByRole('tab', { name: 'Fixed Bundles', exact: true }).click();
  expect(await sharedRetry!.evaluate(element => element.isConnected)).toBe(true);
  expect(await sharedSort!.evaluate(element => element.isConnected)).toBe(true);
  await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
  state.failed = false; await retry.click();
  await expect(page.getByRole('tab', { name: 'Unlimited Bundles', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(filters(page).getByRole('button', { name: 'Daily', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(sort(page)).toHaveValue('validity-desc');
  await expect(count(page)).toHaveText('Showing 4 of 6 bundles');
  await expect(page.getByRole('tabpanel', { name: 'Unlimited Bundles' }).getByRole('heading')).toHaveText(['1 day', '5 hours', '1 hour', '45 mins']);
  await expect(page.getByRole('button', { name: 'Buy 45 mins unlimited bundle', exact: true })).toBeEnabled();
  expect(state.mutations).toEqual([]); expect(state.unexpected).toEqual([]);
});

test('both types share loading state until the catalogue resolves', async ({ page }) => {
  const state = await fixture(page, []);
  let releaseCatalogue!: () => void;
  const pending = new Promise<void>(resolve => { releaseCatalogue = resolve; });
  await page.route('**/api/bundles', async route => { await pending; await route.fallback(); });
  try {
    await page.goto('/#bundles');
    const loading = page.getByRole('status', { name: 'Loading bundle information', exact: true });
    await expect(loading).toBeVisible();
    const sharedLoading = await loading.elementHandle();
    await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
    expect(await sharedLoading!.evaluate(element => element.isConnected)).toBe(true);
    await expect(sort(page)).toBeDisabled();
    await expect(page.locator('.pf-bundle-card')).toHaveCount(0);
    await expect(page.getByText('Coming soon', { exact: true })).toHaveCount(0);
  } finally { releaseCatalogue(); }
  await expect(count(page)).toHaveText('Showing 6 of 6 bundles');
  await expect(page.getByText('Coming soon', { exact: true })).toHaveCount(6);
  await expect(sort(page)).toBeEnabled();
  expect(state.mutations).toEqual([]); expect(state.unexpected).toEqual([]);
});

test('price comparison groups currencies instead of treating their face values as equivalent', async ({ page }) => {
  const state = await fixture(page, [
    product('zar-high', 1500, '5000000000', 7, 'ZAR'),
    product('usd-high', 500, '5000000000', 7),
    product('zar-low', 1000, '2000000000', 7, 'ZAR'),
    product('usd-low', 100, '2000000000', 7),
  ]);
  await page.goto('/#bundles'); await sort(page).selectOption('price-asc');
  await expectOfferOrder(page, ['usd low', 'usd high', 'zar low', 'zar high']);
  await expect(page.getByText('Prices are grouped by currency.', { exact: true })).toBeVisible();
  state.products = state.products.filter(item => item.currency === 'USD'); await refresh(page);
  await expectOfferOrder(page, ['usd low', 'usd high']);
  await expect(page.locator('.pf-sort-note')).toHaveCount(0);
  expect(state.mutations).toEqual([]);
});

// Safari zooms into the page at a field with letters below 16 px and leaves it there.
for (const width of [320, 390, 820, 1280]) test(`the sort field is large enough for Safari and shows every choice in full at ${width}px`, async ({ page }, info) => {
  await fixture(page); await page.setViewportSize({ width, height: 900 }); await page.goto('/#bundles'); await expect(count(page)).toHaveText('Showing 5 of 5 bundles');
  expect(await sort(page).evaluate(select => parseFloat(getComputedStyle(select).fontSize))).toBeGreaterThanOrEqual(16);
  await sort(page).selectOption('validity-asc');
  // A select hides what does not fit, so each choice is measured in the same letters. The arrow needs its 20 px too.
  const room = await sort(page).evaluate((select: HTMLSelectElement) => {
    const style = getComputedStyle(select), line = document.body.appendChild(document.createElement('span'));
    line.style.cssText = `position:absolute;white-space:nowrap;font:${style.font};letter-spacing:${style.letterSpacing}`;
    const widest = Math.max(...[...select.options].map(option => { line.textContent = option.label; return line.getBoundingClientRect().width; })); line.remove();
    return select.clientWidth - parseFloat(style.paddingLeft) - Math.max(20, parseFloat(style.paddingRight)) - widest;
  });
  expect(room).toBeGreaterThanOrEqual(0);
  await page.screenshot({ path: info.outputPath(`sort-${width}.png`) });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

for (const width of [320, 1280]) {
  test(`both bundle types keep one toolbar and sort exact Unlimited terms at ${width}px`, async ({ page }, testInfo) => {
    const revised: Product = { id: 'unlimited-30m-v1', allowance_type: 'time_only', byte_limit: null, validity_seconds: 2700, price_minor: 1200, currency: 'USD' };
    const shorter: Product = { id: 'unlimited-5h-v1', allowance_type: 'time_only', byte_limit: null, validity_seconds: 14400, price_minor: 20, currency: 'USD' };
    const extra: Product = { id: 'unlimited-2h-v1', allowance_type: 'time_only', byte_limit: null, validity_seconds: 7200, price_minor: 2500, currency: 'ZAR' };
    const state = await fixture(page, [...catalogue, revised, shorter, extra], { allowanceContractVersion: 2 });
    await page.setViewportSize({ width, height: 900 }); await page.goto('/#bundles');
    await expect(count(page)).toHaveText('Showing 5 of 5 bundles');
    const common = await Promise.all(['.pf-filter-row', '.pf-catalogue-toolbar', '.pf-sort select', '.pf-bundle-description', '.pf-bundle-terms']
      .map(selector => page.locator(selector).elementHandle()));
    const filterNames = await filters(page).getByRole('button').allTextContents();
    const optionNames = ['Default order', 'Price: low to high', 'Price: high to low', 'Duration: shortest', 'Duration: longest'];
    await expect(sort(page).locator('option')).toHaveText(optionNames);
    await sort(page).selectOption('price-desc');
    const note = page.getByText('Prices are grouped by currency.', { exact: true });
    await expect(note).toBeVisible();
    const noteElement = await note.elementHandle();
    await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
    const panel = page.getByRole('tabpanel', { name: 'Unlimited Bundles', exact: true });
    const offers = panel.getByRole('listitem');
    const expectTimedOrder = async (ids: string[]) => expect.poll(() => offers.evaluateAll(items => items.map(item => item.getAttribute('data-bundle-id')))).toEqual(ids.map(id => `unlimited-${id}-v1`));
    for (const element of [...common, noteElement]) expect(await element!.evaluate(node => node.isConnected), 'shared controls must stay mounted when changing type').toBe(true);
    expect(await filters(page).getByRole('button').allTextContents()).toEqual(filterNames);
    await expect(sort(page)).toHaveValue('price-desc');
    await expect(sort(page).locator('option')).toHaveText(optionNames);
    await expect(count(page)).toHaveText('Showing 7 of 7 bundles');
    await expectTimedOrder(['month', '30m', 'week', 'day', '1h', '5h', '2h']);
    await expect(offers.locator('.pf-bundle-quantity')).toHaveText(['30 days', '45 mins', '7 days', '1 day', '1 hour', '4 hours', '2 hours']);
    await expect(offers.getByText('Coming soon', { exact: true })).toHaveCount(4);
    await expect(panel.getByRole('button', { name: 'Buy 45 mins unlimited bundle', exact: true })).toBeEnabled();
    for (const [value, ids] of [
      ['price-asc', ['5h', '1h', 'day', 'week', '30m', 'month', '2h']],
      ['validity-asc', ['30m', '1h', '2h', '5h', 'day', 'week', 'month']],
      ['validity-desc', ['month', 'week', 'day', '5h', '2h', '1h', '30m']],
      ['published', ['30m', '1h', '5h', 'day', 'week', 'month', '2h']],
    ] as const) {
      await sort(page).selectOption(value);
      await expectTimedOrder([...ids]);
    }
    await filters(page).getByRole('button', { name: 'Short stays', exact: true }).click();
    await expect(count(page)).toHaveText('Showing 0 of 7 bundles');
    await expect(panel.getByRole('heading', { name: 'No bundles match this duration.', exact: true })).toBeVisible();
    await expect(offers).toHaveCount(0);
    await expect(page.getByText('No bundles are published yet. Check back when PasoFi launches.', { exact: true })).toHaveCount(0);
    await page.getByRole('tab', { name: 'Fixed Bundles', exact: true }).click();
    await expect(count(page)).toHaveText('Showing 1 of 5 bundles');
    await expectOfferOrder(page, ['large-low']);
    await expect(filters(page).getByRole('button', { name: 'Short stays', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
    await panel.getByRole('button', { name: 'Show all bundles', exact: true }).click();
    await expectTimedOrder(['30m', '1h', '5h', 'day', 'week', 'month', '2h']);
    for (const element of common) expect(await element!.evaluate(node => node.isConnected)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`shared-unlimited-controls-${width}.png`), fullPage: true });
    expect(state.mutations).toEqual([]); expect(state.unexpected).toEqual([]);
  });
}

for (const width of [320, 360, 390]) {
  test(`all six duration filters fit without swiping at ${width}px`, async ({ page }) => {
    await fixture(page);
    await page.setViewportSize({ width, height: 780 });
    await page.goto('/#bundles');
    const row = filters(page);
    const chips = row.getByRole('button');
    await expect(chips).toHaveCount(6);
    await page.evaluate(() => document.fonts.ready);
    for (const type of ['Fixed Bundles', 'Unlimited Bundles']) {
      await page.getByRole('tab', { name: type, exact: true }).click();
      expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      expect(await chips.evaluateAll(items => items.every(item => {
        const { width, height, left, right } = item.getBoundingClientRect();
        return width >= 44 && height >= 44 && left >= 0 && right <= innerWidth && item.scrollWidth <= item.clientWidth;
      }))).toBe(true);
      const monthly = row.getByRole('button', { name: 'Monthly', exact: true });
      await monthly.click();
      await expect(monthly).toHaveAttribute('aria-pressed', 'true');
      await row.getByRole('button', { name: 'All bundles', exact: true }).click();
    }
  });
}

for (const width of [320, 390, 700, 1280]) {
  test(`catalogue comparison controls and supporting text remain usable at ${width}px`, async ({ page }, testInfo) => {
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await fixture(page, catalogue.filter(item => !item.id.startsWith('large-')));
    await page.setViewportSize({ width, height: 844 }); await page.goto('/#bundles');
    await expect(count(page)).toHaveText('Showing 3 of 3 bundles');
    await sort(page).focus(); await expect(sort(page)).toBeFocused();
    await sort(page).selectOption('price-asc');
    await expectOfferOrder(page, ['day', 'week', 'month']);
    expect(await sort(page).evaluate(select => {
      const style = getComputedStyle(select), canvas = document.createElement('canvas'), context = canvas.getContext('2d')!;
      context.font = style.font;
      const room = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return [...(select as HTMLSelectElement).options].every(option => context.measureText(option.textContent ?? '').width <= room);
    }), 'every selected sort label fits without clipping').toBe(true);
    for (const control of [sort(page), filters(page).getByRole('button', { name: 'All bundles', exact: true }), page.getByRole('button', { name: 'Buy 1 GB for 1 day from an agent', exact: true })]) {
      const box = await control.boundingBox(); expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThanOrEqual(44); expect(box!.height).toBeGreaterThanOrEqual(44);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await filters(page).evaluate(row => row.scrollWidth <= row.clientWidth && new Set([...row.children].map(chip => Math.round(chip.getBoundingClientRect().top))).size === 1), 'bundle filters stay on one line').toBe(true);
    for (const selector of ['.pf-plan-name', '.pf-bundle-price strong', '.pf-bundle-terms p', '.pf-catalogue-caption']) {
      expect(await page.locator(selector).first().evaluate(element => Number.parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(12);
    }
    const timedBundles = await expectTimedBundles(page);
    await timedBundles.screenshot({ path: testInfo.outputPath(`timed-bundles-${width}.png`) });
    await page.getByRole('tab', { name: 'Fixed Bundles', exact: true }).click();
    await page.screenshot({ path: testInfo.outputPath(`catalogue-${width}.png`), fullPage: true });
    if (width !== 320) {
      await page.goto('/');
      await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeVisible();
      await expect(fixedCards(page)).toHaveCount(3);
      await expectTimedBundles(page);
      await page.screenshot({ path: testInfo.outputPath(`home-${width}.png`), fullPage: true });
    }
    expect(errors).toEqual([]);
  });
}

test('visible desktop header and navigation labels meet normal-text contrast on their actual backgrounds', async ({ page }, testInfo) => {
  await fixture(page); await page.setViewportSize({ width: 1280, height: 900 }); await page.goto('/#bundles');
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(navigation.getByRole('button')).toHaveCount(4);
  await expect(navigation.getByRole('button', { name: 'Bundles', exact: true })).toHaveAttribute('aria-current', 'page');
  // These legacy sidebar labels do not paint in the compact header. Measuring
  // their inherited colors says nothing about the actual visible navigation.
  await expect(page.locator('.pf-header-tagline')).toBeHidden();
  await expect(page.locator('.pf-nav-title')).toBeHidden();
  const readings: { label: string; ratio: number; foreground: number[]; background: number[] }[] = [];
  const targets = [
    { label: 'Product family', text: page.locator('.pf-header .pf-brand small') },
    { label: 'Help', text: page.getByRole('banner').getByRole('button', { name: 'Help', exact: true }).getByText('Help', { exact: true }) },
    ...['Home', 'Bundles', 'History', 'Account'].map(label => ({ label,
      text: navigation.getByRole('button', { name: label, exact: true }).getByText(label, { exact: true }) })),
  ];
  for (const { label, text } of targets) {
    await expect(text).toBeVisible();
    const measure = () => text.evaluate(element => {
      const rgba = (value: string) => {
        const channels = (value.match(/[\d.]+/g) ?? []).map(Number);
        if (channels.length === 3) channels.push(1);
        return channels;
      };
      const luminance = (color: number[]) => color.map(value => value / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4).reduce((total, value, index) => total + value * [0.2126, 0.7152, 0.0722][index], 0);
      let parent: Element | null = element;
      const layers: number[][] = [];
      while (parent) {
        const candidate = rgba(getComputedStyle(parent).backgroundColor);
        layers.push(candidate);
        if (candidate[3] === 1) break;
        parent = parent.parentElement;
      }
      // The hover surface is translucent. Composite it over the actual opaque
      // header instead of treating the first rgba background as opaque white.
      const blend = (surface: number[], color: number[]) => color.slice(0, 3).map((channel, index) => channel * color[3] + surface[index] * (1 - color[3]));
      const background = layers.reverse().reduce(blend, [255, 255, 255]);
      const foreground = blend(background, rgba(getComputedStyle(element).color));
      const a = luminance(foreground), b = luminance(background);
      return { ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), foreground, background };
    });
    readings.push({ label, ...await measure() });
    expect(readings.at(-1)!.ratio, `${label} normal-text contrast`).toBeGreaterThanOrEqual(4.5);
    if (['Home', 'Bundles', 'History', 'Account'].includes(label)) {
      await text.hover();
      await text.evaluate(async element => {
        const button = element.closest('button')!;
        // Flush styles and wait for the real hover transition before measuring.
        void getComputedStyle(button).backgroundColor;
        await Promise.all(button.getAnimations().map(animation => animation.finished));
      });
      await expect.poll(async () => (await measure()).ratio, { message: `${label} hover normal-text contrast` }).toBeGreaterThanOrEqual(4.5);
      readings.push({ label: `${label} hover`, ...await measure() });
      await page.mouse.move(1100, 200);
    }
  }
  await testInfo.attach('visible-header-contrast', { body: JSON.stringify(readings, null, 2), contentType: 'application/json' });
});

test('home actions and heading retain readable contrast', async ({ page }) => {
  await fixture(page); await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.' })).toBeVisible();
  for (const [foreground, background] of [
    ['#home-hero-heading', '.pasofi-home-hero'],
    ['#home-hero-heading em', '.pasofi-home-hero'],
    ...[1, 2, 3, 4].map(n => [`.pf-quick-actions button:nth-child(${n}) strong`, `.pf-quick-actions button:nth-child(${n})`]),
  ]) {
    const colors = await page.evaluate(([fg, bg]) => [getComputedStyle(document.querySelector(fg)!).color, getComputedStyle(document.querySelector(bg)!).backgroundColor], [foreground, background]);
    const lum = (value: string) => (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number).map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4).reduce((sum, n, i) => sum + n * [.2126, .7152, .0722][i], 0);
    const [a, b] = colors.map(lum), ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
    expect(ratio, `${foreground} against ${background}`).toBeGreaterThanOrEqual(4.5);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('support and published service policies remain reachable directly and from the footer', async ({ page }) => {
  await fixture(page); await page.goto('/#help');
  await expect(page.getByRole('link', { name: '+263 715 092 221', exact: true })).toHaveAttribute('href', 'tel:+263715092221');
  await page.getByRole('link', { name: 'Service terms' }).click();
  await expect(page.getByRole('heading', { name: 'Service terms', exact: true })).toBeVisible();
  await expect(page.getByText('Operated by Onesa', { exact: true })).toBeVisible();
  await expect(page.getByText('3964 98th Crescent Kuwadzana 5', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Privacy', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Privacy information' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Privacy information' })).toBeVisible();
});

for (const width of [320, 390, 1280]) {
  test(`all five offers are easy to compare with a compact homepage at ${width}px`, async ({ page }, testInfo) => {
    await fixture(page, [product('mini',50,'5000000000',3), product('flex',100,'10000000000',7), product('week',300,'30000000000',7), product('fortnight',500,'50000000000',14), product('month',1000,'100000000000',30)]);
    await page.setViewportSize({width,height:844}); await page.goto('/');
    await expect(fixedCards(page)).toHaveCount(5);
    const cards = page.locator('.pf-bundle-card');
    const first = await cards.first().boundingBox(), last = await cards.last().boundingBox();
    await expect(page.locator('.pasofi-home-hero')).toBeVisible();
    expect(first!.y, 'first offer should follow the compact photo hero in the first viewport').toBeLessThan(800);
    if (width < 700) {
      // Phones swipe through offers in one row instead of scrolling a long list.
      expect(last!.y, 'every offer sits in the same swipeable row').toBeCloseTo(first!.y, 0);
      expect(await page.locator('.pf-catalogue--preview .pf-bundle-grid').evaluate(row => row.scrollWidth > row.clientWidth)).toBe(true);
      await expect(page.getByRole('button', { name: 'See all bundles', exact: true })).toBeVisible();
    } else expect(last!.y + last!.height, 'the photo hero and the offers grid need at most one short scroll').toBeLessThan(1500);
    for (const card of await cards.all()) {
      const box = await card.boundingBox(); expect(box!.height).toBeLessThan(width < 700 ? 200 : 240);
      const button = await card.getByRole('button').boundingBox(); expect(button!.height).toBeGreaterThanOrEqual(44); expect(button!.width).toBeGreaterThanOrEqual(44);
    }
    await expect(cards.last().locator('.pf-bundle-quantity')).toHaveText('100 GB');
    await expect(cards.last().locator('.pf-bundle-price strong')).toHaveText('$10.00');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path:testInfo.outputPath(`compact-home-${width}.png`),fullPage:true});
  });
}
