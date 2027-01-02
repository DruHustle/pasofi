import { test, expect } from '@playwright/test';

test('mobile policies are readable offline and do not create an account', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url()); });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto('/');
  await page.context().setOffline(true);
  await page.getByRole('button', { name: 'Help', exact: true }).click();
  const notice = page.locator('.pasofi-policy-notice');
  await notice.locator(':scope > summary').click();
  await expect(notice.getByText('3964 98th Crescent Kuwadzana 5', { exact: true })).toBeVisible();
  await notice.getByText('Read privacy information', { exact: true }).click();
  await notice.getByText('Information and purpose', { exact: true }).click();
  await expect(notice.getByText('only to bring your own bundle back online by itself and to count how many phones use it at once. It cannot open your account or buy anything. We delete it 30 days after the phone’s last connection. It also stops when you sign out on that phone, when you take your other phones offline, when nobody is signed in with that bundle any more, or when you delete your account. A connection that is running then ends by itself within 24 hours. After you tap Disconnect, the phone does not come back by itself; it stays offline until someone taps Connect on it.', { exact: false })).toBeVisible();
  // Another phone can still be signed in with the same bundle, so signing out here promises nothing about this phone.
  await expect(notice.getByText('Signing out ends the current session; it does not erase your account, purchases or usage history.', { exact: false })).toHaveCount(1);
  await expect(notice).not.toContainText(/no longer recognises this phone|stops working when you sign out/);
  await notice.getByText('How long information is kept', { exact: true }).click();
  await expect(notice.getByText('Session expiry is not a deletion deadline.', { exact: false })).toBeVisible();
  await notice.getByText('Your requests and complaints', { exact: true }).click();
  await expect(notice.getByRole('link', { name: 'Submit a POTRAZ complaint (opens a new tab)', exact: true })).toHaveAttribute('href', 'https://www.potraz.gov.zw/?page_id=987');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(requests).toEqual([]);
});
