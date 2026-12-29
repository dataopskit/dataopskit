import { expect, test } from '@playwright/test';
import { chooseFile, chooseSizedFile, cspViolations, downloadFrom, dropFile, expectCleanNetwork, fixture, watch } from './data-studio.ts';
import { startOfflineCopy } from './harness/offline.ts';

const PAGE = '/tools/parquet-csv-json-viewer/';

test.describe('DAT-03 Parquet, CSV and JSON viewer', () => {
  test('previews the sample, a dropped Parquet file and a picked CSV; refuses bad files; no request carries input', { tag: '@smoke' }, async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    // The engine starts on the first file, never on page load.
    expect(w.requests.some((r) => r.url.includes('/duckdb/'))).toBe(false);
    await expect(page.locator('.limits-box')).toContainText('Avro files are not supported.');
    w.inputStarted();

    // Sample: exact BIGINT, NULL vs empty vs the text "NULL".
    await page.getByRole('button', { name: 'Try a CSV sample', exact: true }).click();
    // This starts the query engine, which has taken over 5 s on the CI runner.
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records, 7 columns.', { timeout: 15_000 });
    const records = page.getByRole('region', { name: 'All 6 records' });
    await expect(records.getByRole('cell', { name: '9007199254740993' })).toBeVisible();
    await expect(records.locator('.dv-null').first()).toHaveText('NULL');
    await expect(records.locator('.dv-empty')).toHaveText('empty');
    // CSV types (#55): DECIMAL money and a TIMESTAMPTZ instant, each with a type picker.
    await expect(page.getByLabel('Type of amount')).toHaveValue('DECIMAL(6,2)');
    await expect(page.getByLabel('Type of ordered_at')).toHaveValue('TIMESTAMPTZ');
    await expect(records.getByRole('cell', { name: '2026-11-02T09:15:00Z' })).toBeVisible();
    await page.getByLabel('Type of amount').selectOption('VARCHAR');
    await expect(page.getByRole('status').filter({ has: page.locator('[data-note="TYPE_OVERRIDE"]') })).toBeVisible();
    await expect(page.getByLabel('Type of amount')).toHaveValue('VARCHAR');
    await expect(page.getByLabel('Type of amount')).toContainText('DECIMAL(6,2) (inferred)');
    const overridden = JSON.parse((await downloadFrom(page, 'JSON')).text) as Array<{ amount: unknown }>;
    expect(overridden[0]?.amount).toBe('129.90');
    await page.getByLabel('Type of amount').selectOption('DECIMAL(6,2)');
    await expect(page.getByLabel('Type of amount')).toHaveValue('DECIMAL(6,2)');
    await expect(page.getByRole('status').filter({ has: page.locator('[data-note="TYPE_OVERRIDE"]') })).toHaveCount(0);

    // Every CSV type, and the fallbacks to text.
    await chooseFile(page, 'types.csv', fixture('types.csv'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('types.csv: 3 records, 10 columns.');
    for (const [column, type] of [
      ['amount', 'DECIMAL(5,2)'],
      ['ratio', 'DOUBLE'],
      ['day', 'DATE'],
      ['local_time', 'TIMESTAMP'],
      ['instant', 'TIMESTAMPTZ'],
      ['active', 'BOOLEAN'],
    ]) {
      await expect(page.getByLabel(`Type of ${column}`)).toHaveValue(type!);
    }
    await expect(page.getByRole('region', { name: 'Schema' }).getByRole('row', { name: /bad_day/ })).toContainText('VARCHAR');

    // A Parquet file dropped on the page: declared types, row groups, codec, writer, metadata.
    await dropFile(page, '.studio-dropzone', 'PRIVATE_SENTINEL.parquet', fixture('orders-snappy.parquet'));
    await expect(page.locator('.studio-status')).toContainText('PRIVATE_SENTINEL.parquet: 3 records, 7 columns.');
    const file = page.locator('.studio-format-grid');
    await expect(file).toContainText('3 groups (rows: 1, 1, 1)');
    await expect(file).toContainText('snappy');
    await expect(file).toContainText('parquet-cpp-arrow version 26.0.1');
    await expect(file).toContainText('fixture: DataOpsKit');
    const schema = page.getByRole('region', { name: 'Schema' });
    await expect(schema).toContainText('DECIMAL(10,2)');
    await expect(schema).toContainText('LIST<VARCHAR>');
    await expect(schema).toContainText('STRUCT<tag VARCHAR>');
    await expect(page.getByRole('cell', { name: '2024-02-29T12:30:00Z' })).toBeVisible();

    // A ragged CSV stops with the record number.
    await chooseFile(page, 'ragged.csv', fixture('ragged.csv'), 'text/csv');
    await expect(page.getByRole('alert')).toContainText('RAGGED_ROW');
    await expect(page.getByRole('alert')).toContainText('Record 2 has 1 field; the header has 2.');
    // It points to the CSV File Load Doctor (#12).
    await expect(page.getByRole('alert').getByRole('link', { name: 'Open the CSV File Load Doctor' })).toHaveAttribute('href', '/tools/csv-file-load-doctor/');

    // A tied header asks for the delimiter; choosing one imports it.
    await chooseFile(page, 'PRIVATE_SENTINEL.csv', Buffer.from('a,b;PRIVATE_SENTINEL\n1,2;3\n'), 'text/csv');
    await expect(page.getByRole('alert')).toContainText('AMBIGUOUS_DIALECT');
    await page.getByLabel('Delimiter').selectOption(';');
    await expect(page.locator('.studio-status')).toContainText('PRIVATE_SENTINEL.csv: 1 record, 2 columns.');
    await expect(page.getByRole('region', { name: 'Schema' })).toContainText('a,b');

    // Over the CSV cap (issue #57): refused before it is read.
    await chooseSizedFile(page, '.studio-file-input', 'big.csv', 256 * 1024 * 1024 + 1, { head: 'a,b\n' });
    await expect(page.getByRole('alert')).toContainText('FILE_LIMIT');
    await expect(page.getByRole('alert')).toContainText('CSV files over 256 MiB are not read');

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SENTINEL']);
  });

  test('warns about a first row that looks like data and about pipes; every tab keeps the warning (#131, #132)', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    w.inputStarted();
    const notice = page.locator('.data-studio > .diagnostic-list .diagnostic-warning');

    await chooseFile(page, 'no-header.csv', Buffer.from('1,PRIVATE_SENTINEL,10.5\n2,Bo,7.25\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('no-header.csv: 1 record, 3 columns.');
    await expect(notice).toHaveCount(1);
    await expect(notice).toContainText('The first row looks like data, not column names: "1", "10.5".');
    for (const tab of ['Profile', 'DDL', 'SQL', 'Preview']) {
      await page.getByRole('tab', { name: tab, exact: true }).click();
      await expect(notice).toBeVisible();
    }

    // Columns named after years are a real header.
    await chooseFile(page, 'years.csv', Buffer.from('region,2024,2025\nEMEA,10,12\nAPAC,9,14\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('years.csv: 2 records, 3 columns.');
    await expect(notice).toHaveCount(0);

    await chooseFile(page, 'pipes.csv', Buffer.from('id|PRIVATE_SENTINEL\n1|Ana\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('pipes.csv: 1 record, 1 column.');
    await expect(notice).toHaveCount(1);
    await expect(notice).toContainText('The file opened as one column, and its header holds pipes: "id|PRIVATE_SENTINEL".');
    await expect(notice).toContainText('Open the CSV File Load Doctor, which reads pipes and can save the file with commas.');
    await expect(notice.getByRole('link', { name: 'Open the CSV File Load Doctor' })).toHaveAttribute('href', '/tools/csv-file-load-doctor/');
    // A long header has no spaces to wrap at: the notice must not widen a phone's page.
    await page.setViewportSize({ width: 320, height: 800 });
    await chooseFile(page, 'long.csv', Buffer.from('id|name|city_of_residence|amount_in_euros\n1|Ana|Paris|10\n'), 'text/csv');
    await expect(notice).toContainText('amount_in_euros');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SENTINEL']);
  });

  test('saves every record in each format (CSV → Parquet and back), and the profile; nothing is sent', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await expect(page.locator('.limits-box')).toContainText('Downloads save every record as CSV, JSON, NDJSON or Parquet');
    w.inputStarted();
    await page.getByRole('button', { name: 'Try a CSV sample', exact: true }).click();
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records, 7 columns.');

    await expect(page.locator('.studio-download').getByText('Import untrusted CSV as text. Spreadsheet apps can interpret values as formulas.')).toBeVisible();
    const csv = await downloadFrom(page, 'CSV');
    expect(csv.fileName).toBe('orders.csv');
    const lines = csv.text.split('\n');
    expect(lines[0]).toBe('order_id,customer,region,amount,quantity,ordered_at,note');
    expect(lines[1]).toBe('9007199254740993,SYNTH_C001,EMEA,129.90,3,2026-11-02 09:15:00+00,');
    expect(lines[3]).toBe('9007199254740995,SYNTH_C003,APAC,2450.00,12,2026-11-03 08:40:00+00,""');
    expect(lines[4]).toBe('9007199254740996,SYNTH_C001,EMEA,89.50,,2026-11-03 13:05:00+00,NULL');
    expect(csv.text).toContain('"Two lines:\nleave at the door"');

    const json = JSON.parse((await downloadFrom(page, 'JSON')).text) as Array<Record<string, unknown>>;
    expect(json.map((r) => r.note)).toEqual([null, 'Gift wrap, please', '', 'NULL', 'Two lines:\nleave at the door', null]);
    const ndjson = (await downloadFrom(page, 'NDJSON')).text.trimEnd().split('\n');
    expect(ndjson.map((line) => JSON.parse(line) as unknown)).toHaveLength(6);

    const parquet = await downloadFrom(page, 'Parquet');
    expect(parquet.fileName).toBe('orders.parquet');
    await dropFile(page, '.studio-dropzone', 'PRIVATE_SENTINEL.parquet', parquet.bytes);
    await expect(page.locator('.studio-status')).toContainText('PRIVATE_SENTINEL.parquet: 6 records, 7 columns.');
    await expect(page.getByRole('region', { name: 'Schema' })).toContainText('BIGINT');
    await expect(page.getByRole('cell', { name: '9007199254740998' })).toBeVisible();
    // And back to CSV from the Parquet file.
    const back = await downloadFrom(page, 'CSV');
    expect(back.fileName).toBe('PRIVATE_SENTINEL.csv');
    expect(back.text).toBe(csv.text);

    // The column profile downloads too.
    await page.getByRole('tab', { name: 'Profile', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Column profile', exact: true })).toContainText('Profile of all 6 records');
    const profile = await downloadFrom(page, 'CSV');
    expect(profile.fileName).toBe('PRIVATE_SENTINEL-profile.csv');
    expect(profile.text.split('\n')[0]).toBe('column,type,missing,empty,distinct,top_values,min,max,mean,median,stddev');
    expect(profile.text).toContain('\nnote,VARCHAR,2,1,');
    const profileJson = JSON.parse((await downloadFrom(page, 'JSON')).text) as Array<{ column: string }>;
    expect(profileJson.map((r) => r.column)).toContain('note');
    expect((await downloadFrom(page, 'NDJSON')).text.trimEnd().split('\n').map((line) => JSON.parse(line) as unknown)).toHaveLength(profileJson.length);
    await expect(page.getByRole('button', { name: 'Download Parquet', exact: true })).toHaveCount(0);

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SENTINEL']);
  });

  test('shows numbers inside nested values as numbers in the Preview, Profile and SQL tabs (#133)', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text: string) => void ((window as unknown as { __copied?: string }).__copied = text) },
      });
    });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await chooseFile(page, 'nested.json', Buffer.from('[{"id":1,"m":{"n":1,"s":"1"},"l":[1,9007199254740993]}]'), 'application/json');
    await expect(page.locator('.studio-status')).toContainText('nested.json: 1 record, 3 columns.');
    const nested = page.locator('[role="tabpanel"]:not([hidden]) .dv-nested');
    await expect(nested).toHaveText(['{"n":1,"s":"1"}', '[1,9007199254740993]']);
    await page.getByRole('button', { name: 'Copy as Markdown' }).click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __copied?: string }).__copied))
      .toContain('| 1 | {"n":1,"s":"1"} | [1,9007199254740993] |');

    await page.getByRole('tab', { name: 'Profile', exact: true }).click();
    await expect(nested).toHaveText(['{"n":1,"s":"1"}', '[1,9007199254740993]']);

    await page.getByRole('tab', { name: 'SQL', exact: true }).click();
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(nested).toHaveText(['{"n":1,"s":"1"}', '[1,9007199254740993]']);
  });

  test('is keyboard reachable and renders as text, never as HTML', async ({ page, browserName }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const choose = page.getByRole('button', { name: 'Choose a file' });
    await choose.focus();
    // Safari (WebKit on macOS) moves focus between buttons with Option+Tab by default.
    await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
    await expect(page.getByRole('button', { name: 'Try a CSV sample', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('.studio-status')).toContainText('6 records');

    const html = '<img src=x onerror="window.__pwned=1">';
    await chooseFile(page, 'x.csv', Buffer.from(`"${html.replaceAll('"', '""')}"\n"${html.replaceAll('"', '""')}"\n`), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('1 record');
    await expect(page.getByRole('cell', { name: html }).first()).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    expect(await page.locator('.data-studio img').count()).toBe(0);
  });

  test('works offline on a first visit once the site is cached', async ({ page, context }) => {
    const w = await watch(page, context);
    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('[data-state="ready"]')).toBeVisible({ timeout: 60_000 });
    await context.setOffline(true);

    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Try a Parquet sample' }).click();
    await expect(page.locator('.studio-status')).toContainText('orders.parquet: 3 records, 7 columns.');
    await chooseFile(page, 'mixed.csv', fixture('mixed.csv'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('mixed.csv: 2 records, 2 columns.');
    await expect(page.locator('.studio-format-grid')).toContainText('semicolon');
    expect(w.consoleErrors).toEqual([]);
  });
});
