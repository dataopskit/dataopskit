import { expect, type Page } from '@playwright/test';
import { sampleActions, tools } from './tool-samples.ts';

/**
 * Open a fresh tool for interaction or layout checks, without clicking or scrolling.
 * The server can render an enabled button before React hydrates it. React installs
 * an onclick property on buttons with an onClick prop at mount/hydration. Use it
 * only as a mount signal, then let the test assert the actual behaviour.
 * This does not wait for background work, results, or late network requests.
 */
export async function openTool(page: Page, slug: string) {
  const name = sampleActions(tools[slug]!)[0]!;
  await page.goto(`/tools/${slug}/`);
  const button = page.locator('main').getByRole('button', { name, exact: true });
  await expect(button).toBeVisible();
  await expect.poll(() => button.evaluate(el => typeof el.onclick), {
    message: `${slug}: waiting for React to mount “${name}”`,
  }).toBe('function');
  await expect(button).toBeEnabled();
  await page.evaluate(() => document.fonts.ready);
}

/**
 * Wait two animation frames and a macrotask so pending React effects, microtasks, and layout
 * work have run without sleeping for a fixed wall-clock duration.
 */
export async function settleFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0))),
      ),
  );
}
