/**
 * Try a sample and Clear replace what someone typed, so undo has to bring it back (layout guide
 * section 3). The history is the browser's own: nothing is stored, sent or put in the address.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';

const dir = new URL('../../packages/tools/', import.meta.url);
const slugOf = (id: string) => readFileSync(new URL(`${id}/tool.ts`, dir), 'utf8').match(/^\s*slug:\s*['"]([^'"]+)/m)![1]!;

/** The labels of the fields that Try a sample and Clear replace. */
const FIELDS: Record<string, string[]> = {
  'CLD-03': ['AWS ARN'],
  'DAT-02': ['JSON document'],
  'DAT-05': ['JSON or NDJSON'],
  'DAT-20': ['Pasted table'],
  'DAT-21': ['List A (one value per line)', 'List B (one value per line)'],
  'DAT-23': ['Listing or manifest CSV'],
  'IDN-01': ['JWT / JWS token (3-part dot-separated)'],
  'NET-01': ['IPv4 address / prefix'],
  'NET-02': ['IPv4 address'],
  'NET-03': ['CIDR list'],
  'ORC-01': ['Cron expression'],
  'ORC-03': ['Date and time: an ISO 8601 instant, or a wall time'],
  'ORC-04': ['Epoch integer or ISO instant'],
  'ORC-14': ['Rows: id, updated_at, visible_at'],
  'SNF-01': ['Paste CSV'],
  'SQL-12': ['Date format string'],
  'SQL-13': ['Types or a column list'],
  'SWE-01': ['Input text'],
  'SWE-03': ['Before', 'After'],
  'SWE-04': ['Text to hash', 'Expected hash (optional)'],
  'SWE-07': ['Config document (YAML, JSON, or TOML)'],
  'SWE-08': ['API responses'],
};
/** Sample button name when a tool has two samples and uses a specific label. */
const SAMPLE_BUTTON: Partial<Record<string, string>> = { 'SWE-08': 'Try a REST sample' };
/** Tools where explicit Clear is final and must not be undone (covered in each tool's own spec). */
const FINAL_CLEAR = new Set(['IDN-01']);
/** Multi-line fields without such buttons (output, or DDL with its own reset). SQL-04 has sql-04-undo.spec.ts. */
const NOT_REPLACED = ['DAT-12', 'SQL-07'];
/** Also run in Firefox and WebKit on CI: one field, and two. */
const SMOKE = ['SWE-07', 'SWE-03'];

const press = (page: Page, name: string) => page.locator('main').getByRole('button', { name, exact: true }).click();
const own = (index: number) => `zqmine${index}`;

test('every tool with a multi-line field is listed here', () => {
  const found = readdirSync(dir)
    .filter((id) => /^[A-Z]+-\d+$/.test(id))
    .filter((id) => readFileSync(new URL(`${id}/ui.tsx`, dir), 'utf8').includes('<textarea'));
  expect(found.filter((id) => !FIELDS[id] && !NOT_REPLACED.includes(id))).toEqual([]);
});

/**
 * Puts the user's own text in a field. Playwright's WebKit undoes every edit since the page opened in
 * one step, even plain typing in a bare text box, so there the text is set without an edit of its own.
 */
async function write(page: Page, field: Locator, text: string) {
  if (page.context().browser()?.browserType().name() === 'webkit') {
    await field.evaluate((element: HTMLInputElement | HTMLTextAreaElement, value) => {
      const type = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
      Object.getOwnPropertyDescriptor(type.prototype, 'value')!.set!.call(element, value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
    }, text);
  } else {
    await field.click();
    await field.press('ControlOrMeta+a');
    await page.keyboard.type(text);
  }
  await expect(field).toHaveValue(text);
}

/** Presses undo in the field until it holds the text. A click ends the browser's current group of typing. */
async function undoTo(page: Page, field: Locator, text: string) {
  await expect(async () => {
    if ((await field.inputValue()) !== text) {
      await field.click();
      await page.keyboard.press('ControlOrMeta+z');
    }
    expect(await field.inputValue()).toBe(text);
  }).toPass({ intervals: [100], timeout: 5_000 });
}

for (const [id, labels] of Object.entries(FIELDS)) {
  test(`${id} undo brings back text replaced by Try a sample or Clear${SMOKE.includes(id) ? ' @smoke' : ''}`, async ({ page }) => {
    const sent: string[] = [];
    page.on('request', (request) => sent.push(request.url() + (request.postData() ?? '')));
    await page.goto(`/tools/${slugOf(id)}/`, { waitUntil: 'networkidle' });
    const fields = labels.map((label) => page.getByLabel(label, { exact: true }));
    const typeOwn = async () => {
      for (const [index, field] of fields.entries()) await write(page, field, own(index));
    };
    const expectOwn = async () => {
      for (const [index, field] of fields.entries()) await undoTo(page, field, own(index));
    };

    const sampleBtn = SAMPLE_BUTTON[id] ?? 'Try a sample';
    const routes: Record<string, string[]> = FINAL_CLEAR.has(id)
      ? { 'Try a sample': [sampleBtn] }
      : {
          'Try a sample': [sampleBtn],
          Clear: ['Clear'],
          'sample twice, then Clear': [sampleBtn, sampleBtn, 'Clear'],
        };
    for (const [route, buttons] of Object.entries(routes)) {
      await test.step(route, async () => {
        await typeOwn();
        for (const button of buttons) {
          await press(page, button);
          await expect(fields[0]!).not.toHaveValue(/zqmine/);
          await expect(fields[0]!).toBeEditable();
        }
        if (buttons.at(-1) === 'Clear') for (const field of fields) await expect(field).toHaveValue('');
        await expectOwn();
      });
    }

    await test.step('redo brings the sample again', async () => {
      await press(page, sampleBtn);
      await expect(fields[0]!).not.toHaveValue(/zqmine/);
      const sample = await fields[0]!.inputValue();
      await expectOwn();
      await expect(async () => {
        await fields[0]!.click();
        await page.keyboard.press('ControlOrMeta+Shift+Z');
        expect(await fields[0]!.inputValue()).toBe(sample);
      }).toPass({ intervals: [100], timeout: 5_000 });
    });

    await test.step('the text is kept in memory only', async () => {
      const kept = await page.evaluate(async () =>
        JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, (await indexedDB.databases()).map((db) => db.name)]));
      expect(kept).not.toContain('zqmine');
      expect(JSON.parse(kept)[3]).toEqual([]);
      expect(sent.filter((request) => request.includes('zqmine'))).toEqual([]);
    });
  });
}

test('the restored text is an ordinary edit: the sample result goes, or is worked out again', async ({ page }) => {
  await page.goto('/tools/json-flattener/', { waitUntil: 'networkidle' });
  const json = page.getByLabel('JSON or NDJSON', { exact: true });
  await write(page, json, '[{"mine":1}]');
  await press(page, 'Try a sample');
  await expect(page.getByRole('button', { name: 'Download CSV' })).toBeVisible();
  await undoTo(page, json, '[{"mine":1}]');
  await expect(page.getByRole('button', { name: 'Download CSV' })).toHaveCount(0);

  await page.goto('/tools/yaml-json-toml-converter/', { waitUntil: 'networkidle' });
  const config = page.getByLabel('Config document (YAML, JSON, or TOML)', { exact: true });
  await write(page, config, 'mine: 7');
  await press(page, 'Try a sample');
  await undoTo(page, config, 'mine: 7');
  await expect(page.getByLabel('Converted JSON')).toHaveValue(/"mine": 7/);
});

test('Clear stays quick on text too large to undo', async ({ page }) => {
  await page.goto('/tools/api-response-inspector/', { waitUntil: 'networkidle' });
  const field = page.getByLabel('API responses', { exact: true });
  const size = await field.evaluate((element: HTMLTextAreaElement) => {
    const row = `${JSON.stringify({ id: 1, note: 'x'.repeat(60) })}\n`;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(element, row.repeat(52_000));
    element.dispatchEvent(new Event('input', { bubbles: true }));
    return element.value.length;
  });
  expect(size).toBeGreaterThan(4_000_000);
  const took = await page.getByRole('button', { name: 'Clear', exact: true }).evaluate((button: HTMLButtonElement) => {
    const start = performance.now();
    button.click();
    return performance.now() - start;
  });
  expect(took).toBeLessThan(1_000);
  await expect(field).toHaveValue('');
});

test('undo of a sample or Clear unticks Include input in link', async ({ page }) => {
  await page.goto('/tools/ipv4-cidr-calculator/', { waitUntil: 'networkidle' });
  const field = page.getByLabel('IPv4 address / prefix', { exact: true });
  const box = page.getByRole('checkbox', { name: /^Include .+ in link$/ });
  for (const button of ['Clear', 'Try a sample']) {
    await write(page, field, '192.0.2.0/24');
    await press(page, button);
    await box.check();
    await undoTo(page, field, '192.0.2.0/24');
    await expect(box).not.toBeChecked();
  }
});

test('the page stays where it is, with the focus on the button @smoke', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 390, height: 600 });
  await page.goto('/tools/text-json-yaml-diff/', { waitUntil: 'networkidle' });
  for (const name of ['Clear', 'Try a sample']) {
    const button = page.locator('main').getByRole('button', { name, exact: true });
    await button.scrollIntoViewIfNeeded();
    const before = await page.evaluate(() => scrollY);
    await button.click();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect(Math.abs((await page.evaluate(() => scrollY)) - before)).toBeLessThan(2);
    // Safari doesn't focus a clicked button; the field must not take the focus either.
    if (browserName === 'webkit') expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('TEXTAREA');
    else await expect(button).toBeFocused();
  }
});
