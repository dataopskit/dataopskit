import { expect, test, type Page } from '@playwright/test';
import { trackCsp, cspViolations } from './data-studio.ts';

// #139: the NET-01 bit strip and the NET-03 address-space maps.

const NET01 = '/tools/ipv4-cidr-calculator/';
const NET03 = '/tools/cidr-overlap-subnet-planner/';
const field = (page: Page, name: string) => page.locator(`[data-field="${name}"]`);

async function noOverflow(page: Page, what: string) {
  const { width, scrollWidth } = await page.evaluate(async () => {
    await document.fonts.ready;
    return { width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth };
  });
  expect(scrollWidth, `${what} overflows at ${width}px`).toBeLessThanOrEqual(width);
}

test.describe('NET-01 bit strip', () => {
  test('shows the network bits, and a click or the keyboard moves the prefix', async ({ page }) => {
    await trackCsp(page);
    await page.goto(NET01, { waitUntil: 'networkidle' });
    await expect(field(page, 'network')).toHaveText('10.42.5.0/24');
    const strip = page.getByRole('group', { name: 'Address bits' });
    const bits = strip.getByRole('button');
    await expect(bits).toHaveCount(32);
    await expect(strip.locator('.net01-bit.is-network')).toHaveCount(24);
    await expect(bits.nth(23)).toHaveAttribute('aria-current', 'true');
    // Only one bit is a tab stop.
    await expect(strip.locator('[tabindex="0"]')).toHaveCount(1);
    // The breakdown strip reads network, usable and broadcast.
    const parts = page.getByRole('img', { name: 'How the /24 block divides' });
    await expect(parts).toBeVisible();
    await parts.focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.net01-parts .dok-viz-readout')).toHaveText('Usable: 254 (99.2%)');

    // Click bit 16: the address as typed keeps its host bits, the prefix moves.
    await strip.getByRole('button', { name: 'Bit 16: 0, network. Set prefix to /16' }).click();
    await expect(page.getByLabel('IPv4 address / prefix')).toHaveValue('10.42.5.17/16');
    await expect(field(page, 'network')).toHaveText('10.42.0.0/16');
    await expect(strip.locator('.net01-bit.is-network')).toHaveCount(16);

    // Keyboard: the focused bit is the prefix edge; End then Enter makes it a /32 host.
    await expect(bits.nth(15)).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(bits.nth(16)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(field(page, 'network')).toHaveText('10.42.0.0/17');
    await page.keyboard.press('End');
    await page.keyboard.press(' ');
    await expect(field(page, 'network')).toHaveText('10.42.5.17/32');
    await expect(page.getByRole('img', { name: 'How the /32 block divides' })).toBeVisible();
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    await expect(field(page, 'network')).toHaveText('0.0.0.0/1');

    // /31: one point-to-point part.
    await page.getByLabel('IPv4 address / prefix').fill('192.0.2.7/31');
    await page.getByRole('button', { name: 'Calculate', exact: true }).click();
    await expect(page.locator('.net01-parts .dok-viz-legend li')).toHaveText(['Usable (point-to-point)']);

    expect(await cspViolations(page)).toEqual([]);
    expect(await page.locator('#net-01-root [style]').count()).toBe(0);
  });
});

test.describe('NET-03 address-space maps', () => {
  test('overlap mode draws one map per overlapping group and highlights its pairs', async ({ page }) => {
    await trackCsp(page);
    await page.goto(NET03, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
    await expect(field(page, 'pairCount')).toHaveText('9');
    const maps = field(page, 'overlapMap').getByRole('img');
    await expect(maps).toHaveCount(4);
    await expect(maps.first()).toHaveAccessibleName('Overlapping entries from 10.0.0.0 to 10.0.255.255');

    // Focus the first map and step through its entries: the pairs that involve one light up.
    await maps.first().focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.net03-maps .dok-viz-readout').first()).toHaveText('Line 2 vpc-prod: 10.0.0.0/16, 65,536 addresses.');
    const pairs = page.getByRole('region', { name: 'Overlapping pairs table' });
    // vpc-prod (line 2) is in three pairs: its copy and both private subnets.
    await expect(pairs.locator('tr.is-active')).toHaveCount(3);
    await page.keyboard.press('Escape');
    await expect(pairs.locator('tr.is-active')).toHaveCount(0);

    // A /28 inside a /8 is drawn at the minimum width and the map says it is not to scale.
    await page.getByLabel('CIDR list', { exact: true }).fill('10.0.0.0/8 big\n10.9.9.0/28 tiny');
    await page.getByRole('button', { name: 'Find overlaps', exact: true }).click();
    await expect(maps).toHaveCount(1);
    await expect(page.locator('.net03-map-note')).toHaveText(/Not to scale: 1 small block is drawn 3 px wide/);

    // No overlaps, no map.
    await page.getByLabel('CIDR list', { exact: true }).fill('10.0.0.0/25\n10.0.0.128/25');
    await page.getByRole('button', { name: 'Find overlaps', exact: true }).click();
    await expect(field(page, 'noOverlaps')).toBeVisible();
    await expect(field(page, 'overlapMap')).toHaveCount(0);

    expect(await cspViolations(page)).toEqual([]);
    expect(await page.locator('#net-03-root [style]').count()).toBe(0);
  });

  test('split mode maps subnets and unused space; unused space copies on click or Enter', async ({ page, context, browserName }) => {
    if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await trackCsp(page);
    await page.goto(NET03, { waitUntil: 'networkidle' });
    await page.getByLabel('Task', { exact: true }).selectOption('split');
    await page.getByRole('button', { name: 'Plan subnets', exact: true }).click();
    const map = page.getByRole('img', { name: 'Address map of 10.20.0.0/16' });
    await expect(map).toBeVisible();
    await expect(page.locator('.net03-map-ends')).toHaveText(/10\.20\.0\.0\s*10\.20\.255\.255/);
    const regions = await page.locator('[data-field="splitMap"] rect[data-region]').evaluateAll((els) => els.map((e) => e.getAttribute('data-region')));
    expect(regions.slice(0, 4)).toEqual(['10.20.0.0/20', '10.20.16.0/22', '10.20.20.0/24', '10.20.21.0/28']);
    expect(regions).toContain('10.20.128.0/17');

    // The first subnet highlights its table row.
    await map.focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-field="splitMap"] .dok-viz-readout')).toHaveText('Subnet 1 app: 10.20.0.0/20, 4,096 addresses.');
    await expect(page.getByRole('region', { name: 'Planned subnets table' }).locator('tr.is-active')).toContainText('10.20.0.0/20');

    if (browserName === 'chromium') {
      await page.keyboard.press('End');
      await expect(page.locator('[data-field="splitMap"] .dok-viz-readout')).toHaveText(
        'Unused: 10.20.128.0/17, 32,768 addresses. Click or press Enter to copy it.',
      );
      // An unused range has no table row to highlight.
      await expect(page.getByRole('region', { name: 'Planned subnets table' }).locator('tr.is-active')).toHaveCount(0);
      await page.keyboard.press('Enter');
      await expect(page.getByText('Copied unused range 10.20.128.0/17.', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('10.20.128.0/17');
      await page.locator('[data-field="splitMap"] rect[data-region="10.20.64.0/18"]').click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('10.20.64.0/18');
    }

    // IPv6 /128 in one subnet.
    await page.getByLabel('Block to split').fill('2001:db8::1/128');
    await page.getByLabel('Split by').selectOption('prefix');
    await page.getByLabel('Subnet prefix length').fill('128');
    await page.getByRole('button', { name: 'Plan subnets', exact: true }).click();
    await expect(page.getByRole('img', { name: 'Address map of 2001:db8::1/128' })).toBeVisible();
    await expect(page.locator('[data-field="splitMap"] rect[data-region]')).toHaveCount(1);

    expect(await cspViolations(page)).toEqual([]);
  });
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`NET-01 and NET-03 visuals reflow at 320 px (${colorScheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto(NET01, { waitUntil: 'networkidle' });
    await expect(field(page, 'bitmask')).toBeVisible();
    await noOverflow(page, 'NET-01 bit strip');
    await field(page, 'bitmask').screenshot({ path: info.outputPath(`net01-bits-${colorScheme}.png`) });

    await page.goto(NET03, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
    await expect(field(page, 'overlapMap')).toBeVisible();
    await noOverflow(page, 'NET-03 overlap map');
    await field(page, 'overlapMap').screenshot({ path: info.outputPath(`net03-overlap-${colorScheme}.png`) });
    await page.getByLabel('Task', { exact: true }).selectOption('split');
    await page.getByRole('button', { name: 'Plan subnets', exact: true }).click();
    await expect(field(page, 'splitMap')).toBeVisible();
    await noOverflow(page, 'NET-03 split map');
    await field(page, 'splitMap').screenshot({ path: info.outputPath(`net03-split-${colorScheme}.png`) });
  });
}
