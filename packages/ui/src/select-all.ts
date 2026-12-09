/**
 * Cmd/Ctrl + A inside a read-only box (#53). A <pre> that has focus still hands select-all to the
 * whole page, so a box that should behave like a field catches it and selects only its own text.
 * No React here: the home page's plain script uses it too.
 */

/** The parts of a keyboard event this needs, so plain objects can stand in for tests. */
export interface KeyLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** True for Cmd + A on macOS or Ctrl + A elsewhere, with no other modifier. */
export function isSelectAll(event: KeyLike): boolean {
  return (event.key === 'a' || event.key === 'A') && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
}

/** Selects all of `element`'s text, and nothing outside it. */
export function selectContents(element: Element): void {
  const selection = element.ownerDocument.defaultView?.getSelection();
  if (!selection) return;
  const range = element.ownerDocument.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
}

/**
 * A keydown handler's helper: when the key is select-all, selects only `element`'s text and keeps
 * the browser from selecting the page. Returns true when it handled the key.
 */
export function keepSelectAllInside(event: KeyLike & { preventDefault(): void }, element: Element): boolean {
  if (!isSelectAll(event)) return false;
  event.preventDefault();
  selectContents(element);
  return true;
}
