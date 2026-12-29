// A working day of an agent who confirms with the phone, started by run.mjs: signs in once with
// password and code, turns the device check on, and on the next day opens a shift with the device
// alone. Sign-in and proof are the real identity service's. The sales service is not part of the
// lab, so its answers come from here; like the real one, it asks identity how old the last proof is.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function staffDeviceJourney({ web, identityDir, webOrigin, identityUrl, databaseUrl, internalSecret, siteId }) {
  const load = async (dir, name) => import(pathToFileURL(createRequire(join(dir, 'package.json')).resolve(name)).href);
  const { chromium, expect } = (await load(web, '@playwright/test')).default;
  const { default: pg } = await load(identityDir, 'pg'), { SignJWT } = await load(identityDir, 'jose');
  const db = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const browser = await chromium.launch({ executablePath: process.env.PAMOFI_CHROME_PATH });
  try {
    const context = await browser.newContext({ baseURL: webOrigin, ignoreHTTPSErrors: true }), page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const phone = await context.newCDPSession(page);
    await phone.send('WebAuthn.enable');
    await phone.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    let looks = 0;
    phone.on('WebAuthn.credentialAsserted', () => { looks++; });

    const shifts = [], posts = [], now = () => new Date().toISOString();
    const lastProof = async request => {
      const token = await new SignJWT({ scope: 'staff:resolve' }).setProtectedHeader({ alg: 'HS256' }).setIssuer('prepaid-access').setSubject('prepaid-access').setAudience('identity')
        .setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(internalSecret));
      const answer = await fetch(identityUrl + '/internal/v1/staff/session', { headers: { cookie: (await request.allHeaders()).cookie, authorization: 'Bearer ' + token } });
      assert.equal(answer.status, 200, 'identity knows this sign-in');
      return Date.now() - Date.parse((await answer.json()).mfaVerifiedAt);
    };
    await page.route('**/api/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname, sites = [{ id: siteId, name: 'Lab hotspot', cashSalesApproved: true, enabled: true, version: '1', kind: 'physical' }];
      const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (/^\/api\/(?:session|onesa\/|staff\/(?:session|onesa|passkey|users|password-reset))/.test(path)) return route.fallback();
      if (path === '/api/capabilities') return json({ demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, inventoryAllocation: true, deliverySms: false, networkAccess: false, mobileCookies: false });
      if (path === '/api/staff/sites' || path === '/api/sites') return json({ sites });
      if (path === '/api/bundles') return json({ products: [], currencies: ['USD'] });
      if (path === '/api/staff/inventory') return json({ inventory: [] });
      if (path === '/api/staff/sales') return json({ sales: [], hasMore: false, nextOffset: null });
      if (path === '/api/staff/cash-refunds') return json({ refunds: [], nextCursor: null });
      if (path === '/api/staff/cash-shifts' && request.method() === 'POST') {
        const age = await lastProof(request);
        posts.push({ key: request.headers()['idempotency-key'], accepted: age < 300_000 });
        if (age >= 300_000) return json({ error: 'staff_mfa_required' }, 428);
        shifts.push({ id: randomUUID(), agentId: randomUUID(), siteId, currency: 'USD', openingMinor: '500', openedAt: now(), closedAt: null, countedMinor: null, expectedMinor: '500', differenceMinor: null, closeNote: null,
          saleCount: '0', salesMinor: '0', commissionMinor: '0', refundsMinor: '0', commissionReversedMinor: '0' });
        return json({ shift: shifts[0] }, 201);
      }
      if (path === '/api/staff/cash-shifts') return json({ shifts, currencies: ['USD'], nextCursor: null });
      return json({ error: 'not_in_lab' }, 404);
    });
    const signIn = () => page.getByRole('button', { name: 'Sign in', exact: true });
    const offer = page.getByRole('region', { name: 'Quicker confirmation' });

    // The only time password and code are needed.
    await page.goto('/admin');
    await signIn().click();
    await page.getByRole('button', { name: 'PasoFi agent', exact: true }).click();
    await page.waitForURL(url => url.pathname === '/admin');
    await offer.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(page.getByText('Done. PasoFi now asks for Face ID, your fingerprint or your screen lock.', { exact: true })).toBeVisible();

    // The next day: the access token and the proof are old, and the page was closed.
    const old = await db.query(`UPDATE onesa_session_renewals SET access_expires_at=now()-interval '1 day',staff_mfa_at=now()-interval '1 day',expires_at=now()+interval '89 days'
      WHERE passkey_id IS NOT NULL RETURNING id`);
    assert.equal(old.rowCount, 1, 'the key is stored with this sign-in');
    await page.goto('about:blank');
    await page.goto('/admin');
    await expect(page.locator('#agent-nav')).toBeAttached();
    await expect(signIn()).toHaveCount(0);
    await expect(offer).toHaveCount(0);
    const renewed = (await db.query('SELECT extract(epoch FROM expires_at-now())/86400 AS days,now()-staff_mfa_at>interval \'23 hours\' AS old_proof FROM onesa_session_renewals WHERE id=$1', [old.rows[0].id])).rows[0];
    assert.ok(Number(renewed.days) > 89.9, 'opening the page keeps the agent signed in for another 90 days');
    assert.equal(renewed.old_proof, true, 'opening the page is no proof');

    // One tap and one look open the shift. Nobody types a password or a code.
    const menu = page.getByRole('button', { name: /^Menu · / });
    if (await menu.isVisible()) await menu.click();
    await page.locator('#agent-nav').getByRole('button', { name: 'Cash shifts', exact: true }).click();
    await page.getByRole('textbox', { name: /^Cash in your box now/ }).fill('5.00');
    await page.getByRole('checkbox', { name: 'I have counted the cash and confirm this amount.' }).check();
    await page.getByRole('button', { name: 'Open shift', exact: true }).click();
    await expect(page.getByText('Shift opened at Lab hotspot.', { exact: true })).toBeVisible();
    assert.deepEqual(posts.map(post => post.accepted), [false, true]);
    assert.equal(posts[0].key, posts[1].key, 'the same request is sent again');
    assert.equal(looks, 1, 'the device asked once');
    assert.equal(new URL(page.url()).pathname, '/admin');

    // Signing out leaves neither the key nor the provider credential behind.
    assert.equal((await page.request.delete('/api/staff/session', { headers: { origin: webOrigin } })).ok(), true);
    assert.equal((await db.query('SELECT 1 FROM onesa_session_renewals WHERE id=$1', [old.rows[0].id])).rowCount, 0);
  } finally { await browser.close(); await db.end(); }
}
