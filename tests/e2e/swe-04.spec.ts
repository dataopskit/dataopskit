import { expect, test } from '@playwright/test';
import { cspViolations, expectCleanNetwork, watch } from './data-studio.ts';

const PATH = '/tools/hash-uuid-workbench/';
const SECRET = 'HASH_PRIVATE_TOKEN';
const ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

test('SWE-04 hashes, generates and inspects with zero input-carrying requests', async ({ page, context, request, baseURL }) => {
  const w = await watch(page, context);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  w.inputStarted();
  const run = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const field = (name: string) => page.locator(`[data-field="${name}"]`);
  const result = page.getByRole('region', { name: 'Hash and ID result' });

  // Hash: the FIPS 180-4 sample matches its published SHA-256, spaces and all.
  await run('Try a sample');
  await expect(field('sha256-hex')).toHaveText(ABC_SHA256);
  await expect(field('sha1-hex')).toHaveText('a9993e364706816aba3e25717850c26c9cd0d89d');
  await expect(field('sha256-base64')).toHaveText('ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=');
  await expect(field('comparison')).toHaveText('Matches SHA-256');
  await expect(result.getByText('SHA-1 is broken for security')).toBeVisible();

  // A trailing line break is hashed too, so the expected hash no longer matches.
  const text = page.getByLabel('Text to hash', { exact: true });
  await text.fill(`${SECRET}\n`);
  await expect(field('sha256-hex')).toHaveCount(0);
  await run('Hash locally');
  await expect(field('comparison')).toHaveText('No match');
  await expect(result.getByText('ends with a line break')).toBeVisible();
  await page.getByLabel('Expected hash (optional)', { exact: true }).fill('900150983cd24fb0d6963f7d28e17f72');
  await run('Hash locally');
  await expect(field('comparisonDetail')).toContainText('MD5');

  // A local file is hashed byte for byte, without leaving the tab.
  await page.getByRole('radio', { name: 'A local file' }).check();
  await run('Hash locally');
  await expect(page.getByRole('alert')).toContainText('NO_FILE');
  await page.getByLabel('File to hash', { exact: true }).setInputFiles({ name: `${SECRET}.txt`, mimeType: 'text/plain', buffer: Buffer.from('abc') });
  await page.getByLabel('Expected hash (optional)', { exact: true }).fill(`sha256:${ABC_SHA256.toUpperCase()}`);
  await run('Hash locally');
  await expect(field('comparison')).toHaveText('Matches SHA-256');
  await expect(field('bytes')).toHaveText('3');

  // Generate: 1,000 v7 UUIDs, unique and already in time order.
  await page.getByRole('radio', { name: 'Generate IDs' }).check();
  await page.getByLabel('How many', { exact: true }).fill('1000');
  await run('Generate IDs');
  await expect(field('count')).toHaveText('1,000');
  const v7 = (await field('ids').textContent())!.split('\n');
  expect(v7).toHaveLength(1000);
  expect(new Set(v7).size).toBe(1000);
  expect([...v7].sort()).toEqual(v7);
  for (const id of v7) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  await page.getByLabel('ID type', { exact: true }).selectOption('ulid');
  await expect(page.getByLabel('Hyphens in UUIDs')).toBeDisabled();
  await page.getByLabel('How many', { exact: true }).fill('3');
  await run('Generate IDs');
  const ulids = (await field('ids').textContent())!.split('\n');
  for (const id of ulids) expect(id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
  await page.getByLabel('How many', { exact: true }).fill('1001');
  await run('Generate IDs');
  await expect(page.getByRole('alert')).toContainText('COUNT_OUT_OF_RANGE');

  // Inspect: the RFC 9562 v7 example, a generated ULID, and a malformed one.
  await page.getByRole('radio', { name: 'Inspect an ID' }).check();
  await run('Try a sample');
  await expect(field('title')).toHaveText('UUID version 7');
  await expect(field('timestamp')).toHaveText('2022-02-22T19:22:22.000Z');
  const idInput = page.getByLabel('UUID or ULID', { exact: true });
  await idInput.fill(ulids[0]!.toLowerCase());
  await run('Inspect ID');
  await expect(field('title')).toHaveText('ULID');
  await expect(field('canonical')).toHaveText(ulids[0]!);
  await idInput.fill('01ARYZ6S4ITSV4RRFFQ69G5FAV');
  await run('Inspect ID');
  await expect(page.getByRole('alert')).toContainText('ULID_BAD_CHARACTER');
  await idInput.fill('<img src=https://HASH_PRIVATE_TOKEN.invalid/x onerror=alert(1)>');
  await run('Inspect ID');
  await expect(page.getByRole('alert')).toContainText('UNKNOWN_FORMAT');
  expect(await page.locator('img[src*="HASH_PRIVATE_TOKEN"]').count()).toBe(0);

  await run('Clear');
  await expect(idInput).toHaveValue('');
  await expect(page.getByRole('alert')).toHaveCount(0);

  expect(w.requests.filter((r) => r.afterInput)).toEqual([]);
  await expectCleanNetwork(request, baseURL, w, [SECRET]);
  expect(await cspViolations(page)).toEqual([]);
  expect(w.consoleErrors).toEqual([]);
  expect(await page.evaluate(() => Object.values(localStorage).join('') + Object.values(sessionStorage).join(''))).not.toContain(SECRET);
});

const decodeLink = (url: string) => JSON.parse(Buffer.from(url.split('#state=')[1]!, 'base64url').toString());

test('SWE-04 share links carry settings only, and a link never runs', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Clipboard read permissions are Chromium-only.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await page.getByLabel('Text to hash', { exact: true }).fill(SECRET);
  await page.getByRole('radio', { name: 'Generate IDs' }).check();
  await page.getByLabel('ID type', { exact: true }).selectOption('ulid');
  await page.getByLabel('How many', { exact: true }).fill('12');
  await expect(page.getByLabel(/include .*input/i)).toHaveCount(0);
  await page.getByRole('button', { name: 'Copy share link', exact: true }).click();
  await expect(page.getByText('Link copied with the settings only', { exact: false })).toBeVisible();
  const link = decodeLink(await page.evaluate(() => navigator.clipboard.readText()));
  expect(link.input).toBeUndefined();
  expect(link.options).toMatchObject({ mode: 'generate', kind: 'ulid', count: 12 });
  expect(JSON.stringify(link)).not.toContain(SECRET);

  // An older or hand-made link with input: the settings apply, the input is ignored, nothing runs.
  const state = {
    v: 1,
    tool: 'SWE-04',
    options: { mode: 'inspect', kind: 'uuid-v4', count: 3, letterCase: 'upper', hyphens: false },
    input: { text: SECRET, expected: '', id: '017F22E2-79B0-7CC3-98C4-DC0C0C07398F' },
  };
  await page.goto('/');
  await page.goto(PATH + '#state=' + Buffer.from(JSON.stringify(state)).toString('base64url'), { waitUntil: 'networkidle' });
  await expect(page.getByRole('radio', { name: 'Inspect an ID' })).toBeChecked();
  await expect(page.getByLabel('UUID or ULID', { exact: true })).toHaveValue('');
  await expect(page.locator('[data-field="title"]')).toHaveCount(0);
});
