import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { build, preview, type PreviewServer } from 'vite';
import { replayIngestHost } from '../src/replay-config';
import type { Capabilities } from '../src/business';

const fixtureDsn = 'https://' + 'a'.repeat(32) + '@' + replayIngestHost + '/4512541030482000';
const preference = 'pasofi.diagnostic-replays';
const waitForFlush = 1_200;
const root = fileURLToPath(new URL('..', import.meta.url));
const policy = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')).headers
  .flatMap((rule: { headers: Array<{ key: string; value: string }> }) => rule.headers)
  .find((header: { key: string }) => header.key === 'Content-Security-Policy').value;
const capabilities: Capabilities = {
  demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true,
  receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false,
};

let outputDir: string;
let server: PreviewServer;
let origin: string;

test.beforeAll(async () => {
  outputDir = await mkdtemp(join(tmpdir(), 'pasofi-replay-fixture-'));
  const previous = new Map<string, string | undefined>();
  const env = {
    VITE_PASOFI_SENTRY_DSN: fixtureDsn,
    VITE_PASOFI_REPLAY_ENVIRONMENT: 'qa',
    VITE_PASOFI_HOTSPOT_PORTAL: '0',
    VERCEL_ENV: 'preview',
  };
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  try { await build({ root, build: { outDir: outputDir }, logLevel: 'error' }); }
  finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  server = await preview({
    root, configFile: false, build: { outDir: outputDir }, logLevel: 'error', preview: { host: '127.0.0.1', port: 0 },
    plugins: [{
      name: 'pasofi-preview-csp',
      configurePreviewServer(previewServer) {
        previewServer.middlewares.use((_request, response, next) => {
          response.setHeader('Content-Security-Policy', policy);
          next();
        });
      },
    }],
  });
  const address = server.httpServer.address();
  if (!address || typeof address === 'string') throw Error('Replay fixture did not bind to loopback');
  origin = 'http://127.0.0.1:' + address.port;
});

test.afterAll(async () => {
  await server?.close();
  if (outputDir) await rm(outputDir, { force: true, recursive: true });
});

async function fixture(page: Page) {
  const envelopes: string[] = [];
  await page.route('https://**', route => route.abort());
  await page.route('https://' + replayIngestHost + '/api/4512541030482000/envelope/**', async route => {
    envelopes.push(route.request().postData() ?? '');
    await route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': origin }, json: {} });
  });
  await page.route(origin + '/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/capabilities') return route.fulfill({ json: capabilities });
    if (path === '/api/bundles') return route.fulfill({ json: { products: [], candidate: false } });
    if (path === '/api/help') return route.fulfill({ json: { articles: [] } });
    if (path === '/api/session') return route.fulfill({ json: { guest: false, email: 'fixture-profile@example.invalid' } });
    return route.fulfill({ status: 404, json: { error: 'not_found' } });
  });
  return envelopes;
}

test('requires opt-in and sends only masked public replay data under the Vercel CSP', async ({ page }) => {
  const envelopes = await fixture(page);
  await page.goto(origin + '/#privacy');
  const consent = page.getByRole('checkbox', { name: 'Allow diagnostic replays' });
  await expect(consent).not.toBeChecked();
  await page.waitForTimeout(waitForFlush);
  expect(envelopes).toHaveLength(0);
  await consent.check();
  await expect.poll(() => envelopes.length).toBeGreaterThan(0);

  await page.getByRole('button', { name: 'Help', exact: true }).click();
  await page.locator('#help-query').fill('fixture-private-typed-value');
  await page.evaluate(async () => {
    const marker = document.createElement('div');
    marker.id = 'replay-privacy-fixture';
    marker.innerHTML = '<p>fixture-private-visible-text</p><a href="/?probe=fixture-private-query#fixture-private-hash">Details</a>' +
      '<img src="/fixture-private-image"><iframe src="/fixture-private-frame"></iframe>' +
      '<div data-sentry-block><span id="fixture-private-blocked-content">Hidden</span></div>';
    document.querySelector('main')?.append(marker);
    console.info('fixture-private-console');
    await fetch('/api/help?probe=fixture-private-network');
  });
  await expect.poll(() => envelopes.some(body => body.includes('replay-privacy-fixture'))).toBe(true);

  for (const envelope of envelopes) {
    const [, metadataHeader, metadata, recordingHeader, segment, frameData] = envelope.trimEnd().split('\n');
    expect(JSON.parse(metadataHeader).type).toBe('replay_event');
    const event = JSON.parse(metadata);
    expect(event).toMatchObject({ environment: 'qa', urls: [origin + '/'], error_ids: [], trace_ids: [] });
    for (const field of ['user', 'request', 'breadcrumbs', 'extra', 'contexts']) expect(event).not.toHaveProperty(field);
    expect(JSON.parse(recordingHeader)).toMatchObject({
      type: 'replay_recording', length: Buffer.byteLength(segment + '\n' + frameData),
    });
    expect(JSON.parse(segment).segment_id).toBe(event.segment_id);
    for (const frame of JSON.parse(frameData)) {
      if (frame.type === 4) expect(frame.data.href).toBe(origin + '/');
      if (frame.type === 5) expect(frame.data.tag).toBe('options');
    }
    for (const forbidden of ['fixture-private-', '#privacy', '#help']) {
      expect(envelope.includes(forbidden), 'unredacted recording value: ' + forbidden).toBe(false);
    }
  }

  await page.getByRole('button', { name: 'Your account', exact: true }).click();
  await expect(page.getByRole('menu', { name: 'Your account' })).toBeVisible();
  const beforeAccount = envelopes.length;
  await page.getByRole('link', { name: 'Privacy', exact: true }).click();
  await expect(consent).toBeChecked();
  await page.waitForTimeout(waitForFlush);
  expect(envelopes).toHaveLength(beforeAccount);
  await consent.uncheck();
  await page.reload();
  await expect(consent).not.toBeChecked();
  await page.waitForTimeout(waitForFlush);
  expect(envelopes).toHaveLength(beforeAccount);
});

test('refuses private entry URLs and stops before voucher navigation in an opted-in tab', async ({ page }) => {
  const envelopes = await fixture(page);
  await page.addInitScript(key => localStorage.setItem(key, 'on'), preference);
  for (const address of ['/admin', '/connect', '/#receipt', '/#checkout?agentCheckout=fixture-private-link', '/?private=fixture-private-query#home']) {
    await page.goto(origin + address);
    await page.waitForTimeout(waitForFlush);
    expect(envelopes).toHaveLength(0);
  }
  await page.goto(origin + '/#help');
  await expect.poll(() => envelopes.length).toBeGreaterThan(0);
  const beforeVoucher = envelopes.length;
  await page.evaluate(() => { location.hash = 'voucher?code=fixture-private-voucher'; });
  await expect(page.locator('.pf-app')).toHaveAttribute('data-sentry-block', '');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Bundles' }).click();
  await expect(page.locator('.pf-app')).not.toHaveAttribute('data-sentry-block');
  await page.waitForTimeout(waitForFlush);
  expect(envelopes).toHaveLength(beforeVoucher);
});

test('honors browser privacy signals even with an older opt-in', async ({ page }) => {
  const envelopes = await fixture(page);
  await page.addInitScript(key => {
    localStorage.setItem(key, 'on');
    Object.defineProperty(navigator, 'globalPrivacyControl', { value: true });
  }, preference);
  await page.goto(origin + '/#privacy');
  await expect(page.getByRole('heading', { name: 'Privacy information' })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Allow diagnostic replays' })).toHaveCount(0);
  await page.waitForTimeout(waitForFlush);
  expect(envelopes).toHaveLength(0);
});
