import { test, expect, type Page } from '@playwright/test';

// The verify screen of the sign-in return page offers a new verification email
// to PasoFi-login customers only. Sending is mocked; the identity service and
// the sign-in lab cover delivery.
const state = 'v'.repeat(43);
async function refused(page: Page, reason: string, staff = false) {
  await page.addInitScript(([state, staff]) => sessionStorage.setItem('pasofi-onesa-flow:' + state,
    JSON.stringify({ staff, returnTo: '/#account', expires: Date.now() + 300000 })), [state, staff] as const);
  await page.goto('/onesa-callback.html?error=access_denied&error_description=' + encodeURIComponent(reason) + '&state=' + state);
}

test('a customer waiting for verification can ask for a new email, without learning whether an account exists', async ({ page }) => {
  const sent: unknown[] = [];
  let status = 202;
  await page.route('**/api/onesa/verification-email', route => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ status, json: status === 202 ? { accepted: true } : { error: 'rate_limited' } });
  });
  await page.clock.install();
  await refused(page, 'PasoFi email verification is required.');
  await expect(page.getByRole('heading', { name: 'Verify your email first' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Return to PasoFi', exact: true })).toHaveAttribute('href', '/#account');
  // The account exists now, so "Sign up or sign in" opens sign-in next time.
  expect(await page.evaluate(() => localStorage.getItem('pasofi.accountKnown'))).toBe('1');
  await expect(page.getByRole('heading', { name: 'Didn’t get the email?' })).toBeVisible();
  const email = page.getByLabel('Email address'), send = page.getByRole('button', { name: 'Send a new email' });

  await email.fill('not-an-address');
  await send.click();
  await expect(page.getByText('Enter the email address you signed up with.')).toBeVisible();
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  expect(sent).toEqual([]);

  await email.fill('  customer@example.com ');
  await send.click();
  await expect(page.getByText('If customer@example.com has a PasoFi account waiting for confirmation, look for our email in a few minutes, and in your spam folder too. We send at most one every ten minutes.')).toBeVisible();
  expect(sent).toEqual([{ email: 'customer@example.com' }]);
  await expect(email).not.toHaveAttribute('aria-invalid');
  // Repeated presses wait 30 seconds.
  await expect(send).toBeDisabled();
  await page.clock.runFor(31_000);
  await expect(send).toBeEnabled();

  status = 429;
  await send.click();
  await expect(page.getByText('Too many requests. Wait a few minutes, then try again.')).toBeVisible();
  expect(sent).toHaveLength(2);
});

test('a failed request says so and lets the customer try again at once', async ({ page }) => {
  await page.route('**/api/onesa/verification-email', route => route.fulfill({ status: 503, json: { error: 'verification_resend_unavailable' } }));
  await refused(page, 'PasoFi email verification is required.');
  await page.getByLabel('Email address').fill('customer@example.com');
  await page.getByRole('button', { name: 'Send a new email' }).click();
  await expect(page.getByText('A new email could not be sent right now. Try again in a few minutes.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send a new email' })).toBeEnabled();
});

for (const [name, reason, staff] of [
  ['an account made with the shared login', 'Onesa email verification is required.', false],
  ['a staff sign-in', 'PasoFi email verification is required.', true],
] as const) test(`${name} is not offered a PasoFi verification email`, async ({ page }) => {
  await refused(page, reason, staff);
  await expect(page.getByRole('heading', { name: 'Verify your email first' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send a new email' })).toHaveCount(0);
});
