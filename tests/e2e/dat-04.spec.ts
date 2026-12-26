import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { chooseFile, cspViolations, expectCleanNetwork, fixture, watch } from './data-studio.ts';

const PAGE = '/tools/csv-json-parquet-converter/';
const panel = (page: Page) => page.locator('.studio-convert');

async function save(page: Page, label: string) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: `Convert and save ${label}`, exact: true }).click()]);
  expect(download.url()).toMatch(/^blob:/);
  const bytes = readFileSync(await download.path());
  return { name: download.suggestedFilename(), bytes, text: bytes.toString('utf8') };
}

test.describe('DAT-04 file converter', () => {
  test('CSV → Parquet → CSV keeps the values, with no request and no CSP violation @smoke', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await expect(page.getByRole('tab', { name: 'Convert', exact: true })).toHaveAttribute('aria-selected', 'true');
    w.inputStarted();

    const source = 'id,zip,price\n1,00501,12.50\n2,02134,PRIVATE_VALUE\n';
    await chooseFile(page, 'PRIVATE_SENTINEL.csv', Buffer.from(source), 'text/csv');
    // This starts the query engine, which has taken over 5 s on the CI runner.
    await expect(page.locator('.studio-status')).toContainText('PRIVATE_SENTINEL.csv: 2 records, 3 columns.', { timeout: 15_000 });
    // A CSV starts at Parquet; the codec is the one chosen.
    await expect(page.getByRole('radio', { name: 'Parquet', exact: true })).toBeChecked();
    await page.getByLabel('Compression').selectOption('zstd');
    const parquet = await save(page, 'Parquet');
    expect(parquet.name).toBe('PRIVATE_SENTINEL.parquet');
    expect(parquet.bytes.subarray(0, 4).toString('latin1')).toBe('PAR1');
    await expect(panel(page).getByRole('status').filter({ hasText: 'Saved' })).toContainText('Saved PRIVATE_SENTINEL.parquet: 2 rows');

    await chooseFile(page, 'PRIVATE_SENTINEL.parquet', parquet.bytes);
    await expect(page.locator('.studio-status')).toContainText('PRIVATE_SENTINEL.parquet: 2 records, 3 columns.');
    await page.getByRole('tab', { name: 'Preview', exact: true }).click();
    await expect(page.locator('.studio-format-grid')).toContainText(/zstd/i);
    await page.getByRole('tab', { name: 'Convert', exact: true }).click();
    await page.getByRole('radio', { name: 'CSV', exact: true }).check();
    expect((await save(page, 'CSV')).text).toBe(source);

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SENTINEL', 'PRIVATE_VALUE']);
  });

  test('a picked type, delimiter and header reach the file, and a change clears the last message', async ({ page }) => {
    await page.goto(PAGE);
    await chooseFile(page, 'codes.csv', Buffer.from('code,n\n7,1\n8,2\n'), 'text/csv');
    await page.getByRole('radio', { name: 'NDJSON', exact: true }).check();
    expect((await save(page, 'NDJSON')).text).toBe('{"code":7,"n":1}\n{"code":8,"n":2}\n');
    const saved = panel(page).getByRole('status').filter({ hasText: 'Saved' });
    await expect(saved).toHaveCount(1);

    await page.getByLabel('Type of code').selectOption('VARCHAR');
    await expect(page.getByRole('status').filter({ has: page.locator('[data-note="TYPE_OVERRIDE"]') })).toBeVisible();
    await expect(saved).toHaveCount(0);
    // The chosen format survives the re-read.
    expect((await save(page, 'NDJSON')).text).toBe('{"code":"7","n":1}\n{"code":"8","n":2}\n');

    await page.getByRole('radio', { name: 'CSV', exact: true }).check();
    await expect(saved).toHaveCount(0);
    await page.getByLabel('Output delimiter').selectOption('\t');
    await page.getByRole('checkbox', { name: 'Header row' }).uncheck();
    await expect(panel(page)).toContainText('the column names are not in the file');
    const tsv = await save(page, 'TSV');
    expect(tsv).toMatchObject({ name: 'codes.tsv', text: '7\t1\n8\t2\n' });
  });

  test('writes decimals between -1 and 1 with their zero, so the CSV opens again with the same type', async ({ page }) => {
    // The browser engine's own CSV path: DuckDB alone writes DECIMAL(2,2) 0.25 as ".25", which reads back as text.
    await page.goto(PAGE);
    await chooseFile(page, 'rates.csv', Buffer.from('id,rate\n1,0.25\n2,-0.05\n3,0\n'), 'text/csv');
    await expect(page.getByLabel('Type of rate')).toHaveValue('DECIMAL(2,2)');
    await page.getByRole('radio', { name: 'CSV', exact: true }).check();
    const saved = await save(page, 'CSV');
    expect(saved.text).toBe('id,rate\n1,0.25\n2,-0.05\n3,0.00\n');
    await chooseFile(page, 'rates-again.csv', saved.bytes, 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('rates-again.csv: 3 records, 2 columns.');
    await expect(page.getByLabel('Type of rate')).toHaveValue('DECIMAL(2,2)');
  });

  test('says what changes for this file only, and refuses a broken one', async ({ page }) => {
    await page.goto(PAGE);
    await chooseFile(page, 'orders.parquet', fixture('orders-snappy.parquet'));
    const notes = panel(page).locator('.convert-notes');
    await expect(page.getByRole('radio', { name: 'CSV', exact: true })).toBeChecked();
    await expect(notes).toContainText('which is not JSON');
    await page.getByRole('radio', { name: 'Parquet', exact: true }).check();
    await expect(notes).not.toContainText('which is not JSON');
    await expect(notes).toContainText('key/value metadata');

    await chooseFile(page, 'lossy.json', Buffer.from('[{"amount":1234567890123456.78,"id":10000000000000000003}]'), 'application/json');
    await expect(notes.locator('li').first()).toContainText('Some numbers in "amount" were rounded when the JSON file was read');

    await chooseFile(page, 'ragged.csv', fixture('ragged.csv'), 'text/csv');
    await expect(page.getByRole('alert')).toContainText('RAGGED_ROW');
    await expect(panel(page)).toHaveCount(0);
  });
});
