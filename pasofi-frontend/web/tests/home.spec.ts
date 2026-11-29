import { test, expect, type Page, type Route } from '@playwright/test';

const product = { id: 'current-month', price_minor: 1000, currency: 'USD', byte_limit: '75000000000', validity_seconds: 2592000 };
const caps = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: false, receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false };
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
async function fixture(page: Page) {
  const state = { products: [product], locationReads: 0, mutations: [] as string[] };
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== 'GET') { state.mutations.push(path); return json(route, { error: 'unexpected_mutation' }, 405); }
    if (path === '/api/capabilities') return json(route, caps);
    if (path === '/api/bundles') return json(route, { products: state.products, candidate: false });
    if (path === '/api/onesa/availability') return json(route, { origin: new URL(route.request().url()).origin });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/sites') state.locationReads++;
    if (['/api/session', '/api/access', '/api/usage', '/api/recovery/status', '/api/orders'].includes(path)) return json(route, { error: 'not_authenticated' }, 401);
    return json(route, { error: 'unexpected_request' }, 500);
  });
  return state;
}

for (const width of [320, 390, 768, 1280]) test(`photo-led Home stays compact, readable and actionable at ${width}px`, async ({ page }, testInfo) => {
  const state = await fixture(page); await page.setViewportSize({ width, height: 900 }); await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeVisible();
  const hero = page.getByRole('img', { name: 'Three friends sharing a happy moment around a smartphone' });
  await expect(hero).toBeVisible(); await expect.poll(() => hero.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1536);
  expect(await hero.getAttribute('fetchpriority')).toBe('high');
  await expect(page.locator('.pf-bundle-card h3')).toHaveText('75GB');
  await expect(page.locator('.pf-bundle-price strong')).toHaveText('$10.00');
  for (const button of await page.locator('.pasofi-home-actions button').all()) {
    const box = await button.boundingBox(); expect(box!.height).toBeGreaterThanOrEqual(44); expect(box!.width).toBeGreaterThanOrEqual(44);
  }
  const heroBox = await page.locator('.pasofi-home-hero').boundingBox(); expect(heroBox!.height).toBeLessThan(width < 600 ? 360 : 380);
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Explore help', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'See all bundles', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Help', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign up', exact: true })).toHaveCount(0);
  const story = page.locator('.pasofi-home-guide + .pasofi-home-story');
  await expect(story.getByRole('heading', { name: 'More from every connection.' })).toBeVisible();
  const studyPhoto = story.getByAltText('Two adults working together on a laptop at a shared table');
  await studyPhoto.scrollIntoViewIfNeeded();
  await expect.poll(() => studyPhoto.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1536);
  await expect(page.locator('#home-account-heading')).toHaveCount(0);
  if (width < 600) {
    const imageBox = await hero.boundingBox();
    expect(imageBox!.width).toBeGreaterThan(width - 60);
    expect(imageBox!.height).toBeGreaterThanOrEqual(160);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(state.locationReads).toBe(0); expect(state.mutations).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath(`home-photos-${width}.png`), fullPage: true });
  await page.getByRole('button', { name: 'Browse bundles', exact: true }).click();
  await expect(page).toHaveURL(/#bundles$/); await expect(page.getByRole('heading', { name: 'Find your fit.' })).toBeFocused();
  await expect(page.locator('.pasofi-home-hero')).toHaveCount(0);
});

const publishedLocations = [
  { name: 'Kuwadzana', url: 'https://maps.app.goo.gl/K6o1SSb8gzUtYBQr5', copyLabel: 'address', value: '3964, Kuwadzana 5' },
  { name: 'Lawfield Farm', url: 'https://maps.app.goo.gl/zmJ7f3DXCnHj58T86', copyLabel: 'map link', value: 'https://maps.app.goo.gl/zmJ7f3DXCnHj58T86' },
];

for (const width of [320, 390, 1280]) test(`Home opens the location hub without duplicate cards at ${width}px`, async ({ page }, testInfo) => {
  const state = await fixture(page);
  let tileRequests = 0;
  await page.route('https://tile.openstreetmap.org/**', route => {
    tileRequests++;
    return route.fulfill({
      contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/X7sAAAAASUVORK5CYII=', 'base64'),
    });
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { document.body.dataset.copiedLocation = text; } } });
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition: () => { document.body.dataset.locationRequested = 'true'; }, watchPosition: () => { document.body.dataset.locationRequested = 'true'; } } });
  });
  await page.setViewportSize({ width, height: 760 });
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Quick actions' }).getByRole('button')).toHaveText(['Redeem voucher', 'Hotspot locations', 'Check usage', 'Get help']);
  await expect(page.getByRole('heading', { name: 'Find Wi-Fi', exact: true })).toHaveCount(0);
  await expect(page.getByRole('list', { name: 'PasoFi locations' })).toHaveCount(0);
  expect(tileRequests).toBe(0);

  const opener = page.getByRole('button', { name: 'Hotspot locations', exact: true });
  await opener.click();
  const dialog = page.getByRole('dialog', { name: 'Hotspot locations' });
  const map = dialog.getByRole('region', { name: 'Hotspot map' });
  const locations = dialog.getByRole('list', { name: 'PasoFi locations' });
  await expect(map).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Close map' })).toBeFocused();
  await expect(dialog.getByRole('link', { name: 'OpenStreetMap contributors' })).toBeVisible();
  await expect.poll(() => tileRequests).toBeGreaterThan(0);
  await expect.poll(() => map.locator('img.leaflet-tile-loaded').count()).toBeGreaterThan(0);
  await expect(locations.getByRole('listitem')).toHaveCount(2);
  await expect(locations.getByText('3964, Kuwadzana 5', { exact: true })).toBeVisible();
  await expect(locations.getByText('Use the published map pin to find this location.', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('searchbox')).toHaveCount(0);

  // The overview pins and the cards both open the corresponding published place.
  for (const { name, url } of publishedLocations) {
    const pin = map.getByRole('button', { name, exact: true });
    await expect(pin).toBeInViewport();
    await pin.click();
    await expect(map.getByRole('link', { name: 'Open in Google Maps' })).toHaveAttribute('href', url);
    await map.getByRole('button', { name: 'Close popup' }).click();
    await expect(map.getByRole('link', { name: 'Open in Google Maps' })).toHaveCount(0);
  }

  for (const { name, url, copyLabel, value } of publishedLocations) {
    const card = locations.getByRole('listitem').filter({ has: page.getByRole('button', { name: `Show ${name} on map`, exact: true }) });
    const directions = card.getByRole('link', { name: `Directions to ${name} in Google Maps`, exact: true });
    await expect(directions).toHaveAttribute('href', url);
    await expect(directions).toHaveAttribute('target', '_blank');
    await expect(directions).toHaveAttribute('rel', 'noopener noreferrer');
    await directions.scrollIntoViewIfNeeded();
    const box = await directions.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44); expect(box!.width).toBeGreaterThanOrEqual(44);
    const copy = card.getByRole('button', { name: `Copy ${copyLabel} for ${name}`, exact: true });
    await expect(copy).toHaveText('Copy ' + copyLabel);
    await copy.click();
    await expect(page.locator('body')).toHaveAttribute('data-copied-location', value);
    await expect(card.getByRole('status')).toHaveText(`${copyLabel === 'address' ? 'Address' : 'Map link'} copied for ${name}.`);
    await card.getByRole('button', { name: `Show ${name} on map`, exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(map.getByRole('button', { name, exact: true })).toBeFocused();
    await expect(map.getByRole('link', { name: 'Open in Google Maps' })).toHaveAttribute('href', url);
    await map.getByRole('button', { name: 'Close popup' }).click();
    await expect(map.getByRole('link', { name: 'Open in Google Maps' })).toHaveCount(0);
  }
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath(`locations-hub-${width}.png`), fullPage: true });

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  await opener.click();
  await expect(map.getByRole('button', { name: 'Kuwadzana' })).toBeInViewport();
  await dialog.getByRole('button', { name: 'Close map' }).click();
  await expect(opener).toBeFocused();
  await expect(page.locator('body')).not.toHaveAttribute('data-location-requested', 'true');
  expect(state.locationReads).toBe(0);
  expect(state.mutations).toEqual([]);
});

test('location cards and manual copying remain useful when map tiles and clipboard are unavailable', async ({ page }) => {
  const state = await fixture(page);
  await page.route('https://tile.openstreetmap.org/**', route => route.abort('failed'));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Clipboard unavailable'); } } });
  });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Hotspot locations', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Hotspot locations' });
  await expect(dialog.getByText('Map background is unavailable. The location details and Google Maps directions below are still available.', { exact: true })).toBeVisible();
  for (const { name, url, copyLabel, value } of publishedLocations) {
    await expect(dialog.getByRole('link', { name: `Directions to ${name} in Google Maps`, exact: true })).toHaveAttribute('href', url);
    await dialog.getByRole('button', { name: `Copy ${copyLabel} for ${name}`, exact: true }).click();
    const field = dialog.getByRole('textbox', { name: `${name} ${copyLabel}`, exact: true });
    await expect(field).toHaveValue(value);
    await expect(field).toBeFocused();
    expect(await field.evaluate((input: HTMLInputElement) => input.readOnly && input.selectionStart === 0 && input.selectionEnd === input.value.length)).toBe(true);
    await expect(dialog.getByText(`Copy is unavailable. Select the ${copyLabel} below and copy it.`, { exact: true })).toBeVisible();
  }
  expect(state.locationReads).toBe(0);
  expect(state.mutations).toEqual([]);
});

test('Home account shortcuts and connection guidance preserve guest privacy and the compact hotspot welcome', async ({ page }) => {
  const state = await fixture(page); await page.goto('/');
  await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your internet', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('button', { name: 'Recover an existing account', exact: true })).toBeVisible();
  await page.goto('/'); await expect(page.getByRole('button', { name: 'Vouchers paused', exact: true })).toHaveCount(0);
  await page.goto('/'); await page.locator('.pasofi-home-guide > summary').click();
  await expect(page.getByRole('heading', { name: 'Find your hotspot', exact: true })).toBeVisible();
  await page.locator('.pasofi-home-guide').getByRole('button', { name: 'View bundles', exact: true }).click(); await expect(page).toHaveURL(/#bundles$/);
  await page.goto('/connect'); await expect(page.getByRole('heading', { name: 'Connect to PasoFi', exact: true })).toBeVisible();
  await expect(page.locator('.pasofi-home-hero, .pasofi-home-story')).toHaveCount(0);
  const voucher = page.getByRole('region', { name: 'Have a voucher?' });
  await expect(voucher.getByText('Voucher redemption is currently paused.', { exact: true })).toBeVisible();
  await expect(voucher.getByRole('button', { name: 'Redeem voucher' })).toHaveCount(0);
  await page.goto('/connect#voucher');
  await expect(page.getByRole('heading', { name: 'Vouchers paused', exact: true })).toBeVisible();
  await expect(page.getByText('Voucher redemption is currently paused.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Voucher code', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Use a voucher', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Browse bundles', exact: true }).click();
  await expect(page).toHaveURL(/#bundles$/);
  expect(state.mutations).toEqual([]);
});

test('Home handles an empty published catalogue without inserting promotional prices or offers', async ({ page }) => {
  const state = await fixture(page); state.products = []; await page.goto('/');
  await expect(page.getByText('No bundles are published yet. Check back when PasoFi launches.', { exact: true })).toBeVisible();
  await expect(page.locator('.pf-bundle-card')).toHaveCount(0);
  await expect(page.locator('.pasofi-home-hero')).not.toContainText('$');
  await page.getByRole('button', { name: 'See all bundles', exact: true }).click(); await expect(page).toHaveURL(/#bundles$/);
  expect(state.mutations).toEqual([]);
});

test('Home stays visible for signed-in customers and usage has its own route', async ({ page }) => {
  const state = await fixture(page);
  let sessionReads = 0;
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await page.route('**/api/session', route => { sessionReads++; return json(route, { customerId: id, guest: false }); });
  await page.route('**/api/access', route => json(route, { customerId: id, entitlements: [], nextOffset: null }));
  await page.goto('/');
  const hero = page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true });
  await expect(hero).toBeVisible();
  await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(page).toHaveURL(/#usage$/);
  await expect(page.getByRole('heading', { name: 'Your internet', exact: true })).toBeVisible();
  await expect.poll(() => sessionReads).toBeGreaterThan(0);
  await page.goBack();
  await expect(hero).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL(/#usage$/);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Home', exact: true }).click();
  await expect(hero).toBeVisible();
  expect(state.mutations).toEqual([]);
});

test('the Account icon leaves a saved checkout and cash reference pending until selected', async ({ page }) => {
  const state = await fixture(page);
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await page.addInitScript(id => {
    const prefix = 'pamofi.operation:customer:' + id;
    sessionStorage.setItem(prefix + ':purchase-details', JSON.stringify({ payload: JSON.stringify({ bundleId: 'flex' }) }));
    sessionStorage.setItem(prefix + ':receipt-pairing', JSON.stringify({ payload: JSON.stringify({ bundleId: 'flex', siteId: 'fixture' }) }));
  }, id);
  await page.route(url => url.pathname === '/api/session', route => json(route, { customerId: id, guest: false }));
  await page.goto('/');
  await page.getByRole('banner').getByRole('button', { name: 'Your account', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Account & devices', exact: true }).click();
  await expect(page).toHaveURL(/#account$/);
  await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume checkout', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume cash purchase', exact: true })).toBeVisible();
  expect(state.mutations).toEqual([]);
});

for (const width of [390, 1280]) test(`Home scrolls beneath the stationary header at ${width}px`, async ({ page }) => {
  const state = await fixture(page);
  state.products = Array.from({ length: 6 }, (_, index) => ({ ...product, id: `test-bundle-${index}` }));
  await page.setViewportSize({ width, height: 580 });
  await page.goto('/');
  await expect(page.getByRole('article')).toHaveCount(6);
  expect(await page.evaluate(() => document.documentElement.clientWidth)).toBe(width);

  const header = page.getByRole('banner');
  const initialHeader = await header.boundingBox();
  expect(initialHeader?.y).toBe(0);
  await page.mouse.move(width / 2, 240);
  await page.mouse.wheel(0, 240);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await page.keyboard.press('Home');
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  for (const scrollTop of [360, 150]) {
    await page.evaluate(top => window.scrollTo(0, top), scrollTop);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scrollTop);
    expect(await header.boundingBox()).toEqual(initialHeader);
    expect(await page.evaluate(() => {
      const hero = document.querySelector('.pasofi-home-hero')!.getBoundingClientRect();
      // From desktop width the main navigation sits inside the header bar.
      return hero.top < 0 && Boolean(document.elementFromPoint(window.innerWidth / 2, 10)?.closest('.pf-header, .pf-navigation'));
    })).toBe(true);
  }
  await page.getByRole('button', { name: 'Your account', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'Your account' });
  await expect(menu).toBeInViewport({ ratio: 1 });
  await menu.getByRole('menuitem', { name: 'Check usage', exact: true }).click();
  await expect(page).toHaveURL(/#usage$/);
  await expect(header).toBeInViewport({ ratio: 1 });
});

for (const width of [390, 1000, 1440]) test(`header and main navigation keep their shared scroll placement at ${width}px`, async ({ page }, testInfo) => {
  const state = await fixture(page);
  state.products = Array.from({ length: 6 }, (_, index) => ({ ...product, id: `scroll-bundle-${index}` }));
  await page.setViewportSize({ width, height: 580 });
  await page.goto('/');
  await expect(page.getByRole('article')).toHaveCount(6);
  const header = page.getByRole('banner');
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });

  if (width >= 1000) {
    // One banner owns the desktop controls, so asynchronous scrolling cannot
    // anchor the links to a separate viewport-fixed layer.
    await expect(header.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  }
  await page.mouse.move(width / 2, 240);
  const positions: number[] = [];
  for (const delta of [420, 900, -650, 1200, -1800]) {
    const [samples] = await Promise.all([
      page.evaluate(async () => {
        const values = [];
        for (let frame = 0; frame < 10; frame++) {
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
          const banner = document.querySelector('header')!.getBoundingClientRect();
          const nav = document.querySelector('nav[aria-label="Main navigation"]')!;
          const box = nav.getBoundingClientRect();
          const buttons = Array.from(nav.querySelectorAll('button'));
          values.push({ scrollY, headerTop: banner.top, headerBottom: banner.bottom,
            navTop: box.top, navBottom: box.bottom, viewportHeight: innerHeight,
            sharedScrollAnchor: (nav as HTMLElement).offsetParent === document.querySelector('header'),
            controlsReachable: buttons.every(button => {
              const control = button.getBoundingClientRect();
              return control.width >= 44 && control.height >= 44
                && document.elementFromPoint(control.x + control.width / 2, control.y + control.height / 2)?.closest('button') === button;
            }), overflow: document.documentElement.scrollWidth > innerWidth });
        }
        return values;
      }),
      page.mouse.wheel(0, delta),
    ]);
    for (const sample of samples) {
      positions.push(sample.scrollY);
      expect(Math.abs(sample.headerTop)).toBeLessThanOrEqual(1);
      expect(sample.controlsReachable).toBe(true);
      expect(sample.overflow).toBe(false);
      if (width >= 1000) {
        expect(sample.sharedScrollAnchor).toBe(true);
        expect(Math.abs(sample.navTop - sample.headerTop)).toBeLessThanOrEqual(1);
        expect(Math.abs(sample.navBottom - sample.headerBottom)).toBeLessThanOrEqual(1);
      } else {
        expect(Math.abs(sample.navBottom - sample.viewportHeight)).toBeLessThanOrEqual(1);
        expect(sample.navTop).toBeGreaterThan(sample.headerBottom);
      }
    }
  }
  expect(Math.max(...positions) - Math.min(...positions)).toBeGreaterThan(200);
  const skip = page.getByRole('link', { name: 'Skip to main content' });
  await skip.focus();
  await expect(skip).toBeInViewport({ ratio: 1 });
  expect(await skip.evaluate(link => {
    const box = link.getBoundingClientRect();
    return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('a') === link;
  })).toBe(true);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
  if (width < 1000) {
    await page.keyboard.press('Tab');
    const home = navigation.getByRole('button', { name: 'Home', exact: true });
    await home.focus();
    expect(await home.evaluate(button => {
      const style = getComputedStyle(button), background = getComputedStyle(button.closest('nav')!).backgroundColor;
      const luminance = (color: string) => {
        const channels = color.match(/[\d.]+/g)!.slice(0, 3).map(value => {
          const channel = Number(value) / 255;
          return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
        });
        return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
      };
      const values = [luminance(style.outlineColor), luminance(background)].sort((a, b) => b - a);
      return button.matches(':focus-visible') && parseFloat(style.outlineWidth) >= 2
        && (values[0] + .05) / (values[1] + .05) >= 3;
    }), 'phone bottom navigation retains a visible focus indicator on its light surface').toBe(true);
  }
  await page.getByRole('button', { name: 'Your account', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'Your account' });
  await expect(menu).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  for (const [label, hash] of [['Bundles', 'bundles'], ['History', 'history'], ['Account', 'account'], ['Home', 'home']]) {
    await navigation.getByRole('button', { name: label, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`#${hash}$`));
    await expect(header).toBeInViewport({ ratio: 1 });
    await expect(navigation).toBeInViewport({ ratio: 1 });
    await expect(navigation.getByRole('button', { name: label, exact: true })).toHaveAttribute('aria-current', 'page');
  }
  expect(state.mutations).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath(`shared-header-${width}.png`) });
});
