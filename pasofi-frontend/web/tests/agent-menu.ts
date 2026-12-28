import { expect, type Page } from '@playwright/test';

// The agent workspace shows one section at a time. Narrow screens keep the
// section menu behind a "Menu · <section>" toggle.
export async function openAgentSection(page: Page, name: string) {
  const nav = page.locator('#agent-nav');
  await expect(nav).toBeAttached();
  const menu = page.getByRole('button', { name: /^Menu · / });
  if (await menu.isVisible()) await menu.click();
  // Refunds carries the number that waits for the agent.
  await nav.getByRole('button', { name: new RegExp(`^${name}(?: \\(\\d+\\))?$`) }).click();
  await expect(page.locator('.admin-page-head h3')).toHaveText(name);
}

/** Sell's own site choice; the one under Payment links is hidden while Sell is shown. */
export const sellingAt = (page: Page) => page.getByRole('combobox', { name: 'Selling at', exact: true });
/** Where a card's code or a customer's code is typed. */
export const codeEntry = (page: Page) => page.getByLabel(/^Or type the/);
/** One button reads both a voucher card and the code on a customer's screen. */
export const scanButton = (page: Page) => page.getByRole('button', { name: /^Scan (?:voucher or )?customer’s code$/ });
export async function enterCode(page: Page, code: string) {
  await codeEntry(page).fill(code);
  await page.getByRole('button', { name: 'Check code', exact: true }).click();
}
