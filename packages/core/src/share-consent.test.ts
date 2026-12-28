import { describe, expect, it } from 'vitest';
import { PAGE_REPLACES } from './replace-field-text.ts';
import { leavesNothing, watchReplaced } from './share-consent.ts';

/** A text field as a user edits it: each edit reports itself before and after, as a browser does. */
class Field extends EventTarget {
  value: string;
  ownerDocument = new EventTarget();
  selectionStart = 0;
  selectionEnd = 0;
  constructor(value: string) {
    super();
    this.value = value;
  }
  edit(next: string, { from = this.value.length, to = this.value.length, type = 'insertText' } = {}) {
    [this.selectionStart, this.selectionEnd] = [from, to];
    this.dispatchEvent(Object.assign(new Event('beforeinput'), { inputType: type }));
    this.value = next;
    this.dispatchEvent(new Event('input'));
    this.ownerDocument.dispatchEvent(new Event('input'));
  }
}
function watch(value: string) {
  const field = new Field(value);
  let count = 0;
  const stop = watchReplaced(field as unknown as HTMLInputElement, () => { count += 1; });
  return { field, stop, replaced: () => { const n = count; count = 0; return n > 0; } };
}

describe('leavesNothing', () => {
  it('is true when only blanks stay outside the selection', () => {
    expect(leavesNothing('abc', 0, 3)).toBe(true);
    expect(leavesNothing('\n abc \n', 2, 5)).toBe(true);
    expect(leavesNothing('abc', 0, 2)).toBe(false);
    expect(leavesNothing('abc', 1, 1)).toBe(false);
  });
  it('is false for a blank field: filling it in replaces nothing', () => {
    expect(leavesNothing('', 0, 0)).toBe(false);
    expect(leavesNothing('  ', 0, 2)).toBe(false);
  });
});

describe('watchReplaced', () => {
  it('ignores typing, partial replacement and filling an empty field', () => {
    const { field, replaced } = watch('10.0.0.0/8');
    field.edit('10.0.0.0/80');
    field.edit('10.1.0.0/80', { from: 3, to: 4 });
    field.edit('10.1.0.0/8', { type: 'historyUndo' });
    expect(replaced()).toBe(false);
    const empty = watch('');
    empty.field.edit('a');
    expect(empty.replaced()).toBe(false);
  });

  it('reports a paste over everything, even when the new text looks alike', () => {
    const { field, replaced } = watch('10.0.0.0/8');
    field.edit('10.0.0.0/9', { from: 0, to: 10, type: 'insertFromPaste' });
    expect(replaced()).toBe(true);
    field.edit('10.0.0.0/99');
    expect(replaced()).toBe(false);
  });

  it('reports an emptied field, however it was emptied', () => {
    const { field, replaced } = watch('ab');
    field.edit('a', { type: 'deleteContentBackward' });
    expect(replaced()).toBe(false);
    field.edit(' ', { type: 'deleteContentBackward' });
    expect(replaced()).toBe(true);
  });

  it('reports undo and redo once there is another document to go back to', () => {
    const { field, replaced } = watch('first');
    field.edit('second', { from: 0, to: 5 });
    replaced();
    field.edit('first', { type: 'historyUndo' });
    expect(replaced()).toBe(true);
    field.edit('second', { type: 'historyRedo' });
    expect(replaced()).toBe(true);
  });

  it('reports undo of a replacement the page made, such as Try a sample', () => {
    const { field, replaced } = watch('first');
    // Chrome sends no beforeinput for an edit the page makes.
    field.dispatchEvent(new Event(PAGE_REPLACES));
    field.value = 'sample';
    field.dispatchEvent(new Event('input'));
    expect(replaced()).toBe(false);
    field.edit('first', { type: 'historyUndo' });
    expect(replaced()).toBe(true);
  });

  it('stops when unsubscribed', () => {
    const { field, stop, replaced } = watch('a');
    stop();
    field.edit('');
    expect(replaced()).toBe(false);
  });
});
