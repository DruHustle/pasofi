import { expect, test } from '@playwright/test';
import { answer, day, goromonzi, kuwadzana, month, openAdmin, openAdminPage, tendai, week } from './admin-fixture';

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

const at = '2026-12-28T13:45:00Z', number = (index: number) => String(index).padStart(12, '0');
const sales = [week, day, month].map((bundle, index) => ({ id: `99999999-9999-4999-8999-${number(index)}`, agentId: tendai.staffId, siteId: kuwadzana.id, siteName: index ? 'Goromonzi Growth Point' : 'Kuwadzana Shops', bundleId: bundle.id, priceMinor: bundle.price_minor,
  commissionMinor: 10, commissionBps: 1000, currency: 'USD', byteLimit: bundle.byte_limit, allowanceType: 'metered', validitySeconds: bundle.validity_seconds, soldAt: at, startBy: at, delivery: ['paper', 'sms', 'card'][index], simulation: false,
  payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: bundle.price_minor, currency: 'USD', confirmedAt: at, confirmedBy: tendai.staffId } }));
const batches = [week, month].map((bundle, index) => ({ id: `88888888-8888-4888-8888-${number(index)}`, label: `7K3${'QR'[index]}`, bundleId: bundle.id, agentId: tendai.staffId, quantity: 500, reason: 'Cards for the weekend market', createdAt: at, createdBy: tendai.staffId,
  priceMinor: bundle.price_minor, currency: 'USD', byteLimit: bundle.byte_limit, allowanceType: 'metered', validitySeconds: bundle.validity_seconds, published: index === 0, counts: { printed: 480, sold: 15, void: 5 } }));
for (const width of [744, 768, 810, 960, 1024, 1080, 1180, 1201]) test(`no button in the sales or the card batches is cut off at ${width} pixels`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 1000 });
  await openAdmin(page, (route, path) => {
    if (path === '/api/staff/users') return answer(route, { users: [{ ...tendai, displayName: 'Tendai Longname Nhamodzenyika' }], nextCursor: null });
    if (path === '/api/staff/sites') return answer(route, { sites: [kuwadzana, goromonzi] });
    if (path === '/api/staff/sales') return answer(route, { sales, hasMore: false, nextOffset: null });
    if (path === '/api/admin/voucher-cards/batches') return answer(route, { batches, nextCursor: null });
    return false;
  }, { voucherCards: true, voucherCardPrinting: true });
  for (const [name, first] of [['Sales', 'View receipt'], ['Voucher cards', 'Print unsold cards']]) {
    await openAdminPage(page, name); await expect(page.locator('.table-scroll').getByRole('button', { name: first }).first()).toBeVisible();
    // A table that is too wide can be moved sideways, but nothing on the page says so.
    expect(await page.locator('.table-scroll button').evaluateAll(buttons => buttons.filter(button => {
      const box = button.getBoundingClientRect(), view = button.closest('.table-scroll')!.getBoundingClientRect(); return box.left < view.left || box.right > view.right;
    }).map(button => button.textContent)), name).toEqual([]);
    await page.screenshot({ path: info.outputPath(`${name.replace(' ', '-')}-${width}.png`) });
  }
});
