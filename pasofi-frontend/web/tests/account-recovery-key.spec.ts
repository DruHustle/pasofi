import { expect, test, type Page, type Route } from '@playwright/test';
import { usageSnapshot } from './usage-fixture';

const caps = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false };
const member = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', guest = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const reference = 'synthetic-ref1', firstKey = 'a'.repeat(43), secondKey = 'b'.repeat(43);
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const errorsOf = new WeakMap<Page, Error[]>();
test.beforeEach(({ page }) => { const errors: Error[] = []; errorsOf.set(page, errors); page.on('pageerror', error => errors.push(error)); });
test.afterEach(({ page }) => { expect(errorsOf.get(page)).toEqual([]); });

type Key = { version: number; key: string } | null;
async function fixture(page: Page, session: 'signed-out' | 'guest' | 'member' | 'by-key', { key = null as Key, holds = false, answer = null as null | { status: number; error: string } } = {}) {
  const state = { session, key, holds, answer, calls: [] as { path: string; body: unknown }[], rejectStatus: false };
  const id = () => state.session === 'guest' ? guest : member;
  const status = () => ({ authentication: 'onesa', closure: 'in-app', recoveryKey: state.session === 'by-key' ? 'sign-in-required' : 'available',
    ...(state.key ? { configured: true, accountReference: reference, version: state.key.version } : { configured: false }) });
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url()), method = route.request().method(), path = url.pathname;
    if (method !== 'GET' && path !== '/api/session') state.calls.push({ path, body: route.request().postDataJSON() });
    switch (path) {
      case '/api/capabilities': return json(route, caps);
      case '/api/bundles': return json(route, { products: [], candidate: false });
      case '/api/help': return json(route, { articles: [] });
      case '/api/sites': return json(route, { sites: [] });
      case '/api/onesa/availability': return json(route, { origin: url.origin, signup: true });
      case '/api/session':
        if (method === 'DELETE') { state.session = 'signed-out'; return route.fulfill({ status: 204 }); }
        if (state.session === 'signed-out') return url.searchParams.get('restore') === '1' ? route.fulfill({ status: 204 }) : json(route, { error: 'not_authenticated' }, 401);
        return json(route, { customerId: id(), guest: state.session === 'guest', ...(state.session === 'member' ? { email: 'member@example.invalid' } : {}) });
      case '/api/recovery/status': return state.rejectStatus ? json(route, { error: 'identity_unavailable' }, 503) : json(route, status());
      case '/api/recovery/setup':
        if (state.answer) return json(route, { error: state.answer.error }, state.answer.status);
        state.key = { version: 1, key: firstKey };
        return json(route, { accountReference: reference, recoveryKey: firstKey }, 201);
      case '/api/recovery/rotate':
        state.key = { version: state.key!.version + 1, key: secondKey };
        return state.answer ? json(route, { error: state.answer.error }, state.answer.status) : json(route, { accountReference: reference, recoveryKey: secondKey });
      case '/api/recovery':
        if (state.answer) return json(route, { error: state.answer.error }, state.answer.status);
        state.session = 'by-key';
        return json(route, { customerId: member });
      case '/api/access': return json(route, { customerId: id(), entitlements: [], hasMore: false, nextOffset: null });
      case '/api/usage': return state.session === 'signed-out' ? json(route, { error: 'not_authenticated' }, 401)
        : json(route, { ...usageSnapshot('0', { customerId: id(), allowanceBytes: state.holds ? '2000000000' : '0' }), entitlementUpdates: [] });
      case '/api/orders': return json(route, { orders: [] });
      case '/api/customer/invoices': return json(route, { invoices: [] });
      default: return json(route, { error: 'not_authenticated' }, 401);
    }
  });
  return state;
}
const card = (page: Page) => page.getByRole('region', { name: 'Keep your access recoverable' });
const stored = (page: Page) => page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, history.state]));
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

for (const width of [320, 390, 1280]) test(`a signed-in customer creates a recovery key once at ${width}px`, async ({ page }, info) => {
  const state = await fixture(page, 'member');
  await page.setViewportSize({ width, height: 800 });
  await page.goto('/#account');
  await expect(card(page).getByText('Save an account reference and recovery key somewhere private. You need both to restore this account in another browser. Never send the key to support or paste it into chat.', { exact: true })).toBeVisible();
  // Everyday things first: the key comes after Sign out and before deleting the account.
  const [signOut, key, closure] = [page.getByRole('button', { name: 'Sign out', exact: true }), card(page), page.getByRole('region', { name: 'Delete your account' })];
  expect((await signOut.boundingBox())!.y).toBeLessThan((await key.boundingBox())!.y);
  expect((await key.boundingBox())!.y).toBeLessThan((await closure.boundingBox())!.y);
  await card(page).getByRole('button', { name: 'Create recovery key', exact: true }).click();
  await expect(page.getByTestId('account-reference')).toHaveText(reference);
  await expect(page.getByTestId('recovery-key')).toHaveText(firstKey);
  await expect(card(page).getByRole('status').first()).toHaveText('Save both now. The key will not be shown again.');
  await expect(card(page).getByRole('button', { name: /recovery key/ })).toHaveCount(0);
  expect(state.calls).toEqual([{ path: '/api/recovery/setup', body: null }]);
  expect(await fits(page)).toBe(true);
  // Shown on the page only: never in storage, the address or the history.
  expect(await stored(page)).not.toContain(firstKey);
  await page.screenshot({ path: info.outputPath(`recovery-key-${width}.png`), fullPage: true });

  await card(page).getByRole('button', { name: 'I have saved them', exact: true }).click();
  await expect(page.getByText(firstKey)).toHaveCount(0);
  await expect(card(page)).toContainText(`You have a recovery key. Its account reference is ${reference}. If you did not save it, replace it.`);
  await page.reload();
  await expect(card(page).getByRole('button', { name: 'Replace recovery key', exact: true })).toBeVisible();
  await expect(page.getByText(firstKey)).toHaveCount(0);
});

test('replacing the key is confirmed first, and copying hands over both', async ({ page }) => {
  const state = await fixture(page, 'member', { key: { version: 4, key: firstKey } });
  await page.addInitScript(() => {
    const kept: string[] = []; (window as unknown as { kept: string[] }).kept = kept;
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { kept.push(text); } } });
  });
  await page.goto('/#account');
  await card(page).getByRole('button', { name: 'Replace recovery key', exact: true }).click();
  await expect(card(page)).toContainText('Your old key stops working at once');
  await card(page).getByRole('button', { name: 'Keep my key', exact: true }).click();
  expect(state.calls).toEqual([]);
  await card(page).getByRole('button', { name: 'Replace recovery key', exact: true }).click();
  await card(page).getByRole('button', { name: 'Create new key', exact: true }).click();
  await expect(page.getByTestId('recovery-key')).toHaveText(secondKey);
  expect(state.calls).toEqual([{ path: '/api/recovery/rotate', body: { expectedVersion: 4 } }]);
  await card(page).getByRole('button', { name: 'Copy both', exact: true }).click();
  await expect(card(page).getByText('Copied. Paste them somewhere private.', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { kept: string[] }).kept)).toEqual([`PasoFi account reference: ${reference}\nPasoFi recovery key: ${secondKey}`]);
});

test('a key that could not be confirmed is never shown as saved, and the next try uses the current one', async ({ page }) => {
  const state = await fixture(page, 'member', { key: { version: 1, key: firstKey }, answer: { status: 503, error: 'identity_unavailable' } });
  await page.goto('/#account');
  await card(page).getByRole('button', { name: 'Replace recovery key', exact: true }).click();
  await card(page).getByRole('button', { name: 'Create new key', exact: true }).click();
  await expect(card(page).getByRole('alert')).toHaveText('Your new key could not be confirmed, and the old one may no longer work. Create another key and save that one.');
  await expect(page.getByTestId('recovery-key')).toHaveCount(0);
  state.answer = null;
  await card(page).getByRole('button', { name: 'Replace recovery key', exact: true }).click();
  await card(page).getByRole('button', { name: 'Create new key', exact: true }).click();
  await expect(page.getByTestId('recovery-key')).toHaveText(secondKey);
  expect(state.calls.map(call => call.body)).toEqual([{ expectedVersion: 1 }, { expectedVersion: 2 }]);
});

test('an expired sign-in is said plainly, and a failed check can be repeated', async ({ page }) => {
  const state = await fixture(page, 'member', { answer: { status: 409, error: 'onesa_sign_in_required' } });
  state.rejectStatus = true;
  await page.goto('/#account');
  const again = page.getByRole('button', { name: 'Load more account options', exact: true });
  await expect(again).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  state.rejectStatus = false;
  await again.click();
  await card(page).getByRole('button', { name: 'Create recovery key', exact: true }).click();
  await expect(card(page).getByRole('alert')).toHaveText('Your sign-in has expired. Sign in again, then create the key.');
});

for (const session of ['signed-out', 'guest'] as const) test(`a ${session === 'guest' ? 'guest' : 'signed-out visitor'} sees no recovery key in Account`, async ({ page }) => {
  const state = await fixture(page, session);
  await page.goto('/#account');
  const account = page.getByRole('main').locator('.customer-workspace');
  await expect(account.getByRole('button')).toHaveText(['Sign up or sign in', 'Forgot password?', 'Staff sign-in']);
  await expect(account.getByRole('link')).toHaveCount(0);
  await expect(page.getByText(/recover/i)).toHaveCount(0);
  expect(state.calls).toEqual([]);
});

test('Help leads to the screen that opens the account with the key', async ({ page }, info) => {
  const state = await fixture(page, 'signed-out', { key: { version: 1, key: firstKey } });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#help');
  await page.getByRole('searchbox').fill('recovery key');
  await page.getByText('I cannot use my email or password any more. How do I get back into my account?', { exact: true }).click();
  await page.getByRole('button', { name: 'Use a recovery key', exact: true }).click();
  await expect(page).toHaveURL(/#recover$/);
  await expect(page).toHaveTitle('Use a recovery key · PasoFi');
  const heading = page.getByRole('heading', { name: 'Use a recovery key', exact: true });
  await expect(heading).toBeFocused();
  const open = page.getByRole('button', { name: 'Open my account', exact: true });
  await page.getByLabel('Account reference').fill('short');
  await page.getByLabel('Recovery key', { exact: true }).fill(firstKey);
  await open.click();
  await expect(page.getByRole('alert')).toHaveText('Enter the whole account reference and the whole recovery key you saved.');
  expect(state.calls).toEqual([]);
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: info.outputPath('use-recovery-key.png') });

  state.answer = { status: 401, error: 'invalid_recovery' };
  await page.getByLabel('Account reference').fill(` ${reference} `);
  await open.click();
  await expect(page.getByRole('alert')).toHaveText('The reference and key do not match. Check both and try again.');
  state.answer = null;
  await open.click();
  await expect(page).toHaveURL(/#account$/);
  await expect(page.getByRole('heading', { name: 'Your PasoFi account', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  // The key alone opens the account, but does not replace itself or delete anything.
  await expect(page.getByText('You opened this account with your recovery key. Keep the key: it opens this account again. To replace it or delete the account, sign out and sign in with your email and password.', { exact: true })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Delete your account' })).toHaveCount(0);
  expect(state.calls.at(-1)).toEqual({ path: '/api/recovery', body: { accountReference: reference, recoveryKey: firstKey } });
  expect(await stored(page)).not.toContain(firstKey);
  await expect(page.getByRole('banner').getByRole('button', { name: 'Your account', exact: true })).toHaveAttribute('data-session', 'member');
});

test('a guest who bought something is asked before another account opens over it', async ({ page }) => {
  const state = await fixture(page, 'guest', { key: { version: 1, key: firstKey }, holds: true });
  await page.goto('/#recover');
  await page.getByLabel('Account reference').fill(reference);
  await page.getByLabel('Recovery key', { exact: true }).fill(firstKey);
  await page.getByRole('button', { name: 'Open my account', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('If you open another account, you can no longer reach that purchase.');
  expect(state.calls).toEqual([]);
  await page.getByRole('button', { name: 'Open the account anyway', exact: true }).click();
  await expect(page).toHaveURL(/#account$/);
  expect(state.calls).toEqual([{ path: '/api/recovery', body: { accountReference: reference, recoveryKey: firstKey } }]);
});

test('a guest with nothing left opens the account at once, and a signed-in customer signs out first', async ({ page }) => {
  const state = await fixture(page, 'guest', { key: { version: 1, key: firstKey } });
  const fill = async () => {
    await page.getByLabel('Account reference').fill(reference);
    await page.getByLabel('Recovery key', { exact: true }).fill(firstKey);
    await page.getByRole('button', { name: 'Open my account', exact: true }).click();
  };
  await page.goto('/#recover');
  await fill();
  await expect(page).toHaveURL(/#account$/);
  expect(state.calls).toHaveLength(1);
  // Said before anything is typed, with the way on.
  await page.goto('/#recover');
  await expect(page.getByText('You are already signed in here. To open another account, sign out in Account first.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Recovery key', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Open Account', exact: true }).click();
  await expect(page).toHaveURL(/#account$/);
  expect(state.calls).toHaveLength(1);
});

for (const field of ['Account reference', 'Recovery key']) test(`what "Copy both" copied opens the account when it is pasted into ${field}`, async ({ page }) => {
  const state = await fixture(page, 'member', { key: { version: 4, key: firstKey } });
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { sessionStorage.setItem('copied', text); } } }));
  await page.goto('/#account');
  await card(page).getByRole('button', { name: 'Replace recovery key', exact: true }).click();
  await card(page).getByRole('button', { name: 'Create new key', exact: true }).click();
  await card(page).getByRole('button', { name: 'Copy both', exact: true }).click();
  await expect(card(page).getByText('Copied. Paste them somewhere private.', { exact: true })).toBeVisible();
  const copied = await page.evaluate(() => { const text = sessionStorage.getItem('copied')!; sessionStorage.removeItem('copied'); return text; });
  state.session = 'signed-out';
  await page.goto('/#recover'); await page.reload();
  const input = page.getByLabel(field, { exact: true });
  await input.focus();
  // A real paste: the browser itself joins the lines and keeps to the field's length.
  await page.evaluate(text => document.execCommand('insertText', false, text), copied);
  await expect(page.getByLabel('Account reference')).toHaveValue(reference);
  await expect(page.getByLabel('Recovery key', { exact: true })).toHaveValue(secondKey);
  await page.getByRole('button', { name: 'Open my account', exact: true }).click();
  await expect(page).toHaveURL(/#account$/);
  expect(state.calls.at(-1)).toEqual({ path: '/api/recovery', body: { accountReference: reference, recoveryKey: secondKey } });
});

test('both values selected by hand on the card are split too', async ({ page }) => {
  await fixture(page, 'signed-out');
  await page.goto('/#recover');
  for (const copied of [`Account reference\n${reference}\nRecovery key\n${firstKey}`, `Account reference ${reference} Recovery key ${firstKey}`]) {
    await page.getByLabel('Recovery key', { exact: true }).fill(''); await page.getByLabel('Account reference').fill('');
    await page.evaluate(text => document.execCommand('insertText', false, text), copied);
    await expect(page.getByLabel('Account reference')).toHaveValue(reference);
    await expect(page.getByLabel('Recovery key', { exact: true })).toHaveValue(firstKey);
  }
});

test('closing the form while it is still checking opens nothing', async ({ page }) => {
  const state = await fixture(page, 'guest', { key: { version: 1, key: firstKey } });
  let checking = false, go = () => {};
  const held = new Promise<void>(resolve => { go = resolve; });
  await page.goto('/#recover');
  await page.getByLabel('Account reference').fill(reference);
  await page.getByLabel('Recovery key', { exact: true }).fill(firstKey);
  await page.route('**/api/usage**', async route => { checking = true; await held; await route.fallback(); });
  await page.getByRole('button', { name: 'Open my account', exact: true }).click();
  await expect.poll(() => checking).toBe(true);
  await page.getByRole('button', { name: 'Close recovery key', exact: true }).click();
  await expect(page).toHaveURL(/#help$/);
  const answered = page.waitForResponse('**/api/usage**'); go(); await answered;
  await page.waitForTimeout(500);
  expect(state.calls).toEqual([]);
  expect(state.session).toBe('guest');
});

test('one copied line goes into its own field', async ({ page }) => {
  await fixture(page, 'signed-out');
  await page.goto('/#recover');
  await page.getByLabel('Account reference').fill(`PasoFi recovery key: ${firstKey}`);
  await expect(page.getByLabel('Recovery key', { exact: true })).toHaveValue(firstKey);
  await expect(page.getByLabel('Account reference')).toHaveValue('');
  await page.getByLabel('Recovery key', { exact: true }).fill(`PasoFi account reference: ${reference}`);
  await expect(page.getByLabel('Account reference')).toHaveValue(reference);
  await expect(page.getByLabel('Recovery key', { exact: true })).toHaveValue(firstKey);
});

for (const lost of ['once', 'for longer'] as const) test(`an account that opened while the connection dropped ${lost} is never called a wrong key`, async ({ page }) => {
  const state = await fixture(page, 'signed-out', { key: { version: 1, key: firstKey } });
  let drops = 0;
  await page.route('**/api/session**', route => state.session === 'by-key' && drops > 0 ? (drops--, route.abort('internetdisconnected')) : route.fallback());
  await page.goto('/#recover');
  await page.getByLabel('Account reference').fill(reference);
  await page.getByLabel('Recovery key', { exact: true }).fill(firstKey);
  drops = lost === 'once' ? 1 : 20;
  await page.getByRole('button', { name: 'Open my account', exact: true }).click();
  if (lost === 'for longer') {
    await expect(page.getByText('Your account is open, but the connection dropped. Open Account to continue.', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Use a recovery key', exact: true })).toBeFocused();
    drops = 0;
    await page.getByRole('button', { name: 'Open Account', exact: true }).click();
  }
  await expect(page).toHaveURL(/#account$/);
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  expect(state.calls.filter(call => call.path === '/api/recovery')).toHaveLength(1);
});

test('without a connection the card says the key has not changed', async ({ page }) => {
  const state = await fixture(page, 'member', { key: { version: 1, key: firstKey } });
  let offline = false;
  await page.route('**/api/session**', route => offline ? route.abort('internetdisconnected') : route.fallback());
  await page.goto('/#account');
  await card(page).getByRole('button', { name: 'Replace recovery key', exact: true }).click();
  offline = true;
  await card(page).getByRole('button', { name: 'Create new key', exact: true }).click();
  await expect(card(page).getByRole('alert')).toHaveText('PasoFi could not be reached. Your key has not changed.');
  expect(state.calls).toEqual([]);
});

test('a first key whose answer was lost is replaced, not shown as missing', async ({ page }) => {
  const state = await fixture(page, 'member');
  let lose = true;
  await page.route('**/api/recovery/setup', async route => { if (!lose) return route.fallback(); lose = false; state.key = { version: 1, key: firstKey }; await route.abort('connectionreset'); });
  await page.goto('/#account');
  await card(page).getByRole('button', { name: 'Create recovery key', exact: true }).click();
  await expect(card(page).getByRole('alert')).toHaveText('Your key was made but could not be shown. Replace it to get a new one.');
  await card(page).getByRole('button', { name: 'Replace recovery key', exact: true }).click();
  await expect(card(page).getByRole('alert')).toHaveCount(0);
  await card(page).getByRole('button', { name: 'Create new key', exact: true }).click();
  await expect(page.getByTestId('recovery-key')).toHaveText(secondKey);
});

test('the keyboard follows each step of the key', async ({ page }) => {
  await fixture(page, 'member', { key: { version: 1, key: firstKey } });
  await page.goto('/#account');
  const press = async (name: string) => { await card(page).getByRole('button', { name, exact: true }).focus(); await page.keyboard.press('Enter'); };
  const heading = card(page).getByRole('heading', { name: 'Keep your access recoverable', exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).not.toBeFocused();
  await press('Replace recovery key');
  await expect(card(page).getByText(/^Your old key stops working at once/)).toBeFocused();
  await press('Keep my key'); await expect(heading).toBeFocused();
  await press('Replace recovery key'); await press('Create new key');
  await expect(card(page).getByText('Save both now. The key will not be shown again.', { exact: true })).toBeFocused();
  await press('I have saved them'); await expect(heading).toBeFocused();
});
