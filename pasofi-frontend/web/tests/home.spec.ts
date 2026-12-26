import { test, expect, type Locator, type Page, type Route } from '@playwright/test';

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
  await expect(page.locator('.pf-bundle-card h3')).toHaveText('75 GB');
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

async function zoomOutAndSettle(map: Locator) {
  const pins = map.getByRole('button', { name: /^(Kuwadzana|Lawfield Farm)$/ });
  await expect(pins).toHaveCount(2);
  const separation = () => pins.evaluateAll(elements => {
    if (elements.length !== 2) return Number.POSITIVE_INFINITY;
    const [first, second] = elements.map(element => element.getBoundingClientRect());
    if (!first.width || !first.height || !second.width || !second.height) return Number.POSITIVE_INFINITY;
    return Math.abs(first.x + first.width / 2 - second.x - second.width / 2);
  });
  const before = await separation();
  expect(Number.isFinite(before) && before > 0).toBe(true);
  await map.getByRole('button', { name: 'Zoom out', exact: true }).click();
  // Leaflet starts zoom on a later frame: first observe the real zoom result.
  await expect.poll(separation).toBeLessThan(before * 0.75);
  await expect.poll(() => map.evaluate(canvas =>
    !canvas.matches('.leaflet-zoom-anim, .leaflet-pan-anim') && !canvas.querySelector('.leaflet-zoom-anim, .leaflet-pan-anim'))).toBe(true);
}

async function expectSettledLocationPopup(map: Locator, manual = false) {
  await expect.poll(() => map.evaluate((canvas, manual) => {
    const popup = canvas.querySelector<HTMLElement>('.leaflet-popup:not([aria-hidden="true"])');
    const scroller = popup?.querySelector<HTMLElement>('.leaflet-popup-content');
    const details = popup?.querySelector<HTMLElement>('[class$="location-details"]');
    if (!popup || !scroller || !details) return { present: false };
    const inside = (child: DOMRect, parent: DOMRect) => child.left >= parent.left && child.right <= parent.right && child.top >= parent.top && child.bottom <= parent.bottom;
    const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    const frame = canvas.getBoundingClientRect(), content = scroller.getBoundingClientRect();
    const zoom = Array.from(canvas.querySelectorAll('.leaflet-control-zoom a'), element => element.getBoundingClientRect());
    const targets = manual
      ? [details.querySelector('input'), popup.querySelector('.leaflet-popup-close-button')]
      : [details.querySelector('h2,h3'), details.querySelector('p'), ...details.querySelectorAll('a,button,[role="status"]'), popup.querySelector('.leaflet-popup-close-button')];
    const edgesOutside = (child: DOMRect, parent: DOMRect) => [
      ...(child.left < parent.left ? ['left'] : []), ...(child.right > parent.right ? ['right'] : []),
      ...(child.top < parent.top ? ['top'] : []), ...(child.bottom > parent.bottom ? ['bottom'] : []),
    ];
    const rect = (bounds: DOMRect) => ({ left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom });
    const clippedControls = targets.map(element => {
      const bounds = element?.getBoundingClientRect();
      const outsideMap = bounds ? edgesOutside(bounds, frame) : ['missing'];
      const outsideScroller = bounds && details.contains(element) ? edgesOutside(bounds, content) : [];
      if (!outsideMap.length && !outsideScroller.length) return null;
      return {
        tag: element?.tagName.toLowerCase() ?? 'missing', role: element?.getAttribute('role') ?? null,
        rect: bounds ? rect(bounds) : null, map: rect(frame), scroller: rect(content), outsideMap, outsideScroller,
        scrollTop: scroller.scrollTop, clientHeight: scroller.clientHeight, scrollHeight: scroller.scrollHeight,
      };
    }).filter(Boolean);
    return {
      present: true,
      opaque: getComputedStyle(popup).opacity === '1',
      stationary: !canvas.matches('.leaflet-zoom-anim, .leaflet-pan-anim') && !canvas.querySelector('.leaflet-zoom-anim, .leaflet-pan-anim'),
      canvasUnscrolled: canvas.scrollTop === 0 && canvas.scrollLeft === 0,
      popupContained: inside(popup.getBoundingClientRect(), frame),
      controlsVisible: targets.every(element => element && inside(element.getBoundingClientRect(), frame)
        && (!details.contains(element) || inside(element.getBoundingClientRect(), content))),
      controlsUnoccluded: targets.every(element => element && zoom.every(control => !overlaps(element.getBoundingClientRect(), control))),
      clippedControls,
    };
  }, manual), { message: 'Selected location is settled, fully visible, and clear of the zoom controls' }).toEqual({
    present: true, opaque: true, stationary: true, canvasUnscrolled: true,
    popupContained: true, controlsVisible: true, controlsUnoccluded: true, clippedControls: [],
  });
}

test('a pin selected before the zoom frame keeps its actions visible after zooming', async ({ page }, testInfo) => {
  const state = await fixture(page);
  await page.setViewportSize({ width: 320, height: 760 });
  await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({
    contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/X7sAAAAASUVORK5CYII=', 'base64'),
  }));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { document.body.dataset.copiedLocation = text; } } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Hotspot locations', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Hotspot locations' });
  const map = dialog.getByRole('region', { name: 'Hotspot map' });
  await expect(map.getByRole('button', { name: 'Lawfield Farm', exact: true })).toBeInViewport();
  const zoomOut = map.getByRole('button', { name: 'Zoom out', exact: true });
  await zoomOut.evaluate(control => {
    const pin = control.closest('[aria-label="Hotspot map"]')!.querySelector<HTMLElement>('[aria-label="Lawfield Farm"]')!;
    // Queue the actual pin keyboard handler in the zoom click task, before Leaflet's next frame.
    control.addEventListener('click', () => {
      pin.focus({ preventScroll: true });
      pin.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
    }, { once: true });
  });
  await zoomOut.click();
  const copy = map.getByRole('button', { name: 'Copy Address for Lawfield Farm (map link)', exact: true });
  await copy.focus(); await copy.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-copied-location', 'https://maps.app.goo.gl/zmJ7f3DXCnHj58T86');
  await expectSettledLocationPopup(map);
  await expect(copy).toBeFocused();
  await dialog.screenshot({ path: testInfo.outputPath('rapid-zoom-pin-320.png') });
  await copy.press('Escape');
  await expect(map.locator('.pasofi-location-details')).toHaveCount(0);
  await expect(map.getByRole('button', { name: 'Lawfield Farm', exact: true })).toBeFocused();
  expect(state.locationReads).toBe(0); expect(state.mutations).toEqual([]);
});

for (const [width, height] of [[320, 760], [320, 640], [390, 760], [1280, 760]]) test('Home opens pin actions without a duplicate location list at ' + width + 'px' + (height === 640 ? ' with 640px height' : ''), async ({ page }, testInfo) => {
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
  await page.setViewportSize({ width, height });
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Quick actions' }).getByRole('button')).toHaveText(['Redeem voucher', 'Hotspot locations', 'Check usage', 'Get help']);
  await expect(page.getByRole('heading', { name: 'Find Wi-Fi', exact: true })).toHaveCount(0);
  await expect(page.getByRole('list', { name: 'PasoFi locations' })).toHaveCount(0);
  expect(tileRequests).toBe(0);

  const opener = page.getByRole('button', { name: 'Hotspot locations', exact: true });
  await opener.click();
  const dialog = page.getByRole('dialog', { name: 'Hotspot locations' });
  const map = dialog.getByRole('region', { name: 'Hotspot map' });
  await expect(map).toBeVisible();
  await expect(dialog.getByText('Select a pin for location details and directions. Ask the local agent about opening hours and current Wi-Fi availability.', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Show all locations', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Close map' })).toBeFocused();
  await expect(dialog.getByRole('link', { name: 'OpenStreetMap contributors' })).toBeVisible();
  await expect.poll(() => tileRequests).toBeGreaterThan(0);
  await expect.poll(() => map.locator('img.leaflet-tile-loaded').count()).toBeGreaterThan(0);
  await expect(dialog.getByRole('list', { name: 'PasoFi locations' })).toHaveCount(0);
  await expect(dialog.getByRole('combobox')).toHaveCount(0);
  await expect(dialog.locator('.pasofi-location-details')).toHaveCount(0);
  for (const control of await map.locator('.leaflet-control-zoom a').all()) {
    const box = await control.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(44); expect(box!.height).toBeGreaterThanOrEqual(44);
  }

  // Both button keys expose one place's actions inside its pin popup.
  for (const { name, url, copyLabel, value } of publishedLocations) {
    if (name === 'Lawfield Farm') {
      await zoomOutAndSettle(map);
    }
    const pin = map.getByRole('button', { name, exact: true });
    await expect(pin).toBeInViewport();
    await pin.focus();
    await pin.press(name === 'Kuwadzana' ? 'Enter' : 'Space');
    const details = map.locator('.pasofi-location-details');
    await expect(details).toHaveCount(1);
    await expect(details.getByRole('heading', { name, exact: true })).toBeFocused();
    await expect(details.getByText(copyLabel === 'address' ? value : 'Use the published map pin to find this location.', { exact: true })).toHaveCount(0);
    const directions = details.getByRole('link', { name: 'Get Directions to ' + name + ' in Google Maps', exact: true });
    await expect(directions).toHaveText('Get Directions');
    await expect.poll(() => directions.locator('img').evaluate(element => {
      const image = element as HTMLImageElement;
      const source = new URL(image.currentSrc || image.src);
      return {
        loaded: image.complete && image.naturalWidth > 0 && image.naturalHeight > 0,
        sameOrigin: source.origin === location.origin && source.protocol === location.protocol,
        inline: source.protocol === 'data:',
      };
    })).toEqual({ loaded: true, sameOrigin: true, inline: false });
    await expect(directions).toHaveAttribute('href', url);
    await expect(directions).toHaveAttribute('target', '_blank');
    await expect(directions).toHaveAttribute('rel', 'noopener noreferrer');
    const copy = details.getByRole('button', { name: 'Copy Address for ' + name + (copyLabel === 'address' ? '' : ' (map link)'), exact: true });
    const chat = details.getByRole('link', { name: 'Contact Agent on WhatsApp', exact: true });
    await expect(chat).toHaveAttribute('href', 'https://wa.me/263715092221');
    await expect(chat).toHaveAttribute('target', '_blank');
    await expect(chat).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(chat).toHaveText('Contact Agent');
    await expect(chat.locator('svg')).toHaveAttribute('aria-hidden', 'true');
    const rows = details.locator('.pasofi-location-actions');
    await expect(rows.locator('a,button')).toHaveText(['Contact Agent', 'Copy Address', 'Get Directions']);
    await expect(rows).not.toContainText('+263');
    await page.keyboard.press('Tab'); await expect(chat).toBeFocused();
    await page.keyboard.press('Tab'); await expect(copy).toBeFocused();
    await page.keyboard.press('Tab'); await expect(directions).toBeFocused();
    const rowGeometry = await rows.evaluate(element => ({
      width: element.getBoundingClientRect().width,
      closeBottom: element.closest('.leaflet-popup')!.querySelector('.leaflet-popup-close-button')!.getBoundingClientRect().bottom,
      boxes: Array.from(element.querySelectorAll('a,button'), action => {
        const box = action.getBoundingClientRect();
        const typography = getComputedStyle(action.querySelector('span')!);
        const icon = action.querySelector(':scope > svg, :scope > img');
        const iconBox = icon?.getBoundingClientRect();
        return {
          width: box.width, height: box.height, top: box.top, bottom: box.bottom,
          typography: { family: typography.fontFamily, size: typography.fontSize, weight: typography.fontWeight, lineHeight: typography.lineHeight, color: typography.color },
          icon: { width: Number(iconBox?.width.toFixed(2)), height: Number(iconBox?.height.toFixed(2)), hidden: icon?.getAttribute('aria-hidden') },
        };
      }),
    }));
    expect(rowGeometry.boxes[0].top).toBeGreaterThanOrEqual(rowGeometry.closeBottom);
    let previousBottom = Number.NEGATIVE_INFINITY;
    for (const box of rowGeometry.boxes) {
      // Normalize transform precision while retaining the compact popup target size.
      expect(Number(box.height.toFixed(2))).toBeGreaterThanOrEqual(36); expect(Number(box.width.toFixed(2))).toBeGreaterThanOrEqual(44);
      expect(box.typography).toEqual(rowGeometry.boxes[0].typography);
      expect(box.icon).toEqual({ width: 16, height: 16, hidden: 'true' });
      expect(Number(box.width.toFixed(2))).toBe(Number(rowGeometry.width.toFixed(2)));
      expect(box.top).toBeGreaterThanOrEqual(previousBottom); previousBottom = box.bottom;
    }
    await copy.focus();
    await copy.press('Enter');
    await expect(page.locator('body')).toHaveAttribute('data-copied-location', value);
    await expect(details.getByRole('status')).toHaveText((copyLabel === 'address' ? 'Address' : 'Map link') + ' copied.');
    await expect(copy).toBeFocused();
    await expectSettledLocationPopup(map);
    await dialog.screenshot({ path: testInfo.outputPath('location-pin-' + width + '-' + name.replaceAll(' ', '-') + '.png') });
    await copy.press('Escape');
    await expect(details).toHaveCount(0);
    await expect(map.getByRole('link', { name: 'Get Directions to ' + name + ' in Google Maps', exact: true })).toHaveCount(0);
    await expect(pin).toBeFocused();
    await expect(dialog).toBeVisible();
    await pin.press('Enter');
    const close = map.getByRole('button', { name: 'Close popup' });
    await close.focus();
    await close.press(name === 'Kuwadzana' ? 'Space' : 'Escape');
    await expect(details).toHaveCount(0);
    await expect(pin).toBeFocused();
    await expect(dialog).toBeVisible();
  }
  await expect(map.locator('.leaflet-popup, .leaflet-pan-anim, .leaflet-zoom-anim')).toHaveCount(0);
  for (const { name } of publishedLocations) await expect(map.getByRole('button', { name, exact: true })).toBeInViewport();
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await dialog.screenshot({ path: testInfo.outputPath('locations-hub-' + width + '.png') });

  await dialog.getByRole('button', { name: 'Close map' }).focus();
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

test('pin actions and selected manual copying work when map tiles and clipboard are unavailable', async ({ page }, testInfo) => {
  const state = await fixture(page);
  await page.route('https://tile.openstreetmap.org/**', route => route.abort('failed'));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Clipboard unavailable'); } } });
  });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Hotspot locations', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Hotspot locations' });
  const map = dialog.getByRole('region', { name: 'Hotspot map' });
  await expect(dialog.getByText('Map background is unavailable. Select a pin for its location details and directions.', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('combobox')).toHaveCount(0);
  await expect(dialog.getByRole('list', { name: 'PasoFi locations' })).toHaveCount(0);
  for (const { name, url, copyLabel, value } of publishedLocations) {
    if (name === 'Lawfield Farm') {
      await zoomOutAndSettle(map);
    }
    await expect(map.getByRole('button', { name, exact: true })).toBeInViewport();
    await map.getByRole('button', { name, exact: true }).click();
    await expect(map.getByRole('link', { name: 'Get Directions to ' + name + ' in Google Maps', exact: true })).toHaveAttribute('href', url);
    const copy = map.getByRole('button', { name: 'Copy Address for ' + name + (copyLabel === 'address' ? '' : ' (map link)'), exact: true });
    await copy.click();
    const field = map.getByRole('textbox', { name: name + ' ' + copyLabel, exact: true });
    await expect(field).toHaveValue(value);
    await expect(field).toBeFocused();
    expect(await field.evaluate((input: HTMLInputElement) => input.readOnly && input.selectionStart === 0 && input.selectionEnd === input.value.length)).toBe(true);
    await expect.poll(() => field.evaluate(input => {
      const field = input.getBoundingClientRect(), map = input.closest('.pasofi-map-canvas')!.getBoundingClientRect();
      return field.top >= map.top && field.bottom <= map.bottom && field.left >= map.left && field.right <= map.right;
    })).toBe(true);
    await expect(map.getByText('Copy is unavailable. Select the ' + copyLabel + ' below and copy it.', { exact: true })).toBeVisible();
    await copy.click();
    await expect(field).toBeFocused();
    await expectSettledLocationPopup(map, true);
    await dialog.screenshot({ path: testInfo.outputPath('location-manual-copy-' + name.replaceAll(' ', '-') + '-320.png') });
    await map.getByRole('button', { name: 'Close popup' }).click();
    await expect(field).toHaveCount(0);
    await expect(map.getByRole('button', { name, exact: true })).toBeFocused();
  }
  expect(state.locationReads).toBe(0);
  expect(state.mutations).toEqual([]);
});

test('a failed map module offers only the selected published location', async ({ page }) => {
  const state = await fixture(page);
  await page.route(/\/(?:src\/HotspotMap\.tsx|assets\/HotspotMap-[^/]+\.js)(?:\?.*)?$/, route => route.abort('failed'));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { document.body.dataset.copiedLocation = text; } } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Hotspot locations', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Hotspot locations' });
  await expect(dialog.getByText('The map could not load. Choose a location for its details and directions.', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('region', { name: 'Hotspot map' })).toHaveCount(0);
  await expect(dialog.getByRole('list', { name: 'PasoFi locations' })).toHaveCount(0);
  await expect(dialog.locator('.pasofi-location-details')).toHaveCount(0);
  for (const { name, url, copyLabel, value } of publishedLocations) {
    await dialog.getByRole('combobox', { name: 'Location', exact: true }).selectOption(name);
    await expect(dialog.locator('.pasofi-location-details')).toHaveCount(1);
    await expect(dialog.getByRole('heading', { level: 3 })).toHaveText(name);
    await expect(dialog.getByRole('link', { name: 'Get Directions to ' + name + ' in Google Maps', exact: true })).toHaveAttribute('href', url);
    await expect(dialog.getByRole('link', { name: 'Contact Agent on WhatsApp', exact: true })).toHaveAttribute('href', 'https://wa.me/263715092221');
    await dialog.getByRole('button', { name: 'Copy Address for ' + name + (copyLabel === 'address' ? '' : ' (map link)'), exact: true }).click();
    await expect(page.locator('body')).toHaveAttribute('data-copied-location', value);
  }
  expect(state.locationReads).toBe(0);
  expect(state.mutations).toEqual([]);
});

test('a late clipboard failure cannot reopen a closed pin or move focus from another location', async ({ page }) => {
  const state = await fixture(page);
  await page.route('https://tile.openstreetmap.org/**', route => route.abort('failed'));
  await page.addInitScript(() => {
    const runtime = window as unknown as { rejectLocationCopy: () => void };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: () => new Promise<void>((_, reject) => {
        runtime.rejectLocationCopy = () => reject(new Error('Delayed clipboard failure'));
      }).finally(() => { document.body.dataset.copySettled = 'true'; }),
    } });
  });
  await page.goto('/');
  const opener = page.getByRole('button', { name: 'Hotspot locations', exact: true });
  await opener.click();
  const dialog = page.getByRole('dialog', { name: 'Hotspot locations' });
  const map = dialog.getByRole('region', { name: 'Hotspot map' });
  await map.getByRole('button', { name: 'Kuwadzana', exact: true }).click();
  await map.getByRole('button', { name: 'Copy Address for Kuwadzana', exact: true }).click();
  await map.getByRole('button', { name: 'Close popup', exact: true }).click();
  await expect(map.locator('.pasofi-location-details')).toHaveCount(0);
  await expect(map.getByRole('button', { name: 'Kuwadzana', exact: true })).toBeFocused();
  await zoomOutAndSettle(map);
  await expect(map.getByRole('button', { name: 'Lawfield Farm', exact: true })).toBeInViewport();
  await map.getByRole('button', { name: 'Lawfield Farm', exact: true }).click();
  await expect(map.getByRole('heading', { name: 'Lawfield Farm', exact: true })).toBeFocused();
  await page.evaluate(() => (window as unknown as { rejectLocationCopy: () => void }).rejectLocationCopy());
  await expect(page.locator('body')).toHaveAttribute('data-copy-settled', 'true');
  await expect(map.getByRole('heading', { name: 'Lawfield Farm', exact: true })).toBeFocused();
  await expect(map.getByRole('textbox')).toHaveCount(0);
  await expect(map.locator('.pasofi-location-details')).toHaveCount(1);
  await page.evaluate(() => { delete document.body.dataset.copySettled; });
  await map.getByRole('button', { name: 'Copy Address for Lawfield Farm (map link)', exact: true }).click();
  await dialog.getByRole('button', { name: 'Close map' }).click();
  await page.evaluate(() => (window as unknown as { rejectLocationCopy: () => void }).rejectLocationCopy());
  await expect(page.locator('body')).toHaveAttribute('data-copy-settled', 'true');
  await expect(opener).toBeFocused();
  await expect(dialog).toHaveCount(0);
  expect(state.mutations).toEqual([]);
});

test('signed-out Help offers the shared WhatsApp chat without submitting customer data', async ({ page }, testInfo) => {
  const state = await fixture(page);
  await page.setViewportSize({ width: 320, height: 760 });
  await page.goto('/#help');
  await expect(page.getByRole('heading', { name: 'Here to help.', exact: true })).toBeVisible();
  const chat = page.getByRole('link', { name: 'Chat on WhatsApp', exact: true });
  await expect(chat).toHaveAttribute('href', 'https://wa.me/263715092221');
  await expect(chat).toHaveAttribute('target', '_blank');
  await expect(chat).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(chat).toHaveText('Chat on WhatsApp');
  await expect(chat.locator('svg')).toHaveAttribute('aria-hidden', 'true');
  await chat.focus();
  await expect(chat).toBeFocused();
  const box = await chat.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44); expect(box!.width).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.locator('.help-chat-contact').screenshot({ path: testInfo.outputPath('help-whatsapp-320.png') });
  expect(state.mutations).toEqual([]);
});

test('Home account shortcuts and connection guidance preserve guest privacy and the compact hotspot welcome', async ({ page }) => {
  const state = await fixture(page); await page.goto('/');
  await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your internet', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'History', exact: true })).toHaveAttribute('aria-current', 'page');
  // A signed-out visitor gets the plain account entries, and nothing about recovery.
  const account = page.getByRole('main');
  await expect(account.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(account.getByRole('link', { name: 'Sign up', exact: true })).toBeVisible();
  await expect(account.getByRole('button', { name: 'Forgot password?', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /recover/i })).toHaveCount(0);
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
  const homeTitle = 'PasoFi Wi-Fi | Hotspot Bundles and Vouchers';
  await expect(page).toHaveTitle(homeTitle);
  await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(page).toHaveURL(/#usage$/);
  await expect(page).toHaveTitle('Your data · PasoFi');
  await expect(page.getByRole('heading', { name: 'Your internet', exact: true })).toBeVisible();
  await expect.poll(() => sessionReads).toBeGreaterThan(0);
  await page.goBack();
  await expect(hero).toBeVisible();
  await expect(page).toHaveTitle(homeTitle);
  await page.goForward();
  await expect(page).toHaveURL(/#usage$/);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Home', exact: true }).click();
  await expect(hero).toBeVisible();
  await expect(page).toHaveTitle(homeTitle);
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
