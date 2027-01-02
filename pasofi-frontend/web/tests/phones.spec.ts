import { expect, test, type Locator, type Page } from '@playwright/test';
import { allowing, allPlacesTaken, customerId, forOnePhone, nextForFive, older, phone, placeFree, thisPhoneOnline } from './phones-on-bundle';
import { accountActivity } from './customer-contract-fixture';
import { voucherField } from './voucher-field';

// What the customer reads and may do when several phones use one bundle, and that nothing of it is there without the number.
const main = (page: Page) => page.getByRole('main'), phones = (page: Page) => page.getByTestId('phones'), code = (page: Page) => page.getByTestId('return-code');
const shown = (page: Page) => page.locator('.connection-state'), connectPhone = (page: Page) => main(page).getByRole('button', { name: 'Connect this phone', exact: true });
/** Words that belong to one phone, and words that belong to several. Neither may stand where the other belongs. */
const onePhone = /one (?:device|phone) at a time|one at a time|Move my Wi-Fi to this phone/i, severalPhones = /\b\d phones?\b|your other phones|my other phones|shared by your phones|all your devices\. Each/i;
/** The closed terms below a form say the same with every value of the switch, so they do not count. */
const ofSeveral = (page: Page) => main(page).getByText(severalPhones).and(page.locator(':not(.pasofi-policy *)'));
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
/** Enlarges every text, as a phone set to large text does, and names the parts that are then cut or wider than the phone. */
const spoiltAt = (part: Locator, scale: number) => part.evaluate((part, scale) => {
  const all = [part, ...part.querySelectorAll<HTMLElement>('*')] as HTMLElement[], sizes = all.map(item => parseFloat(getComputedStyle(item).fontSize));
  all.forEach((item, index) => { item.style.fontSize = `${sizes[index] * scale}px`; });
  // The row of durations is made to be pushed sideways.
  const sideways = (item: Element | null): boolean => !!item && item !== part.parentElement && (/auto|scroll/.test(getComputedStyle(item).overflowX) || sideways(item.parentElement));
  return all.filter(item => item instanceof HTMLElement && !item.classList.contains('pf-sr-only') && !sideways(item) && item.clientWidth > 0 && (item !== part && item.scrollWidth > item.clientWidth + 1 || item.getBoundingClientRect().right > innerWidth + 1)).map(item => item.textContent);
}, scale);
async function everywhere(page: Page, part: Locator, name: string, path: (name: string) => string) {
  for (const width of [320, 375, 768]) {
    await page.setViewportSize({ width, height: 760 }); await part.screenshot({ path: path(`${name}-${width}.png`) });
    expect(await noOverflow(page), `${name} at ${width}`).toBe(true);
  }
  await page.setViewportSize({ width: 320, height: 760 }); expect(await spoiltAt(part, 1.5), `${name} with large text`).toEqual([]);
  await part.screenshot({ path: path(`${name}-large.png`) });
}

// ---- Before buying ----

test('every bundle says how many phones may use it at once, and one line above says what that means', async ({ page }, info) => {
  await phone(page); await page.goto('/#bundles');
  const catalogue = page.locator('main > section, main > div').filter({ hasText: 'Find your fit.' }).first(), line = page.getByText('Buy once. Use it on all your devices. Each bundle says how many at once.', { exact: true });
  await expect(line).toHaveCount(1);
  await expect(catalogue.locator('.pf-bundle-phones')).toHaveText(['1 phone', '2 phones at once', '3 phones at once', '4 phones at once', '5 phones at once']);
  await expect(page.getByText(onePhone)).toHaveCount(0);
  await everywhere(page, catalogue, 'bundles', name => info.outputPath(name));
  await page.reload(); await page.getByRole('tab', { name: 'Unlimited Bundles' }).click();
  await expect(page.locator('.pf-bundle-phones')).toHaveText(['1 phone', '1 phone', '1 phone', '1 phone', '3 phones at once', '5 phones at once']); await expect(line).toHaveCount(1); await expect(page.getByText(onePhone)).toHaveCount(0);
  await everywhere(page, catalogue, 'bundles-unlimited', name => info.outputPath(name));
});
test('without the number of phones the bundles are as they were', async ({ page }) => {
  await phone(page, { sells: false }); await page.goto('/#bundles');
  await expect(page.getByText('Buy once. Use it on all your devices, one at a time.', { exact: true })).toBeVisible();
  await expect(page.locator('.pf-bundle-phones')).toHaveCount(0); await expect(ofSeveral(page)).toHaveCount(0);
});
for (const [bundle, words] of [['mini', '1 phone'], ['flex', '2 phones at once'], ['week', '3 phones at once'], ['fortnight', '4 phones at once'], ['month-80gb-v1', '5 phones at once']]) test(`the summary before paying says ${words}`, async ({ page }) => {
  await phone(page); await page.goto(`/#checkout?bundle=${bundle}`);
  await expect(page.locator('.summary-tile')).toContainText(`· ${words}`); await expect(page.getByText(onePhone)).toHaveCount(0);
  await page.goto(`/#receipt?bundle=${bundle}`); await expect(page.locator('.customer-order-summary')).toContainText(words); await expect(page.getByText(onePhone)).toHaveCount(0);
  // Before the customer asks for the code the number is there to read, once, on a small phone as on a wide screen.
  for (const width of [320, 1100]) { await page.setViewportSize({ width, height: 760 }); await expect(main(page).getByText(words).filter({ visible: true }), `at ${width}`).toHaveCount(1); expect(await noOverflow(page)).toBe(true); }
});
test('the summary of a service without the number keeps its words', async ({ page }) => {
  await phone(page, { sells: false }); await page.goto('/#checkout?bundle=week');
  await expect(page.locator('.summary-tile')).toContainText('20 GB · 7 days'); await expect(ofSeveral(page)).toHaveCount(0);
});
test('while another bundle runs, the summary says when the new one starts', async ({ page }) => {
  await phone(page, { example: thisPhoneOnline }); await page.goto('/#checkout?bundle=week');
  await expect(page.getByText('Starts when your present bundle ends.', { exact: true })).toHaveCount(1);
});

// ---- Home and Usage ----

for (const allowed of [2, 3, 4, 5]) test(`this phone online: Home and Usage say on how many of ${allowed} phones`, async ({ page }, info) => {
  const state = await phone(page, { example: allowing(thisPhoneOnline, allowed) });
  await page.goto('/#wifi'); await expect(shown(page)).toHaveText(/^(Connected|Your bundle is in use)$/); await expect(phones(page)).toHaveText(`In use on 2 of ${allowed} phones`);
  await expect(page.getByText(onePhone)).toHaveCount(0); await expect(page.getByText('on another phone', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Take my other phones offline' })).toHaveCount(0);
  await page.goto('/#usage'); await expect(phones(page)).toContainText(`In use on 2 of ${allowed} phones`); await expect(page.getByTestId('live-usage')).toContainText('shared by your phones');
  if (allowed === 3) await everywhere(page, page.getByTestId('live-usage'), 'usage-online', name => info.outputPath(name));
  const others = page.getByRole('button', { name: 'Take my other phones offline', exact: true });
  await expect(others).toHaveAccessibleDescription('They stay offline until someone taps Connect on them.');
  await others.focus(); await page.keyboard.press('Enter');
  await expect(page.getByText('Taking your other phones offline…', { exact: true })).toBeVisible(); await expect(others).toHaveCount(0);
  expect(state.disconnects).toEqual([{ grantId: '11111111-1111-4111-8111-111111111111', others: true }]);
  // The router confirms it, and then this phone is the only one.
  state.example = () => { const answers = allowing(thisPhoneOnline, allowed)(); answers.usage.phones.inUse = 1; return answers; };
  await expect(phones(page)).toHaveText(`In use on 1 of ${allowed} phones`, { timeout: 15_000 });
  // One phone alone shares with nobody.
  await expect(page.getByText('shared by your phones', { exact: false })).toHaveCount(0);
});

for (const allowed of [3, 4, 5]) test(`another window: one of ${allowed} phones is online, and the button connects this one`, async ({ page }, info) => {
  const state = await phone(page, { example: allowing(placeFree, allowed) }), title = `In use on 1 of ${allowed} phones`, nothing = 'If this phone is online, there is nothing to do.';
  await page.goto('/#usage'); await expect(phones(page)).toContainText(`${title}. ${nothing}`); await expect(connectPhone(page)).toBeVisible();
  if (allowed === 3) await everywhere(page, phones(page), 'usage-free', name => info.outputPath(name));
  await page.goto('/#wifi'); await expect(shown(page)).toHaveText(title); await expect(page.getByText(nothing, { exact: true })).toBeVisible();
  await expect(page.getByText(onePhone)).toHaveCount(0);
  if (allowed === 3) await everywhere(page, page.locator('.customer-detail-grid'), 'home-free', name => info.outputPath(name));
  await connectPhone(page).click(); await expect.poll(() => state.routed).toBe(1); expect(state.credentials).toHaveLength(1); expect(state.disconnects).toEqual([]);
});

for (const allowed of [2, 3, 4, 5]) test(`all ${allowed} places taken: the page says so, and prepares this phone all the same`, async ({ page }, info) => {
  const state = await phone(page, { example: allowing(allPlacesTaken, allowed) }), full = `In use on ${allowed} phones`;
  await page.goto('/#usage'); await expect(phones(page).getByText(full, { exact: true })).toHaveCount(1);
  if (allowed === 3) await everywhere(page, phones(page), 'usage-full', name => info.outputPath(name));
  await page.goto('/#wifi'); await expect(shown(page)).toHaveText(full); await expect(page.getByText(full, { exact: true })).toHaveCount(1);
  await expect(page.getByText(onePhone)).toHaveCount(0);
  if (allowed === 3) await everywhere(page, page.locator('.customer-detail-grid'), 'home-full', name => info.outputPath(name));
  await connectPhone(page).click(); await expect.poll(() => state.routed).toBe(1); expect(state.credentials).toHaveLength(1); expect(state.disconnects).toEqual([]);
});

test('a next bundle for more phones is announced on Home and on Usage', async ({ page }, info) => {
  await phone(page, { example: nextForFive }); const next = 'Your next bundle works on 5 phones. It starts when this one ends.';
  for (const screen of ['wifi', 'usage']) { await page.goto(`/#${screen}`); await expect(page.getByText(next, { exact: true })).toHaveCount(1); await expect(page.getByText('Your bundle is in use on', { exact: false })).toHaveCount(0); }
  await expect(code(page)).toContainText('It opens your bundle on any phone.');
  await everywhere(page, page.getByTestId('live-usage'), 'usage-next', name => info.outputPath(name));
});

for (const [what, example] of Object.entries({ 'this phone online': thisPhoneOnline, 'another window': placeFree, 'all places taken': allPlacesTaken, 'a next bundle for more': nextForFive })) test(`without the field no screen speaks of several phones: ${what}`, async ({ page }) => {
  await phone(page, { example: older(example), sells: false });
  for (const screen of ['wifi', 'usage', 'voucher', 'history', 'account', 'bundles', 'checkout?bundle=week', 'receipt?bundle=week']) {
    await page.goto(`/#${screen}`); await expect(main(page)).not.toBeEmpty(); await page.waitForLoadState('networkidle');
    await expect(ofSeveral(page), screen).toHaveCount(0); await expect(page.getByRole('button', { name: /other phones|Connect this phone/ }), screen).toHaveCount(0);
  }
});

test('one bundle stands once on Usage and is found under History, without a reference nobody can use', async ({ page }) => {
  await phone(page, { example: () => ({ ...placeFree(), activity: accountActivity(customerId) }), guest: false }); await page.goto('/#usage'); await expect(page.getByTestId('usage-remaining')).toBeVisible(); await page.waitForLoadState('networkidle');
  await expect(page.locator('[data-entitlement-id]')).toHaveCount(0); await expect(page.getByText('Your bundles', { exact: true })).toHaveCount(0);
  await page.goto('/#history'); await expect(page.locator('[data-entitlement-id]')).toHaveCount(1); await expect(page.getByText('Bundle reference', { exact: false })).toHaveCount(0);
});

// ---- The code, and the way for a bundle without one ----

for (const [what, example, value] of [['all places taken', allPlacesTaken, 'ABCD-EFGH-JKMN-PQRS'], ['this phone online', thisPhoneOnline, 'ABCD-EFGH-JKMN-PQRS']] as const) test(`one code in one place, for the way back and for the other phones: ${what}`, async ({ page }) => {
  await phone(page, { example });
  for (const screen of ['wifi', 'usage']) {
    await page.goto(`/#${screen}`); await expect(code(page), screen).toHaveCount(1); await expect(code(page)).toContainText(value); await expect(code(page)).toContainText('It opens your bundle on any phone.');
    await expect(page.getByText(value, { exact: false }).filter({ visible: true }).locator('visible=true').last()).toBeVisible(); expect((await main(page).innerText()).split(value).length - 1, screen).toBe(1);
  }
});
test('a guest who paid by card signs up here and signs in there', async ({ page }, info) => {
  await phone(page, { example: placeFree }); const line = page.getByText('For your other phones, sign up here, then sign in there.', { exact: true });
  for (const screen of ['wifi', 'usage']) { await page.goto(`/#${screen}`); await expect(line, screen).toHaveCount(1); await expect(code(page)).toHaveCount(0); await expect(page.locator('.customer-recovery-reminder').getByRole('button')).toHaveText(['Sign up']); }
  await everywhere(page, page.locator('.customer-recovery-reminder'), 'sign-up-for-others', name => info.outputPath(name));
});
test('somebody with an account is not asked to sign up for the other phones', async ({ page }) => {
  await phone(page, { example: placeFree, guest: false }); await page.goto('/#usage'); await expect(phones(page)).toBeVisible();
  await expect(page.getByText('For your other phones', { exact: false })).toHaveCount(0);
});

// A family shares one code. It ends when one of them signs up, so that is said before the button, wherever one can sign up.
const ends = 'After you sign up, sign in on your other phones too. Your code stops working.', bought = 'Sign up to keep what you bought here. After that, sign in on your other phones too. Your code stops working.', signUp = (page: Page) => main(page).getByRole('button', { name: 'Sign up or sign in', exact: true });
for (const [screen, words] of [['account', bought], ['history', ends], ['voucher', ends]] as const) test(`before signing up under ${screen}, a guest with a shared code reads what it means for the other phones`, async ({ page }, info) => {
  await phone(page, { example: thisPhoneOnline }); await page.goto(`/#${screen}`);
  const line = page.getByText(words, { exact: true }); await expect(line).toHaveCount(1); await expect(signUp(page)).toBeVisible();
  const above = (await line.boundingBox())!, button = (await signUp(page).boundingBox())!; expect(button.y).toBeGreaterThanOrEqual(above.y + above.height);
  if (screen !== 'account') await expect(page.getByText('Have an account? Sign in first.')).toHaveCount(0);
  await everywhere(page, page.locator('.pf-onesa-sign-in'), `code-ends-${screen}`, name => info.outputPath(name));
});
for (const [what, example] of [['a bundle paid by card', placeFree], ['a code for one phone', forOnePhone(thisPhoneOnline)], ['nothing bought', null]] as const) test(`with ${what} nobody reads that a code ends`, async ({ page }) => {
  await phone(page, { example });
  for (const screen of ['account', 'history', 'voucher']) { await page.goto(`/#${screen}`); await expect(signUp(page), screen).toBeVisible(); await page.waitForLoadState('networkidle'); await expect(page.getByText('Your code stops working.', { exact: false }), screen).toHaveCount(0); }
});
// The button then signs in to that account. What this guest has stays with the code.
test('with an account known here nobody reads that a code ends', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('pasofi.accountKnown', '1')); await phone(page, { example: thisPhoneOnline });
  for (const screen of ['account', 'history', 'voucher']) { await page.goto(`/#${screen}`); await expect(signUp(page), screen).toBeVisible(); await page.waitForLoadState('networkidle'); await expect(page.getByText('Your code stops working.', { exact: false }), screen).toHaveCount(0); }
  await expect(page.getByText('Have an account? Sign in first.', { exact: true })).toBeVisible();
});
for (const shared of [true, false]) test(`the account button ${shared ? 'leads to that line first' : 'goes on to the sign-in page as before'}`, async ({ page }) => {
  await phone(page, { example: shared ? thisPhoneOnline : placeFree }); const asked: unknown[] = [];
  await page.route('**/api/onesa/start', route => { asked.push(route.request().postDataJSON()); return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ authorizationUrl: 'https://auth.example.invalid/authorize?state=' + 'm'.repeat(43) }) }); });
  await page.route('https://auth.example.invalid/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Sign-in page</title>' })); await page.goto('/#home');
  await page.getByRole('banner').getByRole('button', { name: 'Your account', exact: true }).click(); await page.getByRole('menuitem', { name: 'Sign up or sign in', exact: true }).click();
  if (shared) { await expect(page).toHaveURL(/#account$/); await expect(page.getByText(bought, { exact: true })).toBeVisible(); await signUp(page).click(); }
  await expect(page).toHaveTitle('Sign-in page'); expect(asked).toHaveLength(1);
});

test('the other phone reads that the bundle is in an account now, and is not called signed out', async ({ page }, info) => {
  const state = await phone(page, { example: thisPhoneOnline }); await page.goto('/#usage'); await expect(page.getByTestId('usage-remaining')).toBeVisible();
  state.moved = true;
  const notice = page.getByText('This bundle is now in an account. This phone stays online. Sign in to see it here.', { exact: true });
  await expect(notice).toBeVisible({ timeout: 15_000 }); await expect(notice).toHaveAttribute('role', 'status');
  const nothingElse = async () => { await expect(page.getByText(/signed out|no longer shows your bundle|sign-in has ended|Sign up to keep/i)).toHaveCount(0); await expect(signUp(page)).toBeVisible(); await expect(page.getByRole('button', { name: 'Continue without signing in', exact: true })).toBeVisible(); };
  await nothingElse(); await everywhere(page, notice, 'in-an-account', name => info.outputPath(name));
  const above = (await notice.boundingBox())!, button = (await signUp(page).boundingBox())!; expect(button.y).toBeGreaterThanOrEqual(above.y + above.height);
  // A page opened later knows neither the bundle nor the connection, and claims neither.
  for (const screen of ['usage', 'wifi']) { await page.goto('about:blank'); await page.goto(`/#${screen}`); await expect(page.getByText('What you had here is now in an account. Sign in to see it here.', { exact: true }), screen).toHaveCount(1); await nothingElse(); }
});
test('a phone that is not online is not told that it stays online', async ({ page }) => {
  const state = await phone(page, { example: placeFree }); await page.goto('/#wifi'); await expect(phones(page)).toBeVisible(); state.moved = true;
  await expect(page.getByText('This bundle is now in an account. Sign in to see it here.', { exact: true })).toBeVisible({ timeout: 15_000 });
});

const enterCode = async (page: Page) => { await page.goto('/#voucher'); await (await voucherField(page)).fill('ABCDEFGHJKLMNPQR'); await main(page).getByRole('button', { name: 'Redeem voucher', exact: true }).click(); };
test('the voucher page says the same code works on the other phones', async ({ page }) => {
  await phone(page, { sells: true }); await page.goto('/#voucher'); await expect(page.getByText('Keep your code private. It opens your bundle on any phone.', { exact: true })).toBeVisible();
});
test('a phone that joins by code is told for how many phones the bundle is', async ({ page }, info) => {
  await phone(page, { example: placeFree, joins: true, redeem: [{ entitlementId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', replayed: true, customerId, firstUsedAt: '2026-12-30T10:00:00.000Z' }, 200] });
  await enterCode(page); const line = page.locator('.customer-first-used');
  await expect(line).toHaveText('This bundle works on 3 phones at once. First used on 30 December. Not you? Please call PasoFi.');
  await everywhere(page, line, 'joined-by-code', name => info.outputPath(name));
});
test('for a bundle with one phone the date alone is said', async ({ page }) => {
  await phone(page, { example: nextForFive, joins: true, redeem: [{ entitlementId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', replayed: true, customerId, firstUsedAt: '2026-12-30T10:00:00.000Z' }, 200] });
  await enterCode(page); await expect(page.locator('.customer-first-used')).toHaveText('First used on 30 December. Not you? Please call PasoFi.');
});
for (const [what, answer, words] of [
  ['an older code', { error: 'voucher_needs_help', newerCode: true }, 'This code is older. Enter your newest code. It opens all your bundles.'],
  ['a code next to a bundle paid by card', { error: 'voucher_needs_help' }, 'Sign up on the phone that paid, then sign in here. Or call PasoFi on +263 715 092 221.'],
] as const) test(`${what} says what to do`, async ({ page }, info) => {
  await phone(page, { redeem: [answer, 409] }); await enterCode(page);
  const said = page.getByText(words, { exact: true }); await expect(said).toBeVisible();
  await everywhere(page, said, what.replaceAll(' ', '-'), name => info.outputPath(name));
});
test('without bundles for several phones a code that needs help keeps its words', async ({ page }) => {
  await phone(page, { sells: false, redeem: [{ error: 'voucher_needs_help' }, 409] }); await enterCode(page);
  await expect(page.getByText(/PasoFi cannot bring|call PasoFi|Call PasoFi/).first()).toBeVisible(); await expect(page.getByText('Sign up on the phone that paid', { exact: false })).toHaveCount(0);
});
