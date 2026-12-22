import type { Page } from '@playwright/test';

// PasoFi checks an open payment by itself, so its manual button can go before the tap lands.
export async function confirmPayment(page: Page) {
  await page.getByRole('button', { name: 'Check payment now' }).click({ timeout: 2000 }).catch(() => undefined);
}
