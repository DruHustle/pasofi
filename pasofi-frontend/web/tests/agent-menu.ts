import { expect, type Page } from '@playwright/test';

// The agent workspace shows one section at a time. Narrow screens keep the
// section menu behind a "Menu · <section>" toggle.
export async function openAgentSection(page: Page, name: string) {
  const nav = page.locator('#agent-nav');
  await expect(nav).toBeAttached();
  const menu = page.getByRole('button', { name: /^Menu · / });
  if (await menu.isVisible()) await menu.click();
  await nav.getByRole('button', { name, exact: true }).click();
  await expect(page.locator('.admin-page-head h3')).toHaveText(name);
}
