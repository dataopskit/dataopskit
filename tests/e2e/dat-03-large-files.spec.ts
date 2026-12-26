/**
 * Data Studio's per-format size limits (issue #57). A file just over its format's limit is refused
 * from its size and first bytes, before the scan worker or the engine starts. A Parquet file of
 * about 70 MiB, well past the old 25 MiB limit, opens and previews.
 *
 * The over-limit files are built in the page from one repeated 1 MiB Blob, so they cost no memory.
 * The Parquet file (about 70 MiB) is written once with the Node DuckDB engine and picked by path.
 */
import { writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { chooseSizedFile, cspViolations, expectCleanNetwork, watch } from './data-studio.ts';

const PAGE = '/tools/parquet-csv-json-viewer/';
const MiB = 1024 * 1024;

const engineRequests = (w: { requests: Array<{ url: string }> }) => w.requests.filter((r) => new URL(r.url).pathname.startsWith('/duckdb/'));
const scanWorkerRequests = (w: { requests: Array<{ url: string }> }) => w.requests.filter((r) => /\/_astro\/scan\.worker-[\w-]+\.js$/.test(new URL(r.url).pathname));

test.describe('Data Studio size limits (issue #57)', () => {
  test('refuses a file just over its format limit before the scan or the engine starts', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await expect(page.locator('.limits-box')).toContainText('The file tools open Parquet files up to 512 MiB holding up to 448 MiB of data uncompressed');
    w.inputStarted();
    const status = page.locator('.studio-status');
    const alert = page.locator('.diagnostic-list[role="alert"]');

    const cases: Array<[string, number, { head?: string; tail?: string }, string]> = [
      ['PRIVATE_LIMIT.csv', 256 * MiB + 1, { head: 'id,PRIVATE_LIMIT_COLUMN\n1,2\n' }, 'CSV files over 256 MiB are not read'],
      ['PRIVATE_LIMIT.ndjson', 256 * MiB + 1, { head: '{"PRIVATE_LIMIT_COLUMN":1}\n' }, 'JSON and NDJSON files over 256 MiB are not read'],
      // Parquet by its header and footer, whatever the name.
      ['PRIVATE_LIMIT.bin', 512 * MiB + 1, { head: 'PAR1', tail: 'PAR1' }, 'Files over 512 MiB are not read'],
    ];
    for (const [name, size, content, message] of cases) {
      await chooseSizedFile(page, '.studio-file-input', name, size, content);
      await expect(status).toContainText(`Could not open ${name}. No file is active.`);
      await expect(alert).toContainText('FILE_LIMIT');
      await expect(alert).toContainText(message);
      await expect(alert).toContainText('The file tools read Parquet up to 512 MiB, CSV up to 256 MiB and JSON or NDJSON up to 256 MiB.');
    }

    // Nothing was scanned and the engine never started.
    expect(scanWorkerRequests(w)).toEqual([]);
    expect(engineRequests(w)).toEqual([]);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_LIMIT']);
  });

  test('previews a Parquet file of about 70 MiB, read in place', async ({ page, context, request, baseURL }, testInfo) => {
    test.slow();
    // Written by the same DuckDB in Node: a million rows of hashes, which barely compress.
    const engine = new NodeDuckDBEngine();
    let path: string;
    try {
      await engine.ready();
      const file = await engine.exportQuery(
        `SELECT i AS order_id, 'PRIVATE_BIG_' || (i % 1000)::VARCHAR AS label, md5(i::VARCHAR) AS note, md5((i * 7)::VARCHAR) AS note2, hash(i) AS h
         FROM range(1000000) t(i)`,
        'parquet',
        { timeoutMs: 120_000 },
      );
      path = testInfo.outputPath('PRIVATE_BIG.parquet');
      writeFileSync(path, file.bytes);
      expect(file.bytes.byteLength).toBeGreaterThan(60 * MiB);
    } finally {
      await engine.close();
    }

    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    w.inputStarted();
    await page.locator('.studio-file-input').setInputFiles(path);
    await expect(page.locator('.studio-status')).toContainText('PRIVATE_BIG.parquet: 1,000,000 records, 5 columns.', { timeout: 90_000 });
    const preview = page.getByRole('region', { name: 'First 100 of 1,000,000 records' });
    await expect(preview.locator('tbody tr')).toHaveCount(100);
    await expect(preview).toContainText('PRIVATE_BIG_0');

    expect(engineRequests(w).length).toBeGreaterThan(0);
    // Parquet is never scanned in JavaScript: the engine reads the file in place.
    expect(scanWorkerRequests(w)).toEqual([]);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_BIG']);
  });
});
