import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { cspViolations, downloadFrom, dropFile, expectCleanNetwork, watch } from './data-studio.ts';
import { startOfflineCopy } from './harness/offline.ts';

const PAGE = '/tools/csv-file-load-doctor/';
const FIXTURES = new URL('../../packages/tools/DAT-19/fixtures/', import.meta.url);
const fixture = (name: string) => new URL(name, FIXTURES).pathname;
const PRIVATE = 'PRIVATE_CUSTOMER_SENTINEL';
const XSS = `<img src=https://${PRIVATE}.invalid/x onerror=alert(1)>`;

const field = (page: Page, name: string) => page.locator(`[data-field="${name}"]`);
const fileInput = (page: Page) => page.locator('input[type=file][aria-label="CSV or text file"]');
const result = (page: Page) => page.getByRole('region', { name: 'File diagnosis' });

test.describe('DAT-19 CSV file load doctor', () => {
  test('diagnoses a private file, repairs only what is chosen, and nothing leaves the page @smoke', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('CSV File Load Doctor');
    await expect(page.locator('.limits-box')).toContainText('Windows-1252 (Latin-1)');
    w.inputStarted();

    // The user's own Windows-1252 file, with a ragged record and markup in a value.
    const text = `id;name;note\r\n1;Zoë ${PRIVATE};${XSS}\r\n2;José;short\r\n3;Ana\r\n`;
    const bytes = Buffer.from([...text].map((c) => ({ ë: 0xeb, é: 0xe9 })[c as 'ë'] ?? c.charCodeAt(0)));
    await fileInput(page).setInputFiles({ name: 'export.csv', mimeType: 'text/csv', buffer: bytes });
    await expect(field(page, 'encoding')).toHaveText('Windows-1252 (Latin-1)');
    await expect(field(page, 'delimiter')).toHaveText('semicolon');
    await expect(field(page, 'records')).toHaveText('3');
    await expect(page.locator('[data-code="RAGGED_RECORDS"]')).toBeVisible();
    // Nothing is repaired, and nothing can be downloaded, until a choice is made.
    await expect(field(page, 'blocked')).toHaveText('Choose what to do with short records to build the cleaned file.');
    await expect(result(page).getByRole('button', { name: /^Download/ })).toHaveCount(0);
    // Markup stays text.
    await expect(page.getByRole('region', { name: 'Cleaned preview' })).toContainText('<img src=https://');
    expect(await page.locator(`img[src*="${PRIVATE}"]`).count()).toBe(0);

    await page.getByLabel('Short records').selectOption('pad');
    await expect(field(page, 'repairs')).toContainText('Padded 1 short record with empty fields (line 4).');
    const saved = await downloadFrom(page, 'export.clean.csv');
    expect(saved.text).toBe(`id,name,note\n1,Zoë ${PRIVATE},${XSS}\n2,José,short\n3,Ana,\n`);
    await expect(field(page, 'status')).toContainText('Saved export.clean.csv: 3 records.');

    expect(page.url()).not.toContain('#');
    expect(await cspViolations(page)).toEqual([]);
    expect(await page.locator('#dat-19-root [style]').count()).toBe(0);
    const stored = await page.evaluate(() => Object.values(localStorage).join('') + Object.values(sessionStorage).join(''));
    expect(stored).not.toContain(PRIVATE);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, [PRIVATE]);
  });

  test('reads each encoding, repairs mojibake when asked, and refuses what is not text', async ({ page }) => {
    await page.goto(PAGE);
    for (const [file, label] of [
      ['utf8-bom.csv', 'UTF-8'],
      ['utf16le.csv', 'UTF-16 LE'],
      ['utf16be.csv', 'UTF-16 BE'],
      ['windows-1252.csv', 'Windows-1252 (Latin-1)'],
    ] as const) {
      await fileInput(page).setInputFiles(fixture(file));
      await expect(field(page, 'encoding'), file).toHaveText(label);
      await expect(page.getByRole('region', { name: 'Cleaned preview' }), file).toContainText('Lefèvre, François');
    }

    await fileInput(page).setInputFiles(fixture('mojibake.csv'));
    await expect(page.locator('[data-code="MOJIBAKE"]')).toContainText('4 values look like UTF-8 read as Windows-1252');
    await expect(page.getByRole('region', { name: 'Mojibake values' })).toContainText('Café');
    await page.getByLabel('Repair mojibake').check();
    await expect(field(page, 'repairs')).toContainText('Repaired mojibake in 4 values.');
    const fixed = await downloadFrom(page, 'mojibake.clean.csv');
    expect(fixed.text).toBe('id,name,note\n1,Café,naïve “quote”\n2,Plain,ok\n3,Zoë,€5 fee\n');

    // A dropped workbook is refused with a way forward.
    await dropFile(page, '[aria-label="File and options"]', 'workbook.xlsx', readFileSync(fixture('workbook.xlsx')));
    await expect(result(page).getByRole('alert')).toContainText('This is a ZIP archive (an .xlsx workbook is one). Export the sheet as CSV first. NOT_TEXT');

    // A stray quote: read as text on Detect, and an error that names the line when quoting is chosen.
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await fileInput(page).setInputFiles(fixture('unclosed-quote.csv'));
    await expect(page.locator('[data-code="QUOTES_AS_TEXT"]')).toBeVisible();
    await page.getByLabel('Quote').selectOption('"');
    await expect(result(page).getByRole('alert')).toContainText('A quoted value that starts on line 2 is never closed');
  });

  test('first visit works offline and by keyboard', async ({ page, context }) => {
    const w = await watch(page, context);
    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('[data-state="ready"]')).toBeVisible({ timeout: 60_000 });
    await context.setOffline(true);

    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    const sampleButton = page.getByRole('button', { name: 'Try a sample', exact: true });
    await sampleButton.focus();
    await page.keyboard.press('Enter');
    await expect(field(page, 'encoding')).toHaveText('Windows-1252 (Latin-1)');
    await expect(page.getByRole('region', { name: 'Ragged records' })).toContainText('1005;Björk');
    await page.getByLabel('Short records').selectOption('pad');
    await page.getByLabel('Long records').selectOption('truncate');
    await expect(field(page, 'cleaned')).toHaveText('UTF-8, 6 records, 327 bytes. Built in this tab.');
    await expect(page.getByText('Import untrusted CSV as text. Spreadsheet apps can interpret values as formulas.')).toBeVisible();
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });
});
