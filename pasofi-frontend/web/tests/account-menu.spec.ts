import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { usageSnapshot } from './usage-fixture';
import { voucherField } from './voucher-field';

const caps = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false };
const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const memberEmail = 'member@example.invalid';
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function fixture(page: Page, initial: 'signed-out' | 'member' | 'guest') {
  const state = { session: initial, customerId, email: memberEmail as string | undefined, sessionError: 0, sessionReads: 0, starts: [] as unknown[], deletes: 0, redemptions: [] as string[], signup: false,
    closure: undefined as 'in-app' | 'onesa-account' | undefined, closeRequests: [] as unknown[], closeStatus: 200 };
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url()), method = route.request().method();
    switch (url.pathname) {
      case '/api/capabilities': return json(route, caps);
      case '/api/bundles': return json(route, { products: [], candidate: false });
      case '/api/help': return json(route, { articles: [] });
      case '/api/sites': return json(route, { sites: [] });
      case '/api/onesa/availability': return json(route, { origin: url.origin, ...(state.signup ? { signup: true } : {}) });
      case '/api/onesa/start':
        state.starts.push(route.request().postDataJSON());
        return json(route, { authorizationUrl: 'https://auth.example.invalid/authorize?state=' + 'm'.repeat(43) });
      case '/api/session':
        if (method === 'DELETE') { state.deletes++; state.session = 'signed-out'; return route.fulfill({ status: 204 }); }
        state.sessionReads++;
        if (state.sessionError) return json(route, { error: 'temporarily_unavailable' }, state.sessionError);
        if (state.session === 'signed-out') return url.searchParams.get('restore') === '1' ? route.fulfill({ status: 204 }) : json(route, { error: 'not_authenticated' }, 401);
        return json(route, { customerId: state.customerId, guest: state.session === 'guest', email: state.email });
      case '/api/recovery/status': return json(route, state.session === 'member' ? { authentication: 'onesa', configured: false, ...(state.closure ? { closure: state.closure } : {}) } : { configured: false });
      case '/api/onesa/close-account':
        state.closeRequests.push(route.request().postDataJSON());
        if (state.closeStatus !== 200) return json(route, { error: 'closure_unavailable' }, state.closeStatus);
        return json(route, { closed: true, loginRemoved: true });
      case '/api/access': return json(route, { customerId: state.customerId, entitlements: [], hasMore: false, nextOffset: null });
      // Usage agrees with the session; a 401 here would sign out a valid session.
      case '/api/usage': return state.session === 'signed-out' ? json(route, { error: 'not_authenticated' }, 401)
        : json(route, { ...usageSnapshot('0', { customerId: state.customerId, allowanceBytes: '0' }), entitlementUpdates: [] });
      case '/api/vouchers/redeem':
        state.redemptions.push(route.request().postDataJSON().code);
        return json(route, { entitlementId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', replayed: false });
      default: return json(route, { error: 'not_authenticated' }, 401);
    }
  });
  await page.route('https://auth.example.invalid/**', route => route.fulfill({ body: 'Sign in or sign up' }));
  return state;
}
const accountButton = (page: Page) => page.getByRole('banner').getByRole('button', { name: 'Your account', exact: true });
const mainNavigation = (page: Page) => page.getByRole('navigation', { name: 'Main navigation' });
async function redeemFromHome(page: Page) {
  await mainNavigation(page).getByRole('button', { name: 'Home', exact: true }).click();
  await page.getByRole('region', { name: 'Quick actions' }).getByRole('button', { name: 'Redeem voucher', exact: true }).click();
}

for (const width of [320, 390, 1280]) test(`a signed-out visitor opens the account menu and reaches sign-up directly at ${width}px`, async ({ page }, info) => {
  const state = await fixture(page, 'signed-out');
  state.signup = true;
  await page.setViewportSize({ width, height: 800 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeVisible();
  // One quiet background check (204 for a signed-out visitor), so the menu opens ready.
  await expect.poll(() => state.sessionReads).toBe(1);
  await expect(accountButton(page)).toHaveAttribute('data-session', 'signed-out');

  const rejected: string[] = [];
  page.on('response', response => { const url = new URL(response.url()); if (url.pathname.startsWith('/api/') && response.status() >= 400) rejected.push(`${response.status()} ${url.pathname}`); });
  const button = accountButton(page);
  await expect(button).toHaveAttribute('aria-haspopup', 'menu');
  await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  const menu = page.getByRole('menu', { name: 'Your account' });
  await expect(menu.getByRole('status')).toHaveCount(0);
  await expect(menu.getByText(/Not signed in|keep your bundles everywhere/)).toHaveCount(0);
  await expect(menu.getByRole('menuitem')).toHaveText(['Sign up or sign in', 'Check usage', 'Help']);
  await expect(menu).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  for (const item of await menu.getByRole('menuitem').all()) expect(Math.round((await item.boundingBox())!.height)).toBeGreaterThanOrEqual(44);
  expect(rejected).toEqual([]);
  await page.screenshot({ path: info.outputPath(`account-menu-signed-out-${width}.png`) });

  await expect(menu.getByRole('menuitem', { name: 'Sign up or sign in', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'Check usage', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowUp'); await page.keyboard.press('ArrowUp');
  await expect(menu.getByRole('menuitem', { name: 'Help' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(button).toBeFocused();

  await button.click();
  await page.mouse.click(5, 790);
  await expect(menu).toHaveCount(0);

  await button.click();
  await menu.getByRole('menuitem', { name: 'Sign up or sign in', exact: true }).click();
  await expect(page).toHaveURL(/^https:\/\/auth\.example\.invalid\/authorize/);
  expect(state.starts).toEqual([{ returnTo: '/#home', leaveGuest: false, signup: true }]);
});

test('after a page load the account menu opens straight to the signed-in account', async ({ page }) => {
  const state = await fixture(page, 'member');
  await page.goto('/');
  const button = accountButton(page), menu = page.getByRole('menu', { name: 'Your account' });
  // The background check finishes before the menu is opened.
  await expect(button).toHaveAttribute('data-session', 'member');
  await expect(page.locator('.pf-avatar-status')).toHaveCount(1);
  // Hold the menu's own confirmation: the menu must not wait for it.
  let held!: Route;
  await page.route('**/api/session?restore=1', route => { held = route; });
  await button.click();
  await expect.poll(() => !!held).toBe(true);
  await expect(menu.getByRole('status')).toHaveText('Signed in');
  await expect(menu.locator('.pf-account-menu-head small')).toHaveText(memberEmail);
  await expect(menu.getByRole('menuitem')).toHaveText(['My bundles & usage', 'Account', 'Help', 'Sign out']);
  await expect(page.getByText('Checking your account…')).toHaveCount(0);
  await held.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ customerId: state.customerId, guest: false, email: memberEmail }) });
  await expect(menu.locator('.pf-account-menu-head small')).toHaveText(memberEmail);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(memberEmail);
});

test('a failed background check leaves the menu to check when it opens', async ({ page }) => {
  const state = await fixture(page, 'member');
  state.sessionError = 503;
  await page.goto('/');
  await expect.poll(() => state.sessionReads).toBe(1);
  const button = accountButton(page), menu = page.getByRole('menu', { name: 'Your account' });
  await expect(button).toHaveAttribute('data-session', 'unknown');
  state.sessionError = 0;
  await button.click();
  await expect(menu.getByRole('status')).toHaveText('Signed in');
  await expect(menu.locator('.pf-account-menu-head small')).toHaveText(memberEmail);
});

test('after a sign-in runs out the account menu opens straight to signed out', async ({ page }) => {
  const state = await fixture(page, 'member');
  let reads = 0, held: Route | undefined;
  // The service still knows this browser, but its sign-in has run out.
  await page.route('**/api/session?restore=1', route => {
    if (++reads > 1) { held = route; return; }
    return json(route, { error: 'onesa_sign_in_required' }, 401);
  });
  await page.goto('/');
  const button = accountButton(page), menu = page.getByRole('menu', { name: 'Your account' });
  await expect(button).toHaveAttribute('data-session', 'signed-out');
  await expect(page.locator('.pf-avatar-status')).toHaveCount(0);
  await button.click();
  await expect.poll(() => !!held).toBe(true);
  await expect(menu.getByRole('status')).toHaveCount(0);
  await expect(menu.getByRole('menuitem')).toHaveText(['Sign up or sign in', 'Check usage', 'Help']);
  await expect(page.getByText('Checking your account…')).toHaveCount(0);
  await held!.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'onesa_sign_in_required' }) });
  await expect(menu.getByRole('status')).toHaveCount(0);
  expect(state.sessionReads).toBe(0);
});

test('a voucher opened from Home says so when vouchers are paused', async ({ page }) => {
  await fixture(page, 'signed-out');
  await page.route('**/api/capabilities', route => json(route, { ...caps, vouchers: false }));
  await page.goto('/');
  await redeemFromHome(page);
  await expect(page).toHaveURL(/#voucher$/);
  await expect(page.getByRole('main').getByRole('heading', { name: 'Vouchers paused', exact: true })).toBeVisible();
  await expect(page.getByLabel('Voucher code', { exact: true })).toHaveCount(0);
});

const enter = (scope: Page | Locator) => scope.getByRole('button', { name: 'Sign up or sign in', exact: true });
test('one button opens sign-up for a newcomer, and sign-in where an account has been used before', async ({ page }) => {
  const state = await fixture(page, 'signed-out');
  state.signup = true;
  await page.goto('/#bundles');
  await accountButton(page).click();
  await page.getByRole('menuitem', { name: 'Sign up or sign in', exact: true }).click();
  await expect(page).toHaveURL(/^https:\/\/auth\.example\.invalid\/authorize/);
  expect(state.starts).toEqual([{ returnTo: '/#bundles', leaveGuest: false, signup: true }]);

  // The Account screen has the same single button. A new password sits beside it, and the way in for staff below.
  await page.goto('/#account');
  const account = page.getByRole('main').locator('.customer-workspace');
  await expect(account.getByRole('button')).toHaveText(['Sign up or sign in', 'Forgot password?', 'Staff sign-in']);
  await expect(account.getByRole('link')).toHaveCount(0);
  await enter(account).click();
  await expect(page).toHaveURL(/^https:\/\/auth\.example\.invalid\/authorize/);
  expect(state.starts.at(-1)).toEqual({ returnTo: '/#account', leaveGuest: false, signup: true });
  // A new password is for somebody who already has an account.
  await page.goto('/#account');
  await account.getByRole('button', { name: 'Forgot password?', exact: true }).click();
  await expect(page).toHaveURL(/^https:\/\/auth\.example\.invalid\/authorize/);
  expect(state.starts.at(-1)).toEqual({ returnTo: '/#account', leaveGuest: false });

  // Once an account has been open here, the same button goes to sign-in, also after signing out.
  state.session = 'member';
  await page.goto('/#bundles');
  await expect(accountButton(page)).toHaveAttribute('data-session', 'member');
  expect(await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.includes('accountKnown')))).toEqual([['pasofi.accountKnown', '1']]);
  state.session = 'signed-out';
  await page.goto('about:blank'); await page.goto('/#account');
  await enter(account).click();
  await expect(page).toHaveURL(/^https:\/\/auth\.example\.invalid\/authorize/);
  expect(state.starts.at(-1)).toEqual({ returnTo: '/#account', leaveGuest: false });
  await page.goto('/#bundles');
  await accountButton(page).click();
  await page.getByRole('menuitem', { name: 'Sign up or sign in', exact: true }).click();
  await expect(page).toHaveURL(/^https:\/\/auth\.example\.invalid\/authorize/);
  expect(state.starts.at(-1)).toEqual({ returnTo: '/#bundles', leaveGuest: false });
});

for (const width of [320, 360, 414]) test(`the one account button fits a ${width}px phone and a firm press never selects its label`, async ({ page }) => {
  const state = await fixture(page, 'signed-out');
  state.signup = true;
  await page.setViewportSize({ width, height: 780 });
  await page.goto('/#account');
  const button = page.locator('main').getByRole('button', { name: 'Sign up or sign in', exact: true });
  await expect(button).toBeVisible();
  const box = (await button.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  // On an iPhone a press of half a second selects the label and the click is lost, unless the label cannot be selected.
  const selectable = (locator: Locator) => locator.evaluate(node => getComputedStyle(node).getPropertyValue('-webkit-user-select') || getComputedStyle(node).userSelect);
  for (const each of await page.getByRole('button').all()) expect(await selectable(each), await each.innerText()).toBe('none');
  expect(await selectable(page.locator('main p').first())).not.toBe('none');
  await page.goto('/#voucher');
  for (const each of await page.locator('.customer-voucher-scan').getByRole('button').all()) expect(await selectable(each), await each.innerText()).toBe('none');
  expect(await selectable(await voucherField(page))).not.toBe('none');
});

test('without its own sign-up Account keeps the central registration beside Sign in', async ({ page }) => {
  const state = await fixture(page, 'signed-out');
  await page.route('https://account.onesa.eu/register?audience=user&product=pasofi&platform=web',
    route => route.fulfill({ body: 'Synthetic verified enrollment entry' }));
  await page.goto('/#account');
  await expect(page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await page.getByRole('main').getByRole('link', { name: 'Sign up', exact: true }).click();
  await expect(page).toHaveURL('https://account.onesa.eu/register?audience=user&product=pasofi&platform=web');
  expect(state.starts).toEqual([]);
  await page.goto('/?registration=complete');
  await expect(page).toHaveURL(/^https:\/\/auth\.example\.invalid\/authorize/);
  expect(state.starts).toEqual([{ returnTo: '/#account', leaveGuest: false }]);
});

test('without its own sign-up the menu leads a newcomer to Account, where both ways are', async ({ page }) => {
  const state = await fixture(page, 'signed-out');
  await page.goto('/#bundles');
  await accountButton(page).click();
  await page.getByRole('menuitem', { name: 'Sign up or sign in', exact: true }).click();
  await expect(page).toHaveURL(/#account$/);
  await expect(page.getByRole('main').getByRole('link', { name: 'Sign up', exact: true })).toBeVisible();
  expect(state.starts).toEqual([]);
});

test('a customer whose sign-in has run out is led to sign-in, not to a new account', async ({ page }) => {
  const state = await fixture(page, 'signed-out');
  state.signup = true;
  await page.route(url => url.pathname === '/api/session', route => json(route, { error: 'onesa_sign_in_required' }, 401));
  await page.goto('/#account');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('pasofi.accountKnown'))).toBe('1');
  await enter(page.getByRole('main')).click();
  await expect(page).toHaveURL(/^https:\/\/auth\.example\.invalid\/authorize/);
  expect(state.starts).toEqual([{ returnTo: '/#account', leaveGuest: false }]);
});

test('a signed-in customer reaches account tools from the menu and signs out', async ({ page }) => {
  const state = await fixture(page, 'member');
  state.email = `${'member'.repeat(10)}@${'example'.repeat(8)}.invalid`;
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/#bundles');
  const button = accountButton(page);
  await button.click();
  const menu = page.getByRole('menu', { name: 'Your account' });
  await expect(menu.getByRole('status')).toHaveText('Signed in');
  await expect(menu.locator('.pf-account-menu-head small')).toHaveText(state.email);
  expect(await menu.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(button).toHaveAttribute('data-session', 'member');
  await expect(menu.getByRole('menuitem')).toHaveText(['My bundles & usage', 'Account', 'Help', 'Sign out']);

  await menu.getByRole('menuitem', { name: 'Account', exact: true }).click();
  await expect(page).toHaveURL(/#account$/);
  const profile = page.locator('.customer-profile-card');
  await expect(profile.getByRole('heading', { name: state.email, exact: true })).toBeVisible();
  await expect(profile.getByText('Signed in', { exact: true })).toBeVisible();
  await expect(page.getByText(/Onesa account|single sign-on/i)).toHaveCount(0);
  await expect(profile.locator('.customer-profile-email')).toHaveText(state.email);
  // The account page is only the profile: Usage is in History, and connecting is part of Usage.
  await expect(profile.locator('..').getByRole('button', { name: /^(Usage|Wi-Fi|Profile)$/ })).toHaveCount(0);
  // Purchases are under History and vouchers on Home: neither is repeated here.
  await expect(page.getByRole('navigation', { name: 'More from your account' }).getByRole('listitem')).toHaveText(['Help', 'Service terms', 'Privacy']);
  await expect(page.getByRole('main').getByText(/voucher|receipt|purchases/i)).toHaveCount(0);
  // Sign out comes after the shortcuts, and account deletion is set apart below it.
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
  const closure = page.getByRole('region', { name: 'Delete your account' });
  await expect(signOut).toBeVisible();
  await expect(closure.getByRole('link', { name: 'Delete account' })).toHaveAttribute('href', 'https://account.onesa.eu/account/closure');
  expect((await signOut.boundingBox())!.y).toBeLessThan((await closure.boundingBox())!.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(await profile.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(state.email);

  await mainNavigation(page).getByRole('button', { name: 'History', exact: true }).click();
  await expect(page).toHaveURL(/#history$/);
  await expect(page.getByRole('heading', { name: 'History', exact: true })).toBeVisible();

  await button.click();
  await expect(menu.getByText(state.email, { exact: true })).toBeVisible();
  let finishLogout!: () => void;
  const logoutPending = new Promise<void>(resolve => { finishLogout = resolve; });
  await page.route('**/api/session', async route => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    await logoutPending;
    return route.fallback();
  });
  const logoutRequest = page.waitForRequest(request => new URL(request.url()).pathname === '/api/session' && request.method() === 'DELETE');
  await menu.getByRole('menuitem', { name: 'Sign out' }).click();
  await logoutRequest;
  await expect(page.getByText(state.email, { exact: true })).toHaveCount(0);
  finishLogout();
  await expect(page).toHaveURL(/#home$/);
  await expect(page.getByText('You have signed out of PasoFi on this device.')).toBeVisible();
  await expect(menu).toHaveCount(0);
  expect(state.deletes).toBe(1);

  await button.click();
  await expect(menu.getByRole('status')).toHaveCount(0);
  await expect(page.getByText(state.email, { exact: true })).toHaveCount(0);
  await expect(menu.getByRole('menuitem', { name: 'Sign out' })).toHaveCount(0);
});

for (const from of ['Account', 'the person menu'] as const) test(`signing out from ${from} waits for a voucher sale that is not confirmed yet`, async ({ page }) => {
  const state = await fixture(page, 'member'), staffId = '20000000-0000-4000-8000-000000000001', saved = `pamofi.operation:staff:${staffId}:sale`;
  let staffSignOuts = 0, staffDown = false;
  await page.route('**/api/staff/session', route => {
    if (route.request().method() === 'DELETE') { staffSignOuts++; return route.fulfill({ status: 204 }); }
    if (staffDown) return json(route, { error: 'unavailable' }, 503);
    return json(route, { staffId, email: 'agent@example.invalid', displayName: 'Agent One', role: 'agent', status: 'approved', siteIds: [], mfaVerified: true, version: 1 });
  });
  await page.goto('/#account');
  await page.evaluate(key => sessionStorage.setItem(key, JSON.stringify({ key: 'synthetic-sale-key-0001', payload: '{"bundleId":"daily"}' })), saved);
  const profile = page.locator('.customer-profile-card'); await expect(profile.getByText(memberEmail).first()).toBeVisible();
  const menu = page.getByRole('menu', { name: 'Your account' });
  const button = from === 'Account' ? page.getByRole('button', { name: 'Sign out', exact: true }) : menu.getByRole('menuitem', { name: 'Sign out' });
  const signOut = async () => { if (from !== 'Account' && !await menu.isVisible()) await accountButton(page).click(); await button.click(); };
  const asked = page.getByText('A voucher sale is not confirmed yet. Open the staff workspace and finish it, then sign out.', { exact: true });
  await signOut(); await expect(asked).toBeVisible();
  // Nothing has ended: both sign-ins, the request and the name on the page are as before.
  await expect(profile.getByText(memberEmail).first()).toBeVisible();
  if (from !== 'Account') await expect(menu.getByText(memberEmail, { exact: true })).toBeVisible();
  expect([staffSignOuts, state.deletes]).toEqual([0, 0]);
  expect(await page.evaluate(key => sessionStorage.getItem(key), saved)).toContain('synthetic-sale-key-0001');
  // The same when nobody can say who works here: the saved request is enough.
  staffDown = true; const checked = page.waitForResponse(response => response.status() === 503 && response.url().endsWith('/api/staff/session'));
  await signOut(); await checked; await expect(button).toBeEnabled(); await expect(asked).toBeVisible();
  expect([staffSignOuts, state.deletes]).toEqual([0, 0]);
  // Once the sale has its answer, the same button signs out.
  staffDown = false;
  await page.evaluate(key => sessionStorage.removeItem(key), saved);
  await signOut(); await expect(page).toHaveURL(/#home$/);
  expect([staffSignOuts, state.deletes]).toEqual([1, 1]);
});

test('Sign out leaves Account and ends the provider session, even while a session check is under way', async ({ page }) => {
  const state = await fixture(page, 'member'); state.closure = 'in-app';
  let reading = 0, providerLogouts = 0;
  await page.route('https://auth.onesa.eu/**', route => { providerLogouts++; return route.fulfill({ body: 'Synthetic provider sign-out' }); });
  await page.route(url => url.pathname === '/api/session', async route => {
    if (route.request().method() === 'DELETE') {
      // The check ends first; only then is the sign-out confirmed.
      await expect.poll(() => reading).toBe(0); await page.waitForTimeout(300);
      state.deletes++; state.session = 'signed-out';
      return json(route, { endSessionUrl: 'https://auth.onesa.eu/v2/logout?client_id=syntheticclient000&returnTo=' + encodeURIComponent(new URL(page.url()).origin + '/') });
    }
    reading++; await page.waitForTimeout(1_000); reading--; await route.fallback();
  });
  await page.goto('/#account');
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
  await expect(signOut).toBeVisible(); await expect.poll(() => reading).toBeGreaterThan(0);
  await signOut.click();
  await expect(page).toHaveURL(/^https:\/\/auth\.onesa\.eu\/v2\/logout/);
  expect(providerLogouts).toBe(1); expect(state.deletes).toBe(1);
});
test('a guest finds only one way in on Account, and it keeps the purchases', async ({ page }) => {
  const state = await fixture(page, 'guest');
  state.signup = true;
  const checkoutKey = `pamofi.operation:customer:${customerId}:purchase-details`;
  await page.addInitScript(key => sessionStorage.setItem(key, 'synthetic-saved-checkout'), checkoutKey);
  await page.goto('/');
  const button = accountButton(page), menu = page.getByRole('menu', { name: 'Your account' });
  await button.click();
  await expect(menu.getByRole('status')).toHaveText('Not signed in');
  await expect(menu.locator('.pf-account-menu-head small')).toHaveText('Sign up to keep what you buy');
  await expect(menu.getByText(memberEmail, { exact: true })).toHaveCount(0);
  // The same entries as for a new visitor: nothing about keys, or about removing purchases.
  await expect(menu.getByRole('menuitem')).toHaveText(['Sign up or sign in', 'My bundles & usage', 'Help']);
  await page.keyboard.press('Escape');

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page).toHaveURL(/#account$/);
  await expect(enter(page.getByRole('main'))).toBeVisible();
  await expect(page.getByText('If you bought something here, sign up to keep it.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Forgot password?', exact: true })).toBeVisible();
  // Besides these only the way in for staff: the shortcuts, like the profile, are for a signed-in customer.
  await expect(page.getByRole('navigation', { name: 'More from your account' })).toHaveCount(0);
  await expect(page.getByRole('main').locator('.customer-workspace').getByRole('button')).toHaveText(['Sign up or sign in', 'Forgot password?', 'Staff sign-in']);
  await expect(page.getByRole('main').locator('.customer-workspace').getByRole('link')).toHaveCount(0);
  await expect(page.getByText(/recover|account reference|keep these purchases|remove purchases/i)).toHaveCount(0);
  // Signing out and deleting an account belong to a signed-in customer.
  await expect(page.locator('.customer-profile-card')).toHaveCount(0);
  await expect(page.locator('.customer-profile-email')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Delete your account' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Resume/ })).toHaveCount(0);
  expect(await page.evaluate(key => sessionStorage.getItem(key), checkoutKey)).toBe('synthetic-saved-checkout');

  await button.click();
  await menu.getByRole('menuitem', { name: 'Sign up or sign in', exact: true }).click();
  await expect(page).toHaveURL(/^https:\/\/auth\.example\.invalid\/authorize/);
  expect(state.starts).toEqual([{ returnTo: '/#account', claimGuest: true, signup: true }]);
  // Starting to sign in ends nothing: the guest session is still there to be kept.
  expect(state.deletes).toBe(0);
});

test('account email clears after failed checks and falls back for unavailable profiles', async ({ page }) => {
  const state = await fixture(page, 'member');
  await page.goto('/#account');
  const profileEmail = page.locator('.customer-profile-email');
  await expect(profileEmail).toHaveText(memberEmail);
  const button = accountButton(page), menu = page.getByRole('menu', { name: 'Your account' });
  state.sessionError = 503;
  const failed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/session' && response.status() === 503);
  await button.click();
  await failed;
  await expect(profileEmail).toHaveCount(0);
  await expect(menu.locator('.pf-account-menu-head small')).toHaveText('Your PasoFi account');
  await page.keyboard.press('Escape');

  state.sessionError = 0;
  await button.click();
  await expect(menu.locator('.pf-account-menu-head small')).toHaveText(memberEmail);
  await page.keyboard.press('Escape');
  for (const email of [undefined, '', 'invalid address@example.invalid']) {
    state.email = email;
    await button.click();
    await expect(menu.getByRole('status')).toHaveText('Signed in');
    await expect(menu.locator('.pf-account-menu-head small')).toHaveText('Your PasoFi account');
    await expect(page.getByText(memberEmail, { exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
  }
});

test('a delayed account-menu response cannot restore the previous email after an account switch', async ({ page }) => {
  const state = await fixture(page, 'member');
  await page.goto('/#account');
  await expect(page.locator('.customer-profile-email')).toHaveText(memberEmail);
  const button = accountButton(page), menu = page.getByRole('menu', { name: 'Your account' });
  let delayed!: Route;
  await page.route('**/api/session?restore=1', async route => {
    if (!delayed) { delayed = route; return; }
    return route.fallback();
  });
  await button.click();
  await expect.poll(() => !!delayed).toBe(true);
  state.customerId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  state.email = 'another.member@example.invalid';
  await page.evaluate(() => {
    const channel = new BroadcastChannel('pamofi.session');
    channel.postMessage('recovered');
    channel.close();
  });
  await expect(page).toHaveURL(/#home$/);
  await expect(menu).toHaveCount(0);
  await expect(page.getByText(memberEmail, { exact: true })).toHaveCount(0);
  await button.click();
  await expect(menu.locator('.pf-account-menu-head small')).toHaveText(state.email);
  await json(delayed, { customerId, guest: false, email: memberEmail });
  await expect(menu.locator('.pf-account-menu-head small')).toHaveText(state.email);
  await expect(page.getByText(memberEmail, { exact: true })).toHaveCount(0);
});

for (const width of [320, 390, 1280]) test(`a customer with a voucher redeems it from a compact screen at ${width}px`, async ({ page }, info) => {
  const state = await fixture(page, 'signed-out');
  await page.setViewportSize({ width, height: 760 });
  await page.goto('/');
  await redeemFromHome(page);
  await expect(page).toHaveURL(/#voucher$/);
  const card = page.locator('.customer-voucher-card');
  // Scanning comes first; the field is one tap away. Both views stay small.
  await expect(card.getByRole('button', { name: 'Scan voucher', exact: true })).toBeInViewport();
  expect((await card.boundingBox())!.height).toBeLessThan(width < 600 ? 380 : 300);
  await page.screenshot({ path: info.outputPath(`voucher-scan-${width}.png`) });
  const field = await voucherField(page);
  await expect(field).toBeInViewport();
  expect((await card.boundingBox())!.height).toBeLessThan(width < 600 ? 440 : 320);
  expect(await field.evaluate(input => parseFloat(getComputedStyle(input).fontSize))).toBeGreaterThanOrEqual(16);
  await expect(page.locator('.customer-voucher-art')).toHaveCount(0);
  await expect(page.getByText('You are not signed in.', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`voucher-${width}.png`) });

  await field.fill('abcd-efgh 2345-6789');
  await expect(field).toHaveValue('ABCD-EFGH 2345-6789');
  // Answer as the guest session the browser would hold, so no session is created here.
  state.session = 'guest';
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByText('Voucher redeemed. Your bundle is ready;', { exact: false })).toBeVisible();
  expect(state.redemptions).toEqual(['ABCDEFGH23456789']);
  // The confirmation belongs to the screen it was shown on; another screen does not repeat it.
  await redeemFromHome(page);
  await expect(page).toHaveURL(/#voucher$/);
  await expect(page.getByText('Voucher redeemed. Your bundle is ready;', { exact: false })).toHaveCount(0);
});

test('a member with a PasoFi login deletes their account in the app after confirming', async ({ page }) => {
  const state = await fixture(page, 'member');
  state.closure = 'in-app';
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/');
  await accountButton(page).click();
  await page.getByRole('menu', { name: 'Your account' }).getByRole('menuitem', { name: 'Account', exact: true }).click();
  const closure = page.getByRole('region', { name: 'Delete your account' });
  await expect(closure.getByRole('link')).toHaveCount(0);
  await expect(closure).not.toContainText('Onesa');
  await closure.getByRole('button', { name: 'Delete account…' }).click();
  await expect(closure.getByText('Delete your PasoFi account? This cannot be undone.')).toBeVisible();
  await closure.getByRole('button', { name: 'Keep my account' }).click();
  await expect(closure.getByRole('button', { name: 'Delete account…' })).toBeVisible();
  expect(state.closeRequests).toEqual([]);

  // A failed attempt changes nothing and says so.
  state.closeStatus = 503;
  await closure.getByRole('button', { name: 'Delete account…' }).click();
  await closure.getByRole('button', { name: 'Delete my account' }).click();
  await expect(closure.getByRole('alert')).toHaveText('Your account could not be deleted right now. Nothing was changed. Check your connection and try again.');
  expect(state.deletes).toBe(0);

  state.closeStatus = 200;
  await closure.getByRole('button', { name: 'Delete my account' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Your PasoFi account has been deleted and you are signed out.' })).toBeVisible();
  await expect(page).toHaveURL(/\/(#home)?$/);
  await expect(page.getByRole('region', { name: 'Delete your account' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0);
  await expect(accountButton(page)).toHaveAttribute('data-session', 'signed-out');
  expect(state.closeRequests).toEqual([{ confirm: 'delete-account' }, { confirm: 'delete-account' }]);
  expect(state.deletes).toBe(1);
  expect(await page.evaluate(() => sessionStorage.getItem('pasofi.accountDeleted'))).toBeNull();
  // With the account gone, the account button opens sign-up again.
  expect(await page.evaluate(() => localStorage.getItem('pasofi.accountKnown'))).toBeNull();
});

test('an account made with the earlier shared sign-in still closes on its account page', async ({ page }) => {
  const state = await fixture(page, 'member');
  state.closure = 'onesa-account';
  await page.goto('/');
  await accountButton(page).click();
  await page.getByRole('menu', { name: 'Your account' }).getByRole('menuitem', { name: 'Account', exact: true }).click();
  const closure = page.getByRole('region', { name: 'Delete your account' });
  await expect(closure.getByRole('link', { name: 'Delete account' })).toHaveAttribute('href', 'https://account.onesa.eu/account/closure');
  await expect(closure.getByRole('button')).toHaveCount(0);
  expect(state.closeRequests).toEqual([]);
});
