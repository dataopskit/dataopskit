import { expect, test, type Page } from '@playwright/test';

// #26: the NET-01 result leads with Network, Usable hosts and Full block range (#35); the normalization note
// sits with Network; raw JSON and sharing sit one level quieter, and lime stays on the run action,
// the selected bits and the Network result.

const PATH = '/tools/ipv4-cidr-calculator/';
const field = (page: Page, name: string) => page.locator(`[data-field="${name}"]`);

async function open(page: Page) {
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const w = window as unknown as { __csp?: string[] };
      (w.__csp ??= []).push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await expect(field(page, 'network')).toHaveText('10.42.5.0/24');
}

async function calculate(page: Page, cidr: string) {
  await page.getByLabel('IPv4 address / prefix').fill(cidr);
  await page.getByRole('button', { name: 'Calculate locally', exact: true }).click();
}

test('NET-01 leads with Network, Usable hosts and Full block range, and pairs the note with Network @smoke', async ({ page }) => {
  await open(page);
  const result = page.getByRole('region', { name: 'Calculation result' });
  const headline = field(page, 'headline');
  await expect(headline.locator('dt')).toHaveText(['Network', 'Usable hosts', 'Full block range']);
  // The headline is the first list in the result, and nothing sits above it on the sample.
  await expect(result.locator('dl').first()).toHaveAttribute('data-field', 'headline');
  await expect(result.locator('.diagnostic-list')).toHaveCount(0);
  await expect(field(page, 'details').locator('dt')).toHaveText(['Address type', 'Netmask', 'Wildcard mask', 'Broadcast']);
  // #161: the sample is private-use space, with the allow-list note under it.
  await expect(field(page, 'addressType')).toHaveText('Private-Use (RFC 1918)');
  await expect(field(page, 'addressTypeNote')).toContainText('Not routed on the public internet.');

  await expect(field(page, 'usableHosts')).toHaveText('254');
  await expect(field(page, 'usableRange')).toHaveText('10.42.5.1 – 10.42.5.254');
  // #35: the endpoints under the host count say which range they are.
  await expect(field(page, 'usableRange').locator('xpath=..')).toHaveText('Usable range 10.42.5.1 – 10.42.5.254');
  await expect(field(page, 'addressRange')).toHaveText('10.42.5.0 – 10.42.5.255');
  await expect(field(page, 'totalAddresses')).toHaveText('256');

  // The note is the Network card's own line, directly after the value.
  const network = headline.locator('.net01-network');
  await expect(network.locator('[data-field="normalized"]')).toHaveText(
    'Normalized from 10.42.5.17/24: host bits cleared to the network boundary.',
  );
  expect(
    await field(page, 'network').evaluate((dd) => dd.nextElementSibling?.getAttribute('data-field')),
  ).toBe('normalized');
  // Side by side on screen too: the note starts just under the value, inside the same card.
  const value = (await field(page, 'network').boundingBox())!;
  const note = (await field(page, 'normalized').boundingBox())!;
  expect(note.y - (value.y + value.height)).toBeLessThan(12);

  // An aligned network needs no note.
  await calculate(page, '10.42.5.0/24');
  await expect(field(page, 'network')).toHaveText('10.42.5.0/24');
  await expect(field(page, 'normalized')).toHaveCount(0);

  // An error replaces the whole result.
  await calculate(page, '10.42.5.0/33');
  await expect(page.getByRole('alert')).toContainText('INVALID_CIDR_FORMAT');
  await expect(headline).toHaveCount(0);

  expect(await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? [])).toEqual([]);
  expect(await page.locator('#net-01-root [style]').count()).toBe(0);
});

test('NET-01 keyboard order runs from Copy JSON through the headline action to the raw JSON', async ({ page, browserName }) => {
  await open(page);
  // macOS WebKit requires Option+Tab (Alt+Tab) to move focus to buttons and summary controls.
  const tab = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';
  await page.getByRole('button', { name: 'Copy JSON', exact: true }).focus();
  await page.keyboard.press(tab);
  await expect(page.getByRole('button', { name: 'Split in Subnet Planner' })).toBeFocused();
  await page.keyboard.press(tab);
  await expect(page.getByRole('group', { name: 'Address bits' }).locator('[tabindex="0"]')).toBeFocused();
  const summary = page.getByText('Raw JSON output', { exact: true });
  for (let i = 0; i < 4 && !(await summary.evaluate((s) => s === document.activeElement)); i++) {
    await page.keyboard.press(tab);
  }
  await expect(summary).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.raw-json pre')).toContainText('"usableHosts": 254');
});

test('NET-01 Copy JSON and Copy share link still copy', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Reading the clipboard requires Chromium-only Playwright permissions.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await open(page);
  await page.getByRole('button', { name: 'Copy JSON', exact: true }).click();
  await expect(page.getByText('Copied JSON result to clipboard.', { exact: true })).toBeVisible();
  const json = JSON.parse(await page.evaluate(() => navigator.clipboard.readText())) as { network: string };
  expect(json.network).toBe('10.42.5.0/24');

  await page.getByRole('button', { name: 'Copy share link', exact: true }).click();
  await expect(page.getByText('Copied link (options only — your input is excluded).', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).not.toContain('10.42.5.17');
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`NET-01 keeps lime for the run action, the bits and Network; raw JSON and sharing are quieter (${colorScheme})`, async ({
    page,
  }, info) => {
    await page.emulateMedia({ colorScheme });
    await open(page);
    const styles = await page.evaluate(() => {
      const css = (sel: string) => getComputedStyle(document.querySelector(sel)!);
      const root = getComputedStyle(document.documentElement);
      const probe = document.createElement('i');
      document.body.append(probe);
      const resolve = (token: string) => {
        probe.className = '';
        probe.style.color = root.getPropertyValue(token).trim();
        const c = getComputedStyle(probe).color;
        return c;
      };
      const out = {
        primary: resolve('--primary'),
        primaryEdge: resolve('--primary-edge'),
        muted: resolve('--muted'),
        run: css('.net01-tool .btn-primary').backgroundColor,
        networkEdge: css('.net01-network').borderLeftColor,
        usableEdge: css('.net01-headline .kpi-card:nth-child(2)').borderLeftColor,
        rangeEdge: css('.net01-range').borderLeftColor,
        copyJson: css('.result-header .net01-quiet'),
        share: css('.share-box .net01-quiet'),
        summary: css('.raw-json summary'),
        runSize: css('.net01-tool .btn-primary').fontSize,
      };
      probe.remove();
      return {
        ...out,
        copyJson: { color: out.copyJson.color, bg: out.copyJson.backgroundColor, size: out.copyJson.fontSize },
        share: { color: out.share.color, bg: out.share.backgroundColor, size: out.share.fontSize },
        summary: { color: out.summary.color, size: out.summary.fontSize },
      };
    });
    expect(styles.run).toBe(styles.primary);
    expect(styles.networkEdge).toBe(styles.primaryEdge);
    for (const edge of [styles.usableEdge, styles.rangeEdge]) {
      expect(edge).not.toBe(styles.primaryEdge);
      expect(edge).not.toBe(styles.primary);
    }
    for (const quiet of [styles.copyJson, styles.share]) {
      expect(quiet.color).toBe(styles.muted);
      expect(quiet.bg).toBe('rgba(0, 0, 0, 0)');
      expect(parseFloat(quiet.size)).toBeLessThan(parseFloat(styles.runSize));
    }
    expect(styles.summary.color).toBe(styles.muted);
    expect(parseFloat(styles.summary.size)).toBeLessThanOrEqual(12);

    await page.getByRole('region', { name: 'Calculation result' }).screenshot({
      path: info.outputPath(`net01-result-${colorScheme}.png`),
    });
  });

  test(`NET-01 headline reflows at 320 px with the widest values (${colorScheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width: 320, height: 900 });
    await open(page);
    // The binary netmask is the widest secondary value (#30).
    await page.getByLabel('Show 32-bit binary netmask').check();
    for (const cidr of ['255.255.255.255/32', '0.0.0.0/0', '172.16.200.9/12']) {
      await calculate(page, cidr);
      await expect(field(page, 'headline')).toBeVisible();
      const { width, scrollWidth, cards } = await page.evaluate(async () => {
        await document.fonts.ready;
        const cards = [...document.querySelectorAll('.net01-headline .kpi-card')].map(
          (c) => c.scrollWidth - c.clientWidth,
        );
        return { width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth, cards };
      });
      expect(scrollWidth, `${cidr} overflows the page at ${width}px`).toBeLessThanOrEqual(width);
      expect(cards, `${cidr} overflows a headline card`).toEqual([0, 0, 0]);
      const rows = await page.evaluate(() =>
        [...document.querySelectorAll('[data-field="details"] > div')].map((r) => r.scrollWidth - r.clientWidth),
      );
      expect(rows.length, `${cidr} details`).toBe(5);
      expect(rows.every((r) => r === 0), `${cidr} overflows a details row`).toBe(true);
    }
    await field(page, 'headline').screenshot({ path: info.outputPath(`net01-headline-320-${colorScheme}.png`) });
    await field(page, 'details').screenshot({ path: info.outputPath(`net01-details-320-${colorScheme}.png`) });
  });

  // #30: the secondary fields are one hairline-divided list, not a box per field, and every weight
  // stays inside the self-hosted fonts' ranges (Inter 400-700, JetBrains Mono 400-600).
  test(`NET-01 secondary fields are one divided list (${colorScheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme });
    await open(page);
    await page.getByLabel('Show 32-bit binary netmask').check();
    await calculate(page, '10.0.0.0/8');
    const details = field(page, 'details');
    await expect(details.locator('dt')).toHaveText(['Address type', 'Netmask', 'Wildcard mask', 'Broadcast', 'Binary netmask']);
    // The address type's note is plain text under the value, not a second bold value (#161).
    expect(await field(page, 'addressTypeNote').evaluate((dd) => getComputedStyle(dd).fontWeight)).toBe('400');
    const look = await details.evaluate((list) => {
      const css = (el: Element) => getComputedStyle(el);
      const rows = [...list.children].map((row) => ({
        tag: row.tagName,
        top: css(row).borderTopWidth,
        bottom: css(row).borderBottomWidth,
        left: css(row).borderLeftWidth,
        bg: css(row).backgroundColor,
        dt: css(row.querySelector('dt')!).color,
        ddWeight: css(row.querySelector('dd')!).fontWeight,
        ddBorder: css(row.querySelector('dd')!).borderTopWidth,
      }));
      const muted = getComputedStyle(document.documentElement).getPropertyValue('--muted').trim();
      const probe = document.createElement('i');
      document.body.append(probe);
      probe.style.color = muted;
      const mutedRgb = getComputedStyle(probe).color;
      probe.remove();
      const kpiWeights = [...document.querySelectorAll('.kpi-value')].map((v) => ({
        mono: v.classList.contains('mono'),
        weight: Number(css(v).fontWeight),
      }));
      return { outer: css(list).borderTopWidth, radius: css(list).borderTopLeftRadius, rows, mutedRgb, kpiWeights };
    });
    expect(look.outer).toBe('1px');
    expect(look.radius).toBe('8px');
    look.rows.forEach((row, i) => {
      expect(row.tag).toBe('DIV');
      expect(row.top, `row ${i + 1} top`).toBe(i === 0 ? '0px' : '1px');
      expect([row.bottom, row.left, row.ddBorder]).toEqual(['0px', '0px', '0px']);
      expect(row.bg).toBe('rgba(0, 0, 0, 0)');
      expect(row.dt).toBe(look.mutedRgb);
      expect(row.ddWeight).toBe('600');
    });
    expect(look.kpiWeights.length).toBe(3);
    for (const k of look.kpiWeights) expect(k.weight).toBe(k.mono ? 600 : 700);
    await details.screenshot({ path: info.outputPath(`net01-details-${colorScheme}.png`) });
  });
}
