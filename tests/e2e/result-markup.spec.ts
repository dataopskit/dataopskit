/**
 * Result-state markup (#147). Three WCAG 2.1 AA checks that axe-core reported on tool results,
 * run here without adding axe as a dependency:
 * - headings in <main> never skip a level going down (axe `heading-order`);
 * - a <dl> holds only <dt>/<dd> groups, optionally wrapped in a <div> (axe `list`/`definition-list`);
 * - aria-label sits only on elements that may carry a name (axe `aria-prohibited-attr`).
 */
import { expect, test, type Page } from '@playwright/test';
import { sampleActions, tools } from './harness/tool-samples.ts';

async function markupProblems(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const problems: string[] = [];
    const describe = (el: Element) =>
      `<${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? ` class="${el.className}"` : ''}>`;

    let previous = 0;
    for (const heading of document.querySelectorAll('main h1, main h2, main h3, main h4, main h5, main h6')) {
      const level = Number(heading.tagName[1]);
      if (previous && level > previous + 1) problems.push(`heading h${previous} → h${level}: ${heading.textContent?.trim()}`);
      previous = level;
    }

    const allowed = new Set(['DT', 'DD', 'SCRIPT', 'TEMPLATE']);
    for (const list of document.querySelectorAll('dl')) {
      for (const child of list.children) {
        if (allowed.has(child.tagName)) continue;
        if (child.tagName === 'DIV' && Array.from(child.children).every((c) => allowed.has(c.tagName))) continue;
        problems.push(`${describe(child)} inside <dl>${child.tagName === 'DIV' ? ' holds more than <dt>/<dd>' : ''}`);
      }
    }

    // Elements whose implicit role is generic (or none) may not be named with aria-label.
    const unnamed = 'div, span, p, b, i, strong, em, code, pre, small, svg g';
    for (const el of document.querySelectorAll(`[aria-label]:is(${unnamed}):not([role])`)) {
      problems.push(`aria-label="${el.getAttribute('aria-label')}" on ${describe(el)} with no role`);
    }
    return problems;
  });
}

/** Codes such as FORMATTING on notes and warnings. A code belongs on an error, to search for or quote. */
const noteCodes = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('main .diagnostic-code')]
      .filter((el) => !el.closest('.diagnostic-error, .field-error, [role="alert"]'))
      .map((el) => el.textContent),
  );

test('the home page passes the checks, with its search results and preview showing', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#home-title')).toHaveText('Browser tools for data analysts, data engineers and platform engineers');
  // The hero's search lists, including the SQL Crack link (#24), are in the checked markup too.
  await page.getByLabel('Find a tool').fill('visualize sql');
  await expect(page.getByRole('link', { name: /Visualize query flow in SQL Crack/ })).toBeVisible();
  expect(await markupProblems(page)).toEqual([]);
  await page.getByLabel('Find a tool').fill('csv');
  await expect(page.getByRole('list', { name: 'Top matches' })).toBeVisible();
  expect(await markupProblems(page)).toEqual([]);
});

for (const [slug, tool] of Object.entries(tools)) {
  const { output } = tool;
  test(`${slug} sample result passes the markup checks`, async ({ page }) => {
    await page.goto(`/tools/${slug}/`);
    for (const name of sampleActions(tool)) await page.getByRole('button', { name, exact: true }).click();
    await expect(page.locator(output).first()).toBeVisible({ timeout: 30_000 });
    expect(await markupProblems(page)).toEqual([]);
    // A tool can have several interactive charts, but their instructions appear only once.
    expect(await page.locator('.dok-viz-hint:visible').count()).toBeLessThanOrEqual(1);
    expect(await noteCodes(page)).toEqual([]);
  });
}
