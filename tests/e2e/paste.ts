import type { Page } from '@playwright/test';

/**
 * Navigates to the home page and waits until `home.ts` has finished initialising: `init()` unhides
 * `#home-search` right before `initDropZone()` attaches the document-level drop and paste
 * listeners in the same synchronous turn.
 */
export async function gotoHome(page: Page): Promise<void> {
  await page.goto('/', { waitUntil: 'networkidle' });
  await page.locator('#home-search').waitFor({ state: 'visible' });
}

/**
 * Pastes text the way a browser does: a `paste` ClipboardEvent carrying a DataTransfer, at the
 * element `selector` names or at the page outside any field. True when the page took it (called
 * `preventDefault`).
 *
 * Firefox ignores `clipboardData` in the ClipboardEvent constructor, so the event arrives with an
 * empty clipboard there (#167). The DataTransfer is then set on the event itself, which keeps it a
 * ClipboardEvent for the page's listeners in every browser.
 */
export async function pasteText(page: Page, text: string, selector?: string) {
  return page.evaluate(
    ({ text, selector }) => {
      const data = new DataTransfer();
      data.setData('text/plain', text);
      const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
      if (event.clipboardData?.getData('text/plain') !== text) {
        Object.defineProperty(event, 'clipboardData', { value: data });
      }
      const target = selector ? document.querySelector(selector) : document.body;
      if (!target) throw Error(`Nothing matches ${selector}`);
      target.dispatchEvent(event);
      return event.defaultPrevented;
    },
    { text, selector },
  );
}
