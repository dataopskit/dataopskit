import { expect, test, type Page } from '@playwright/test';
import { cspViolations, expectCleanNetwork, watch } from './data-studio.ts';

interface DropSpec {
  name: string;
  text: string;
  mime?: string;
}

async function dispatchDropEvent(
  page: Page,
  selector: string,
  eventType: 'dragover' | 'drop',
  files: DropSpec[],
): Promise<boolean> {
  return page.evaluate(
    ({ selector, eventType, files }) => {
      const target = document.querySelector(selector);
      if (!target) throw new Error(`Missing target: ${selector}`);
      const dt = new DataTransfer();
      for (const f of files) {
        dt.items.add(new File([f.text], f.name, { type: f.mime ?? 'text/csv' }));
      }
      const ev = new DragEvent(eventType, { bubbles: true, cancelable: true, dataTransfer: dt });
      if (!ev.dataTransfer || ev.dataTransfer.files.length !== files.length) {
        Object.defineProperty(ev, 'dataTransfer', { value: dt });
      }
      target.dispatchEvent(ev);
      return ev.defaultPrevented;
    },
    { selector, eventType, files },
  );
}

const TOOLS = [
  {
    id: 'DAT-07',
    path: '/tools/data-diff/',
    runButton: 'Compare',
    resultSelector: '.diff-result',
    sideFileSelector: (side: 'left' | 'right') => `[data-side="${side}"] .diff-side-file`,
  },
  {
    id: 'DAT-18',
    path: '/tools/join-checker/',
    runButton: 'Check join',
    resultSelector: '.join-result .kpi-grid',
    sideFileSelector: (side: 'left' | 'right') => `[data-side="${side}"] .join-side-file`,
  },
] as const;

for (const tool of TOOLS) {
  test(`${tool.id}: supports Left/Right drop targets, two-file drop, refusals, replacement notice, outside drop, and keyboard picker`, async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto(tool.path, { waitUntil: 'networkidle' });
    w.inputStarted();

    const leftTarget = page.locator('[data-drop-target="left"]');
    const rightTarget = page.locator('[data-drop-target="right"]');
    const status = page.locator('.studio-status');

    // 1. Dragging over Left and Right highlights the exact target that will take the file.
    expect(await dispatchDropEvent(page, '[data-drop-target="left"]', 'dragover', [{ name: 'private-left.csv', text: 'id,v\n1,a\n' }])).toBe(true);
    await expect(leftTarget).toHaveAttribute('data-drop-active', 'true');
    await expect(rightTarget).not.toHaveAttribute('data-drop-active', 'true');

    expect(await dispatchDropEvent(page, '[data-drop-target="right"]', 'dragover', [{ name: 'private-right.csv', text: 'id,v\n1,b\n' }])).toBe(true);
    await expect(rightTarget).toHaveAttribute('data-drop-active', 'true');
    await expect(leftTarget).not.toHaveAttribute('data-drop-active', 'true');

    // 2. Dropping beside the targets (on h1) cancels the browser's default action and never navigates away.
    expect(await dispatchDropEvent(page, 'h1', 'dragover', [{ name: 'beside.csv', text: 'id\n1\n' }])).toBe(true);
    expect(await dispatchDropEvent(page, 'h1', 'drop', [{ name: 'beside.csv', text: 'id\n1\n' }])).toBe(true);
    await expect(page).toHaveURL(new RegExp(`${tool.path}$`));
    await expect(status).toContainText('Drop files onto Left or Right');

    // 3. Dropping two files together fills Left, then Right, in order.
    await dispatchDropEvent(page, '.studio-dropzone', 'drop', [
      { name: 'private-first.csv', text: 'id,v\n1,a\n2,b\n' },
      { name: 'private-second.csv', text: 'id,v\n1,a\n2,c\n' },
    ]);
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('private-first.csv', { timeout: 25_000 });
    await expect(page.locator(tool.sideFileSelector('right'))).toContainText('private-second.csv', { timeout: 25_000 });

    // Run once so we can verify a later drop clears the old result.
    await page.getByRole('button', { name: tool.runButton, exact: true }).click();
    await expect(page.locator(tool.resultSelector)).toBeVisible({ timeout: 25_000 });

    // 4. More than two files or an unsupported type is refused with a reason and leaves existing files intact.
    await dispatchDropEvent(page, '[data-drop-target="left"]', 'drop', [
      { name: 'one.csv', text: 'id\n1\n' },
      { name: 'two.csv', text: 'id\n2\n' },
      { name: 'three.csv', text: 'id\n3\n' },
    ]);
    await expect(page.getByRole('alert')).toContainText('TOO_MANY_FILES');
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('private-first.csv');

    await dispatchDropEvent(page, '[data-drop-target="right"]', 'drop', [
      { name: 'photo.png', text: 'not a csv', mime: 'image/png' },
    ]);
    await expect(page.getByRole('alert')).toContainText('UNSUPPORTED_FILE');
    await expect(page.locator(tool.sideFileSelector('right'))).toContainText('private-second.csv');

    // Dropping one file onto the outer zone when both sides are filled refuses to guess.
    await dispatchDropEvent(page, '.studio-dropzone', 'drop', [{ name: 'third.csv', text: 'id,v\n1,x\n' }]);
    await expect(page.getByRole('alert')).toContainText('BOTH_SIDES_FILLED');
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('private-first.csv');
    await expect(page.locator(tool.sideFileSelector('right'))).toContainText('private-second.csv');

    // 5. Dropping onto a filled side replaces it, explicitly says so, and clears the old result.
    await dispatchDropEvent(page, '[data-drop-target="left"]', 'drop', [
      { name: 'private-replaced.csv', text: 'id,v\n1,z\n2,b\n' },
    ]);
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('private-replaced.csv', { timeout: 25_000 });
    await expect(status).toContainText('Replaced Left (private-first.csv) with private-replaced.csv');
    await expect(page.locator(tool.resultSelector)).toHaveCount(0);

    // 6. Keyboard file button still opens the file chooser and announces the change.
    const leftBtn = page.getByRole('button', { name: 'Choose another left file', exact: true });
    await leftBtn.focus();
    const chooserPromise = page.waitForEvent('filechooser');
    await leftBtn.press('Enter');
    const chooser = await chooserPromise;
    await chooser.setFiles({
      name: 'private-kb.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('id,v\n1,k\n'),
    });
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('private-kb.csv', { timeout: 25_000 });
    await expect(status).toContainText('private-kb.csv');

    await expectCleanNetwork(request, baseURL, w, ['private-first', 'private-second', 'private-replaced', 'private-kb']);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });
}
