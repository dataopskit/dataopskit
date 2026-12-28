/**
 * "Result ready" on a small screen (#220): after a run, a result that is off the screen is announced
 * and one press away. Every tool that uses ResultCue from @dataopskit/ui is checked here, so a tool
 * needs no entry of its own.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { sample, sampleActions, tools } from './harness/tool-samples.ts';

const SMALL = { width: 320, height: 640 };
const HEADER = 72;
/** As in result-cue.tsx: how much of a result's start must show to count as seen. */
const RESULT_START = 160;

const dir = new URL('../../packages/tools/', import.meta.url);
const using = readdirSync(dir)
  .filter((id) => /^[A-Z]+-\d+$/.test(id) && readFileSync(new URL(`${id}/ui.tsx`, dir), 'utf8').includes('<ResultCue'))
  .map((id) => readFileSync(new URL(`${id}/tool.ts`, dir), 'utf8').match(/^\s*slug:\s*['"]([a-z0-9-]+)['"]/m)![1]!);

const cue = (page: Page) => page.locator('[data-field="result-cue"]');
const announced = (page: Page) => page.locator('[data-field="result-cue-status"]');
const sampleButton = (page: Page, slug?: string) =>
  page.getByRole('button', { name: slug ? sampleActions(tools[slug]!)[0]! : sample, exact: true });
/** Where the panel holding a tool's sample result starts on screen, and whether it has focus. */
const panel = (page: Page, slug: string) =>
  page.locator(tools[slug]!.output).first().evaluate((output) => {
    const el = output.closest('.result-panel') ?? output.closest('section')!;
    return { top: el.getBoundingClientRect().top, focused: document.activeElement === el };
  });

const centre = (button: Locator) => button.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));

/** Two frames: long enough for the cue to have appeared, if it was going to. */
const settled = (page: Page) =>
  page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

/** Opens a tool with its sample button mid-screen, where a thumb would find it, and presses it by keyboard. */
async function trySample(page: Page, slug: string) {
  await page.goto(`/tools/${slug}/`, { waitUntil: 'networkidle' });
  const button = sampleButton(page, slug);
  await centre(button);
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator(tools[slug]!.output).first()).toBeVisible({ timeout: 20_000 });
}

test.describe('result cue at 320 px', () => {
  test.use({ viewport: SMALL, reducedMotion: 'reduce' });

  for (const slug of using) {
    test(`${slug} says when its sample result is off screen`, async ({ page }) => {
      await trySample(page, slug);
      // Loading the sample leaves keyboard focus on the button.
      await expect(sampleButton(page, slug)).toBeFocused();

      const { top: start } = await panel(page, slug);
      if (start >= HEADER && start <= SMALL.height - RESULT_START) {
        await expect(cue(page)).toHaveCount(0);
        return;
      }
      await expect(cue(page)).toBeInViewport({ ratio: 1 });
      await expect(announced(page)).toHaveText('Result ready.');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(SMALL.width);

      await cue(page).getByRole('button', { name: 'View result', exact: true }).press('Enter');
      await expect(cue(page)).toHaveCount(0);
      await expect(announced(page)).toHaveText('');
      const shown = await panel(page, slug);
      expect(shown.focused).toBe(true);
      expect(shown.top).toBeGreaterThanOrEqual(HEADER - 1);
      expect(shown.top).toBeLessThanOrEqual(HEADER + 8);
    });
  }

  test('ipv4-address-classifier cue goes when the result is scrolled to, edited or cleared', async ({ page }) => {
    const slug = 'ipv4-address-classifier';
    // The page opens with the sample's result already below. Nobody asked for it yet, so no cue.
    await page.goto(`/tools/${slug}/`, { waitUntil: 'networkidle' });
    await expect(page.locator(tools[slug]!.output)).toHaveText('100.64.1.20');
    await expect(cue(page)).toHaveCount(0);

    await trySample(page, slug);
    await expect(cue(page)).toBeVisible();
    // Scrolling there by hand, with focus on the cue: focus moves to the result, not to the page's top.
    await cue(page).getByRole('button').focus();
    await page.locator('.result-panel').evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
    await expect(cue(page)).toHaveCount(0);
    await expect(page.locator('.result-panel')).toBeFocused();

    // The main button too. Then an edit takes the cue away, and the live result brings none back.
    const address = page.getByLabel('IPv4 address', { exact: true });
    const classify = page.getByRole('button', { name: 'Classify IPv4', exact: true });
    await address.fill('10.0.0.1');
    await centre(classify);
    await classify.click();
    await expect(cue(page)).toBeVisible();
    await address.fill('10.0.0.2');
    await expect(cue(page)).toHaveCount(0);
    await expect(page.locator(tools[slug]!.output)).toHaveText('10.0.0.2');
    await expect(cue(page)).toHaveCount(0);

    await centre(classify);
    await classify.click();
    await expect(cue(page)).toBeVisible();
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(cue(page)).toHaveCount(0);
  });

  test('ipv4-address-classifier cue never carries over from a run that failed or was cleared', async ({ page }) => {
    const address = page.getByLabel('IPv4 address', { exact: true });
    const classify = page.getByRole('button', { name: 'Classify IPv4', exact: true });
    const output = page.locator(tools['ipv4-address-classifier']!.output);
    await page.goto('/tools/ipv4-address-classifier/', { waitUntil: 'networkidle' });
    const clear = page.getByRole('button', { name: 'Clear', exact: true });
    for (const clearFirst of [true, false]) {
      // From an empty form, so the failed run has no older result to fall back on.
      await clear.click();
      await address.fill('bad');
      await centre(classify);
      await classify.click();
      await expect(page.locator('.result-panel').getByRole('alert')).toBeVisible();
      await expect(cue(page)).toHaveCount(0);
      if (clearFirst) await clear.click();
      // Typing runs the tool on its own. Nobody asked for this result, so there is no cue.
      await address.fill(clearFirst ? '10.1.2.7' : '10.1.2.8');
      await expect(output).toHaveText(clearFirst ? '10.1.2.7' : '10.1.2.8');
      expect((await panel(page, 'ipv4-address-classifier')).top).toBeGreaterThan(SMALL.height - RESULT_START);
      await settled(page);
      await expect(cue(page)).toHaveCount(0);
    }
  });

  test('duplicate-finder shows no cue for a file it can\'t read, then one for the next good run', async ({ page }) => {
    await page.goto('/tools/duplicate-finder/', { waitUntil: 'networkidle' });
    await page.locator('input[type="file"]').setInputFiles({ name: 'empty.csv', mimeType: 'text/csv', buffer: Buffer.from('') });
    await expect(page.locator('.result-panel')).toContainText('The file is empty.', { timeout: 20_000 });
    await settled(page);
    await expect(cue(page)).toHaveCount(0);
    await centre(sampleButton(page));
    await sampleButton(page).click();
    await expect(cue(page)).toBeVisible({ timeout: 20_000 });
  });

  test('duplicate-finder cue also follows a chosen file, and waits until it has been read', async ({ page }) => {
    await page.goto('/tools/duplicate-finder/', { waitUntil: 'networkidle' });
    await page.locator('input[type="file"]').setInputFiles({ name: 'a.csv', mimeType: 'text/csv', buffer: Buffer.from('id,v\n1,a\n1,b\n') });
    await expect(cue(page)).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('[data-field="totalRows"]')).toHaveText('2');
    // A changed setting clears the report, so there is nothing left to view.
    await page.getByLabel('NULL key values', { exact: true }).selectOption('distinct');
    await expect(cue(page)).toHaveCount(0);
  });
});

test('ipv4-address-classifier shows no cue when the result is beside the form', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 800 });
  await trySample(page, 'ipv4-address-classifier');
  await settled(page);
  await expect(cue(page)).toHaveCount(0);
  await expect(sampleButton(page)).toBeFocused();
});
