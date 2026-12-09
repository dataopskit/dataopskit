/** Copying text to the clipboard (#53), with an outcome each tool can phrase the same way. */

export type CopyOutcome = 'copied' | 'unavailable' | 'failed';

/** What the copy button says after each outcome. */
export const COPY_MESSAGES: Readonly<Record<CopyOutcome, string>> = {
  copied: 'Copied',
  unavailable: 'Copy isn’t available here. Select the text and press Cmd/Ctrl + C.',
  failed: 'Couldn’t copy. Select the text and press Cmd/Ctrl + C.',
};

interface ClipboardLike {
  writeText(text: string): Promise<void>;
}

/**
 * Writes `text` to the clipboard. "unavailable" when this page has no Clipboard API (for example
 * an insecure origin), "failed" when the browser refuses (for example without permission).
 */
export async function copyText(text: string, clipboard: ClipboardLike | undefined = globalThis.navigator?.clipboard): Promise<CopyOutcome> {
  if (!clipboard?.writeText) return 'unavailable';
  try {
    await clipboard.writeText(text);
    return 'copied';
  } catch {
    return 'failed';
  }
}
