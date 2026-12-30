import { readFileSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { cspViolations, downloadFrom, dropFile, expectCleanNetwork, watch } from './data-studio.ts';
import { gotoHome } from './paste.ts';
import { startOfflineCopy } from './harness/offline.ts';

const PAGE = '/tools/dbt-artifact-analyzer/';
const FIXTURES = new URL('../../packages/tools/ORC-11/fixtures/', import.meta.url);
const file = (path: string) => readFileSync(new URL(path, FIXTURES));
const MANIFEST = file('sample/manifest.json');
const RUN = file('sample/run_results.json');
const PRIVATE_PROJECT = 'private_project_sentinel';
const PRIVATE_HOST = 'PRIVATE_MODEL_SENTINEL';
const XSS_NAME = `<img src=https://${PRIVATE_HOST}.invalid/x onerror=alert(1)>`;

const field = (page: Page, name: string) => page.locator(`[data-field="${name}"]`);
const manifestInput = (page: Page) => page.locator('input[type=file][aria-label="manifest.json"]');
const runInput = (page: Page) => page.locator('input[type=file][aria-label="run_results.json (optional)"]');
const showTree = (page: Page) => page.getByRole('group', { name: 'Lineage view' }).getByRole('button', { name: 'Tree' }).click();
const graph = (page: Page) => page.locator('.orc11-graph');
const json = (name: string, value: unknown) => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });

/**
 * Holds every request for a worker script until `release`, so a parse stays in flight for as long
 * as the test needs (#3). The page has to show it is busy and be able to cancel meanwhile.
 */
async function holdWorkerScripts(context: BrowserContext) {
  const pattern = /\/_astro\/worker-[\w-]+\.js$/;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  await context.route(pattern, async (route) => {
    await gate;
    // A worker the page has terminated no longer wants its script.
    await route.continue().catch(() => undefined);
  });
  return {
    async release() {
      open();
      await context.unroute(pattern);
    },
  };
}

/** The sample with a private project name and a markup-shaped model name, as a user's own files. */
function privateArtifacts() {
  const manifest = JSON.parse(MANIFEST.toString().replaceAll('lakeside_analytics', PRIVATE_PROJECT));
  const run = JSON.parse(RUN.toString().replaceAll('lakeside_analytics', PRIVATE_PROJECT));
  manifest.nodes[`model.${PRIVATE_PROJECT}.int_customer_lifetime`].name = XSS_NAME;
  const failed = run.results.find((r: { status: string }) => r.status === 'error');
  failed.message = `<script>alert("${PRIVATE_HOST}")</script> division by zero`;
  return { manifest, run };
}

test('two dropped manifests open Compare in drop order and can be swapped', async ({ page, context, request, baseURL }) => {
  const w = await watch(page, context);
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  w.inputStarted();
  await page.locator('[aria-label="dbt artifacts"]').evaluate((el, text) => {
    const dt = new DataTransfer();
    for (const name of ['z.json', 'a.json']) dt.items.add(new File([text], name, { type: 'application/json' }));
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, JSON.stringify(privateArtifacts().manifest));
  await expect(field(page, 'compare-baseline-file')).toContainText('z.json');
  await expect(field(page, 'compare-current-file')).toContainText('a.json');
  await expect(page.getByText('Comparison ready.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await expect(field(page, 'compare-baseline-file')).toContainText('a.json');
  await expect(field(page, 'compare-current-file')).toContainText('z.json');
  await expectCleanNetwork(request, baseURL, w, [PRIVATE_PROJECT, PRIVATE_HOST]);
});

test('selecting a manifest and run results still analyzes, then two manifests compare', async ({ page }) => {
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  const before = json('before.json', JSON.parse(MANIFEST.toString()));
  await manifestInput(page).setInputFiles([json('results.json', JSON.parse(RUN.toString())), before]);
  await expect(page.getByText('Analysis ready.', { exact: true })).toBeVisible();
  await expect(field(page, 'run-results-file')).toContainText('results.json');
  await manifestInput(page).setInputFiles([before, json('after.json', JSON.parse(MANIFEST.toString()))]);
  await expect(field(page, 'compare-baseline-file')).toContainText('before.json');
  await expect(field(page, 'compare-current-file')).toContainText('after.json');
  await expect(page.getByText('Comparison ready.', { exact: true })).toBeVisible();
});

test('files chosen together are each checked: the page says which it used, and an empty one replaces nothing', async ({ page, context, request, baseURL }) => {
  const w = await watch(page, context);
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  w.inputStarted();
  const { manifest, run } = privateArtifacts();
  const left = page.locator('[aria-label="dbt artifacts"]').getByRole('alert');
  const status = field(page, 'status');
  const clear = page.getByRole('button', { name: 'Clear', exact: true });
  const empty = { name: 'run_results.json', mimeType: 'application/json', buffer: Buffer.alloc(0) };
  const good = json('manifest.json', manifest);

  // Two run results: the first is used, and the other is named.
  const failedOnly = { ...run, results: run.results.filter((r: { status: string }) => r.status === 'error') };
  await manifestInput(page).setInputFiles([json('monday.json', run), json('tuesday.json', failedOnly)]);
  await expect(status).toHaveText('Analysis ready.');
  await expect(field(page, 'run-results-file')).toContainText('monday.json');
  await expect(field(page, 'problemCount')).toHaveText('2');
  await expect(left).toContainText('tuesday.json was not used: only one run_results.json is read at a time, and monday.json came first.');

  // Both called run_results.json, as dbt names them: their sizes tell them apart.
  await clear.click();
  await manifestInput(page).setInputFiles([json('run_results.json', run), json('run_results.json', failedOnly)]);
  await expect(left).toContainText(/run_results\.json \([\d.]+ KiB\) was not used: .* run_results\.json \([\d.]+ KiB\) came first\./);

  // An empty run_results.json, after the manifest and before it.
  for (const files of [[good, empty], [empty, good]]) {
    await clear.click();
    await expect(left).toHaveCount(0);
    await manifestInput(page).setInputFiles(files);
    await expect(status).toHaveText('Analysis ready.');
    await expect(field(page, 'models')).toHaveText('10');
    await expect(field(page, 'manifest-file')).toContainText('manifest.json ·');
    await expect(left).toContainText('run_results.json was not used: it is empty.');
  }

  // On its own, an empty file leaves the analysis on the page.
  await dropFile(page, '[aria-label="dbt artifacts"]', 'nothing.json', Buffer.alloc(0), 'application/json');
  await expect(left).toContainText('nothing.json was not used: it is empty.');
  await expect(field(page, 'models')).toHaveText('10');
  await expect(field(page, 'manifest-file')).toContainText('manifest.json ·');

  // Everything in target/: both artifacts are found, and the rest are named.
  await clear.click();
  const catalog = { name: 'catalog.json', mimeType: 'application/json', buffer: file('edge/catalog.json') };
  await manifestInput(page).setInputFiles([catalog, json('graph_summary.json', { linked: {} }), good, json('run_results.json', run)]);
  await expect(status).toHaveText('Analysis ready.');
  await expect(field(page, 'models')).toHaveText('10');
  await expect(field(page, 'problemCount')).toHaveText('2');
  await expect(left).toContainText('catalog.json was not used: it is a dbt catalog.json');
  await expect(left).toContainText('graph_summary.json was not used: it is not a dbt manifest.json or run_results.json.');

  expect(await cspViolations(page)).toEqual([]);
  expect(w.consoleErrors).toEqual([]);
  await expectCleanNetwork(request, baseURL, w, [PRIVATE_PROJECT, PRIVATE_HOST]);
});

for (const [large, small] of [[33, 33], [40, 30]] as const) {
  test(`oversize manifests (${large} + ${small} MiB) are refused without full reads`, async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const reads = await page.locator('[aria-label="dbt artifacts"]').evaluateHandle((el, { text, sizes }) => {
      const dt = new DataTransfer();
      const calls: string[] = [];
      for (const [index, mib] of sizes.entries()) {
        const f = new File([text], index === 0 ? 'before.json' : 'after.json');
        Object.defineProperty(f, 'size', { value: mib * 1024 * 1024 });
        const slice = f.slice.bind(f);
        f.slice = (start, end) => {
          calls.push(`${f.name} ${start}-${end}`);
          return slice(start, end);
        };
        f.text = async () => {
          calls.push(f.name);
          return text;
        };
        dt.items.add(f);
      }
      el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
      return calls;
    }, { text: MANIFEST.toString(), sizes: [large, small] });
    // Inspect the calls after the header reads and the final decision.
    await expect(page.getByRole('alert')).toContainText('A comparison reads up to 64.0 MiB.');
    expect(await reads.jsonValue()).toEqual(['before.json 0-16384', 'after.json 0-16384']);
    await reads.dispose();
  });
}

test.describe('ORC-11 dbt artifact analyzer', () => {
  test('analyzes both artifacts and the edge cases; markup stays text; no CSP violation; nothing leaves the page', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('dbt Artifact Analyzer');
    await expect(page.locator('.limits-box')).toContainText('Reads manifest v12 and run_results v6');
    await expect(page.getByRole('region', { name: 'dbt analysis' })).toHaveCount(0);
    w.inputStarted();

    // The user's own files, with markup in a model name and an error message.
    const { manifest, run } = privateArtifacts();
    await manifestInput(page).setInputFiles(json('manifest.json', manifest));
    // The manifest is analyzed first (it picks the lineage focus); a file chosen mid-parse would replace that parse (#3).
    await expect(field(page, 'status')).toHaveText('Analysis ready.');
    await runInput(page).setInputFiles(json('run_results.json', run));
    await expect(field(page, 'status')).toHaveText('Analysis ready.');
    await expect(field(page, 'manifest-file')).toContainText('manifest.json ·');
    await expect(field(page, 'run-results-file')).toContainText('run_results.json ·');

    // Failures first.
    await expect(field(page, 'problemCount')).toHaveText('2');
    await expect(field(page, 'statusCounts')).toHaveText('11 pass, 9 success, 3 skipped, 1 fail, 1 warn, 1 error');
    const problems = page.getByRole('region', { name: 'Failures and warnings table' });
    const first = problems.getByRole('row').nth(1);
    await expect(first).toHaveAttribute('data-status', 'error');
    await expect(first).toContainText(XSS_NAME);
    await expect(first).toContainText(`<script>alert("${PRIVATE_HOST}")</script> division by zero`);
    await expect(problems.getByRole('row').nth(2)).toContainText('3 failing rows');
    await expect(problems.getByRole('row').nth(2)).toContainText('stg_shop__orders.status');
    await expect(problems.locator('tr[data-status="skipped"]').first()).toContainText('Skipped after int_customer_lifetime failed.');
    expect(await page.locator(`img[src*="${PRIVATE_HOST}"]`).count()).toBe(0);
    expect(await page.locator('#orc-11-root script').count()).toBe(0);

    // Timing and the critical path.
    const slowest = page.getByRole('region', { name: 'Slowest resources table' });
    await expect(slowest.getByRole('row').nth(1)).toContainText('fct_orders');
    await expect(slowest.getByRole('row').nth(1)).toContainText('4 min 09 s');
    await expect(field(page, 'criticalPath').getByRole('listitem')).toHaveCount(5);
    await expect(field(page, 'criticalPath')).toContainText('no result (ephemeral or not run)');

    // Coverage.
    await expect(field(page, 'testedModels')).toHaveText('60%');
    await expect(field(page, 'describedModels')).toHaveText('70%');
    await expect(field(page, 'untested').getByRole('listitem')).toHaveCount(4);
    const columns = page.getByRole('region', { name: 'Column coverage table' });
    // 9 of 16 columns miss a description or a test, plus the header row.
    await expect(columns.getByRole('row')).toHaveCount(10);
    await page.getByLabel('Show columns').selectOption('all');
    await expect(columns.getByRole('row')).toHaveCount(17);

    // Lineage: the manifest came first, so it starts on the first model by name (markup, shown as text).
    await expect(field(page, 'focus')).toContainText(XSS_NAME);
    // Graph is the default on a wide screen; the tree is one click away.
    await expect(graph(page)).toBeVisible();
    await showTree(page);
    await slowest.getByRole('button', { name: 'fct_orders' }).click();
    await expect(field(page, 'focus')).toContainText('fct_orders');
    const up = page.getByRole('region', { name: 'Upstream lineage' });
    const down = page.getByRole('region', { name: 'Downstream lineage' });
    await expect(up.locator('li')).toHaveCount(9);
    await expect(field(page, 'upCount')).toHaveText('9 within 3 levels.');
    await field(page, 'untested').getByRole('button', { name: 'rpt_weekly_sales' }).click();
    await expect(field(page, 'focus')).toContainText('rpt_weekly_sales');
    await expect(page.locator('#orc11-lineage-section')).toBeFocused();
    await expect(down).toContainText('weekly_sales_dashboard');
    await page.getByLabel('Direction').selectOption('up');
    await page.getByLabel('Depth').selectOption('10');
    await expect(down).toHaveCount(0);
    await expect(up).toContainText('shop_db.orders');
    await page.getByLabel('Resource', { exact: true }).fill(`source.${PRIVATE_PROJECT}.shop_db.orders`);
    await expect(field(page, 'focus')).toContainText('shop_db.orders');
    await expect(field(page, 'upCount')).toHaveText('No upstream resources.');

    // Edge cases: malformed JSON, the wrong artifact, an old schema, a swapped file, an empty project, a cycle.
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(page.getByRole('region', { name: 'dbt analysis' })).toHaveCount(0);
    await manifestInput(page).setInputFiles(new URL('edge/malformed.json', FIXTURES).pathname);
    await expect(page.getByRole('alert')).toContainText('MALFORMED_JSON');
    await manifestInput(page).setInputFiles(new URL('edge/catalog.json', FIXTURES).pathname);
    await expect(page.getByRole('alert')).toContainText('This is a dbt catalog.json (v1), not manifest.json.');
    await manifestInput(page).setInputFiles(new URL('edge/manifest-v5.json', FIXTURES).pathname);
    await expect(page.getByRole('alert')).toContainText('UNSUPPORTED_SCHEMA');
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    // A run_results.json chosen as the manifest is routed by its content.
    await manifestInput(page).setInputFiles(json('run_results.json', run));
    await expect(field(page, 'run-results-file')).toContainText('run_results.json ·');
    await expect(field(page, 'diagnostics').locator('[data-note="NO_MANIFEST"]')).toBeVisible();
    await page.getByRole('button', { name: 'Remove run_results.json' }).click();
    await expect(page.getByRole('region', { name: 'dbt analysis' })).toHaveCount(0);
    await manifestInput(page).setInputFiles(new URL('edge/empty-nodes.json', FIXTURES).pathname);
    await expect(field(page, 'diagnostics').locator('[data-note="NO_NODES"]')).toBeVisible();
    await manifestInput(page).setInputFiles(new URL('edge/cycle.json', FIXTURES).pathname);
    await expect(field(page, 'diagnostics').locator('[data-note="CYCLE"]')).toBeVisible();
    await page.getByLabel('Resource', { exact: true }).fill('model.edge_case.a');
    await page.getByLabel('Direction').selectOption('down');
    await showTree(page);
    await expect(down).toContainText('cycle: leads back to a resource above');

    // Dropping both files on the panel.
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await dropFile(page, '[aria-label="dbt artifacts"]', 'run_results.json', Buffer.from(JSON.stringify(run)), 'application/json');
    await dropFile(page, '[aria-label="dbt artifacts"]', 'manifest.json', Buffer.from(JSON.stringify(manifest)), 'application/json');
    await expect(field(page, 'problemCount')).toHaveText('2');
    await expect(field(page, 'models')).toHaveText('10');

    expect(page.url()).not.toContain('#');
    expect(await cspViolations(page)).toEqual([]);
    expect(await page.locator('#orc-11-root [style]').count()).toBe(0);
    const stored = await page.evaluate(() => Object.values(localStorage).join('') + Object.values(sessionStorage).join(''));
    expect(stored).not.toContain(PRIVATE_PROJECT);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, [PRIVATE_PROJECT, PRIVATE_HOST]);
  });

  test('the data dictionary downloads as CSV, and its status goes when another manifest is read (#14)', async ({ page }) => {
    await page.goto(PAGE);
    await manifestInput(page).setInputFiles(json('manifest.json', JSON.parse(MANIFEST.toString())));
    const bar = page.getByRole('group', { name: 'Data dictionary' });
    const status = bar.locator('xpath=following-sibling::p[@role="status"][1]');
    await expect(page.getByText('Import untrusted CSV as text. Spreadsheet apps can interpret values as formulas.')).toBeVisible();
    const csv = await downloadFrom(page, 'the data dictionary as CSV');
    expect(csv.fileName).toBe('lakeside_analytics-data-dictionary.csv');
    expect(csv.text.split(/\r?\n/)[0]).toBe('model,column,type,description,tests,tags');
    await expect(status).toContainText('Saved lakeside_analytics-data-dictionary.csv');

    // Another project read into the same tab: the old status must not describe the new dictionary.
    await manifestInput(page).setInputFiles(json('manifest.json', privateArtifacts().manifest));
    await expect(page.getByRole('region', { name: 'dbt analysis' })).toContainText(PRIVATE_PROJECT);
    await expect(status).toHaveText('');
  });

  test('the home drop zone offers ORC-11 for a manifest and opens it in place', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await gotoHome(page);
    w.inputStarted();
    const { manifest } = privateArtifacts();
    await dropFile(page, 'main', 'manifest.json', Buffer.from(JSON.stringify(manifest)), 'application/json');
    await expect(page.locator('#home-drop-status')).toContainText('(dbt manifest.json,');
    const offers = page.locator('#home-drop-offers');
    await expect(offers.locator('li').first()).toHaveAttribute('data-tool-id', 'ORC-11');
    await offers.getByRole('button', { name: 'Open in dbt Artifact Analyzer' }).click();
    const root = page.locator('#home-tool-root');
    await expect(root.locator('[data-field="models"]')).toHaveText('10');
    await expect(root.locator('[data-field="manifest-file"]')).toContainText('manifest.json ·');
    await expect(root.locator('.orc11-graph').getByRole('img', { name: /^Lineage of / })).toBeVisible();
    // The in-place tool has its own and the chart styles: graph nodes are drawn with a border.
    expect(await root.locator('.dok-viz-node rect').first().evaluate((r) => getComputedStyle(r).strokeWidth)).not.toBe('0px');
    expect(await page.locator(`img[src*="${PRIVATE_HOST}"]`).count()).toBe(0);
    await page.getByRole('button', { name: 'Close file', exact: true }).click();
    await expect(root).toBeEmpty();
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, [PRIVATE_PROJECT, PRIVATE_HOST]);
  });

  test('first visit works offline, by keyboard, at 375px in light and dark themes', async ({ page, context }) => {
    const w = await watch(page, context);
    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('[data-state="ready"]')).toBeVisible({ timeout: 60_000 });
    await context.setOffline(true);

    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    const sampleButton = page.getByRole('button', { name: 'Try a sample', exact: true });
    await sampleButton.focus();
    await page.keyboard.press('Enter');
    await expect(field(page, 'problemCount')).toHaveText('2');
    await expect(field(page, 'focus')).toContainText('fct_orders');

    await page.setViewportSize({ width: 375, height: 812 });
    for (const theme of ['light', 'dark'] as const) {
      if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
        await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
      }
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), theme).toBe(true);
    }
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });

  // #141: the lineage graph, the timing chart and the coverage strips.
  test('the lineage graph refocuses on a node, marks status and the critical path, and downloads as SVG', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    w.inputStarted();
    const { manifest, run } = privateArtifacts();
    await manifestInput(page).setInputFiles(json('manifest.json', manifest));
    // The manifest is analyzed first (it picks the lineage focus); a file chosen mid-parse would replace that parse (#3).
    await expect(field(page, 'status')).toHaveText('Analysis ready.');
    await runInput(page).setInputFiles(json('run_results.json', run));
    await expect(field(page, 'status')).toHaveText('Analysis ready.');

    // The first model by name has a markup-shaped name: it is SVG text, never an element.
    const g = graph(page);
    const svg = g.getByRole('img', { name: /^Lineage of / });
    await expect(svg).toHaveAccessibleName(`Lineage of ${XSS_NAME}: 12 resources`);
    await expect(g.locator('.dok-viz-node text', { hasText: '<img src=http' }).first()).toBeVisible();
    expect(await page.locator(`img[src*="${PRIVATE_HOST}"]`).count()).toBe(0);
    // It errored in the run: a red border, and a type pill.
    await expect(g.locator('.dok-viz-node.dok-viz-status-err')).toHaveCount(1);
    await expect(g.locator('.dok-viz-badge').first()).toBeVisible();

    // The timing chart: Enter on the slowest bar focuses its lineage.
    const timing = page.locator('.orc11-timing-chart');
    await expect(timing.locator('.dok-viz-legend')).toContainText('Compile');
    await timing.getByRole('img').focus();
    await page.keyboard.press('ArrowRight');
    await expect(timing.locator('.dok-viz-readout')).toHaveText(
      'fct_orders: 4 min 09 s (compile 0.40 s, execute 4 min 08 s), on the critical path. Press Enter to see its lineage.',
    );
    await page.keyboard.press('Enter');
    await expect(field(page, 'focus')).toContainText('fct_orders');
    await expect(page.locator('#orc11-lineage-section')).toBeFocused();

    // The critical path, highlighted on request.
    await expect(g.locator('.dok-viz-edge.dok-viz-highlight')).toHaveCount(0);
    await page.getByLabel('Highlight the critical path').check();
    // stg_shop__orders → int_order_totals → fct_orders → fct_daily_revenue → rpt_weekly_sales.
    await expect(g.locator('.dok-viz-edge.dok-viz-highlight')).toHaveCount(4);

    // Keyboard: Home is the focus itself; the next node is a neighbour, and Enter refocuses there
    // while the graph keeps keyboard focus.
    await svg.focus();
    await page.keyboard.press('Home');
    await expect(g.locator('.dok-viz-readout')).toHaveText(/^fct_orders \(focus\) · model · success · 4 min 09 s · on the critical path\. /);
    await page.keyboard.press('ArrowRight');
    await expect(g.locator('.dok-viz-readout')).toContainText('Press Enter to focus it.');
    const next = (await g.locator('.dok-viz-readout').innerText()).split(' · ')[0]!;
    await page.keyboard.press('Enter');
    await expect(field(page, 'focus')).toContainText(next);
    await expect(svg).toBeFocused();
    // A click refocuses too: hover reads the node's name, a click focuses it.
    const other = g.locator('.dok-viz-node').nth(1);
    await other.hover();
    await expect(g.locator('.dok-viz-readout')).toContainText('Press Enter to focus it.');
    const clicked = (await g.locator('.dok-viz-readout').innerText()).split(' · ')[0]!;
    await other.click();
    await expect(field(page, 'focus')).toContainText(clicked);

    const saved = await downloadFrom(page, 'SVG');
    expect(saved.fileName).toBe(`${clicked}-lineage.svg`);
    expect(saved.text).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(saved.text).not.toMatch(/<script|<foreignObject|javascript:/i);

    // Coverage strips under the four coverage figures.
    await expect(page.locator('.orc11-coverage-strip')).toHaveCount(4);
    await page.locator('.orc11-coverage-strip svg').first().focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.orc11-coverage-strip .dok-viz-readout').first()).toHaveText('Covered: 6 models (60%)');

    expect(await cspViolations(page)).toEqual([]);
    expect(await page.locator('#orc-11-root [style]').count()).toBe(0);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, [PRIVATE_PROJECT, PRIVATE_HOST]);
  });

  test('a lineage past 60 resources is capped in the graph and complete in the tree', async ({ page }) => {
    const node = (name: string, parents: string[]) => ({
      name,
      resource_type: 'model',
      package_name: 'wide',
      unique_id: `model.wide.${name}`,
      original_file_path: `models/${name}.sql`,
      description: '',
      columns: {},
      depends_on: { macros: [], nodes: parents.map((p) => `model.wide.${p}`) },
    });
    const leaves = Array.from({ length: 80 }, (_, i) => node(`leaf_${String(i).padStart(2, '0')}`, ['hub']));
    const nodes = Object.fromEntries([node('hub', []), ...leaves].map((x) => [x.unique_id, x]));
    const manifest = {
      metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/manifest/v12.json', dbt_version: '1.10.4', project_name: 'wide' },
      nodes,
      sources: {},
      exposures: {},
    };
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await manifestInput(page).setInputFiles(json('manifest.json', manifest));
    await page.getByLabel('Resource', { exact: true }).fill('model.wide.hub');
    await expect(field(page, 'graphCap')).toHaveText('The graph shows the nearest 60 of 81 resources. Switch to Tree to see them all.');
    await expect(graph(page).locator('.dok-viz-node')).toHaveCount(60);
    await showTree(page);
    await expect(page.getByRole('region', { name: 'Downstream lineage' }).locator('li')).toHaveCount(80);
  });

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`the graph and charts reflow at 320 px (${colorScheme})`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 320, height: 900 });
      await page.goto(PAGE, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
      await expect(field(page, 'focus')).toContainText('fct_orders');
      // Narrow screens start on the tree; the graph scrolls inside its frame.
      await expect(page.getByRole('region', { name: 'Upstream lineage' })).toBeVisible();
      await page.getByRole('group', { name: 'Lineage view' }).getByRole('button', { name: 'Graph' }).click();
      await expect(graph(page)).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await graph(page).screenshot({ path: info.outputPath(`orc11-graph-${colorScheme}.png`) });
      await page.locator('.orc11-timing-chart').screenshot({ path: info.outputPath(`orc11-timing-${colorScheme}.png`) });
    });
  }

  // #3: a 64 MiB manifest takes seconds to parse, so it is parsed in a worker the user can cancel.
  test('parses in a worker: busy while it runs, Cancel goes back to the last analysis, and the newest input wins', async ({ page, context }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const workers: string[] = [];
    page.on('worker', (worker) => workers.push(new URL(worker.url()).pathname));
    const results = page.getByRole('region', { name: 'dbt analysis' });
    const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
    const hold = () => holdWorkerScripts(context);

    // Cancel with nothing analyzed before: back to empty.
    let held = await hold();
    await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
    await expect(field(page, 'status')).toHaveText('Parsing locally…');
    await expect(field(page, 'status')).toHaveAttribute('aria-busy', 'true');
    await expect(results).toHaveCount(0);
    await cancel.click();
    await expect(field(page, 'status')).toHaveText('Cancelled. Nothing was analyzed.');
    await expect(cancel).toHaveCount(0);
    await expect(field(page, 'manifest-file').locator('.file-picker-selection')).not.toContainText('sample');
    await held.release();
    await expect(results).toHaveCount(0);

    await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
    await expect(field(page, 'status')).toHaveText('Analysis ready.');
    await expect(results).toContainText('Project lakeside_analytics');

    // Cancel a second file: the sample comes back, with its own file names, and the new one never shows.
    const { manifest } = privateArtifacts();
    held = await hold();
    await manifestInput(page).setInputFiles(json('manifest.json', manifest));
    await expect(field(page, 'status')).toHaveText('Parsing locally…');
    await expect(results).toHaveCount(0);
    await cancel.click();
    await expect(field(page, 'status')).toHaveText('Cancelled. The files analyzed before are shown again.');
    await expect(results).toContainText('Project lakeside_analytics');
    await expect(field(page, 'manifest-file')).toContainText('manifest.json (sample)');
    await held.release();
    await expect(results).not.toContainText(PRIVATE_PROJECT);

    // A newer input stops the parse in flight: only the newest result reaches the page.
    held = await hold();
    await manifestInput(page).setInputFiles(json('manifest.json', manifest));
    await expect(field(page, 'status')).toHaveText('Parsing locally…');
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(cancel).toHaveCount(0);
    await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
    await manifestInput(page).setInputFiles(json('manifest.json', manifest));
    await held.release();
    await expect(field(page, 'status')).toHaveText('Analysis ready.');
    await expect(results).toContainText(`Project ${PRIVATE_PROJECT}`);
    await expect(field(page, 'run-results-file')).toContainText('run_results.json (sample)');

    expect(workers.some((p) => /^\/_astro\/worker-[\w-]+\.js$/.test(p))).toBe(true);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });

  test('a large manifest is parsed off the main thread', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const nodes: Record<string, unknown> = {};
    const note = 'A model with a long description, so the file is large. '.repeat(25);
    for (let i = 0; i < 20_000; i += 1) {
      nodes[`model.big.m${i}`] = {
        name: `m${i}`,
        resource_type: 'model',
        package_name: 'big',
        description: note,
        depends_on: { nodes: i ? [`model.big.m${i - 1}`] : [] },
      };
    }
    const big = { metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/manifest/v12.json', project_name: 'big' }, nodes };
    const upload = json('manifest.json', big);
    expect(upload.buffer.length).toBeGreaterThan(20 * 1024 * 1024);
    await manifestInput(page).setInputFiles(upload);
    await expect(field(page, 'status')).toHaveText('Analysis ready.', { timeout: 30_000 });
    await expect(field(page, 'models')).toHaveText('20,000');
    // 20,000 resources, but the lineage box suggests a short list.
    expect(await page.locator('datalist option').count()).toBeLessThanOrEqual(100);
    await page.getByLabel('Resource', { exact: true }).fill('m1999');
    await expect(field(page, 'focus')).toContainText('m1999');
    expect(await page.locator('datalist option').count()).toBe(11);
  });
});

// #70: compare an earlier manifest with the current one.
test.describe('ORC-11 manifest comparison', () => {
  const baselineInput = (page: Page) => page.locator('input[type=file][aria-label="Baseline manifest"]');
  const currentInput = (page: Page) => page.locator('input[type=file][aria-label="Current manifest"]');
  const status = (page: Page) => field(page, 'compare-status');
  const report = (page: Page) => page.getByRole('region', { name: 'Manifest comparison' });
  const openCompare = (page: Page) => page.getByRole('button', { name: 'Compare two manifests', exact: true }).click();

  /** A private project's manifest, and the same one after fct_orders lost a column, a test and its description. */
  function pair() {
    const { manifest: before } = privateArtifacts();
    const after = structuredClone(before);
    const orders = `model.${PRIVATE_PROJECT}.fct_orders`;
    delete after.nodes[orders].columns.customer_id;
    after.nodes[orders].description = '';
    before.nodes[orders].description = XSS_NAME;
    const unique = Object.keys(after.nodes).find((id) => id.includes('.unique_fct_orders_order_id.'))!;
    delete after.nodes[unique];
    return { before, after };
  }

  test('two slots fill independently; the report shows the losses as text; nothing leaves the page @smoke', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await openCompare(page);
    w.inputStarted();
    const { before, after } = pair();
    await baselineInput(page).setInputFiles(json('main.json', before));
    await expect(status(page)).toHaveText('Baseline ready. Choose the current manifest.');
    await currentInput(page).setInputFiles(json('branch.json', after));
    await expect(status(page)).toHaveText('Comparison ready.');
    await expect(field(page, 'compare-baseline-file')).toContainText('main.json ·');
    await expect(field(page, 'compare-current-file')).toContainText('branch.json ·');

    await expect(field(page, 'compare-resources')).toHaveText('0');
    await expect(field(page, 'compare-columns')).toHaveText('1');
    await expect(field(page, 'compare-tests')).toHaveText('1');
    await expect(field(page, 'compare-descriptions')).toHaveText('1');
    await expect(field(page, 'compare-downstream')).toHaveText('2');
    const changed = page.getByRole('region', { name: 'Changed resources table' });
    await expect(changed.getByRole('row').nth(1)).toContainText('1 column removed, 1 test removed, 1 description lost');
    await changed.getByText('2 models, 1 exposure').click();
    await expect(changed.getByRole('listitem')).toHaveText(['fct_daily_revenue', 'rpt_weekly_sales']);
    await expect(page.getByRole('region', { name: 'Lost descriptions table' })).toContainText(XSS_NAME);
    expect(await page.locator(`img[src*="${PRIVATE_HOST}"]`).count()).toBe(0);

    // The analyzer keeps its own state, and coming back keeps the comparison.
    await page.getByRole('button', { name: 'Analyze a build', exact: true }).click();
    await expect(report(page)).toBeHidden();
    await expect(page.getByRole('button', { name: 'Choose files for manifest.json', exact: true })).toBeVisible();
    await openCompare(page);
    await expect(report(page)).toBeVisible();

    // A bad baseline says which file it is and leaves the other slot alone.
    await baselineInput(page).setInputFiles(json('run_results.json', JSON.parse(RUN.toString())));
    await expect(page.getByRole('alert')).toContainText('Baseline: This is a dbt run_results.json');
    await expect(field(page, 'compare-current-file')).toContainText('branch.json ·');

    // The same file twice.
    await baselineInput(page).setInputFiles(json('branch.json', after));
    await expect(field(page, 'compare-same')).toContainText('No differences found.');

    // A file dropped on a slot fills that slot only.
    await dropFile(page, '[data-slot="baseline"]', 'dropped.json', Buffer.from(JSON.stringify(before)), 'application/json');
    await expect(field(page, 'compare-baseline-file')).toContainText('dropped.json ·');
    await expect(field(page, 'compare-current-file')).toContainText('branch.json ·');
    await expect(field(page, 'compare-columns')).toHaveText('1');
    await page.getByRole('button', { name: 'Swap', exact: true }).click();
    await expect(field(page, 'compare-current-file')).toContainText('dropped.json ·');
    await expect(field(page, 'compare-columns')).toHaveText('0');

    expect(page.url()).not.toContain('#');
    expect(await cspViolations(page)).toEqual([]);
    expect(await page.locator('#orc-11-root [style]').count()).toBe(0);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, [PRIVATE_PROJECT, PRIVATE_HOST]);
  });

  test('refuses manifests that are too large together, before reading them, and replaces nothing', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await openCompare(page);
    const { before } = pair();
    await baselineInput(page).setInputFiles(json('main.json', before));
    await expect(status(page)).toContainText('Baseline ready.');
    // 64 MiB less a little: allowed alone, not with the baseline. Made in the page, as Playwright caps buffers at 50 MiB.
    const choose = (name: string, bytes: number) =>
      currentInput(page).evaluate(
        (input: HTMLInputElement, [name, bytes]) => {
          const data = new DataTransfer();
          data.items.add(new File([new Uint8Array(bytes)], name, { type: 'application/json' }));
          input.files = data.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
        },
        [name, bytes] as const,
      );
    await choose('large.json', 64 * 1024 * 1024 - 1024);
    await expect(page.getByRole('alert')).toContainText('COMBINED_TOO_LARGE');
    await choose('huge.json', 64 * 1024 * 1024 + 1);
    await expect(page.getByRole('alert')).toContainText('FILE_TOO_LARGE');
    await expect(field(page, 'compare-baseline-file')).toContainText('main.json ·');
    await expect(status(page)).toContainText('Baseline ready.');
  });

  test('Cancel stops a comparison and brings back the one before', async ({ page, context }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await openCompare(page);
    const { before, after } = pair();
    const held = await holdWorkerScripts(context);
    await baselineInput(page).setInputFiles(json('main.json', before));
    await currentInput(page).setInputFiles(json('branch.json', after));
    await expect(status(page)).toHaveText('Comparing locally…');
    await expect(status(page)).toHaveAttribute('aria-busy', 'true');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(status(page)).toHaveText('Cancelled. Nothing was compared.');
    await expect(report(page)).toHaveCount(0);
    await held.release();

    await currentInput(page).setInputFiles(json('branch.json', after));
    await expect(status(page)).toHaveText('Comparison ready.');
    const again = await holdWorkerScripts(context);
    await currentInput(page).setInputFiles(json('other.json', before));
    await expect(status(page)).toHaveText('Comparing locally…');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(status(page)).toHaveText('Cancelled. The comparison from before is shown again.');
    await expect(field(page, 'compare-current-file')).toContainText('branch.json ·');
    await expect(field(page, 'compare-columns')).toHaveText('1');
    await again.release();
  });

  test('the analyzed manifest starts as the current one; the sample fits 320 px in both themes', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await manifestInput(page).setInputFiles(json('manifest.json', JSON.parse(MANIFEST.toString())));
    await expect(field(page, 'status')).toHaveText('Analysis ready.');
    await openCompare(page);
    await expect(field(page, 'compare-current-file')).toContainText('manifest.json ·');
    await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
    await expect(status(page)).toHaveText('Comparison ready.');
    await page.setViewportSize({ width: 320, height: 720 });
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), theme).toBe(true);
    }
  });
});
