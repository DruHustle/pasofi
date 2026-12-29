import { accountActivity, purchaseContext } from './customer-contract-fixture';
import { test, expect, type Page, type Route } from '@playwright/test';
import type { Capabilities, Product } from '../src/business';

const capabilities: Capabilities = { demo: false, paymentMode: 'disabled', paymentCheckout: false,
  vouchers: false, receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false };
const products: Product[] = [
  { id: 'daily', price_minor: 50, currency: 'USD', byte_limit: '1000000000', validity_seconds: 86400 },
  { id: 'weekly', price_minor: 200, currency: 'USD', byte_limit: '8000000000', validity_seconds: 604800 },
];
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
async function guest(page: Page, overrides: Partial<Capabilities> = {}, catalogue: Product[] = products) {
  const mutations: string[] = [];
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') { mutations.push(`${request.method()} ${path}`); return json(route, { error: 'unexpected_mutation' }, 405); }
    if (path === '/api/capabilities') return json(route, { ...capabilities, ...overrides });
    if (path === '/api/bundles') return json(route, { products: catalogue, candidate: false });
    if (path === '/api/sites') return json(route, { sites: [{ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Isolated test site' }], purchaseContext: purchaseContext([{ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Isolated test site' }]) });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/payments/methods') return json(route, { enabled: false, methods: [] });
    return json(route, { error: 'not_authenticated' }, 401);
  });
  return mutations;
}

for (const [route, title] of [['checkout', 'Checkout'], ['receipt', 'Private receipts']] as const) {
  test(`${route} direct entry and reload preserve the screen without submitting anything`, async ({ page }) => {
    const mutations = await guest(page);
    await page.goto(`/#${route}`);
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Bundles', exact: true })).toHaveAttribute('aria-current', 'page');
    await page.reload();
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    if (route === 'receipt') {
      await expect(page.getByText('Cash purchases are currently paused.', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'View purchase history' })).toBeEnabled();
      await expect(page.getByText(/pay the exact cash amount|ask the agent for this published bundle/i)).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Get a code for the agent' })).toHaveCount(0);
    }
    await page.getByRole('button', { name: 'Back to bundles', exact: true }).click();
    await expect(page).toHaveURL(/#bundles$/);
    await expect(page.getByRole('heading', { name: 'Find your fit.', exact: true, level: 1 })).toBeVisible();
    expect(mutations).toEqual([]);
  });
}

test('a selected agent bundle survives reload and uses the published price', async ({ page }) => {
  const mutations = await guest(page, { staffSales: true, receiptPairing: true });
  await page.goto('/#bundles');
  await page.getByRole('button', { name: 'Buy 8 GB for 7 days from an agent', exact: true }).click();
  await expect(page).toHaveURL(/#receipt\?bundle=weekly$/);
  await expect(page.locator('.customer-order-summary')).toContainText(/8\s*GB\s*7 days/);
  await expect(page.locator('.customer-summary-price')).toContainText('$2.00');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Buy with an agent', exact: true })).toBeVisible();
  await expect(page.locator('.customer-order-summary')).toContainText(/8\s*GB\s*7 days/);
  await expect(page.locator('.customer-summary-price')).toContainText('$2.00');
  expect(mutations).toEqual([]);
});

// A release replaces the files that a page opened earlier still asks for. Only the page the
// service answers with says whether that happened, because a missing signal fails the same way.
for (const [failure, reloads] of [
  ['a newer release', true], ['a newer release that is still missing the file', true], ['a newer release without tab storage', false],
  ['the same release', false], ['no signal', false], ['a newer release after the customer has gone elsewhere', false],
] as const) {
  test(`a screen whose file is missing ${reloads ? 'reloads once' : 'never reloads by itself'} (${failure})`, async ({ page }) => {
    const mutations = await guest(page, { staffSales: true, receiptPairing: true });
    const asset = '/assets/CustomerAccess-retired.js', recovers = failure === 'a newer release';
    let documents = 0, assetRequests = 0, checks = 0, answer = () => {};
    // The tap is the first to ask here; fetching ahead has its own test below.
    await page.addInitScript(() => Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } }));
    const gone = failure === 'a newer release after the customer has gone elsewhere', held = new Promise<void>(resolve => { answer = resolve; });
    if (failure === 'a newer release without tab storage') {
      await page.addInitScript(() => {
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function(this: Storage, key, value) {
          if (key === 'pasofi-update-reload') throw new DOMException('Storage unavailable', 'QuotaExceededError');
          setItem.call(this, key, value);
        };
      });
    }
    await page.route(url => url.pathname === '/', async route => {
      if (route.request().isNavigationRequest()) { documents++; return route.continue(); }
      checks++;
      if (failure === 'no signal') return route.abort('internetdisconnected');
      const response = await route.fetch(), body = await response.text();
      if (gone) await held;
      return route.fulfill({ response, body: failure === 'the same release' ? body : body.replace('/src/main.tsx', '/src/main-next.tsx') });
    });
    await page.route(url => url.pathname === asset, route => {
      assetRequests++;
      return route.fulfill({ status: 404, body: 'Missing test asset' });
    });
    await page.route(url => url.pathname === '/src/main.tsx', async route => {
      const response = await route.fetch();
      const source = await response.text();
      const stale = source.replace(/import\((['"])\/src\/CustomerAccess\.tsx(?:\?[^'"]*)?\1\)/, `import(${JSON.stringify(asset)})`);
      expect(stale).not.toBe(source);
      await route.fulfill({ response, body: stale });
    }, recovers ? { times: 1 } : undefined);

    await page.goto('/#bundles');
    await page.getByRole('button', { name: 'Buy 8 GB for 7 days from an agent', exact: true }).click();
    await expect(page).toHaveURL(/#receipt\?bundle=weekly$/);
    if (recovers) {
      await expect(page.getByRole('heading', { name: 'Buy with an agent', exact: true })).toBeVisible();
      await expect(page.locator('.customer-order-summary')).toContainText(/8\s*GB\s*7 days/);
      await expect(page.locator('.customer-summary-price')).toContainText('$2.00');
    } else if (gone) {
      await expect.poll(() => checks).toBe(1);
      await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
      answer();
      await page.waitForTimeout(500);
      await expect(page.getByRole('heading', { name: 'Find your fit.', exact: true, level: 1 })).toBeVisible();
    } else {
      await expect(page.getByRole('button', { name: 'Reload this page', exact: true })).toBeVisible();
      await expect(page.getByText('This screen could not be loaded. Check your connection, then reload the page or return to the bundles.', { exact: true })).toBeVisible();
      await expect(page).toHaveURL(/#receipt\?bundle=weekly$/);
      expect(assetRequests).toBe(reloads ? 2 : 1);
    }
    expect(documents).toBe(reloads ? 2 : 1);
    expect(mutations).toEqual([]);
  });
}

// The customer screens are fetched ahead. When the signal drops meanwhile, this page can never show them with
// their styles, so the tap opens the chosen screen in a new page. Without signal it says so instead.
for (const signal of [true, false]) test(`a screen that could not be fetched ahead ${signal ? 'opens in a new page at the tap' : 'says so while there is no signal'}`, async ({ page }) => {
  await guest(page, { staffSales: true, receiptPairing: true });
  const asset = '/assets/CustomerAccess-dropped.js'; let documents = 0, assetRequests = 0;
  await page.route(url => url.pathname === '/', route => {
    if (route.request().isNavigationRequest()) { documents++; return route.continue(); }
    return signal ? route.continue() : route.abort('internetdisconnected');
  });
  await page.route(url => url.pathname === asset, route => { assetRequests++; return route.abort('internetdisconnected'); });
  await page.route(url => url.pathname === '/src/main.tsx', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace(/import\((['"])\/src\/CustomerAccess\.tsx(?:\?[^'"]*)?\1\)/, `import(${JSON.stringify(asset)})`) });
  }, { times: 1 });
  await page.goto('/#bundles');
  await expect.poll(() => assetRequests, { timeout: 10_000 }).toBe(1); await page.waitForTimeout(300); expect(documents).toBe(1);
  await page.getByRole('button', { name: 'Buy 8 GB for 7 days from an agent', exact: true }).click();
  if (signal) { await expect(page.getByRole('heading', { name: 'Buy with an agent', exact: true })).toBeVisible(); await expect(page.locator('.customer-order-summary')).toContainText(/8\s*GB\s*7 days/); }
  else await expect(page.getByRole('button', { name: 'Reload this page', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/#receipt\?bundle=weekly$/); expect(documents).toBe(signal ? 2 : 1);
});

test('an unpublished checkout link never silently selects another bundle', async ({ page }) => {
  const mutations = await guest(page, { paymentCheckout: true });
  await page.goto('/#checkout?bundle=retired');
  await expect(page.getByText('The selected bundle is no longer published. Choose an available bundle before continuing.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Continue to pay/ })).toBeDisabled();
  await page.getByRole('combobox', { name: 'Bundle', exact: true }).selectOption('weekly');
  await expect(page.getByText('The selected bundle is no longer published.', { exact: false })).toHaveCount(0);
  await expect(page).toHaveURL(/#checkout\?bundle=weekly$/);
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'Bundle', exact: true })).toHaveValue('weekly');
  expect(mutations).toEqual([]);
});

test('customer tools keep distinct routes through back and forward navigation', async ({ page }) => {
  const mutations = await guest(page);
  await page.goto('/#history');
  const main = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(main.getByRole('button', { name: 'History', exact: true })).toHaveAttribute('aria-current', 'page');
  await main.getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page).toHaveURL(/#account$/);
  await page.goto('/#wifi');
  // Connecting is not part of History, so its switch does not belong here.
  await expect(page.getByRole('navigation', { name: 'History sections' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi', exact: true })).toBeVisible();
  await expect(main.getByRole('button', { name: 'Home', exact: true })).toHaveAttribute('aria-current', 'page');
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'History', exact: true })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
  expect(mutations).toEqual([]);
});

test('each screen highlights exactly one main destination', async ({ page }) => {
  const mutations = await guest(page, { vouchers: true });
  const main = page.getByRole('navigation', { name: 'Main navigation' });
  for (const [route, destination] of [['home', 'Home'], ['bundles', 'Bundles'], ['voucher', 'Bundles'], ['checkout', 'Bundles'], ['receipt', 'Bundles'],
    ['history', 'History'], ['account', 'Account'], ['usage', 'History'], ['wifi', 'Home']] as const) {
    await page.goto(`/#${route}`);
    await expect(main.getByRole('button', { name: destination, exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(main.locator('[aria-current="page"]')).toHaveCount(1);
    await expect(page.locator('html')).toHaveCSS('scrollbar-width', 'none');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(mutations).toEqual([]);
});

test('handoff and staff entry routes reopen correctly and close to home', async ({ page }) => {
  const mutations = await guest(page);
  await page.goto('/handoff');
  await expect(page.getByRole('heading', { name: 'Enter a sign-in code', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page).toHaveURL(/\/#home$/);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeVisible();
  await page.locator('footer').getByRole('button', { name: 'Staff sign-in', exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await page.reload();
  const staff = page.getByRole('region', { name: 'Staff workspace' });
  // Sign in is always there. Where the service does not answer, pressing it says so and sends nothing.
  const signIn = staff.getByRole('button', { name: 'Sign in', exact: true });
  await signIn.click();
  await expect(staff.getByRole('status')).toBeVisible(); await expect(signIn).toBeEnabled();
  await expect(staff.getByRole('link', { name: 'Sign in to Company Portal' })).toHaveCount(0);
  await expect(staff.locator('input[type="password"]')).toHaveCount(0);
  expect(mutations).toEqual([]);
});

test('a failed deferred workspace keeps navigation and offers safe recovery', async ({ page }) => {
  const mutations = await guest(page);
  await page.route('**/src/CustomerAccess.tsx*', route => route.abort('failed'));
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Let’s get you back on track.', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reload this page', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Return to bundles', exact: true }).click();
  await expect(page).toHaveURL(/#bundles$/);
  await expect(page.getByRole('heading', { name: 'Find your fit.', exact: true, level: 1 })).toBeVisible();
  expect(mutations).toEqual([]);
});

test('history changes preserve explicit checkout when cash purchases are also available', async ({ page }) => {
  const mutations = await guest(page, { staffSales: true, receiptPairing: true, paymentCheckout: true });
  await page.goto('/#receipt?bundle=daily');
  const sections = page.getByRole('navigation', { name: 'Payment options' });
  await expect(sections.getByRole('button', { name: 'Cash with an agent', exact: true })).toHaveAttribute('aria-current', 'page');
  await sections.getByRole('button', { name: 'Online payment', exact: true }).click();
  await page.getByRole('combobox', { name: 'Bundle', exact: true }).selectOption('weekly');
  await expect(page).toHaveURL(/#checkout\?bundle=weekly$/);
  await page.goBack();
  await expect(page).toHaveURL(/#receipt\?bundle=daily$/);
  await expect(page.getByRole('heading', { name: 'Buy with an agent', exact: true })).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL(/#checkout\?bundle=weekly$/);
  await expect(page.getByRole('heading', { name: 'Checkout', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Bundle', exact: true })).toHaveValue('weekly');
  expect(mutations).toEqual([]);
});

test('a catalogue render failure can recover on the same route', async ({ page }) => {
  const catalogue = [{ ...products[0], id: 'render-failure' }];
  const mutations = await guest(page, {}, catalogue);
  await page.route('**/src/BundleCatalogue.tsx*', async route => {
    const response = await route.fetch(), source = await response.text();
    // Inject one deterministic render failure into this isolated module only.
    // The next catalogue response is valid, so retry must reset the same route.
    expect(source).toContain('const selected =');
    await route.fulfill({ response, body: source.replace('const selected =', 'if (bundles?.[0]?.id === "render-failure") throw new Error("isolated render failure");\nconst selected =') });
  });
  await page.goto('/#bundles');
  await expect(page.getByRole('heading', { name: 'Let’s get you back on track.', exact: true })).toBeVisible();
  catalogue.splice(0, catalogue.length, ...products);
  await page.getByRole('button', { name: 'Return to bundles', exact: true }).click();
  await expect(page).toHaveURL(/#bundles$/);
  await expect(page.getByRole('heading', { name: 'Find your fit.', level: 1, exact: true })).toBeVisible();
  await expect(page.locator('.pf-bundle-card')).toHaveCount(2);
  expect(mutations).toEqual([]);
});

const owner = '31111111-1111-4111-8111-111111111111';
const orderId = '41111111-1111-4111-8111-111111111111';
const requestKey = '51111111-1111-4111-8111-111111111111';
const savedOrder = { id: orderId, bundle_id: 'retired', price_minor: 100, currency: 'USD', status: 'awaiting_payment',
  quote_expires_at: '2020-01-01T00:00:00.000Z', purchase_mode: 'checkout' };
async function savedCheckout(page: Page, checkoutEnabled: boolean, exactLookup = true) {
  const mutations = await guest(page, { paymentCheckout: checkoutEnabled });
  await page.addInitScript(({ customerId, key }) => {
    sessionStorage.setItem(`pamofi.operation:customer:${customerId}:purchase-details`, JSON.stringify({ key: '61111111-1111-4111-8111-111111111111', payload: JSON.stringify({ bundleId: 'retired', siteId: 'test-site', methodCode: 'mock' }) }));
    sessionStorage.setItem(`pamofi.operation:customer:${customerId}:order:retired`, JSON.stringify({ key, payload: JSON.stringify({ bundleId: 'retired', mode: 'checkout' }) }));
  }, { customerId: owner, key: requestKey });
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'GET') return route.fallback();
    if (url.pathname === '/api/session') return json(route, { customerId: owner });
    if (url.pathname === '/api/access') return json(route, { customerId: owner, entitlements: [], hasMore: false, nextOffset: null });
    if (url.pathname === '/api/usage' && url.searchParams.get('view') === 'activity') return json(route, accountActivity(owner));
    if (url.pathname === '/api/orders') {
      expect(url.searchParams.get('requestKey')).toBe(requestKey);
      return json(route, { customerId: owner, ...(exactLookup ? { lookupKey: requestKey } : {}), orders: [savedOrder] });
    }
    if (url.pathname === `/api/orders/${orderId}/status`) return json(route, {
      order: savedOrder, attempts: [{ id: requestKey, state: 'pending' }], entitlementId: null,
      fulfillmentState: 'unconfirmed', entitlementRevokedAt: null, simulation: true,
    });
    return route.fallback();
  });
  return mutations;
}

for (const checkoutEnabled of [true, false]) {
  test(`an unpublished saved order remains checkable with checkout ${checkoutEnabled ? 'enabled' : 'paused'}`, async ({ page }) => {
    const mutations = await savedCheckout(page, checkoutEnabled);
    await page.goto('/#checkout?bundle=weekly');
    await expect(page).toHaveURL(/#checkout\?bundle=retired$/);
    await expect(page.getByText('This bundle is no longer published. Your saved purchase is preserved; check its verified status before paying again.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Check payment now', exact: true }).click();
    await expect(page.locator('.customer-payment-status').getByRole('status')).toHaveText('Confirming your payment. This page updates by itself; do not pay again.');
    expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':purchase-details')).length)).toBe(1);
    expect(mutations).toEqual([]);
  });
}

test('a saved checkout leaves an opened History screen in place and links back to checkout', async ({ page }) => {
  const mutations = await savedCheckout(page, true);
  await page.goto('/#history');
  await expect(page.getByRole('heading', { name: 'History', exact: true })).toBeVisible();
  const resume = page.getByRole('button', { name: /Your checkout is saved/ });
  await expect(resume).toBeVisible();
  await expect(page).toHaveURL(/#history$/);
  await resume.click();
  await expect(page).toHaveURL(/#checkout\?bundle=retired$/);
  await expect(page.getByRole('button', { name: 'Check payment now', exact: true })).toBeVisible();
  expect(mutations).toEqual([]);
});

test('a legacy or mismatched order-list response cannot restore an unrelated purchase', async ({ page }) => {
  const mutations = await savedCheckout(page, false, false);
  await page.goto('/#checkout');
  await expect(page.getByRole('button', { name: 'Check saved checkout status', exact: true })).toBeEnabled();
  await expect(page.getByText('Your checkout is still saved. Its order could not be loaded.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check payment now', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':purchase-details')).length)).toBe(1);
  expect(mutations).toEqual([]);
});

for (const delayedOperation of ['lookup', 'quote closure'] as const) {
  test(`a delayed ${delayedOperation} cannot replace or clear a newer checkout`, async ({ page }) => {
    const unexpected = await savedCheckout(page, true);
    const nextBundle = delayedOperation === 'lookup' ? 'weekly' : 'retired';
    const nextOrder = { ...savedOrder, id: '81111111-1111-4111-8111-111111111111', bundle_id: nextBundle, price_minor: (products.find(product => product.id === nextBundle) ?? products[0]).price_minor, quote_expires_at: '2099-01-01T00:00:00.000Z' };
    let release!: () => void, lookupCount = 0, delayedStarted = false;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const submitted: string[] = [];
    await page.route('**/api/**', async route => {
      const request = route.request(), url = new URL(request.url());
      if (request.method() === 'GET' && url.pathname === '/api/bundles') return json(route, { products: [...products, { ...products[0], id: 'retired' }] });
      if (request.method() === 'GET' && url.pathname === '/api/payments/methods') return json(route, { enabled: true, methods: [{ code: 'mock', name: 'Isolated test provider', currency: 'USD', minMinor: 1, maxMinor: 100000 }] });
      if (request.method() === 'GET' && url.pathname === '/api/orders' && delayedOperation === 'lookup' && ++lookupCount === 1) {
        delayedStarted = true; await delayed;
        return json(route, { customerId: owner, lookupKey: requestKey, orders: [savedOrder] });
      }
      if (request.method() === 'GET' && url.pathname === `/api/orders/${orderId}/status`) return json(route, {
        order: delayedStarted ? { ...savedOrder, status: 'expired_unused' } : savedOrder, attempts: [], entitlementId: null,
        fulfillmentState: 'unconfirmed', entitlementRevokedAt: null, safeToRequote: delayedStarted, simulation: true,
      });
      if (request.method() === 'POST' && url.pathname === `/api/orders/${orderId}/expire-unused`) {
        delayedStarted = true; await delayed;
        return json(route, { orderId, state: 'expired_unused', safeToRequote: true, replayed: false });
      }
      if (request.method() === 'POST' && url.pathname === '/api/orders') { submitted.push(url.pathname); return json(route, { order: nextOrder }, 201); }
      if (request.method() === 'POST' && url.pathname === `/api/orders/${nextOrder.id}/checkout`) { submitted.push(url.pathname); return json(route, { attemptId: requestKey, state: 'pending', redirectUrl: null, simulation: true }); }
      if (request.method() === 'GET' && url.pathname === `/api/orders/${nextOrder.id}/status`) return json(route, {
        order: nextOrder, attempts: [{ id: requestKey, state: 'pending' }], entitlementId: null,
        fulfillmentState: 'unconfirmed', entitlementRevokedAt: null, simulation: true,
      });
      return route.fallback();
    });
    await page.goto('/#checkout');
    if (delayedOperation === 'lookup') {
      await expect.poll(() => delayedStarted).toBe(true);
      await page.getByRole('button', { name: 'Check saved checkout status', exact: true }).click();
    } else {
      await page.getByRole('button', { name: 'Cancel this unpaid checkout', exact: true }).click();
      await expect.poll(() => delayedStarted).toBe(true);
      const navigation = page.getByRole('navigation', { name: 'Main navigation' });
      await navigation.getByRole('button', { name: 'Bundles', exact: true }).click();
      await navigation.getByRole('button', { name: 'History', exact: true }).click();
      // The check that runs meanwhile finds the checkout closed; History leads back to it.
      await page.getByRole('button', { name: 'View checkout status', exact: true }).click();
    }
    // The automatic check finds the closed checkout without another tap.
    await page.getByRole('button', { name: 'Buy another bundle', exact: true }).click();
    await page.getByRole('combobox', { name: 'Bundle', exact: true }).selectOption(nextBundle);

    await page.getByRole('button', { name: /^Continue to pay/ }).click();
    await expect(page.getByText(`Order ${nextOrder.id.slice(0, 8)}`, { exact: true })).toBeVisible();
    const oldResponse = page.waitForResponse(response => delayedOperation === 'lookup'
      ? new URL(response.url()).pathname === '/api/orders' && response.request().method() === 'GET'
      : response.url().endsWith(`/api/orders/${orderId}/expire-unused`));
    release(); await (await oldResponse).finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.getByText(`Order ${nextOrder.id.slice(0, 8)}`, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Check payment now', exact: true }).click();
    await expect(page.locator('.customer-payment-status').getByRole('status')).toHaveText('We have not received this payment yet.');
    const saved = await page.evaluate(({ customerId, bundle }) => ({
      details: sessionStorage.getItem(`pamofi.operation:customer:${customerId}:purchase-details`),
      order: sessionStorage.getItem(`pamofi.operation:customer:${customerId}:order:${bundle}`),
    }), { customerId: owner, bundle: nextBundle });
    expect(saved.details).not.toBeNull(); expect(saved.order).not.toBeNull();
    expect(JSON.parse(JSON.parse(saved.details!).payload).bundleId).toBe(nextBundle);
    expect(submitted).toEqual(['/api/orders', `/api/orders/${nextOrder.id}/checkout`]);
    expect(unexpected).toEqual([]);
  });
}
