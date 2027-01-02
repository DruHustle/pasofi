import { expect, type Locator, type Page } from '@playwright/test';
import { allowing, allPlacesTaken, customerId, forOnePhone, nextForFive, older, phoneService, placeFree, thisPhoneOnline } from '../../web/tests/phones-on-bundle';
import { capabilities, nativeApp, reply, test } from './native-app';
import { voucherField } from './voucher-field';

// The installed app when several phones use one bundle, with the same examples of the service as the website's spec.
// Without the number of phones every screen keeps the words for one phone.
const main = (page: Page) => page.getByRole('main'), phones = (page: Page) => page.getByTestId('phones'), code = (page: Page) => page.getByTestId('return-code');
const shown = (page: Page) => page.locator('.connection-state'), connectPhone = (page: Page) => main(page).getByRole('button', { name: 'Connect this phone', exact: true });
const onePhone = /one (?:device|phone) at a time|one at a time|Move my Wi-Fi to this phone/i, severalPhones = /\b\d phones?\b|your other phones|my other phones|shared by your phones|all your devices\. Each/i;
/** The closed terms below a form say the same with every value of the switch, so they do not count. */
const ofSeveral = (page: Page) => main(page).getByText(severalPhones).and(page.locator(':not(.pasofi-policy *)'));
const tab = (page: Page, name: string) => page.locator('.mobile-nav').getByRole('button', { name, exact: true }).click();
const task = (page: Page, name: string) => page.getByRole('region', { name: 'Quick actions', exact: true }).getByRole('button', { name, exact: true }).click();
/** Opens a screen from Home, as a customer does. */
async function open(page: Page, screen: 'Connect to Wi-Fi' | 'Redeem voucher' | 'Check usage') { await tab(page, 'Home'); await task(page, screen); }
async function checkout(page: Page, bundle: string | RegExp, pay: 'Online payment' | 'Cash with an agent' = 'Online payment') {
  await tab(page, 'Bundles'); await page.getByRole('button', { name: bundle }).click();
  await page.getByRole('navigation', { name: 'Payment options' }).getByRole('button', { name: pay, exact: true }).click();
}
async function app(page: Page, appURL: string, options?: Parameters<typeof phoneService>[0]) {
  const { state, answer } = phoneService(options);
  await page.setViewportSize({ width: 360, height: 740 });
  await nativeApp(page, ({ path, data }) => {
    if (path === '/api/capabilities') return reply({ ...capabilities, allowanceContractVersion: 2 });
    const [body, status] = answer(new URL(path, 'https://app.invalid'), () => data ? JSON.parse(data) : undefined); return reply(body, status);
  }, { routerSheet: true });
  await page.goto(appURL); await expect(page.locator('.mobile-nav')).toBeVisible();
  return state;
}
/** Enlarges every text, as a phone set to large text does, and names the parts that are then cut or wider than the phone. */
const spoiltAt = (part: Locator, scale: number) => part.evaluate((part, scale) => {
  const all = [part, ...part.querySelectorAll<HTMLElement>('*')] as HTMLElement[], sizes = all.map(item => parseFloat(getComputedStyle(item).fontSize));
  all.forEach((item, index) => { item.style.fontSize = `${sizes[index] * scale}px`; });
  // The row of durations is made to be pushed sideways, and stands out by four pixels for its focus ring.
  const sideways = (item: Element | null): boolean => !!item && item !== part.parentElement && (/auto|scroll/.test(getComputedStyle(item).overflowX) || sideways(item.parentElement));
  return all.filter(item => item instanceof HTMLElement && !item.classList.contains('pf-sr-only') && !sideways(item) && item.clientWidth > 0 && (item !== part && item.scrollWidth > item.clientWidth + (item.querySelector(':scope > * > .pf-filter-row, :scope > .pf-filter-row') ? 5 : 1) || item.getBoundingClientRect().right > innerWidth + 1)).map(item => item.textContent);
}, scale);
async function fits(page: Page, part: Locator, path: string) {
  for (const width of [320, 375, 768]) { await page.setViewportSize({ width, height: 740 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `at ${width}`).toBe(true); }
  await page.setViewportSize({ width: 320, height: 740 }); await part.screenshot({ path }); expect(await spoiltAt(part, 1.5), 'with large text').toEqual([]);
}

test('every bundle says how many phones may use it at once, under one line that says what that means', async ({ page, appURL }, info) => {
  await app(page, appURL); await tab(page, 'Bundles'); const line = page.getByText('Buy once. Use it on all your devices. Each bundle says how many at once.', { exact: true });
  await expect(line).toHaveCount(1); await expect(page.locator('.pf-bundle-phones')).toHaveText(['1 phone', '2 phones at once', '3 phones at once', '4 phones at once', '5 phones at once']);
  await page.getByRole('tab', { name: 'Unlimited Bundles' }).click();
  await expect(page.locator('.pf-bundle-phones')).toHaveText(['1 phone', '1 phone', '1 phone', '1 phone', '3 phones at once', '5 phones at once']); await expect(line).toHaveCount(1); await expect(page.getByText(onePhone)).toHaveCount(0);
  await fits(page, main(page), info.outputPath('bundles.png'));
});
for (const [bundle, words] of [[/^Buy 2 GB/, '1 phone'], [/^Buy 5 GB/, '2 phones at once'], [/^Buy 20 GB/, '3 phones at once'], [/^Buy 40 GB/, '4 phones at once'], [/^Buy 80 GB/, '5 phones at once']] as const) test(`the summary before paying says ${words}`, async ({ page, appURL }) => {
  await app(page, appURL); await checkout(page, bundle, 'Cash with an agent'); await expect(page.locator('.customer-order-summary')).toContainText(words);
  // Before the customer asks for the code the number is there to read, once, on a small phone as on a tablet.
  for (const width of [820, 320]) { await page.setViewportSize({ width, height: 740 }); await expect(main(page).getByText(words).filter({ visible: true }), `at ${width}`).toHaveCount(1); }
  // The smallest bundle costs less than an online payment may.
  await page.getByRole('button', { name: 'Online payment', exact: true }).click(); await expect(page.locator('.summary-tile')).toHaveCount(words === '1 phone' ? 0 : 1);
  if (words !== '1 phone') await expect(page.locator('.summary-tile')).toContainText(`· ${words}`);
  await expect(page.getByText(onePhone)).toHaveCount(0);
});
test('while another bundle runs, the summary says when the new one starts', async ({ page, appURL }) => {
  await app(page, appURL, { example: thisPhoneOnline }); await checkout(page, /^Buy 20 GB/);
  await expect(page.getByText('Starts when your present bundle ends.', { exact: true })).toHaveCount(1);
});

for (const allowed of [2, 3, 4, 5]) test(`this phone online: Connect and Usage say on how many of ${allowed} phones, and the others can be taken offline`, async ({ page, appURL }, info) => {
  const state = await app(page, appURL, { example: allowing(thisPhoneOnline, allowed) });
  await open(page, 'Connect to Wi-Fi'); await expect(phones(page)).toHaveText(`In use on 2 of ${allowed} phones`); await expect(page.getByText(onePhone)).toHaveCount(0); await expect(page.getByText('on another phone', { exact: false })).toHaveCount(0);
  await open(page, 'Check usage'); await expect(phones(page)).toContainText(`In use on 2 of ${allowed} phones`); await expect(page.getByTestId('live-usage')).toContainText('shared by your phones');
  const others = page.getByRole('button', { name: 'Take my other phones offline', exact: true }); await expect(others).toHaveAccessibleDescription('They stay offline until someone taps Connect on them.');
  await others.click(); await expect(page.getByText('Taking your other phones offline…', { exact: true })).toBeVisible();
  expect(state.disconnects).toEqual([{ grantId: '11111111-1111-4111-8111-111111111111', others: true }]);
  if (allowed === 3) await fits(page, page.getByTestId('live-usage'), info.outputPath('usage-online.png'));
  // The router confirms it. One phone alone shares with nobody.
  state.example = () => { const answers = allowing(thisPhoneOnline, allowed)(); answers.usage.phones.inUse = 1; return answers; };
  await expect(phones(page)).toContainText(`In use on 1 of ${allowed} phones`, { timeout: 15_000 }); await expect(page.getByText('shared by your phones', { exact: false })).toHaveCount(0);
});
for (const [allowed, example, title, text] of [
  ...[3, 4, 5].map(allowed => [allowed, placeFree, `In use on 1 of ${allowed} phones`, 'If this phone is online, there is nothing to do.'] as const),
  ...[2, 3, 4, 5].map(allowed => [allowed, allPlacesTaken, `In use on ${allowed} phones`, ''] as const)]) test(`this phone not online: ${title}`, async ({ page, appURL }, info) => {
  const state = await app(page, appURL, { example: allowing(example, allowed) });
  await open(page, 'Check usage'); await expect(phones(page).getByText(text ? `${title}. ${text}` : title, { exact: true })).toHaveCount(1); await expect(connectPhone(page)).toBeVisible();
  if (allowed === 3) await fits(page, phones(page), info.outputPath('usage.png'));
  await open(page, 'Connect to Wi-Fi'); await expect(shown(page)).toHaveText(title); await expect(page.getByText(text || title, { exact: true })).toHaveCount(1); await expect(page.getByText(onePhone)).toHaveCount(0);
  if (allowed === 3) await fits(page, main(page), info.outputPath('connect.png'));
  // It gets its details also when every place is taken: only the router's page can offer the move.
  await connectPhone(page).click(); await expect.poll(() => page.evaluate(() => (window as any).sheets?.length ?? 0)).toBe(1); expect(state.credentials).toHaveLength(1); expect(state.disconnects).toEqual([]);
});
test('a next bundle for more phones is announced on Connect and on Usage', async ({ page, appURL }, info) => {
  await app(page, appURL, { example: nextForFive }); const next = page.getByText('Your next bundle works on 5 phones. It starts when this one ends.', { exact: true });
  for (const screen of ['Connect to Wi-Fi', 'Check usage'] as const) { await open(page, screen); await expect(next).toHaveCount(1); }
  await expect(code(page)).toContainText('It opens your bundle on any phone.'); await fits(page, page.getByTestId('live-usage'), info.outputPath('usage-next.png'));
});

for (const [what, example] of Object.entries({ 'this phone online': thisPhoneOnline, 'another phone': placeFree, 'all places taken': allPlacesTaken, 'a next bundle for more': nextForFive })) test(`without the field no screen speaks of several phones: ${what}`, async ({ page, appURL }) => {
  await app(page, appURL, { example: older(example), sells: false });
  const quiet = async (screen: string) => { await expect(main(page)).not.toBeEmpty(); await page.waitForTimeout(300); await expect(ofSeveral(page), screen).toHaveCount(0); await expect(page.getByRole('button', { name: /other phones|Connect this phone/ }), screen).toHaveCount(0); };
  for (const screen of ['Connect to Wi-Fi', 'Redeem voucher', 'Check usage'] as const) { await open(page, screen); await quiet(screen); }
  for (const screen of ['History', 'Account', 'Bundles']) { await tab(page, screen); await quiet(screen); }
  await expect(page.getByText('Buy once. Use it on all your devices, one at a time.', { exact: true })).toBeVisible();
  await checkout(page, /^Buy 20 GB/); await quiet('checkout');
  await page.getByRole('button', { name: 'Help', exact: true }).click(); await page.getByText('Can I use more than one device?', { exact: true }).click(); await expect(page.getByText('One device can be connected at a time.', { exact: false })).toBeVisible();
});
test('Help says that each bundle names its phones', async ({ page, appURL }) => {
  await app(page, appURL); await page.getByRole('button', { name: 'Help', exact: true }).click(); await page.getByText('Can I use more than one device?', { exact: true }).click();
  await expect(page.getByText('Yes. Each bundle says how many phones can use it at once.', { exact: false })).toBeVisible(); await expect(page.getByText('One device can be connected at a time.', { exact: false })).toHaveCount(0);
});

test('one code in one place, for the way back and for the other phones', async ({ page, appURL }) => {
  await app(page, appURL, { example: thisPhoneOnline }); const value = 'ABCD-EFGH-JKMN-PQRS';
  for (const screen of ['Connect to Wi-Fi', 'Check usage'] as const) { await open(page, screen); await expect(code(page)).toHaveCount(1); await expect(code(page)).toContainText(value); await expect(code(page)).toContainText('It opens your bundle on any phone.'); expect((await main(page).innerText()).split(value).length - 1, screen).toBe(1); }
});
for (const guest of [true, false]) test(`a bundle paid by card: ${guest ? 'a guest signs up here and signs in there' : 'somebody with an account is not asked'}`, async ({ page, appURL }) => {
  await app(page, appURL, { example: placeFree, guest }); await open(page, 'Check usage'); await expect(phones(page)).toBeVisible();
  await expect(page.getByText('For your other phones, sign up here, then sign in there.', { exact: true })).toHaveCount(guest ? 1 : 0); await expect(code(page)).toHaveCount(0);
});

// A family shares one code. It ends when one of them signs up, so that is said before the button, wherever one can sign up.
const ends = 'After you sign up, sign in on your other phones too. Your code stops working.', bought = 'Sign up to keep what you bought here. After that, sign in on your other phones too. Your code stops working.', signUp = (page: Page) => main(page).getByRole('button', { name: 'Sign up or sign in', exact: true });
const screens = { Account: (page: Page) => tab(page, 'Account'), History: (page: Page) => tab(page, 'History'), 'Redeem voucher': (page: Page) => open(page, 'Redeem voucher') };
for (const [screen, go] of Object.entries(screens)) test(`before signing up under ${screen}, a guest with a shared code reads what it means for the other phones`, async ({ page, appURL }, info) => {
  await app(page, appURL, { example: thisPhoneOnline }); await go(page);
  const line = page.getByText(screen === 'Account' ? bought : ends, { exact: true }); await expect(line).toHaveCount(1); await expect(signUp(page)).toBeVisible();
  const above = (await line.boundingBox())!, button = (await signUp(page).boundingBox())!; expect(button.y).toBeGreaterThanOrEqual(above.y + above.height);
  await expect(page.getByText('Have an account? Sign in first.')).toHaveCount(0); await fits(page, main(page), info.outputPath('code-ends.png'));
});
for (const [what, example] of [['a bundle paid by card', placeFree], ['a code for one phone', forOnePhone(thisPhoneOnline)], ['nothing bought', null]] as const) test(`with ${what} nobody reads that a code ends`, async ({ page, appURL }) => {
  await app(page, appURL, { example });
  for (const [screen, go] of Object.entries(screens)) { await go(page); await expect(signUp(page), screen).toBeVisible(); await page.waitForTimeout(300); await expect(page.getByText('Your code stops working.', { exact: false }), screen).toHaveCount(0); }
});
// The button then signs in to that account. What this guest has stays with the code.
test('with an account known here nobody reads that a code ends', async ({ page, appURL }) => {
  await page.addInitScript(() => localStorage.setItem('pasofi.accountKnown', '1')); await app(page, appURL, { example: thisPhoneOnline });
  for (const [screen, go] of Object.entries(screens)) { await go(page); await expect(signUp(page), screen).toBeVisible(); await page.waitForTimeout(300); await expect(page.getByText('Your code stops working.', { exact: false }), screen).toHaveCount(0); }
  await expect(page.getByText('Have an account? Sign in first.', { exact: true })).toBeVisible();
});
test('the other phone reads that the bundle is in an account now, and is not called signed out', async ({ page, appURL }, info) => {
  const state = await app(page, appURL, { example: thisPhoneOnline }); await open(page, 'Check usage'); await expect(page.getByTestId('usage-remaining')).toBeVisible();
  state.moved = true;
  const notice = page.getByText('This bundle is now in an account. This phone stays online. Sign in to see it here.', { exact: true });
  await expect(notice).toBeVisible({ timeout: 15_000 }); await expect(notice).toHaveAttribute('role', 'status');
  const nothingElse = async () => { await expect(page.getByText(/signed out|no longer shows your bundle|sign-in has ended|Sign up to keep/i)).toHaveCount(0); await expect(main(page).getByRole('button', { name: /^Sign (up or sign )?in$/ })).toHaveCount(1); await expect(page.getByRole('button', { name: 'Continue without signing in', exact: true })).toBeVisible(); };
  await nothingElse(); await fits(page, main(page), info.outputPath('in-an-account.png'));
  // The app opened later knows neither the bundle nor the connection, and claims neither.
  await page.evaluate(() => sessionStorage.clear()); await page.goto(appURL);
  for (const screen of ['Check usage', 'Connect to Wi-Fi'] as const) { await open(page, screen); await expect(page.getByText('What you had here is now in an account. Sign in to see it here.', { exact: true }), screen).toHaveCount(1); await nothingElse(); }
});

const enterCode = async (page: Page) => { await open(page, 'Redeem voucher'); await (await voucherField(page)).fill('ABCDEFGHJKLMNPQR'); await main(page).getByRole('button', { name: 'Redeem voucher', exact: true }).click(); };
for (const [words, example] of [['This bundle works on 3 phones at once. First used on 30 December. Not you? Please call PasoFi.', placeFree], ['First used on 30 December. Not you? Please call PasoFi.', nextForFive]] as const) test(`a phone that joins by code reads: ${words}`, async ({ page, appURL }) => {
  await app(page, appURL, { example, joins: true, redeem: [{ entitlementId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', replayed: true, customerId, firstUsedAt: '2026-12-30T10:00:00.000Z' }, 200] });
  await open(page, 'Redeem voucher'); await expect(page.getByText('Keep your code private. It opens your bundle on any phone.', { exact: true })).toBeVisible();
  await enterCode(page); await expect(page.locator('.customer-first-used')).toHaveText(words);
});
for (const [answer, words] of [
  [{ error: 'voucher_needs_help', newerCode: true }, 'This code is older. Enter your newest code. It opens all your bundles.'],
  [{ error: 'voucher_needs_help' }, /^Sign up on the phone that paid, then sign in here\. Or call PasoFi on /],
] as const) test(`a code that cannot help by itself says: ${words}`, async ({ page, appURL }) => {
  await app(page, appURL, { redeem: [answer, 409] }); await enterCode(page); await expect(page.locator('.feedback-failed')).toHaveText(words);
});
