import { expect, test } from '@playwright/test';
import { openAdmin } from './admin-fixture';

// Every way an iPad shows a page: upright, on its side, and beside another app.
for (const [width, height] of [[375, 1180], [507, 820], [744, 1133], [820, 1180], [1024, 1366], [1180, 820]]) test(`every administration page fits an iPad at ${width} by ${height}`, async ({ page }, info) => {
  await openAdmin(page); await page.setViewportSize({ width, height });
  const nav = page.locator('.admin-nav'), menu = page.locator('.admin-menu-toggle');
  await expect(nav.locator('.admin-nav-items button').first()).toBeAttached();
  const names = await nav.locator('.admin-nav-items button').allTextContents();
  expect(names.length).toBeGreaterThan(8);
  for (const [index, name] of names.entries()) {
    if (await menu.isVisible()) await menu.click();
    await nav.locator('.admin-nav-items button').nth(index).click();
    await expect(page.locator('.admin-page-head h3')).toBeAttached();
    await page.waitForTimeout(120);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), name).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath(`${index}-${width}.png`) });
  }
});
