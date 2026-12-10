import { test, expect, type Route } from '@playwright/test';

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

for (const width of [320, 375, 640, 1440]) test(`the Onesa lockup reads "onesa pasofi" on one line with one name at ${width}px`, async ({ page }) => {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: false, receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false });
    if (path === '/api/bundles') return json(route, { products: [], candidate: false });
    return json(route, { error: 'not_authenticated' }, 401);
  });
  await page.setViewportSize({ width, height: 800 }); await page.goto('/');
  const home = page.getByRole('banner').getByRole('link', { name: 'Onesa PasoFi', exact: true });
  await expect(home).toBeVisible(); await expect(home.locator('.pf-lockup')).toHaveText('onesa pasofi');
  await expect(home.locator('.pf-lockup')).toHaveAttribute('aria-hidden', 'true');
  const box = await home.boundingBox(); expect(box!.height).toBeGreaterThanOrEqual(44);
  const metrics = await home.evaluate(link => {
    const word = link.querySelector('.pf-lockup-word')!, product = link.querySelector('.pf-lockup-product')!, mark = link.querySelector('.pf-lockup-mark')!;
    const size = (element: Element) => parseFloat(getComputedStyle(element).fontSize), rect = (element: Element) => element.getBoundingClientRect();
    // An empty inline-block appended to a run sits on that run's baseline.
    const baseline = (element: Element) => { const probe = document.createElement('span'); probe.style.cssText = 'display:inline-block;width:0;height:0'; element.append(probe); const y = probe.getBoundingClientRect().bottom; probe.remove(); return y; };
    return { ratio: size(product) / size(word), weight: getComputedStyle(word).fontWeight, baselineGap: Math.abs(baseline(word) - baseline(product)),
      markCentre: Math.abs((rect(mark).top + rect(mark).bottom) / 2 - (rect(word).top + rect(word).bottom) / 2),
      oneLine: rect(product).top < rect(word).bottom && rect(product).left > rect(word).right,
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth };
  });
  expect(metrics.ratio).toBeGreaterThanOrEqual(0.4); expect(metrics.ratio).toBeLessThanOrEqual(0.45);
  expect(metrics.weight).toBe('800'); expect(metrics.baselineGap).toBeLessThanOrEqual(1); expect(metrics.markCentre).toBeLessThanOrEqual(3);
  expect(metrics.oneLine).toBe(true); expect(metrics.overflow).toBe(false);
  await expect(page.locator('.pf-footer').getByRole('img', { name: 'Onesa PasoFi', exact: true })).toBeVisible();
  await expect(page.getByText('An Onesa Mobile product')).toHaveCount(0);
});
