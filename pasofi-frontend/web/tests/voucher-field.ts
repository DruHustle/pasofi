import { expect, type Page } from '@playwright/test';

/** Redeem voucher asks to scan first. This opens the field for the code, or finds it where it is open already. */
export async function voucherField(page: Page) {
  const type = page.getByRole('button', { name: 'Enter the code instead', exact: true }), field = page.locator('#customer-voucher-code');
  await expect(type.or(field)).toBeVisible();
  if (await type.isVisible()) await type.click();
  return field;
}
