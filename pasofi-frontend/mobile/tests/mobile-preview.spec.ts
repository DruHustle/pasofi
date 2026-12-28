import { test, expect, type Page } from '@playwright/test';

async function expectTimedBundles(page: Page) {
  const catalogue = page.getByRole('region', { name: 'Find your fit.', exact: true });
  const tabs = catalogue.getByRole('tablist', { name: 'Bundle type', exact: true });
  const fixed = tabs.getByRole('tab', { name: 'Fixed Bundles', exact: true });
  const unlimited = tabs.getByRole('tab', { name: 'Unlimited Bundles', exact: true });
  const preview = await catalogue.evaluate(element => element.classList.contains('pf-catalogue--preview'));
  const filters = catalogue.getByRole('group', { name: 'Bundle duration' });
  const sort = catalogue.getByRole('combobox', { name: 'Sort bundles' });
  const filterLabels = preview ? [] : await filters.getByRole('button').allTextContents();
  const sortOptions = preview ? [] : await sort.locator('option').allTextContents();
  const originalToolbar = preview ? null : await catalogue.locator('.pf-catalogue-toolbar').elementHandle();
  await expect(page.getByRole('heading', { name: 'Find your fit.', exact: true })).toHaveCount(1);
  await expect(page.getByRole('region', { name: 'Unlimited Data', exact: true })).toHaveCount(0);
  await expect(fixed).toHaveAttribute('aria-selected', 'true');
  // Fixed bundles name only the currency under the price, never a price per GB.
  const fixedPrices = catalogue.locator('.pf-bundle-card .pf-bundle-price');
  await expect(fixedPrices.locator(':scope > span')).toHaveText(Array(await fixedPrices.count()).fill('USD'));
  await expect(catalogue.getByText(/\/\s*GB/)).toHaveCount(0);
  const fixedCard = (await catalogue.locator('.pf-bundle-card').first().boundingBox())!;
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
  if (preview) {
    await expect(filters).toHaveCount(0);
    await expect(sort).toHaveCount(0);
  } else {
    await expect(filters).toBeVisible();
    await expect(sort).toBeVisible();
    await expect(filters.getByRole('button')).toHaveText(filterLabels);
    await expect(sort.locator('option')).toHaveText(sortOptions);
    expect(await catalogue.locator('.pf-catalogue-toolbar').evaluate((element, original) => element === original, originalToolbar)).toBe(true);
    await expect(catalogue.getByText('Showing 6 of 6 bundles', { exact: true })).toBeVisible();
  }
  const row = section.getByRole('list', { name: 'Unlimited bundles', exact: true });
  await expect(catalogue.getByText('Buy once. Use it on all your devices, one at a time.', { exact: true })).toBeVisible();
  expect(await row.locator('.pf-bundle-quantity').first().evaluate(quantityStyle)).toEqual(fixedType);
  await expect(row.getByRole('heading')).toHaveText(['30 mins', '1 hour', '5 hours', '1 day', '7 days', '30 days']);
  await expect(row.locator('.pf-bundle-price strong')).toHaveText(['$0.50', '$0.75', '$1.50', '$2.00', '$6.00', '$15.00']);
  await expect(row.locator('.pf-timed-currency')).toHaveText(['USD', 'USD', 'USD', 'USD', 'USD', 'USD']);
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
  if (!preview) {
    const offsets = await row.getByRole('listitem').evaluateAll(cards => cards.map(card => {
      const center = (selector: string) => {
        const bounds = card.querySelector(selector)!.getBoundingClientRect();
        return bounds.top + bounds.height / 2;
      };
      return Math.abs(center('.pf-bundle-quantity') - center('.pf-timed-coming-soon'));
    }));
    expect(offsets.every(offset => offset <= 2)).toBe(true);
  }
  await row.focus(); await expect(row).toBeFocused();
  if (preview && (await page.locator('.mobile-app').count() > 0 || (page.viewportSize()?.width ?? 0) < 700)) {
    expect(await row.evaluate(element => ({
      rows: new Set([...element.children].map(card => Math.round(card.getBoundingClientRect().top))).size,
      scrollable: element.scrollWidth > element.clientWidth,
    }))).toEqual({ rows: 1, scrollable: true });
    await row.scrollIntoViewIfNeeded();
    const bounds = (await row.boundingBox())!;
    const touch = await page.context().newCDPSession(page);
    try {
      await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      const y = bounds.y + bounds.height / 2;
      for (let step = 0; step < 6; step++) {
        const x = bounds.x + bounds.width * (0.8 - step * 0.12);
        await touch.send('Input.dispatchTouchEvent', { type: step === 0 ? 'touchStart' : 'touchMove', touchPoints: [{ x, y }] });
      }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect.poll(() => row.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
    } finally { await touch.detach(); }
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

for (const platform of ['small-phone', 'large-phone', 'wide-phone'] as const) {
  test(`${platform} preview mirrors the website, works offline and cannot start a purchase`, async ({ page }, testInfo) => {
    await page.setViewportSize({width: platform === 'small-phone' ? 320 : platform === 'large-phone' ? 390 : 430, height: 780});
    const calls: string[] = [];
    page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) calls.push(request.url()); });
    await page.goto('/');
    await expect(page.getByText('Offline preview')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Quick actions', exact: true }).getByRole('button')).toHaveText(['Connect to Wi-Fi', 'Redeem voucher', 'Check usage', 'Hotspot locations']);
    // "Wi-Fi" never breaks after its hyphen, however narrow the tile is.
    expect(await page.locator('.mobile-quick-actions .mobile-nowrap').evaluate(label => label.getClientRects().length)).toBe(1);
    await expect(page.getByRole('region', { name: 'Find Wi-Fi', exact: true })).toHaveCount(0);
    await expect(page.getByRole('list', { name: 'PasoFi locations', exact: true })).toHaveCount(0);
    const hero = page.locator('.mobile-hero-art img');
    await expect(hero).toHaveJSProperty('complete', true);
    expect(await hero.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    const story = page.getByRole('region', { name: 'More from every connection.', exact: true });
    await expect(story.getByText('Study together, keep work moving, or catch up with someone you love. Choose the bundle that fits your day.', { exact: true })).toBeVisible();
    const studyImage = story.getByRole('img', { name: 'Two adults working together on a laptop at a shared table', exact: true });
    await studyImage.scrollIntoViewIfNeeded();
    await expect(studyImage).toHaveJSProperty('complete', true);
    expect(await studyImage.evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight])).toEqual([1536, 1024]);
    const photo = (await studyImage.boundingBox())!;
    expect(photo.width / photo.height).toBeCloseTo(1.5, 2);
    await story.getByRole('button', { name: 'Compare bundles', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Find your fit.', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'PasoFi home', exact: true }).click();
    await expect(page.locator('.pf-catalogue--preview .pf-bundle-card')).toHaveCount(5);
    await expectTimedBundles(page);
    await page.context().setOffline(true);
    await page.screenshot({path:testInfo.outputPath(`pamofi-${platform}-home.png`),fullPage:true});

    await page.getByRole('button',{name:'Browse bundles'}).click();
    await expect(page.getByRole('heading',{name:'Find your fit.', level: 1})).toBeVisible();
    await expect(page.getByText('Example bundles. Prices and terms are illustrative', { exact: false })).toBeVisible();
    const cards = page.locator('.pf-bundle-card');
    await expect(cards).toHaveCount(5);
    const timedBundles = await expectTimedBundles(page);
    await timedBundles.screenshot({ path: testInfo.outputPath(`timed-bundles-${platform}.png`) });
    await page.getByRole('tab', { name: 'Fixed Bundles', exact: true }).click();
    const filters = page.getByRole('group', { name: 'Bundle duration' });
    expect(await filters.evaluate(row => new Set([...row.children].map(chip => Math.round(chip.getBoundingClientRect().top))).size === 1), 'filters stay on one scrollable line').toBe(true);
    await page.evaluate(() => document.fonts.ready);
    expect(await filters.evaluate(row => row.scrollWidth <= row.clientWidth), 'no hidden duration filter').toBe(true);
    expect(await filters.getByRole('button').evaluateAll(items => items.every(item => {
      const { width, height, left, right } = item.getBoundingClientRect();
      return width >= 44 && height >= 44 && left >= 0 && right <= innerWidth && item.scrollWidth <= item.clientWidth;
    })), 'visible controls keep their full touch targets').toBe(true);
    // One brand colour across all bundles, as on the website.
    expect(new Set(await cards.evaluateAll(items => items.map(item => getComputedStyle(item).backgroundColor))).size).toBe(1);
    await filters.getByRole('button', { name: 'Weekly', exact: true }).click();
    await expect(cards).toHaveCount(2);
    await expect(page.locator('.pf-plan-name')).toHaveText(['7 days', '7 days']);
    await filters.getByRole('button', { name: 'Longer', exact: true }).click();
    await expect(page.locator('.pf-plan-name')).toHaveText(['14 days']);
    await filters.getByRole('button', { name: 'Monthly', exact: true }).click();
    await expect(page.locator('.pf-plan-name')).toHaveText(['30 days']);
    await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
    await expect(timedBundles.getByRole('listitem')).toHaveCount(1);
    await expect(timedBundles.getByRole('heading', { name: '30 days', exact: true })).toBeVisible();
    await expect(page.getByText('Showing 1 of 6 bundles', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Fixed Bundles', exact: true }).click();
    await expect(page.locator('.pf-plan-name')).toHaveText(['30 days']);
    await expect(filters.getByRole('button', { name: 'Daily', exact: true })).toHaveCount(1);
    await filters.getByRole('button', { name: 'Daily', exact: true }).click();
    await expect(page.getByText('Showing 0 of 5 bundles', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No bundles match this duration.', exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
    await expect(timedBundles.getByRole('listitem')).toHaveCount(4);
    await expect(filters.getByRole('button', { name: 'Daily', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('tab', { name: 'Fixed Bundles', exact: true }).click();
    await filters.getByRole('button', { name: 'All bundles', exact: true }).click();
    // Same Buy button as the website, but disabled: the preview cannot start a purchase.
    const buy = page.getByRole('button', { name: /^Buy .* \(not available in this preview\)$/ });
    await expect(buy).toHaveCount(5);
    for (const button of await buy.all()) await expect(button).toBeDisabled();
    await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await expect(page.locator('button:enabled').filter({ hasText: /buy|purchase|pay|recover|choose/i })).toHaveCount(0);
    await page.screenshot({path:testInfo.outputPath(`pamofi-${platform}-bundles.png`),fullPage:true});

    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    await nav.getByRole('button', { name: 'History', exact: true }).click();
    await expect(nav.getByRole('button', { name: 'History', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { name: 'Your activity' })).toBeFocused();
    await expect(page.getByText('This offline preview has no purchase or usage records.', { exact: false })).toBeVisible();
    await nav.getByRole('button', { name: 'Account', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeFocused();
    await expect(page.getByRole('link', { name: 'Delete account' })).toHaveAttribute('href', 'https://account.onesa.eu/account/closure');
    await expect(page.getByText('No account is created while you explore.', { exact: false })).toBeVisible();
    const navTargets = await page.locator('.mobile-nav button').evaluateAll(buttons => buttons.map(button => ({ width: button.getBoundingClientRect().width, height: button.getBoundingClientRect().height })));
    expect(navTargets.every(target => target.width >= 44 && target.height >= 44)).toBe(true);
    await page.getByRole('button',{name:'Help',exact:true}).click();
    await page.getByText('Can I buy a bundle in this app?').click();
    await expect(page.getByText('Not yet. This is an offline preview. Payments and Wi-Fi connections are not available.')).toBeVisible();
    await page.getByLabel('Find a quick answer').fill('uploads');
    await expect(page.locator('.mobile-faq details')).toHaveCount(1);
    await page.getByLabel('Find a quick answer').fill('unmatched query');
    await expect(page.getByText('No matching answer.', { exact: false })).toBeVisible();
    await page.getByLabel('Find a quick answer').clear();
    await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(calls).toEqual([]);
    await page.screenshot({path:testInfo.outputPath(`pamofi-${platform}-preview.png`),fullPage:true});
  });
}
