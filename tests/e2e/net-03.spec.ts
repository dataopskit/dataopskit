import { expect, test, type Page } from '@playwright/test';
import { cspViolations, expectCleanNetwork, watch } from './data-studio.ts';
import { startOfflineCopy } from './harness/offline.ts';

const PAGE = '/tools/cidr-overlap-subnet-planner/';
const PRIVATE_CIDR = '10.77.0.0/16';
const PRIVATE_LABEL = 'PRIVATE_VPC_SENTINEL';

const task = (page: Page) => page.getByLabel('Task', { exact: true });
const list = (page: Page) => page.getByLabel('CIDR list', { exact: true });
const field = (page: Page, name: string) => page.locator(`[data-field="${name}"]`);

test.describe('NET-03 CIDR overlap and subnet planner', () => {
  test('runs every mode on the sample and on edge cases; no CSP violation; nothing leaves the page', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('CIDR Overlap and Subnet Planner');
    await expect(page.locator('.limits-box')).toContainText('Lists up to 2,000 lines');
    // The page starts with the synthetic sample filled in and already run.
    await expect(list(page)).toHaveValue(/vpc-prod/);
    await expect(field(page, 'pairCount')).toHaveText('9');
    w.inputStarted();

    // Overlap on the sample.
    await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
    await expect(field(page, 'pairCount')).toHaveText('9');
    await expect(field(page, 'breakdown')).toHaveText('1 duplicate, 7 contained, 1 partial');
    const pairs = page.getByRole('region', { name: 'Overlapping pairs table' });
    await expect(pairs).toContainText('Line 5 (vpc-staging) and line 6 (vpn-pool) partly overlap.');
    await expect(pairs.locator('tr[data-relation="partial"]')).toContainText('10.1.255.0/24');

    // Aggregate on the sample.
    await task(page).selectOption('aggregate');
    await page.getByRole('button', { name: 'Aggregate CIDRs', exact: true }).click();
    await expect(field(page, 'aggregate')).toHaveText(
      ['10.0.0.0/15', '10.2.0.0/24', '172.16.0.0/12', '192.168.10.0/24', '2001:db8::/48'].join('\n'),
    );
    await expect(field(page, 'outputCount')).toHaveText('5');

    // Split on the sample: host counts with AWS reservations.
    await task(page).selectOption('split');
    await expect(page.getByLabel('Block to split')).toHaveValue('10.20.0.0/16');
    await page.getByRole('button', { name: 'Plan subnets', exact: true }).click();
    const subnets = page.getByRole('region', { name: 'Planned subnets table' });
    await expect(subnets.getByRole('row')).toHaveCount(5);
    await expect(subnets.getByRole('row').nth(1)).toContainText('10.20.0.0/20');
    await expect(subnets.getByRole('row').nth(1)).toContainText('4,091');
    await expect(subnets.getByRole('row').nth(4)).toContainText('10.20.21.0/28');
    await expect(field(page, 'unused')).toContainText('10.20.128.0/17');

    // Split by count: 3 subnets of a /16, rest unused; then IPv6 by prefix, truncated.
    await page.getByLabel('Split by').selectOption('count');
    await page.getByLabel('Number of subnets').fill('3');
    await page.getByLabel('Reserved addresses').selectOption('none');
    await page.getByRole('button', { name: 'Plan subnets', exact: true }).click();
    await expect(field(page, 'subnetCount')).toHaveText('3 × /18');
    await expect(field(page, 'unused')).toHaveText('10.20.192.0/18');
    await expect(field(page, 'diagnostics').locator('[data-note="COUNT_ROUNDED"]')).toBeVisible();
    await page.getByLabel('Block to split').fill('2001:DB8::/32');
    await page.getByLabel('Split by').selectOption('prefix');
    await page.getByLabel('Subnet prefix length').fill('64');
    await page.getByRole('button', { name: 'Plan subnets', exact: true }).click();
    await expect(field(page, 'block')).toHaveText('2001:db8::/32');
    await expect(field(page, 'subnetCount')).toHaveText('4,294,967,296 × /64');
    await expect(subnets.getByRole('row')).toHaveCount(1025);
    await page.getByLabel('Subnet prefix length').fill('16');
    await page.getByRole('button', { name: 'Plan subnets', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('INVALID_PREFIX');

    // Edge cases in the list: invalid lines with numbers, zone IDs, strict host bits.
    await task(page).selectOption('overlap');
    await list(page).fill(['0.0.0.0/0 everything', 'nonsense', '10.0.0.1/24', 'fe80::1%eth0/64', '010.0.0.0/8'].join('\n'));
    await page.getByRole('button', { name: 'Find overlaps', exact: true }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Line 2: "nonsense" is not an IP address');
    await expect(alert).toContainText('Line 4: "fe80::1%eth0/64": zone IDs');
    await expect(alert).toContainText('Line 5: "010.0.0.0": Enter four decimal octets without leading zeros');
    await list(page).fill(`${PRIVATE_CIDR} ${PRIVATE_LABEL}\n10.77.0.1/24\n10.77.0.128/25\n::/0\n::ffff:10.77.0.0/112`);
    await page.getByRole('button', { name: 'Find overlaps', exact: true }).click();
    await expect(field(page, 'pairCount')).toHaveText('4');
    await expect(field(page, 'diagnostics')).toContainText('Line 2: 10.77.0.1/24 has host bits set; used 10.77.0.0/24.');
    await page.getByLabel('Reject host bits (10.0.0.1/24 is an error, not a warning)').check();
    await page.getByRole('button', { name: 'Find overlaps', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('HOST_BITS_SET');
    await page.getByLabel('Reject host bits (10.0.0.1/24 is an error, not a warning)').uncheck();
    await list(page).fill('10.0.0.0/25\n10.0.0.128/25');
    await page.keyboard.press('Control+Enter');
    await expect(field(page, 'noOverlaps')).toContainText('No overlaps among 2 entries');

    // Labels render as text, never markup.
    await list(page).fill(`${PRIVATE_CIDR} <img src=https://${PRIVATE_LABEL}.invalid/x onerror=alert(1)>\n${PRIVATE_CIDR}`);
    await page.getByRole('button', { name: 'Find overlaps', exact: true }).click();
    await expect(field(page, 'pairCount')).toHaveText('1');
    expect(await page.locator(`img[src*="${PRIVATE_LABEL}"]`).count()).toBe(0);

    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(list(page)).toHaveValue('');
    await expect(field(page, 'pairCount')).toHaveCount(0);

    expect(page.url()).not.toContain('#');
    expect(await cspViolations(page)).toEqual([]);
    expect(await page.locator('#net-03-root [style]').count()).toBe(0);
    expect(await page.evaluate(() => Object.values(localStorage).join(''))).not.toContain(PRIVATE_LABEL);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, [PRIVATE_CIDR, PRIVATE_LABEL, '10.77.0.1']);
  });

  test('emptying the block to split clears the plan', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await task(page).selectOption('split');
    await page.getByRole('button', { name: 'Plan subnets', exact: true }).click();
    await expect(field(page, 'block')).toHaveText('10.20.0.0/16');
    await page.getByLabel('Block to split').fill('');
    await expect(field(page, 'block')).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('copies results and shares input only after opt-in, without auto-run', async ({ page, context, browserName }) => {
    test.skip(browserName !== 'chromium', 'Reading back the clipboard needs Chromium-only Playwright permissions.');
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await task(page).selectOption('aggregate');
    await list(page).fill(`${PRIVATE_CIDR} ${PRIVATE_LABEL}\n10.78.0.0/16`);
    await page.getByRole('button', { name: 'Aggregate CIDRs', exact: true }).click();
    await page.getByRole('button', { name: 'Copy as text', exact: true }).click();
    await expect(page.getByText('Result copied as text.', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('10.77.0.0/16\n10.78.0.0/16');
    await page.getByRole('button', { name: 'Copy JSON', exact: true }).click();
    await expect(page.getByText('JSON result copied.', { exact: true })).toBeVisible();
    expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText())).ipv4).toEqual(['10.77.0.0/16', '10.78.0.0/16']);

    const decode = (link: string) =>
      JSON.parse(Buffer.from(link.split('#state=')[1]!, 'base64url').toString()) as {
        input?: { list: string };
        options: { mode: string };
      };
    const share = page.getByRole('button', { name: 'Copy share link' });
    await share.click();
    await expect(page.getByText('Link copied without your input.', { exact: true })).toBeVisible();
    const settingsOnly = await page.evaluate(() => navigator.clipboard.readText());
    expect(decode(settingsOnly).input).toBeUndefined();
    expect(decode(settingsOnly).options.mode).toBe('aggregate');
    expect(settingsOnly).not.toContain(PRIVATE_LABEL);

    await page.getByLabel('Include my input in link').check();
    await share.click();
    await expect(page.getByText('Link copied with your input.', { exact: true })).toBeVisible();
    const withInput = await page.evaluate(() => navigator.clipboard.readText());
    expect(decode(withInput).input?.list).toContain(PRIVATE_LABEL);

    const opened = await context.newPage();
    await opened.goto(withInput, { waitUntil: 'networkidle' });
    await expect(opened.getByLabel('CIDR list', { exact: true })).toHaveValue(new RegExp(PRIVATE_LABEL));
    await expect(opened.getByLabel('Task', { exact: true })).toHaveValue('aggregate');
    await expect(opened.locator('[data-field="aggregate"]')).toHaveCount(0);
    await expect(opened.getByRole('status').filter({ hasText: 'Loaded the input from the link' })).toBeVisible();
  });

  test('first visit works offline, by keyboard, at 375px in light and dark themes', async ({ page, context }) => {
    const w = await watch(page, context);
    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('[data-state="ready"]')).toBeVisible({ timeout: 60_000 });
    await context.setOffline(true);

    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    await task(page).selectOption('split');
    const block = page.getByLabel('Block to split');
    await block.fill('192.168.0.0/24');
    await page.getByLabel('Split by').selectOption('count');
    await page.getByLabel('Number of subnets').fill('4');
    await block.focus();
    await page.keyboard.press('Enter');
    await expect(field(page, 'subnetCount')).toHaveText('4 × /26');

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

  test('opt-in share links include only the active task inputs across all modes and preserve old links', async ({ page }) => {
    const decodeCopiedHash = (url: string) => {
      const hash = new URL(url).hash;
      expect(hash.startsWith('#state=')).toBe(true);
      return JSON.parse(Buffer.from(hash.slice('#state='.length), 'base64url').toString('utf8')) as {
        v: number;
        options?: Record<string, unknown>;
        input?: Record<string, string>;
      };
    };

    await page.addInitScript(() => {
      const w = window as unknown as { __copiedLinks: string[] };
      w.__copiedLinks = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            w.__copiedLinks.push(text);
          },
        },
      });
    });

    const copyLink = async () => {
      const before = await page.evaluate(() => (window as unknown as { __copiedLinks: string[] }).__copiedLinks.length);
      await page.getByRole('button', { name: 'Copy share link', exact: true }).click();
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __copiedLinks: string[] }).__copiedLinks.length))
        .toBe(before + 1);
      return page.evaluate(() => (window as unknown as { __copiedLinks: string[] }).__copiedLinks.at(-1)!);
    };

    const LIST_MARKER = '10.11.0.0/16 MARKER_LIST_PRIVATE';
    const BLOCK_MARKER = '10.22.0.0/16';
    const HOSTS_MARKER = 'MARKER_HOSTS_PRIVATE 500';

    await page.goto(PAGE, { waitUntil: 'networkidle' });
    // Fill all three fields across modes so hidden fields hold distinct synthetic markers.
    await page.getByLabel('CIDR list', { exact: true }).fill(LIST_MARKER);
    await task(page).selectOption('split');
    await page.getByLabel('Block to split', { exact: true }).fill(BLOCK_MARKER);
    await page.getByLabel('Split by', { exact: true }).selectOption('hosts');
    await page.getByLabel('Hosts per subnet', { exact: true }).fill(HOSTS_MARKER);

    // 1. Default opt-out omits all input.
    await task(page).selectOption('overlap');
    const optOutUrl = await copyLink();
    const optOut = decodeCopiedHash(optOutUrl);
    expect(optOut.input).toBeUndefined();
    expect(optOutUrl).not.toContain('MARKER_LIST_PRIVATE');
    expect(optOutUrl).not.toContain('10.22.0.0');
    expect(optOutUrl).not.toContain('MARKER_HOSTS_PRIVATE');

    // 2. Overlap (opt-in): only list is included; block and hosts are empty.
    const includeBox = page.getByLabel('Include my input in link', { exact: true });
    await includeBox.check();
    const overlapUrl = await copyLink();
    const overlap = decodeCopiedHash(overlapUrl);
    expect(overlap.options?.mode).toBe('overlap');
    expect(overlap.input).toEqual({ list: LIST_MARKER, block: '', hosts: '' });
    expect(overlapUrl).not.toContain('10.22.0.0');
    expect(overlapUrl).not.toContain('MARKER_HOSTS_PRIVATE');

    // 3. Aggregate (opt-in): only list is included.
    await task(page).selectOption('aggregate');
    const aggUrl = await copyLink();
    const agg = decodeCopiedHash(aggUrl);
    expect(agg.options?.mode).toBe('aggregate');
    expect(agg.input).toEqual({ list: LIST_MARKER, block: '', hosts: '' });

    // 4. Split by hosts (opt-in): block and hosts included; list is empty.
    await task(page).selectOption('split');
    await page.getByLabel('Split by', { exact: true }).selectOption('hosts');
    const splitHostsUrl = await copyLink();
    const splitHosts = decodeCopiedHash(splitHostsUrl);
    expect(splitHosts.options).toMatchObject({ mode: 'split', splitBy: 'hosts' });
    expect(splitHosts.input).toEqual({ list: '', block: BLOCK_MARKER, hosts: HOSTS_MARKER });

    // 5. Split by count (opt-in): only block included; list and hosts are empty.
    await page.getByLabel('Split by', { exact: true }).selectOption('count');
    const splitCountUrl = await copyLink();
    const splitCount = decodeCopiedHash(splitCountUrl);
    expect(splitCount.options).toMatchObject({ mode: 'split', splitBy: 'count' });
    expect(splitCount.input).toEqual({ list: '', block: BLOCK_MARKER, hosts: '' });

    // 6. Split by prefix (opt-in): only block included; list and hosts are empty.
    await page.getByLabel('Split by', { exact: true }).selectOption('prefix');
    const splitPrefixUrl = await copyLink();
    const splitPrefix = decodeCopiedHash(splitPrefixUrl);
    expect(splitPrefix.options).toMatchObject({ mode: 'split', splitBy: 'prefix' });
    expect(splitPrefix.input).toEqual({ list: '', block: BLOCK_MARKER, hosts: '' });

    // 7. Opening a copied opt-in link restores the active mode's input without running.
    await page.goto(splitCountUrl, { waitUntil: 'networkidle' });
    await expect(task(page)).toHaveValue('split');
    await expect(page.getByLabel('Block to split', { exact: true })).toHaveValue(BLOCK_MARKER);
    await expect(page.getByText('Loaded the input from the link.')).toBeVisible();
    await expect(field(page, 'subnetCount')).toHaveCount(0);
  });
});
