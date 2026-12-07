import { expect, test } from '@playwright/test';
import { chooseFile, cspViolations, dropFile, expectCleanNetwork, watch } from './data-studio.ts';

type DelayedFileRead = Window & { finishFirstRead?: () => Promise<void> };

test('the latest file wins even if an earlier drop finishes reading last', async ({ page, context, request, baseURL }) => {
  const network = await watch(page, context);
  await page.addInitScript(() => {
    // The page reads only slices of a picked file (its first and last bytes, issue #57): hold
    // slow.csv's until finishFirstRead() is called.
    const held: Array<() => void> = [];
    const slice = Blob.prototype.slice;
    Blob.prototype.slice = function (this: Blob, ...args: Parameters<Blob['slice']>) {
      const part = slice.apply(this, args);
      if (!(this instanceof File) || this.name !== 'slow.csv') return part;
      const read = part.arrayBuffer.bind(part);
      part.arrayBuffer = async () => {
        const bytes = await read();
        return new Promise<ArrayBuffer>((resolve) => {
          held.push(() => resolve(bytes));
          (window as DelayedFileRead).finishFirstRead = async () => {
            for (const release of held.splice(0)) release();
            await new Promise(requestAnimationFrame);
            await new Promise(requestAnimationFrame);
          };
        });
      };
      return part;
    };
  });

  await page.goto('/tools/parquet-csv-json-viewer/', { waitUntil: 'networkidle' });
  network.inputStarted();
  await dropFile(page, '.studio-dropzone', 'slow.csv', Buffer.from('source\nPRIVATE_SLOW\n'), 'text/csv');
  await page.waitForFunction(() => Boolean((window as DelayedFileRead).finishFirstRead));
  await dropFile(page, '.studio-dropzone', 'fast.csv', Buffer.from('source\nPRIVATE_FAST\n'), 'text/csv');
  await expect(page.getByRole('cell', { name: 'PRIVATE_FAST' })).toBeVisible();

  await page.evaluate(() => (window as DelayedFileRead).finishFirstRead!());
  await expect(page.locator('.studio-status')).toContainText('fast.csv: 1 record');
  await expect(page.getByRole('cell', { name: 'PRIVATE_SLOW' })).toHaveCount(0);
  for (const name of ['Preview', 'Profile', 'DDL', 'SQL', 'Rules']) {
    await page.getByRole('tab', { name, exact: true }).click();
    await expect(page.getByRole('tabpanel').getByText('Active file fast.csv', { exact: true })).toBeVisible();
  }
  await page.getByRole('tab', { name: 'SQL', exact: true }).click();
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page.getByRole('cell', { name: 'PRIVATE_FAST' })).toBeVisible();

  expect(await cspViolations(page)).toEqual([]);
  expect(network.consoleErrors).toEqual([]);
  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_SLOW', 'PRIVATE_FAST', 'slow.csv', 'fast.csv']);
});

test('a rejected replacement and a close clear the active file and SQL results', async ({ page }) => {
  await page.goto('/tools/sql-studio/', { waitUntil: 'networkidle' });
  const run = page.getByRole('button', { name: 'Run', exact: true });
  const result = page.locator('.studio-sql .studio-table-wrap');
  const close = page.getByRole('button', { name: 'Close file and clear results' });

  await chooseFile(page, 'first.csv', Buffer.from('amount\n17\n'), 'text/csv');
  await run.click();
  await expect(result).toContainText('17');
  await page.evaluate(() => {
    const files = new DataTransfer();
    // Past the 256 MiB CSV limit (issue #57), from one repeated 1 MiB Blob: nothing large is allocated.
    const chunk = new Blob([new Uint8Array(1024 * 1024)]);
    files.items.add(new File([...Array<Blob>(256).fill(chunk), new Uint8Array(1)], 'too-large.csv'));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: files, cancelable: true }));
  });
  await expect(page.getByRole('alert')).toContainText('FILE_LIMIT');
  await expect(run).toBeDisabled();
  await expect(result).toHaveCount(0);
  await expect(page.getByText('Active file first.csv', { exact: true })).toHaveCount(0);

  await chooseFile(page, 'second.csv', Buffer.from('amount\n29\n'), 'text/csv');
  await run.click();
  await expect(result).toContainText('29');
  await close.click();
  await expect(page.locator('.studio-status')).toHaveText('File closed. Results cleared.');
  await expect(run).toBeDisabled();
  await expect(result).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Choose a file' })).toBeFocused();

  await chooseFile(page, 'third.csv', Buffer.from('qty\n43\n'), 'text/csv');
  await run.click();
  await expect(result).toContainText('43');
  await expect(result).toContainText('qty');
});
