import { gotoHome, pasteText } from './paste.ts';
import { expect, test } from '@playwright/test';
import { cspViolations, dropFile, expectCleanNetwork, watch } from './data-studio.ts';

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
  await dropFile(page, '.swe04 .file-picker', `${SECRET}.txt`, Buffer.from('abc'));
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

// #154: Expected hash only changes how a finished hash is read. Counting Web Crypto digests and file
// reads (not timing) shows that editing it keeps the result and never hashes again.
test('SWE-04 compares Expected hash live, without clearing or hashing again', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __digests: number; __reads: number; __gate: Promise<void> | null };
    w.__digests = 0;
    w.__reads = 0;
    w.__gate = null;
    const digest = SubtleCrypto.prototype.digest;
    SubtleCrypto.prototype.digest = function (this: SubtleCrypto, ...args: Parameters<SubtleCrypto['digest']>) {
      w.__digests += 1;
      return digest.apply(this, args);
    };
    // A test can hold a file read open with __gate, to edit the form while a hash is running.
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function (this: Blob) {
      w.__reads += 1;
      const bytes = read.call(this);
      return w.__gate ? w.__gate.then(() => bytes) : bytes;
    };
  });
  await page.goto(PATH, { waitUntil: 'networkidle' });
  const counts = () => page.evaluate(() => {
    const w = window as unknown as { __digests: number; __reads: number };
    return { digests: w.__digests, reads: w.__reads };
  });
  const field = (name: string) => page.locator(`[data-field="${name}"]`);
  const expected = page.getByLabel('Expected hash (optional)', { exact: true });
  const status = page.getByRole('status').and(field('comparisonStatus'));
  const run = () => page.getByRole('button', { name: 'Hash locally', exact: true }).click();
  const fileInput = page.locator('input[type=file]');

  // Hash a file once, with no expected hash yet.
  await page.getByRole('radio', { name: 'A local file' }).check();
  await fileInput.setInputFiles({ name: `${SECRET}.txt`, mimeType: 'text/plain', buffer: Buffer.from('abc') });
  const before = await counts();
  await run();
  await expect(field('sha256-hex')).toHaveText(ABC_SHA256);
  await expect(field('comparison')).toHaveText('Not checked');
  const once = await counts();
  expect(once.digests - before.digests).toBe(4);
  expect(once.reads - before.reads).toBe(1);

  // Paste the published checksum: a match at once, announced politely, the result kept.
  await expected.fill(ABC_SHA256);
  await expect(field('comparison')).toHaveText('Matches SHA-256');
  await expect(page.getByText('matches expected', { exact: true })).toBeVisible();
  await expect(status).toHaveText('Expected hash matches SHA-256.');

  // One wrong character: no match, never a leftover "Matches".
  await expected.fill(ABC_SHA256.slice(0, 63) + 'e');
  await expect(field('comparison')).toHaveText('No match');
  await expect(field('comparisonDetail')).toContainText('character 64');
  await expect(page.getByText('matches expected', { exact: true })).toHaveCount(0);
  await expect(status).toHaveText('Expected hash doesn’t match SHA-256.');

  // A well-formed hash that matches none of the computed ones, then a length nothing has.
  await expected.fill('0'.repeat(128));
  await expect(field('comparison')).toHaveText('No match');
  await expect(field('comparisonDetail')).toContainText('SHA-512');
  await expected.fill('900150983cd24fb0d6963f7d28e17f72');
  await expect(field('comparison')).toHaveText('Can’t compare');
  await expect(field('comparisonDetail')).toContainText('MD5');
  await expect(status).toContainText('Can’t compare the expected hash.');

  // Clearing the field: not checked, and no comparison left behind.
  await expected.fill('');
  await expect(field('comparison')).toHaveText('Not checked');
  await expect(field('comparisonDetail')).toHaveCount(0);
  await expect(status).toHaveText('Expected hash is empty: not checked.');

  // Typed key by key, in a sha256sum line: the status follows the last key.
  await expected.pressSequentially(`${ABC_SHA256}  abc.txt`);
  await expect(field('comparison')).toHaveText('Matches SHA-256');
  await expect(field('comparisonDetail')).toContainText('first word');
  await expect(status).toHaveText('Expected hash matches SHA-256.');

  // All of that read the stored digests: the file was hashed once.
  await expect(field('sha256-hex')).toHaveText(ABC_SHA256);
  expect(await counts()).toEqual(once);

  // Changing the file still clears the result, and the status with it.
  await fileInput.setInputFiles({ name: 'other.txt', mimeType: 'text/plain', buffer: Buffer.from('abd') });
  await expect(field('sha256-hex')).toHaveCount(0);
  await expect(status).toHaveText('');

  // Edited while a hash is running: the run goes on, once, and compares with the new value.
  await expected.fill(ABC_SHA256);
  await fileInput.setInputFiles({ name: `${SECRET}.txt`, mimeType: 'text/plain', buffer: Buffer.from('abc') });
  await page.evaluate(() => {
    const w = window as unknown as { __gate: Promise<void> | null; __open: () => void };
    w.__gate = new Promise((resolve) => (w.__open = resolve));
  });
  await run();
  await expect(page.getByText('Reading and hashing the file…')).toBeVisible();
  await expected.fill(ABC_SHA256.slice(0, 63) + 'e');
  await page.evaluate(() => (window as unknown as { __open: () => void }).__open());
  await expect(field('comparison')).toHaveText('No match');
  await expect(field('sha256-hex')).toHaveText(ABC_SHA256);
  const twice = await counts();
  expect(twice.digests - once.digests).toBe(4);
  expect(twice.reads - once.reads).toBe(1);

  // Text works the same way, and editing the text clears the result.
  await page.getByRole('radio', { name: 'Text', exact: true }).check();
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(field('comparison')).toHaveText('Matches SHA-256');
  const sampled = await counts();
  await expected.fill('a9993e364706816aba3e25717850c26c9cd0d89d');
  await expect(field('comparison')).toHaveText('Matches SHA-1');
  expect(await counts()).toEqual(sampled);
  await page.getByLabel('Text to hash', { exact: true }).fill(SECRET);
  await expect(field('sha256-hex')).toHaveCount(0);
  await expect(field('comparison')).toHaveCount(0);

  expect(await page.evaluate(() => Object.values(localStorage).join('') + Object.values(sessionStorage).join(''))).not.toContain(SECRET);
  expect(page.url()).not.toContain(ABC_SHA256);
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

test('SWE-04 tells a visitor with a pasted hash how to enable file drops', async ({ page }) => {
  await gotoHome(page);
  await pasteText(page, ABC_SHA256);
  await page.getByRole('button', { name: 'Open in Hash & UUID Workbench' }).click();
  const bench = page.locator('#home-workbench');
  await expect(bench.getByLabel('Expected hash (optional)')).toHaveValue(ABC_SHA256);
  await expect(bench.getByText(/select “A local file”/i)).toBeVisible();
  await bench.getByRole('radio', { name: 'A local file' }).check();
  await dropFile(page, '#home-workbench .file-picker', 'sample.txt', Buffer.from('abc'), 'text/plain');
  await expect(bench).toContainText('sample.txt');
  await expect(bench.getByLabel('Expected hash (optional)')).toHaveValue(ABC_SHA256);
});

test('SWE-04 dismisses Result ready when Expected hash is edited (#220)', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(PATH, { waitUntil: 'networkidle' });
  const sample = page.getByRole('button', { name: 'Try a sample', exact: true });
  await sample.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await sample.click();
  const cue = page.locator('[data-field="result-cue"]');
  await expect(cue).toBeVisible();

  const expected = page.getByLabel('Expected hash (optional)');
  await expected.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await expected.fill('ff');
  await expect(cue).toHaveCount(0);
  await expect(page.locator('[data-field="sha256-hex"]')).toBeVisible();
});

test('SWE-04 keeps keyboard focus on Try a sample when switching from local-file mode', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(PATH, { waitUntil: 'networkidle' });
  const fileRadio = page.getByRole('radio', { name: 'A local file', exact: true });
  const textRadio = page.getByRole('radio', { name: 'Text', exact: true });
  const sample = page.locator('main').getByRole('button', { name: 'Try a sample', exact: true });

  await fileRadio.check();
  await sample.focus();
  await expect(sample).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(textRadio).toBeChecked();
  await expect(page.locator('[data-field="sha256-hex"]')).toHaveText(ABC_SHA256);
  await expect(page.locator('[data-field="comparison"]')).toHaveText('Matches SHA-256');
  await expect(sample).toBeFocused();

  // Ordinary source switches must not move focus to Try a sample.
  await fileRadio.focus();
  await page.keyboard.press('Space');
  await expect(fileRadio).toBeChecked();
  await expect(fileRadio).toBeFocused();
  await textRadio.focus();
  await page.keyboard.press('Space');
  await expect(textRadio).toBeChecked();
  await expect(textRadio).toBeFocused();
  await expect(sample).not.toBeFocused();
});
