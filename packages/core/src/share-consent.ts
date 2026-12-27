import { useCallback, useState } from 'react';
import { PAGE_REPLACES } from './replace-field-text.ts';

/**
 * Consent to put the input in a shared link covers the document on screen when the box was ticked.
 * It ends when that document is replaced, however that happens, and survives ordinary editing.
 */

/** True when putting something in place of `start`..`end` leaves nothing of the old text but blanks. */
export function leavesNothing(value: string, start: number, end: number): boolean {
  return value.trim() !== '' && (value.slice(0, start) + value.slice(end)).trim() === '';
}

type TextField = HTMLInputElement | HTMLTextAreaElement;

/**
 * Calls `replaced` when the user empties a text field, or types, pastes or drops over all of its
 * text. After a replacement, undo and redo can bring the other document back, so they count too.
 * The page's own changes reset the consent themselves. Those made with `replaceFieldText` can be
 * undone, so they are noted here.
 */
export function watchReplaced(field: TextField, replaced: () => void): () => void {
  let whole = false;
  let undoable = false;
  const before = (event: Event) => {
    const type = (event as InputEvent).inputType;
    const undo = type === 'historyUndo' || type === 'historyRedo';
    whole = undo ? undoable : leavesNothing(field.value, field.selectionStart ?? 0, field.selectionEnd ?? 0);
  };
  const after = () => {
    if (whole || field.value.trim() === '') {
      undoable = true;
      // Not until the event reaches the document: React stores the field's new value on the way, and a
      // state change before that would redraw the field with its old text.
      field.ownerDocument.addEventListener('input', () => replaced(), { once: true });
    }
    whole = false;
  };
  const page = () => { undoable = true; };
  field.addEventListener(PAGE_REPLACES, page);
  field.addEventListener('beforeinput', before);
  field.addEventListener('input', after);
  return () => {
    field.removeEventListener(PAGE_REPLACES, page);
    field.removeEventListener('beforeinput', before);
    field.removeEventListener('input', after);
  };
}

export interface ShareConsent {
  /** Whether the box is ticked. Off until the user ticks it. */
  included: boolean;
  /** The box's own change. */
  set(included: boolean): void;
  /** Unticks the box. Call it wherever the page replaces the input: Clear, a sample, a link, a hand-off, a file. */
  reset(): void;
  /** The `ref` of every text field whose value goes in the link. */
  field(element: TextField | null): (() => void) | undefined;
}

/** The "Include input in link" box of a `shareInput: "opt-in"` tool. */
export function useShareConsent(): ShareConsent {
  const [included, set] = useState(false);
  const reset = useCallback(() => set(false), []);
  const field = useCallback((element: TextField | null) => (element ? watchReplaced(element, reset) : undefined), [reset]);
  return { included, set, reset, field };
}
