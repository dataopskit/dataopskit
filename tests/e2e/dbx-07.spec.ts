/**
 * DBX-07 Delta Lake transaction log explorer (#114): reads commit files in this tab only. The
 * sample, a partial log with a checkpoint and a bad line, a whole folder, and the size lines.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { buildSampleLog } from '../../packages/tools/DBX-07/sample.ts';
import { trackCsp, cspViolations } from './data-studio.ts';

const PATH = '/tools/delta-log-explorer/';

test.beforeEach(async ({ page }) => {
  await trackCsp(page);
});

const WORKER_SCRIPT = /\/_astro\/worker-[\w-]+\.js$/;

/**
 * Every request after the page settles. The only one allowed is the page's own worker script, a
 * pinned same-origin chunk that parses the log off the main thread (#3); nothing carries input.
 */
async function settle(page: Page) {
  await page.goto(PATH, { waitUntil: 'networkidle' });
  const requests: string[] = [];
  const origin = new URL(page.url()).origin;
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (url.origin === origin && WORKER_SCRIPT.test(url.pathname) && !url.search && req.method() === 'GET') return;
    requests.push(req.url());
  });
  return requests;
}

/** Holds every request for a worker script until `release`, so a parse stays in flight (#3). */
async function holdWorkerScripts(context: BrowserContext) {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  await context.route(WORKER_SCRIPT, async (route) => {
    await gate;
    // A worker the page has terminated no longer wants its script.
    await route.continue().catch(() => undefined);
  });
  return {
    async release() {
      open();
      await context.unroute(WORKER_SCRIPT);
    },
  };
}

const report = (page: Page) => page.getByRole('region', { name: 'Delta log report' });

test('the sample replays 24 commits: history, schema change, protocol and small files, with no request', async ({ page }) => {
  const requests = await settle(page);
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();

  const r = report(page);
  await expect(r.locator('[data-field="versions"]')).toHaveText('0–23');
  await expect(r.locator('[data-field="activeFiles"]')).toHaveText('35');
  await expect(r.locator('[data-field="activeRecords"]')).toHaveText('2,035,408 physical records, 2,035,405 live rows');
  await expect(r.locator('[data-field="smallShare"]')).toHaveText('89%');
  await expect(r.locator('[data-field="protocol"]')).toHaveText('3 / 7');
  await expect(r.locator('[data-field="features"]')).toContainText('deletionVectors');
  await expect(page.locator('[data-field="status"]')).toHaveText('Read 24 commits, versions 0 to 23.');

  const history = r.getByRole('region', { name: 'Commit history table' });
  await expect(history.locator('tbody tr')).toHaveCount(24);
  await expect(history.locator('tbody tr').first()).toContainText('VACUUM END');
  await expect(history.locator('tr[data-version="18"]')).toContainText('Files rearranged, data unchanged');
  await expect(history.locator('tr[data-version="18"]')).toContainText('+2 / −62');

  await expect(r.getByRole('heading', { name: 'Version 13' })).toBeVisible();
  await expect(r.locator('[data-version="13"] li')).toHaveText([
    'Added amount decimal(12,2)',
    'Added device struct',
    'Added device.os string',
    'Added device.app_version string',
  ]);

  const chart = r.getByRole('img', { name: /^Active files by size:/ });
  await expect(chart).toBeVisible();
  await expect(chart.locator('rect.dbx07-bar-small')).toHaveCount(3);

  expect(requests).toEqual([]);
  expect(await cspViolations(page)).toEqual([]);
});

test('DBX-07 separates file coverage, readable columns and changes across a gap', async ({ page }) => {
  const requests = await settle(page);
  const picker = page.locator('input[type=file]:not([webkitdirectory])');
  const r = report(page);
  const metadata = (version: number, fields: string[] | null, partitionColumns: string[] = []) => {
    const schemaString = fields ? JSON.stringify({ type: 'struct', fields: fields.map((name) => ({ name, type: 'long' })) }) : '{';
    return {
      name: String(version).padStart(20, '0') + '.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ metaData: { schemaString, partitionColumns } })),
    };
  };
  await picker.setInputFiles(metadata(0, null));
  await expect(r).toContainText('File history complete from version 0');
  await expect(r).toContainText('No readable column schema');
  const start = metadata(0, ['id']);
  const broken = metadata(1, null, ['id']);
  await picker.setInputFiles([start, broken]);
  await expect(r).toContainText('Last readable columns from version 0');
  await expect(r).toContainText('Partition columns changed from none to id');
  await picker.setInputFiles([start, broken, metadata(2, ['id', 'amount'], ['id'])]);
  await expect(r.getByRole('heading', { name: 'Between versions 0 and 2' })).toBeVisible();
  await expect(r).toContainText('Added amount');
  await expect(r.locator('tr[data-version="2"]')).not.toContainText('Schema changed');
  await expect(r.locator('[data-field="schemaChanges"]')).toHaveText('1');
  await picker.setInputFiles([start, metadata(2, ['id'])]);
  await expect(r).toContainText('No net change');
  await expect(r).toContainText('Intermediate changes are unknown');
  await expect(r.locator('[data-field="schemaChanges"]')).toHaveText('0');
  expect(requests).toEqual([]);
  expect(await cspViolations(page)).toEqual([]);
});

test('DBX-07 refuses an empty replay and names unreadable commits alongside readable ones', async ({ page }) => {
  const requests = await settle(page);
  const picker = page.locator('input[type=file]:not([webkitdirectory])');
  const empty = { name: '00000000000000000000.json', mimeType: 'application/json', buffer: Buffer.alloc(0) };
  const r = report(page);
  await picker.setInputFiles(empty);
  await expect(r.getByRole('alert')).toContainText(empty.name);
  await expect(r.locator('[data-field="activeFiles"]')).toHaveCount(0);
  await expect(r).not.toContainText('complete from version 0');

  const unreadable = { ...empty, name: '00000000000000000001.json' };
  await picker.setInputFiles([{ ...empty, buffer: Buffer.from('{"commitInfo":{"operation":"WRITE"}}') }, unreadable]);
  await expect(r.locator('[data-code="INCOMPLETE_COMMITS"]')).toContainText(unreadable.name);
  await expect(r).toContainText('1 commit, partial history');
  await expect(r).not.toContainText('No active files after the last commit read.');
  await expect(r.getByRole('alert')).toHaveCount(0);
  expect(requests).toEqual([]);
});

test('a partial log with a checkpoint and a bad line is read with warnings, and nothing leaves the page', async ({ page }) => {
  const requests = await settle(page);
  const files = buildSampleLog().slice(5);
  const last = files[files.length - 1]!;
  const upload = [
    ...files.slice(0, -1).map((f) => ({ name: f.name.split('/').pop()!, mimeType: 'application/json', buffer: Buffer.from(f.text) })),
    { name: last.name.split('/').pop()!, mimeType: 'application/json', buffer: Buffer.from(last.text + '{"add":{"path":"PRIVATE_SENTINEL",\n') },
    { name: '00000000000000000010.checkpoint.parquet', mimeType: 'application/octet-stream', buffer: Buffer.from('PAR1') },
  ];
  await page.locator('input[type=file]:not([webkitdirectory])').setInputFiles(upload);

  const r = report(page);
  await expect(r.locator('[data-field="versions"]')).toHaveText('5–23');
  await expect(r.locator('[data-code="PARTIAL_HISTORY"]')).toContainText('starts at version 5');
  await expect(r.locator('[data-code="MALFORMED_LINE"]')).toContainText('00000000000000000023.json line 2');
  await expect(r.locator('[data-code="UNMATCHED_REMOVE"]')).toBeVisible();
  await expect(page.locator('[data-code="NOT_JSON"]')).toContainText('Left out 1 file');
  await expect(r.getByText('These counts reflect only readable actions.')).toBeVisible();

  expect(requests).toEqual([]);
  expect(await cspViolations(page)).toEqual([]);
});

test('a whole _delta_log folder can be chosen, and the size lines recount on Explore log', async ({ page }, testInfo) => {
  const dir = testInfo.outputPath('_delta_log');
  mkdirSync(dir, { recursive: true });
  for (const f of buildSampleLog()) writeFileSync(join(dir, f.name.split('/').pop()!), f.text);
  writeFileSync(join(dir, '00000000000000000010.crc'), '{}');

  await page.goto(PATH);
  await page.locator('input[webkitdirectory]').setInputFiles(dir);
  const r = report(page);
  await expect(r.locator('[data-field="versions"]')).toHaveText('0–23');
  await expect(page.locator('[data-code="NOT_JSON"]')).toContainText('Left out 1 file');

  await page.getByLabel('Small-file size (MiB)').fill('4');
  await page.getByLabel('Second size line (MiB)').fill('128');
  await page.getByRole('button', { name: 'Explore log', exact: true }).click();
  await expect(r.locator('[data-field="under4"]')).toHaveText('24 files (69%)');
  await expect(r.locator('[data-field="under128"]')).toHaveText('35 files (100%)');

  await page.getByLabel('Second size line (MiB)').fill('2');
  await page.getByRole('button', { name: 'Explore log', exact: true }).click();
  await expect(r.getByRole('alert')).toContainText('The second size must be larger than the small-file size.');
});

test('Explore log with nothing open asks for files, and Clear empties the report', async ({ page }) => {
  await page.goto(PATH);
  await page.getByRole('button', { name: 'Explore log', exact: true }).click();
  await expect(page.locator('[data-field="status"]')).toHaveText('Choose commit files first, or try the sample.');
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(report(page).locator('[data-field="versions"]')).toBeVisible();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(report(page).locator('[data-field="versions"]')).toHaveCount(0);
  await expect(page.locator('[data-field="loaded"]')).toContainText('Up to 2,000 files');
});

test('parses in a worker: busy while it runs, Cancel goes back to the last report, and the newest input wins (#3)', async ({ page, context }) => {
  const requests = await settle(page);
  const workers: string[] = [];
  page.on('worker', (worker) => workers.push(new URL(worker.url()).pathname));
  const r = report(page);
  const status = page.locator('[data-field="status"]');
  const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
  const partial = buildSampleLog()
    .slice(5)
    .map((f) => ({ name: f.name.split('/').pop()!, mimeType: 'application/json', buffer: Buffer.from(f.text) }));

  // Cancel with nothing read before: back to empty.
  let held = await holdWorkerScripts(context);
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(status).toHaveText('Parsing locally…');
  await expect(status).toHaveAttribute('aria-busy', 'true');
  await cancel.click();
  await expect(status).toHaveText('Cancelled. Nothing was read.');
  await expect(cancel).toHaveCount(0);
  await expect(page.locator('[data-field="loaded"]')).toContainText('Up to 2,000 files');
  await held.release();
  await expect(r.locator('[data-field="versions"]')).toHaveCount(0);

  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(r.locator('[data-field="versions"]')).toHaveText('0–23');

  // Cancel other files: the sample's report comes back, and the new files never show.
  held = await holdWorkerScripts(context);
  await page.locator('input[type=file]:not([webkitdirectory])').setInputFiles(partial);
  await expect(status).toHaveText('Parsing locally…');
  await expect(r.locator('[data-field="versions"]')).toHaveCount(0);
  await cancel.click();
  await expect(status).toHaveText('Cancelled. The files read before are shown again.');
  await expect(r.locator('[data-field="versions"]')).toHaveText('0–23');
  await expect(page.locator('[data-field="loaded"]')).toHaveText('24 files open.');
  await held.release();

  // A newer input stops the parse in flight: only the newest report reaches the page.
  held = await holdWorkerScripts(context);
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await page.locator('input[type=file]:not([webkitdirectory])').setInputFiles(partial);
  await held.release();
  await expect(r.locator('[data-field="versions"]')).toHaveText('5–23');
  await expect(status).toHaveText('Read 19 commits, versions 5 to 23.');

  expect(workers.some((p) => WORKER_SCRIPT.test(p))).toBe(true);
  expect(requests).toEqual([]);
  expect(await cspViolations(page)).toEqual([]);
});
