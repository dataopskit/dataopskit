import { expect, type Page } from '@playwright/test';

/** The header's "Offline" toggle (BaseLayout.astro, scripts/offline-control.ts). */
export function offlineToggle(page: Page) {
  return page.getByRole('button', { name: 'Offline', exact: true });
}

/** Opens the header's offline panel if it is closed. */
export async function openOfflinePanel(page: Page) {
  const toggle = offlineToggle(page);
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
}

/** Opens the offline panel and clicks "Make available offline". Callers wait for Ready themselves:
 * the panel stays open, so `[data-state="ready"]` (the panel's badge) becomes visible. */
export async function startOfflineCopy(page: Page) {
  await openOfflinePanel(page);
  await page.getByRole('button', { name: 'Make available offline' }).click();
}
