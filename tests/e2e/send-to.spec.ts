/**
 * "Send to →" hand-offs (#128): JWT exp → Epoch, Cron → Airflow, CIDR → Subnet planner. The value
 * travels in one sessionStorage entry that the target deletes on arrival: never in the URL, never in
 * a request. The target fills its form and waits for the user to run it.
 */
import { expect, test, type Page } from '@playwright/test';
import { cspViolations } from './data-studio.ts';

const KEY = 'dok:handoff';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const w = window as unknown as { __cspViolations?: string[] };
      (w.__cspViolations ??= []).push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
});

/** Every request from here on, to check none carries the value in its URL or body. */
function recordRequests(page: Page) {
  const seen: Array<{ url: string; body: string | null }> = [];
  page.on('request', (req) => seen.push({ url: req.url(), body: req.postData() }));
  return seen;
}

const pending = (page: Page) => page.evaluate((key) => sessionStorage.getItem(key), KEY);

test('JWT Inspector sends only the exp number to the Epoch Converter, which fills in once and runs on request', async ({
  page,
}) => {
  await page.goto('/tools/jwt-inspector/');
  await expect(page.locator('[data-field="expiry"]')).toBeVisible();
  const requests = recordRequests(page);

  await page.getByRole('button', { name: 'Send exp to Epoch Converter' }).click();
  await page.waitForURL('**/tools/unix-epoch-converter/');
  expect(new URL(page.url()).search + new URL(page.url()).hash).toBe('');

  await expect(page.getByLabel('Epoch integer or ISO instant')).toHaveValue('1893456000');
  expect(await pending(page)).toBeNull();
  await expect(page.locator('.toast-status')).toHaveText(
    'Filled in with the exp claim from JWT Inspector. Select Convert epoch to run it.',
  );
  await expect(page.locator('[data-field="isoUtc"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Convert epoch', exact: true }).click();
  await expect(page.locator('[data-field="isoUtc"]')).toContainText('2030-01-01T00:00:00');

  for (const { url, body } of requests) {
    expect(url, url).not.toContain('1893456000');
    expect(url, url).not.toContain('eyJ');
    expect(body, url).toBeNull();
  }

  // One-time: a reload shows the converter's own sample, with no notice.
  await page.reload();
  await expect(page.getByLabel('Epoch integer or ISO instant')).toHaveValue('2147483647');
  await expect(page.locator('.toast-status')).toHaveText('');
  expect(await cspViolations(page)).toEqual([]);
});

test('Cron Lab sends its expression to the Airflow explainer', async ({ page }) => {
  await page.goto('/tools/scheduler-cron-lab/');
  const expression = page.getByLabel('Cron expression', { exact: true });
  await expression.fill('*/15 9-17 * * MON-FRI');
  await page.getByRole('button', { name: 'Explain and preview' }).click();
  const requests = recordRequests(page);
  await page.getByRole('button', { name: 'Explain in Airflow logical_date Explainer' }).click();

  await page.waitForURL('**/tools/airflow-logical-date-explainer/');
  expect(new URL(page.url()).hash).toBe('');
  await expect(page.getByLabel('Schedule (cron or preset)')).toHaveValue('*/15 9-17 * * MON-FRI');
  expect(await pending(page)).toBeNull();
  await expect(page.getByText('Filled in with the cron expression from Scheduler-aware Cron Lab.')).toBeVisible();
  await page.getByRole('button', { name: 'Explain runs', exact: true }).click();
  await expect(page.locator('.orc02-table-wrap')).toBeVisible({ timeout: 15_000 });

  for (const { url, body } of requests) {
    expect(decodeURIComponent(url), url).not.toContain('9-17');
    expect(body, url).toBeNull();
  }
  expect(await cspViolations(page)).toEqual([]);
});

test('the CIDR Calculator sends its network to the Subnet Planner as a block to split', async ({ page }) => {
  await page.goto('/tools/ipv4-cidr-calculator/');
  await page.getByLabel('IPv4 address / prefix').fill('172.31.40.9/22');
  await page.getByRole('button', { name: 'Calculate locally' }).click();
  await expect(page.locator('[data-field="network"]')).toHaveText('172.31.40.0/22');
  const requests = recordRequests(page);
  await page.getByRole('button', { name: 'Split in Subnet Planner' }).click();

  await page.waitForURL('**/tools/cidr-overlap-subnet-planner/');
  expect(new URL(page.url()).hash).toBe('');
  await expect(page.getByLabel('Block to split')).toHaveValue('172.31.40.0/22');
  expect(await pending(page)).toBeNull();
  await expect(page.getByLabel('Subnet prefix length')).toHaveValue('24');
  await expect(page.getByText('Filled in with 172.31.40.0/22 from IPv4 CIDR Calculator. Select Plan subnets to run.')).toBeVisible();
  await page.getByRole('button', { name: 'Plan subnets', exact: true }).click();
  await expect(page.getByText('172.31.43.0/24').first()).toBeVisible();

  for (const { url, body } of requests) {
    expect(url, url).not.toContain('172.31');
    expect(body, url).toBeNull();
  }
  expect(await cspViolations(page)).toEqual([]);
});

test('a hand-off meant for another tool is deleted unused, and a malformed one is reported', async ({ page }) => {
  await page.goto('/tools/unix-epoch-converter/');
  await page.evaluate(
    (key) => sessionStorage.setItem(key, JSON.stringify({ v: 1, from: 'ORC-01', to: 'ORC-02', at: Date.now(), input: { schedule: '@daily' } })),
    KEY,
  );
  await page.reload();
  await expect.poll(() => pending(page)).toBeNull();
  await expect(page.getByLabel('Epoch integer or ISO instant')).toHaveValue('2147483647');
  await expect(page.locator('.toast-status')).toHaveText('');

  await page.evaluate(
    (key) => sessionStorage.setItem(key, JSON.stringify({ v: 1, from: 'IDN-01', to: 'ORC-04', at: Date.now(), input: { value: '1' }, options: { unit: 'hours' } })),
    KEY,
  );
  await page.reload();
  await expect(page.locator('.toast-status')).toHaveText(/\(INVALID_HANDOFF\)$/);
  expect(await pending(page)).toBeNull();
  await expect(page.getByLabel('Epoch integer or ISO instant')).toHaveValue('2147483647');
});
