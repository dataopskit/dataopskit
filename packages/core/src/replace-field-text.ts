/** Sent to a field just before the page replaces its text, so whoever watches the field knows undo can bring the old text back. */
export const PAGE_REPLACES = 'dok:page-replaces';

/**
 * The longest text undo covers, in characters. Chrome takes about 60 ms to replace this much as an
 * edit, 2 seconds for 1 MB and 10 for 2 MB, and the page is frozen meanwhile.
 */
export const MAX_UNDOABLE_TEXT = 128 * 1024;

/**
 * Replaces all the text in a field as a user's edit would, so the browser's own undo brings the old
 * text back after Try a sample or Clear. Setting the value from React alone wipes that history.
 *
 * Call it first in the click handler, then set the state as usual: the field's own `onChange` runs
 * here, and what the handler sets afterwards wins. The history is the browser's and lives in memory
 * only. A field that isn't on the page, can't be edited or holds too much text is left for React to
 * update, without undo.
 */
export function replaceFieldText(fieldId: string, text: string): void {
  const field = document.getElementById(fieldId);
  if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) return;
  if (field.value === text || field.readOnly || field.disabled) return;
  if (Math.max(field.value.length, text.length) > MAX_UNDOABLE_TEXT) return;
  const back = document.activeElement;
  const { scrollX, scrollY } = window;
  field.dispatchEvent(new Event(PAGE_REPLACES));
  field.focus({ preventScroll: true });
  field.select();
  // Deprecated, but the only way to edit a field that every browser's undo follows.
  document.execCommand(text ? 'insertText' : 'delete', false, text);
  field.setSelectionRange(0, 0);
  field.scrollTop = 0;
  // Safari doesn't focus a clicked button. The field must not keep the focus, or a phone opens its keyboard.
  if (back instanceof HTMLElement && back !== document.body) back.focus({ preventScroll: true });
  else field.blur();
  // Firefox scrolls to the field just before it next draws the page, so put the page back there too.
  const stay = () => {
    if (window.scrollX !== scrollX || window.scrollY !== scrollY) window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
  };
  stay();
  requestAnimationFrame(stay);
}
