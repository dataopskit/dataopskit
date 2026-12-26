import { readFileSync } from 'node:fs';
import { build as esbuild } from 'esbuild';
import { expect, test, type Page } from '@playwright/test';
import { cspViolations } from './data-studio.ts';

// #140: visuals for ORC-01, ORC-02, OBS-03, IDN-01 and SNF-01, on each tool's sample.

const field = (page: Page, name: string) => page.locator(`[data-field="${name}"]`);
const trySample = (page: Page) => page.getByRole('button', { name: 'Try a sample', exact: true }).click();

async function noOverflow(page: Page, what: string) {
  const { width, scrollWidth } = await page.evaluate(async () => {
    await document.fonts.ready;
    return { width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth };
  });
  expect(scrollWidth, `${what} overflows at ${width}px`).toBeLessThanOrEqual(width);
}

async function clean(page: Page, visual: string) {
  expect(await cspViolations(page)).toEqual([]);
  expect(await field(page, visual).locator('[style]').count()).toBe(0);
}

test.describe('#140 tool visuals', () => {
  test('ORC-01 draws a 7 × 24 cadence grid and marks DST hours', async ({ page }) => {
    await page.goto('/tools/scheduler-cron-lab/', { waitUntil: 'networkidle' });
    await page.getByLabel('IANA timezone').fill('UTC');
    await page.getByLabel('After (ISO instant with offset)').fill('2026-12-07T00:00:00Z');
    await page.getByLabel('Cron expression', { exact: true }).fill('0 9 * * MON-FRI');
    await page.getByRole('button', { name: 'Explain and preview' }).click();
    const grid = field(page, 'cadence');
    await expect(grid.locator('rect.orc01-heat')).toHaveCount(168);
    await expect(grid.locator('rect.orc01-heat-1')).toHaveCount(5);
    await expect(grid).toContainText('5 in all, at most 1 in one hour');
    await grid.getByRole('img').focus();
    await page.keyboard.press('Home');
    await expect(grid.locator('.dok-viz-readout')).toHaveText('Mon 2026-12-07, 00:00–00:59: 0 runs.');
    for (let i = 0; i < 9; i++) await page.keyboard.press('ArrowRight');
    await expect(grid.locator('.dok-viz-readout')).toHaveText('Mon 2026-12-07, 09:00–09:59: 1 run.');

    // Every minute: every cell in the top band.
    await page.getByLabel('Cron expression', { exact: true }).fill('* * * * *');
    await page.getByRole('button', { name: 'Explain and preview' }).click();
    await expect(grid.locator('rect.orc01-heat-4')).toHaveCount(168);

    // Spring forward in New York: 02:30 does not exist on 8 March.
    await page.getByLabel('Cron expression', { exact: true }).fill('30 2 * * *');
    await page.getByLabel('IANA timezone').fill('America/New_York');
    await page.getByLabel('After (ISO instant with offset)').fill('2026-03-07T12:00:00Z');
    await page.getByRole('button', { name: 'Explain and preview' }).click();
    await expect(grid.locator('rect.orc01-dst-skipped')).toHaveCount(1);
    await expect(grid.locator('rect.orc01-dst-skipped.orc01-heat-0')).toHaveCount(1);
    await expect(grid.getByText('DST skips', { exact: true })).toBeVisible();
    await clean(page, 'cadence');
  });

  test('ORC-02 timeline rows select a run for the Jinja table', async ({ page }) => {
    await page.goto('/tools/airflow-logical-date-explainer/', { waitUntil: 'networkidle' });
    await trySample(page);
    const timeline = page.getByRole('group', { name: /Timeline of \d+ DAG runs/ });
    const rows = timeline.locator('g[role="button"]');
    await expect(rows.first()).toHaveAttribute('aria-pressed', 'true');
    await expect(timeline.locator('g[role="button"][tabindex="0"]')).toHaveCount(1);
    const table = page.getByRole('region', { name: 'DAG run table' });

    await rows.nth(1).click();
    await expect(rows.nth(1)).toHaveAttribute('aria-pressed', 'true');
    await expect(table.getByRole('button', { name: 'Run 2' })).toHaveAttribute('aria-pressed', 'true');
    const ds2 = await page.locator('.orc02-templates').innerText();

    // Keyboard: Home, then Enter keeps run 1; ArrowDown moves on.
    await rows.nth(1).focus();
    await page.keyboard.press('Home');
    await expect(rows.first()).toBeFocused();
    await expect(table.getByRole('button', { name: 'Run 1' })).toHaveAttribute('aria-pressed', 'true');
    expect(await page.locator('.orc02-templates').innerText()).not.toBe(ds2);
    await page.keyboard.press('ArrowDown');
    await expect(rows.nth(1)).toBeFocused();
    await expect.poll(() => page.locator('.orc02-templates').innerText()).toBe(ds2);

    // Selecting in the table moves the timeline's selection too.
    await table.getByRole('button', { name: 'Run 1' }).click();
    await expect(rows.first()).toHaveAttribute('aria-pressed', 'true');
    expect(await cspViolations(page)).toEqual([]);
  });

  test('OBS-03 draws burn-down curves and a nines bar with the target marked', async ({ page }) => {
    await page.goto('/tools/slo-error-budget-calculator/', { waitUntil: 'networkidle' });
    await trySample(page);
    const charts = field(page, 'budgetCharts');
    await expect(page.locator('.dok-viz-hint:visible')).toHaveCount(1);
    await expect(charts.getByRole('img', { name: /Error budget left over 30 days/ })).toBeVisible();
    await expect(charts.locator('.obs03-burn .dok-viz-axis .dok-viz-tick').first()).toHaveText(/%$/);
    await expect(charts.getByRole('heading', { name: /Downtime in minutes/ })).toBeVisible();
    await expect(charts.locator('.dok-viz-line')).toHaveCount(4);
    await expect(field(page, 'exhaustion-days')).toContainText('14.4× empties it in 2.08 days');
    const nines = charts.getByRole('img', { name: 'Allowed downtime per 30 days at common SLO targets' });
    await nines.focus();
    await page.keyboard.press('ArrowRight');
    await expect(charts.locator('.obs03-nines .dok-viz-readout')).toHaveText('99%: 432 minutes per 30 days');
    await expect(charts.locator('.obs03-nines .dok-viz-legend')).toContainText('Your target');

    // A burn rate of your own adds a fifth curve.
    await page.getByLabel('Current burn rate (optional)').fill('3');
    await page.getByRole('button', { name: 'Calculate budget' }).click();
    await expect(charts.locator('.dok-viz-line')).toHaveCount(5);
    await expect(field(page, 'exhaustion-days')).toContainText('Your rate 3× empties it in 10 days');
    await clean(page, 'budgetCharts');
  });

  test('IDN-01 draws the token parts and its lifetime; a part jumps to its section', async ({ page }) => {
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    await trySample(page);
    const segments = field(page, 'segments');
    await expect(page.locator('.dok-viz-hint:visible')).toHaveCount(1);
    await expect(segments.locator('rect[data-segment]')).toHaveCount(3);
    await segments.locator('rect[data-segment="payload"]').click();
    await expect(page.locator('#idn01-claims')).toBeFocused();
    await segments.getByRole('img').focus();
    await page.keyboard.press('ArrowRight');
    await expect(segments.locator('.dok-viz-readout')).toHaveText(/^Header: \d+ characters/);
    await page.keyboard.press('Enter');
    await expect(page.locator('#idn01-header')).toBeFocused();

    // The sample expires in 2030, so it is valid now.
    const life = field(page, 'lifetime');
    await expect(life).toHaveAttribute('data-state', 'valid');
    await expect(field(page, 'lifetimeState')).toContainText('of the lifetime has passed');

    // An expired token, built here: header {"alg":"none"}, claims iat 1000 and exp 2000.
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    await page.getByLabel('JWT / JWS token (3-part dot-separated)').fill(`${b64({ alg: 'none' })}.${b64({ iat: 1000, exp: 2000 })}.`);
    await page.getByRole('button', { name: 'Decode locally' }).click();
    await expect(life).toHaveAttribute('data-state', 'expired');
    await expect(life.locator('.dok-viz-negative')).toHaveCount(1);
    await expect(segments.locator('rect[data-segment]')).toHaveCount(2);

    // No exp: no lifetime strip.
    await page.getByLabel('JWT / JWS token (3-part dot-separated)').fill(`${b64({ alg: 'none' })}.${b64({ iat: 1000 })}.`);
    await page.getByRole('button', { name: 'Decode locally' }).click();
    await expect(field(page, 'claims')).toContainText('"iat": 1000');
    await expect(life).toHaveCount(0);

    // The token never reaches the URL or storage.
    expect(page.url()).not.toContain('#');
    expect(await page.evaluate(() => Object.values(localStorage).join('') + Object.values(sessionStorage).join(''))).not.toContain(b64({ iat: 1000 }));
    await clean(page, 'segments');
  });

  test('SNF-01 ranks warehouses by active and idle credits', async ({ page }) => {
    await page.goto('/tools/snowflake-warehouse-idle-credits/', { waitUntil: 'networkidle' });
    await trySample(page);
    const chart = field(page, 'warehouseCredits');
    await expect(page.locator('.dok-viz-hint:visible')).toHaveCount(1);
    await expect(chart.getByRole('img', { name: /Active and idle credits, top \d+ warehouses by total/ })).toBeVisible();
    await expect(chart.locator('.dok-viz-legend')).toContainText('Idle (no query)');
    await expect(field(page, 'biggestIdle')).toContainText('Most idle:');
    await expect(field(page, 'biggestIdle')).not.toContainText('$');
    await page.getByLabel('Your price per credit').fill('3');
    await expect(field(page, 'biggestIdle')).toContainText('($');
    await chart.getByRole('img').focus();
    await page.keyboard.press('ArrowRight');
    await expect(chart.locator('.dok-viz-readout')).toHaveText(/: [\d.,]+ credits$/);
    expect(await cspViolations(page)).toEqual([]);
  });
});

test('#163 SNF-01 charts fill their frames, and value ticks never overlap at 320 px', async ({ page }) => {
  const fits = (selector: string) =>
    page.locator(selector).evaluate((f) => {
      const css = getComputedStyle(f);
      const content = f.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
      return Math.abs(Number(f.querySelector('svg')!.getAttribute('width')) - Math.floor(content)) <= 1;
    });
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/tools/snowflake-warehouse-idle-credits/', { waitUntil: 'networkidle' });
    await trySample(page);
    await expect(field(page, 'warehouseCredits').getByRole('img')).toBeVisible();
    // A chart first draws at a set width, then follows its frame, so wait for both before measuring ticks.
    await expect.poll(() => fits('.snf-chart-frame'), `trend at ${width}px`).toBe(true);
    await expect.poll(() => fits('[data-field="warehouseCredits"] figure'), `warehouse chart at ${width}px`).toBe(true);
    const boxes = await field(page, 'warehouseCredits').locator('.dok-viz-tick').evaluateAll((ts) =>
      ts.map((t) => t.getBoundingClientRect()).map((r) => [r.left, r.right] as const),
    );
    expect(boxes.length, `value ticks at ${width}px`).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < boxes.length; i++) expect(boxes[i]![0], `ticks ${i - 1} and ${i} overlap at ${width}px`).toBeGreaterThan(boxes[i - 1]![1]);
    // The daily chart's dates: thinned where they don't fit, never touching, and the newest one
    // always labelled, inside the drawing.
    const daily = field(page, 'dailyTrend');
    const dates = await daily.locator('.dok-viz-label').evaluateAll((ts) =>
      ts.map((t) => ({ text: t.textContent, ...(({ left, right }) => ({ left, right }))(t.getBoundingClientRect()) })),
    );
    expect(dates.length, `date labels at ${width}px`).toBeGreaterThanOrEqual(2);
    expect(dates.at(-1)!.text, `newest date at ${width}px`).toBe('2026-11-14');
    for (let i = 1; i < dates.length; i++) expect(dates[i]!.left, `dates ${i - 1} and ${i} touch at ${width}px`).toBeGreaterThan(dates[i - 1]!.right);
    const drawing = (await daily.locator('svg').boundingBox())!;
    expect(dates.at(-1)!.right, `newest date inside the chart at ${width}px`).toBeLessThanOrEqual(drawing.x + drawing.width);
    expect(dates[0]!.left, `oldest label inside the chart at ${width}px`).toBeGreaterThanOrEqual(drawing.x);
  }
  // At 320 px, 14 dates can't all fit, so some are left out.
  expect(await field(page, 'dailyTrend').locator('.dok-viz-label').count()).toBeLessThan(14);
});

test('SNF-01 daily chart keeps complete and partial days apart in both themes, with exact readouts', { tag: '@smoke' }, async ({ page }) => {
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const w = window as unknown as { __cspViolations?: string[] };
      (w.__cspViolations ??= []).push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  const daily = field(page, 'dailyTrend');
  const chart = daily.getByRole('img', { name: 'Idle credits per UTC date, 14 days' });

  // Each colour is the legend's, the two differ, and both follow the theme.
  const paints: Record<string, { complete: string; partial: string }> = {};
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.goto('/tools/snowflake-warehouse-idle-credits/', { waitUntil: 'networkidle' });
    await trySample(page);
    await expect(chart).toBeVisible();
    const p = await daily.evaluate((d) => {
      const css = (sel: string) => getComputedStyle(d.querySelector(sel)!);
      return {
        complete: css('rect.dok-viz-mark.dok-viz-c1').fill,
        partial: css('rect.dok-viz-mark.dok-viz-c2').fill,
        completeKey: css('.snf-chart-legend .dok-viz-c1').backgroundColor,
        partialKey: css('.snf-chart-legend .dok-viz-c2').backgroundColor,
      };
    });
    expect(p.complete, colorScheme).not.toBe(p.partial);
    expect(p.completeKey, `${colorScheme} complete legend`).toBe(p.complete);
    expect(p.partialKey, `${colorScheme} partial legend`).toBe(p.partial);
    paints[colorScheme] = p;
  }
  expect(paints.dark!.complete).not.toBe(paints.light!.complete);
  expect(paints.dark!.partial).not.toBe(paints.light!.partial);
  await expect(chart).toHaveAccessibleDescription(/UTC date's idle credits/);

  // By keyboard, each day reads exactly what the daily table shows.
  const readout = daily.locator('.dok-viz-readout');
  const dailyRow = async (day: string) => {
    const cells = await page
      .locator('section', { has: page.getByRole('heading', { name: 'Daily trend (UTC)' }) })
      .getByRole('row', { name: new RegExp(`^${day}`) })
      .getByRole('cell')
      .allTextContents();
    return `${cells[0]} (UTC): ${cells[1]} idle credits (${cells[2]} hours)`;
  };
  // Move the pointer clear of the chart so scrolling it into view on focus does not fire pointerenter over a bar in Firefox.
  await page.mouse.move(0, 0);
  await chart.focus();
  await page.keyboard.press('End');
  await expect(readout).toHaveText(await dailyRow('2026-11-14'));
  await expect(readout).toContainText('(26 of 28 hours)');
  await page.keyboard.press('Home');
  await expect(readout).toHaveText(await dailyRow('2026-11-01'));
  await page.keyboard.press('ArrowLeft');
  await expect(readout).toHaveText(await dailyRow('2026-11-14'));

  // A value with more decimals than the chart's own number format keeps them all; a day with no
  // eligible hours is left out and explained.
  const header =
    'START_TIME,END_TIME,WAREHOUSE_ID,WAREHOUSE_NAME,CREDITS_USED,CREDITS_USED_COMPUTE,CREDITS_USED_CLOUD_SERVICES,CREDITS_ATTRIBUTED_COMPUTE_QUERIES';
  await page.getByLabel('Paste CSV').fill(
    [header, '2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH,1.123456789,1.123456789,0,1', '2026-11-02T00:00:00Z,2026-11-02T01:00:00Z,1,WH,2,2,0,'].join('\n'),
  );
  await page.getByRole('button', { name: 'Analyze CSV' }).click();
  const one = daily.getByRole('img', { name: 'Idle credits per UTC date, 1 day' });
  await expect(one).toBeVisible();
  await expect(daily).toContainText('1 UTC day has no eligible hours and is omitted rather than plotted as zero.');
  await page.mouse.move(0, 0);
  await one.focus();
  await page.keyboard.press('End');
  await expect(readout).toHaveText('2026-11-01 (UTC): 0.123456789 idle credits (1 of 1 hours)');
  await expect(daily.locator('.dok-viz-label')).toHaveText(['2026-11-01']);
  await clean(page, 'dailyTrend');
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`#140 visuals reflow at 320 px (${colorScheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width: 320, height: 900 });
    const pages: [string, string][] = [
      ['/tools/scheduler-cron-lab/', 'cadence'],
      ['/tools/slo-error-budget-calculator/', 'budgetCharts'],
      ['/tools/jwt-inspector/', 'segments'],
      ['/tools/snowflake-warehouse-idle-credits/', 'warehouseCredits'],
      ['/tools/snowflake-warehouse-idle-credits/', 'dailyTrend'],
    ];
    for (const [path, visual] of pages) {
      await page.goto(path, { waitUntil: 'networkidle' });
      await trySample(page);
      await expect(field(page, visual)).toBeVisible();
      await noOverflow(page, `${path} ${visual}`);
      await field(page, visual).screenshot({ path: info.outputPath(`${visual}-${colorScheme}.png`) });
    }
    await page.goto('/tools/airflow-logical-date-explainer/', { waitUntil: 'networkidle' });
    await trySample(page);
    await expect(page.locator('.orc02-timeline')).toBeVisible();
    await noOverflow(page, 'ORC-02 timeline');
  });
}

test('downloaded SVGs keep local #id references for arrows and hatching, without page URLs, in light and dark', async ({ page, context, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  // Bundle the real svg-export module so we can also exercise downloadSvg on NET-03's hatched map.
  const bundled = await esbuild({
    entryPoints: ['packages/charts/src/svg-export.ts'],
    bundle: true,
    format: 'iife',
    globalName: '__dokSvgExport',
    footer: { js: 'globalThis.__dokSvgExport = __dokSvgExport;' },
    write: false,
  });
  const exportCode = bundled.outputFiles[0]!.text;
  await page.addInitScript({ content: exportCode });

  const bgByTheme: Record<string, { dag: string; hatch: string }> = {};
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });

    // 1. ORC-11 DagGraph: real Download SVG click -> inspect saved .svg text for arrows and local refs.
    await page.goto('/tools/dbt-artifact-analyzer/', { waitUntil: 'networkidle' });
    await trySample(page);
    const dlBtn = page.locator('.orc11-graph').getByRole('button', { name: 'Download SVG' });
    await expect(dlBtn).toBeVisible();
    const [dagDl] = await Promise.all([page.waitForEvent('download'), dlBtn.click()]);
    const dagText = readFileSync((await dagDl.path())!, 'utf8');
    expect(dagText, `${colorScheme} DAG origin`).not.toContain(origin);
    expect(dagText, `${colorScheme} DAG path`).not.toContain('/tools/');
    expect(dagText, `${colorScheme} DAG quoted url`).not.toContain('url(&quot;');
    expect(dagText, `${colorScheme} DAG marker-end`).toMatch(/marker-end="url\(#dok-viz-arrow-[^"]+\)"/);
    expect(dagText, `${colorScheme} DAG arrowhead fill`).toMatch(/<marker id="dok-viz-arrow-[^"]+"[\s\S]*?<path[^>]*fill="rgb\([^"]+\)"/);
    const dagBg = dagText.match(/<rect x="0" y="0" width="100%" height="100%" fill="([^"]+)"/)?.[1];
    expect(dagBg, `${colorScheme} DAG background`).toBeTruthy();

    // 2. NET-03 overlap map (same <pattern> hatching as IntervalStrip): real Chrome downloadSvg -> inspect saved .svg.
    await page.goto('/tools/cidr-overlap-subnet-planner/', { waitUntil: 'networkidle' });
    await expect(page.locator('.net03-map .dok-viz-overlap').first()).toBeVisible();
    const [hatchDl] = await Promise.all([
      page.waitForEvent('download'),
      page.evaluate(() => {
        const mod = (window as unknown as { __dokSvgExport: { downloadSvg: (svg: SVGSVGElement, name: string) => void } }).__dokSvgExport;
        mod.downloadSvg(document.querySelector('.net03-map svg') as SVGSVGElement, 'overlap-map');
      }),
    ]);
    const hatchText = readFileSync((await hatchDl.path())!, 'utf8');
    expect(hatchText, `${colorScheme} hatch origin`).not.toContain(origin);
    expect(hatchText, `${colorScheme} hatch path`).not.toContain('/tools/');
    expect(hatchText, `${colorScheme} hatch quoted url`).not.toContain('url(&quot;');
    expect(hatchText, `${colorScheme} hatch fill`).toMatch(/fill="url\(#net03-hatch-[^"]+\)"/);
    expect(hatchText, `${colorScheme} hatch pattern line`).toMatch(/<pattern id="net03-hatch-[^"]+"[\s\S]*?<line[^>]*stroke="rgb\([^"]+\)"/);
    const hatchBg = hatchText.match(/<rect x="0" y="0" width="100%" height="100%" fill="([^"]+)"/)?.[1];
    expect(hatchBg, `${colorScheme} hatch background`).toBeTruthy();

    bgByTheme[colorScheme] = { dag: dagBg!, hatch: hatchBg! };

    // 3. Open each saved .svg standalone in a fresh tab and verify it parses and renders cleanly.
    for (const [label, svgText] of [['dag', dagText], ['hatch', hatchText]] as const) {
      const standalone = await context.newPage();
      const errors: string[] = [];
      standalone.on('pageerror', (e) => errors.push(e.message));
      await standalone.goto(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgText)}`);
      const info = await standalone.evaluate(() => ({
        tag: document.documentElement.tagName.toLowerCase(),
        hasParserError: !!document.querySelector('parsererror'),
        width: document.documentElement.getBoundingClientRect().width,
        height: document.documentElement.getBoundingClientRect().height,
      }));
      expect(errors, `${colorScheme} ${label} standalone errors`).toEqual([]);
      expect(info.tag, `${colorScheme} ${label} root`).toBe('svg');
      expect(info.hasParserError, `${colorScheme} ${label} parse`).toBe(false);
      expect(info.width, `${colorScheme} ${label} width`).toBeGreaterThan(0);
      expect(info.height, `${colorScheme} ${label} height`).toBeGreaterThan(0);
      await standalone.close();
    }
  }

  expect(bgByTheme.light!.dag).not.toBe(bgByTheme.dark!.dag);
  expect(bgByTheme.light!.hatch).not.toBe(bgByTheme.dark!.hatch);
});
