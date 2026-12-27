import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { build, preview } from 'vite';
import { downloadStatus, publicDownloadUrl } from '../src/downloadLinks';

test('only public release destinations for the selected platform become download links', () => {
  expect(publicDownloadUrl('ios', undefined)).toBeUndefined();
  expect(publicDownloadUrl('android', '')).toBeUndefined();
  const android = 'https://play.google.com/store/apps/details?id=onesa.pasofi';
  const apple = 'https://apps.apple.com/zw/app/example/id123456789';
  const beta = 'https://testflight.apple.com/join/Ab12Cd34';
  expect(publicDownloadUrl('android', android)).toBe(android);
  expect(publicDownloadUrl('ios', apple)).toBe(apple);
  expect(publicDownloadUrl('ios', beta)).toBe(beta);
  expect(publicDownloadUrl('android', 'https://play.google.com/store/apps/details?id=com.onesa.pasofi')).toBeUndefined();
  for (const path of ['/app/id6840019764', '/zw/app/pasofi/id6840019764/', '/app/pasofi/id06840019764']) {
    expect(publicDownloadUrl('ios', 'https://apps.apple.com' + path)).toBeUndefined();
  }
  for (const url of [apple.replace('apps.apple.com', 'example.com'), 'javascript:alert(1)',
    'https://example.com/app.apk', apple.replace('https:', 'http:'), apple + '?redirect=example.com',
    apple.replace('apps.apple.com', 'name:pass@apps.apple.com'), beta + '/extra']) {
    expect(publicDownloadUrl('ios', url)).toBeUndefined();
  }
  expect(publicDownloadUrl('android', android + '.different')).toBeUndefined();
  expect(publicDownloadUrl('android', beta)).toBeUndefined();
});

test('both platforms are visible without inactive download links on phones', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.route('**/api/**', route => route.fulfill({ status: 503, body: '{}' }));
  await page.goto('/');
  const section = page.getByRole('region', { name: 'Mobile apps' });
  await expect(section.getByText('iOS', { exact: true })).toBeVisible();
  await expect(section.getByText('Android', { exact: true })).toBeVisible();
  await expect(section.getByText('Available soon')).toHaveCount(2);
  await expect(section.getByRole('link')).toHaveCount(0);
  expect(await section.locator('img').evaluateAll(images => images.every(image => image.complete && image.naturalWidth > 0))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('direct Android downloads require a versioned file, first-party source and verified digest', () => {
  const digest = 'a'.repeat(64);
  expect(downloadStatus(undefined)).toBe('unavailable');
  expect(downloadStatus('https://play.google.com/store/apps/details')).toBe('play');
  const firstParty = 'https://pasofi.mobile.onesa.eu/downloads/pasofi-1.0.0.apk';
  const hotspot = 'https://hotspot.pasofi.mobile.onesa.eu/downloads/pasofi-1.0.0.apk';
  const release = 'https://github.com/DruHustle/pasofi/releases/download/mobile-v1.0.0/pasofi-1.0.0.apk';
  for (const url of [firstParty, hotspot, release]) {
    expect(publicDownloadUrl('android', url, digest)).toBe(url);
    expect(downloadStatus(url)).toBe('apk');
    expect(publicDownloadUrl('android', url)).toBeUndefined();
    expect(publicDownloadUrl('android', url, 'unverified')).toBeUndefined();
    expect(publicDownloadUrl('ios', url, digest)).toBeUndefined();
  }
  for (const url of [firstParty.replace('pasofi.mobile.onesa.eu', 'unrelated.example'),
    release.replace('/DruHustle/', '/untrusted/'), release.replace('/pasofi/', '/other-repo/'),
    release.replace('/download/', '/edit/'), firstParty.replace('-1.0.0.apk', '-debug.apk'),
    firstParty + '?redirect=other', firstParty.replace('/downloads/', '/uploads/'),
    hotspot.replace('.onesa.eu', '.onesa.eu.example'), hotspot.replace('hotspot.', 'hotspot-'), hotspot.replace('hotspot.', 'other.'),
    hotspot.replace('/downloads/', '/'), hotspot.replace('-1.0.0.apk', '.apk'), hotspot.replace('https:', 'http:')]) {
    expect(publicDownloadUrl('android', url, digest)).toBeUndefined();
  }
});

test('direct navigation lands on both platform choices and allows scrolling away', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 756 });
  await page.route('**/api/**', route => route.fulfill({ status: 503, body: '{}' }));
  await page.goto('/#mobile-apps-title');
  const region = page.getByRole('region', { name: 'Mobile apps' });
  await expect(region.getByText('iOS', { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(region.getByText('Android', { exact: true })).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => {
    const delayed = document.createElement('div');
    delayed.id = 'deferred-content-test';
    delayed.style.height = '1400px';
    document.querySelector('main')!.append(delayed);
  });
  await expect(region).toBeInViewport({ ratio: 1 });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home');
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await page.evaluate(() => { document.getElementById('deferred-content-test')!.style.height = '1800px'; });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

// Only the portal's own host opens before the phone is online; the website's host does not.
for (const [host, android] of [['hotspot.pasofi.mobile.onesa.eu', 'Download signed APK'], ['pasofi.mobile.onesa.eu', 'Works once you’re online']] as const) {
test(`the Wi-Fi portal says what needs internet first, with the Android file on ${host}`, async ({ page }) => {
  const root = fileURLToPath(new URL('..', import.meta.url)), outDir = await mkdtemp(join(tmpdir(), 'pasofi-hotspot-downloads-'));
  const apk = `https://${host}/downloads/pasofi-1.0.0.apk`, beta = 'https://testflight.apple.com/join/Ab12Cd34';
  const settings: Record<string, string> = { VITE_PASOFI_HOTSPOT_PORTAL: '1', VITE_ONESA_PASOFI_IOS_DOWNLOAD_URL: beta, VITE_ONESA_PASOFI_ANDROID_DOWNLOAD_URL: apk, VITE_ONESA_PASOFI_ANDROID_APK_SHA256: 'a'.repeat(64) };
  const before = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  let server: Awaited<ReturnType<typeof preview>> | undefined;
  try {
    Object.assign(process.env, settings);
    try { await build({ root, logLevel: 'error', build: { outDir } }); }
    finally { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    server = await preview({ root, configFile: false, logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
    const address = server.httpServer.address();
    if (!address || typeof address === 'string') throw Error('Expected isolated loopback preview');
    await page.setViewportSize({ width: 360, height: 740 });
    await page.route('**/portal-api/**', route => route.fulfill({ status: 503, body: '{}' }));
    await page.goto('http://127.0.0.1:' + address.port + '/connect');
    const links = page.getByRole('region', { name: 'Mobile apps' }).getByRole('link');
    await expect(links).toHaveText(['iOSWorks once you’re online', `Android${android}`]);
    expect(await links.evaluateAll(items => items.map(item => (item as HTMLAnchorElement).href))).toEqual([beta, apk]);
  } finally { await server?.close(); await rm(outDir, { recursive: true, force: true }); }
});
}
