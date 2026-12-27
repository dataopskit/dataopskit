/**
 * "Include input in link" (SECURITY.md, layout guide section 3): off until the user ticks it, kept
 * while they edit, and off again once the document it was ticked for is replaced, however that
 * happens. Every tool is found from its tool.ts, so a new one can't be missed.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { dropFile } from './data-studio.ts';

const dir = new URL('../../packages/tools/', import.meta.url);
const tools = readdirSync(dir)
  .filter((id) => /^[A-Z]+-\d+$/.test(id))
  .map((id) => {
    const source = readFileSync(new URL(`${id}/tool.ts`, dir), 'utf8');
    const read = (key: string) => source.match(new RegExp(`^\\s*${key}:\\s*['"]([a-z0-9-]+)['"]`, 'm'))![1]!;
    return { id, slug: read('slug'), share: read('shareInput') };
  });
const optIn = tools.filter((tool) => tool.share !== 'never');

/** The label of the field that holds each opt-in tool's document. SQL Studio has its own tests below. */
const FIELDS: Record<string, string> = {
  'CLD-03': 'AWS ARN',
  'DAT-02': 'JSON document',
  'DAT-05': 'JSON or NDJSON',
  'DAT-20': 'Pasted table',
  'NET-01': 'IPv4 address / prefix',
  'NET-02': 'IPv4 address',
  'NET-03': 'CIDR list',
  'OBS-03': 'SLO target percentage',
  'ORC-01': 'Cron expression',
  'ORC-02': 'Schedule (cron or preset)',
  'ORC-03': 'Date and time: an ISO 8601 instant, or a wall time',
  'ORC-04': 'Epoch integer or ISO instant',
  'ORC-14': 'Rows: id, updated_at, visible_at',
  'SQL-12': 'Date format string',
  'SQL-13': 'Types or a column list',
};
/** These untick on every edit, which is stricter than the rule. */
const EVERY_EDIT = ['DAT-05', 'DAT-20'];

const workbench = (page: Page) => page.locator('main');
const box = (page: Page) => workbench(page).getByRole('checkbox', { name: /^Include .+ in (the )?link$/ });
const press = (page: Page, name: string) => workbench(page).getByRole('button', { name, exact: true }).click();

async function open(page: Page, slug: string) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { (window as unknown as { copied: string }).copied = text; } },
    });
  });
  await page.goto(`/tools/${slug}/`, { waitUntil: 'networkidle' });
}

/** Copies a share link and returns it with what it holds. */
async function copyLink(page: Page) {
  await page.evaluate(() => { (window as unknown as { copied: string }).copied = ''; });
  await press(page, 'Copy share link');
  await expect.poll(() => page.evaluate(() => (window as unknown as { copied: string }).copied)).toContain('/tools/');
  const url = await page.evaluate(() => (window as unknown as { copied: string }).copied);
  const state = url.split('#state=')[1];
  return { state, input: state && JSON.parse(Buffer.from(state, 'base64url').toString()).input };
}

/** The box is off, and a link copied now holds no input. */
async function expectNotShared(page: Page) {
  await expect(box(page)).not.toBeChecked();
  expect((await copyLink(page)).input).toBeUndefined();
}

test('every opt-in tool is listed here', () => {
  expect([...Object.keys(FIELDS), 'SQL-04'].sort()).toEqual(optIn.map((tool) => tool.id).sort());
});

for (const { id, slug } of optIn.filter((tool) => tool.id !== 'SQL-04')) {
  test(`${id} shares input only while the box is ticked for the document on screen`, async ({ page }) => {
    await open(page, slug);
    const field = page.getByLabel(FIELDS[id]!, { exact: true });
    const start = async () => {
      await press(page, 'Try a sample');
      await expect(field).not.toHaveValue('');
      await expect(field).toBeEditable();
      await box(page).check();
    };

    await test.step('off by default', () => expectNotShared(page));

    let sampleLink = '';
    await test.step('a ticked box puts the input in the link', async () => {
      await start();
      const { state, input } = await copyLink(page);
      expect(JSON.stringify(input)).toContain(JSON.stringify(await field.inputValue()));
      sampleLink = state!;
    });

    await test.step('typing keeps it ticked', async () => {
      await field.press('ControlOrMeta+End');
      await page.keyboard.type('1');
      if (EVERY_EDIT.includes(id)) await expectNotShared(page);
      else await expect(box(page)).toBeChecked();
    });

    const replace: Record<string, () => Promise<unknown>> = {
      Clear: () => press(page, 'Clear'),
      'emptied by hand, then typed': async () => {
        await field.press('ControlOrMeta+a');
        await page.keyboard.press('Backspace');
        await page.keyboard.type('2');
      },
      'select all, then paste': async () => {
        await field.press('ControlOrMeta+a');
        await page.keyboard.insertText('22');
        await expect(field).toHaveValue('22');
      },
      'Try a sample': () => press(page, 'Try a sample'),
      'another link opened in this tab': async () => {
        await page.evaluate(() => { history.replaceState(null, '', location.pathname); });
        await page.evaluate((state) => { location.hash = `state=${state}`; }, sampleLink);
      },
    };
    for (const [route, action] of Object.entries(replace)) {
      await test.step(route, async () => {
        await start();
        await action();
        await expectNotShared(page);
      });
    }
  });
}

test('undo brings back a replaced document without its consent @smoke', async ({ page }) => {
  await open(page, 'ipv4-cidr-calculator');
  const field = page.getByLabel(FIELDS['NET-01']!, { exact: true });
  const before = await field.inputValue();
  await box(page).check();
  await field.press('ControlOrMeta+a');
  await page.keyboard.insertText('192.0.2.0/24');
  await expectNotShared(page);
  await box(page).check();
  await field.press('ControlOrMeta+z');
  await expect(field).toHaveValue(before);
  await expectNotShared(page);
});

test.describe('SQL-04', () => {
  const editor = (page: Page) => page.locator('.cm-content').and(page.getByRole('textbox', { name: 'SQL query' }));
  /** Types a query of the user's own over whatever is there. */
  async function write(page: Page, sql: string) {
    await editor(page).press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await page.keyboard.type(sql);
    await expect(editor(page)).toHaveText(sql);
  }

  test('shares the query only while the box is ticked for the query on screen', async ({ page }) => {
    await open(page, 'sql-studio');
    await expect(editor(page)).toBeVisible();
    await expectNotShared(page);

    await write(page, 'SELECT 1');
    await box(page).check();
    await page.keyboard.press('Tab');
    await editor(page).press('ControlOrMeta+End');
    await page.keyboard.type('2 AS n');
    await expect(box(page)).toBeChecked();
    const { state, input } = await copyLink(page);
    expect(input).toEqual({ sql: 'SELECT 12 AS n' });

    const replace: Record<string, () => Promise<unknown>> = {
      'emptied by hand, then typed': () => write(page, 'SELECT 3'),
      'select all, then paste': async () => {
        await editor(page).press('ControlOrMeta+a');
        await page.keyboard.insertText('SELECT 4');
        await expect(editor(page)).toHaveText('SELECT 4');
      },
      'a dropped .sql file': async () => {
        await dropFile(page, '.studio-dropzone', 'other.sql', Buffer.from('SELECT 5'));
        await expect(editor(page)).toHaveText('SELECT 5');
      },
      'undo back to the query before the file': async () => {
        await editor(page).press('ControlOrMeta+z');
        await expect(editor(page)).not.toHaveText('SELECT 5');
      },
      'another link opened in this tab': async () => {
        await page.evaluate((hash) => { location.hash = `state=${hash}`; }, state);
        await expect(editor(page)).toHaveText('SELECT 12 AS n');
      },
    };
    for (const [route, action] of Object.entries(replace)) {
      await test.step(route, async () => {
        await box(page).check();
        await action();
        await expectNotShared(page);
      });
    }
  });

  test('a query from History, or the sample, needs its own tick', async ({ page }) => {
    await open(page, 'sql-studio');
    await expect(editor(page)).toBeVisible();
    await box(page).check();
    // The page still holds its starting query, so the sample brings its own.
    await page.getByRole('button', { name: 'Load sample data' }).first().click();
    await expect(editor(page)).toContainText('GROUP BY region');
    await expectNotShared(page);

    await press(page, 'Run');
    const history = page.getByRole('combobox', { name: 'History' });
    await expect(history.locator('option')).toHaveCount(2);
    await write(page, 'SELECT 2');
    await box(page).check();
    await history.selectOption({ index: 1 });
    await expect(editor(page)).toContainText('GROUP BY region');
    await expectNotShared(page);
  });
});

test('tools that never share input offer no such box', async ({ page }) => {
  test.slow();
  for (const { id, slug } of tools.filter((tool) => tool.share === 'never')) {
    await page.goto(`/tools/${slug}/`, { waitUntil: 'networkidle' });
    await expect(workbench(page).getByRole('heading', { level: 1 }), id).toBeVisible();
    await expect(workbench(page).getByRole('checkbox', { name: /\blink\b/i }), id).toHaveCount(0);
  }
});
