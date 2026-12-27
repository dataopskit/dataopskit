import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

// A line chart's points are 2 px across the middle, so a finger or a pointer only has to come near one.

const chart = (page: Page) => page.locator('.obs03-burn');
const readout = (page: Page) => chart(page).locator('.dok-viz-readout');
const HINT = /use the arrow keys to read values/;

async function openChart(page: Page) {
  await page.goto('/tools/slo-error-budget-calculator/', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await chart(page).locator('svg').evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await expect(readout(page)).toHaveText(HINT);
}

/** The middle of a point on the screen, by its place in keyboard order. */
const middle = (page: Page, i: number) =>
  chart(page).locator('circle').nth(i).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });

/** What the keyboard reads for each point: the exact lines a tap should give. */
async function keyboardLines(page: Page) {
  const lines: string[] = [];
  await chart(page).locator('svg').focus();
  for (let i = 0; i < (await chart(page).locator('circle').count()); i++) {
    await page.keyboard.press(i ? 'ArrowRight' : 'Home');
    lines.push((await readout(page).textContent())!);
  }
  await page.keyboard.press('Escape');
  await expect(readout(page)).toHaveText(HINT);
  return lines;
}

async function savedSvg(page: Page, press: 'tap' | 'click') {
  const waiting = page.waitForEvent('download');
  await chart(page).getByRole('button', { name: 'Download SVG' })[press]();
  return readFile(await (await waiting).path(), 'utf8');
}

for (const width of [320, 390]) {
  test.describe(`touch at ${width} px`, () => {
    test.use({ viewport: { width, height: 800 }, hasTouch: true });

    test('a tap near a point reads it and keeps it', async ({ page }) => {
      await openChart(page);
      await expect(readout(page).locator('.dok-viz-tap')).toBeVisible();
      await expect(readout(page).locator('.dok-viz-hover')).toBeHidden();
      const lines = await keyboardLines(page);
      for (const i of [1, 3, 5, 7]) {
        const at = await middle(page, i);
        for (const [dx, dy] of [[0, 0], [5, -14], [3, 12]] as const) {
          await page.touchscreen.tap(at.x + dx, at.y + dy);
          await expect(readout(page), `point ${i}, ${dx} and ${dy} px away`).toHaveText(lines[i]!);
          await expect(chart(page).locator('circle.dok-viz-active')).toHaveCount(1);
        }
      }
      // Well away from every point: nothing is read.
      const top = await middle(page, 0);
      const right = await middle(page, 1);
      await page.touchscreen.tap(right.x - 20, top.y + 40);
      await expect(readout(page)).toHaveText(HINT);
    });

    test('points in the same place are read in turn', async ({ page }) => {
      await openChart(page);
      const lines = await keyboardLines(page);
      const at = await middle(page, 0);
      const seen = new Set<string>();
      for (let i = 0; i < 4; i++) {
        const before = await readout(page).textContent();
        await page.touchscreen.tap(at.x, at.y);
        await expect(readout(page)).not.toHaveText(before!);
        seen.add((await readout(page).textContent())!);
      }
      expect([...seen].sort()).toEqual([lines[0], lines[2], lines[4], lines[6]].sort());
    });

    test('Download SVG works at the first tap after a point, and saves the same file', async ({ page }) => {
      await openChart(page);
      const plain = await savedSvg(page, 'tap');
      const at = await middle(page, 1);
      await page.touchscreen.tap(at.x, at.y);
      await expect(readout(page)).not.toHaveText(HINT);
      expect(await savedSvg(page, 'tap')).toBe(plain);
    });
  });
}

test('a pointer near a point reads it, and leaving the chart clears it', async ({ page }) => {
  await openChart(page);
  const lines = await keyboardLines(page);
  const plain = await savedSvg(page, 'click');
  const at = await middle(page, 3);
  await page.mouse.move(at.x + 4, at.y - 10);
  await expect(readout(page)).toHaveText(lines[3]!);
  await page.mouse.move(at.x, at.y - 400);
  await expect(readout(page)).toHaveText(HINT);
  expect(await savedSvg(page, 'click')).toBe(plain);
});
