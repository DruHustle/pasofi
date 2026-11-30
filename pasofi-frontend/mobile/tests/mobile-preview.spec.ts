import { test, expect, type Page } from '@playwright/test';

async function expectTimedBundles(page: Page) {
  const section = page.getByRole('region', { name: 'Unlimited Data', exact: true });
  const row = section.getByRole('list', { name: 'Upcoming timed bundles', exact: true });
  await expect(section.getByRole('heading', { level: 3 })).toHaveText(['30 min', '1 hour', '5 hours', 'Day', 'Week', 'Month']);
  await expect(section.locator('.pf-timed-duration')).toHaveText(['30 minutes', '1 hour', '5 hours', '24 hours', '7 days', '30 days']);
  await expect(section.getByText('Coming soon', { exact: true })).toHaveCount(6);
  await expect(section.getByText('Timed bundles. Prices to be confirmed.', { exact: true })).toBeVisible();
  await expect(section.getByRole('button')).toHaveCount(0);
  await expect(section.getByRole('link')).toHaveCount(0);
  await row.focus(); await expect(row).toBeFocused();
  expect(await row.evaluate(element => ({
    rows: new Set([...element.children].map(card => Math.round(card.getBoundingClientRect().top))).size,
    scrollable: element.scrollWidth > element.clientWidth,
  }))).toEqual({ rows: 1, scrollable: true });
  const catalogueBox = (await page.locator('.pf-catalogue').boundingBox())!, sectionBox = (await section.boundingBox())!;
  expect(sectionBox.y).toBeGreaterThanOrEqual(catalogueBox.y + catalogueBox.height);
  await row.getByRole('listitem').last().scrollIntoViewIfNeeded();
  await expect.poll(() => row.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
  await expect(row.getByRole('listitem').last()).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await row.evaluate(element => { element.scrollLeft = 0; });
  return section;
}

for (const platform of ['small-phone', 'large-phone', 'wide-phone'] as const) {
  test(`${platform} preview mirrors the website, works offline and cannot start a purchase`, async ({ page }, testInfo) => {
    await page.setViewportSize({width: platform === 'small-phone' ? 320 : platform === 'large-phone' ? 390 : 430, height: 780});
    const calls: string[] = [];
    page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) calls.push(request.url()); });
    await page.goto('/');
    await expect(page.getByText('Offline preview')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Quick actions', exact: true }).getByRole('button')).toHaveText(['Redeem voucher', 'Hotspot locations', 'Check usage', 'Get help']);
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
    const filters = page.getByRole('group', { name: 'Bundle duration' });
    expect(await filters.evaluate(row => row.scrollWidth <= row.clientWidth && new Set([...row.children].map(chip => Math.round(chip.getBoundingClientRect().top))).size === 1), 'filters stay on one line').toBe(true);
    // One brand colour across all bundles, as on the website.
    expect(new Set(await cards.evaluateAll(items => items.map(item => getComputedStyle(item).backgroundColor))).size).toBe(1);
    await filters.getByRole('button', { name: 'Weekly', exact: true }).click();
    await expect(cards).toHaveCount(2);
    await expect(page.locator('.pf-plan-name')).toHaveText(['flex', 'week']);
    await filters.getByRole('button', { name: 'Longer', exact: true }).click();
    await expect(page.locator('.pf-plan-name')).toHaveText(['fortnight']);
    await filters.getByRole('button', { name: 'Monthly', exact: true }).click();
    await expect(page.locator('.pf-plan-name')).toHaveText(['month']);
    await expect(timedBundles.getByRole('listitem')).toHaveCount(6);
    await expect(filters.getByRole('button', { name: 'Daily', exact: true })).toHaveCount(0);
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
    await expect(page.getByRole('link', { name: 'Delete your Onesa account' })).toHaveAttribute('href', 'https://account.onesa.eu/account/closure');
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
