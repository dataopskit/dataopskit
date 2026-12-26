/**
 * Quick-open tool search on every page (issue #69): `/` or ⌘K / Ctrl+K, or the header's Search
 * button, opens a modal dialog with a search field; Esc closes it and returns focus.
 *
 * This part is all every page loads. The tool list and the search and paste code
 * (scripts/quick-open-panel.ts) load on first use, or as soon as the pointer or focus reaches the
 * Search button: two same-origin files with fixed, hashed addresses, the code chunk and the
 * catalog file (lib/quick-open-catalog.ts), whose address the page carries. No request is built
 * from input. The dialog opens and takes focus at once; what is typed while the list loads goes
 * into the field, and Enter, the arrow keys and a paste made meanwhile are kept, in order, and
 * applied when it arrives. A paste is read once, from its own event, and stays in the page.
 * If loading fails, the dialog says so, and Try again (or opening it again) loads it afresh.
 */

/**
 * The home page's own tool filter (pages/index.astro). When it is on screen, the shortcuts focus
 * it instead of opening the dialog: it filters the same tools in place, with category and role chips.
 */
const PAGE_FILTER_ID = 'tool-filter';

/** The catalog file's address, as lib/quick-open-catalog.ts names it. */
const CATALOG_PATH = /^\/_astro\/quick-open\.[0-9a-f]{12}\.json$/;

export const LOADING_MESSAGE = 'Loading the tool list…';
export const FAILED_MESSAGE = 'The tool list didn’t load. Check your connection, then try again.';

/**
 * True when the key press happens where typing goes: a field, a contenteditable (the SQL Studio
 * CodeMirror editor is one) or anything inside them, including through shadow roots.
 */
export function isTypingTarget(path: readonly EventTarget[]): boolean {
  return path.some(
    (el) => el instanceof HTMLElement && (el.isContentEditable || el.matches('input, textarea, select')),
  );
}

/** The dialog's parts in the page's HTML (layouts/BaseLayout.astro). */
export interface QuickOpenShell {
  dialog: HTMLDialogElement;
  input: HTMLInputElement;
  list: HTMLElement;
  status: HTMLElement;
  empty: HTMLElement;
  close: HTMLElement | null;
  suggest: HTMLElement | null;
  emptyText: HTMLElement | null;
  suggestTool: HTMLElement | null;
  sqlCrack: HTMLElement | null;
  sqlCrackLink: HTMLElement | null;
  excelHint: HTMLElement | null;
  excelLink: HTMLElement | null;
  pasteList: HTMLElement | null;
}

export type QueuedKey = 'Enter' | 'ArrowDown' | 'ArrowUp' | 'Backspace';

/** What the loaded list does for the dialog. */
export interface QuickOpenPanel {
  /** Ranks the list for the field's text. */
  update(): void;
  /** An edit made while the list loaded, measured from the end of the field so earlier pastes stay put. */
  replayEdit(deleted: number, fromEnd: number, insert: string): void;
  /** A key pressed while the list loaded. Returns true when Enter opened a tool. */
  replayKey(key: QueuedKey, fromEnd?: number): boolean;
  /** A paste made while the list loaded, with the text read from its event and selection measured from the end. */
  replayPaste(text: string, fromEndStart: number, fromEndEnd: number): void;
  /** The Tab stops it adds: paste offers after the field, suggestion links after Close. */
  tabStops(): { afterInput: HTMLElement[]; afterClose: HTMLElement[] };
}

type Queued =
  | { kind: 'edit'; deleted: number; fromEnd: number; insert: string }
  | { kind: 'key'; key: QueuedKey; fromEnd?: number }
  | { kind: 'paste'; text: string; fromEndStart: number; fromEndEnd: number };

interface Catalog {
  tools: unknown[];
  paste: unknown[];
}

async function fetchCatalog(path: string): Promise<Catalog> {
  if (!CATALOG_PATH.test(path)) throw new Error('No tool list for this page.');
  const res = await fetch(path, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const catalog = (await res.json()) as Catalog;
  if (!Array.isArray(catalog?.tools) || !Array.isArray(catalog?.paste)) throw new Error('Unexpected tool list.');
  return catalog;
}

export function initQuickOpen() {
  const byId = (id: string) => document.getElementById(id);
  const dialogEl = byId('quick-open');
  const inputEl = byId('quick-open-input');
  const listEl = byId('quick-open-list');
  const statusEl = byId('quick-open-status');
  const emptyEl = byId('quick-open-empty');
  if (
    !(dialogEl instanceof HTMLDialogElement) ||
    !(inputEl instanceof HTMLInputElement) ||
    !listEl ||
    !statusEl ||
    !emptyEl
  ) {
    return;
  }
  const shell: QuickOpenShell = {
    dialog: dialogEl,
    input: inputEl,
    list: listEl,
    status: statusEl,
    empty: emptyEl,
    close: byId('quick-open-close'),
    suggest: byId('quick-open-suggest'),
    emptyText: byId('quick-open-empty-text'),
    suggestTool: byId('quick-open-suggest-tool'),
    sqlCrack: byId('quick-open-sql-crack'),
    sqlCrackLink: byId('quick-open-sql-crack-link'),
    excelHint: byId('quick-open-excel-hint'),
    excelLink: byId('quick-open-excel-paste-link'),
    pasteList: byId('quick-open-paste-offers'),
  };
  const { dialog, input, status, close } = shell;
  const toggle = byId('quick-open-toggle');
  const failed = byId('quick-open-failed');
  const retry = byId('quick-open-retry');
  const allTools = byId('quick-open-all-tools');
  const catalogPath = dialog.dataset.catalog ?? '';

  let panel: QuickOpenPanel | null = null;
  let loading: Promise<void> | null = null;
  let failedOnce = false;
  let returnTo: HTMLElement | null = null;
  /** Edits, keys and pastes made while the list loads, applied in order when it arrives. */
  const queue: Queued[] = [];
  /** What the field held after the last queued edit, so later edits record only what changed. */
  let field = '';

  function showLoading() {
    if (failed) failed.hidden = true;
    status.textContent = LOADING_MESSAGE;
  }

  function showFailed() {
    if (failed) failed.hidden = false;
    status.textContent = FAILED_MESSAGE;
  }

  function ready(loaded: QuickOpenPanel) {
    panel = loaded;
    if (failed) failed.hidden = true;
    if (!dialog.open) return;
    // Replay edits, pastes and keys in order from an empty field, stopping as soon as Enter opens a tool.
    const items = queue.splice(0);
    field = '';
    if (items.length > 0) input.value = '';
    loaded.update();
    for (const item of items) {
      if (item.kind === 'edit') loaded.replayEdit(item.deleted, item.fromEnd, item.insert);
      else if (item.kind === 'paste') loaded.replayPaste(item.text, item.fromEndStart, item.fromEndEnd);
      else if (loaded.replayKey(item.key, item.fromEnd)) break;
    }
  }

  /** Loads the list once; after a failure the next call tries again. */
  function load(): Promise<void> {
    if (panel) return Promise.resolve();
    loading ??= Promise.all([import('./quick-open-panel.ts'), fetchCatalog(catalogPath)]).then(
      ([mod, catalog]) => ready(mod.mountQuickOpen(shell, catalog as Parameters<typeof mod.mountQuickOpen>[1])),
      () => {
        loading = null;
        failedOnce = true;
        if (dialog.open) showFailed();
      },
    );
    return loading;
  }

  function open() {
    if (dialog.open) return;
    returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input.value = '';
    field = '';
    queue.length = 0;
    if (panel) panel.update();
    else showLoading();
    dialog.showModal();
    input.focus();
    void load();
  }

  dialog.addEventListener('close', () => {
    field = '';
    queue.length = 0;
    returnTo?.focus();
    returnTo = null;
  });

  // A click on the backdrop lands on the <dialog> itself: .quick-open-box fills the whole box.
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  close?.addEventListener('click', () => dialog.close());
  retry?.addEventListener('click', () => {
    showLoading();
    input.focus();
    void load();
  });
  // Keep Tab inside the dialog (the APG dialog pattern): its tab stops are the field, any visible
  // paste offers, Close, any suggestion links under the search and, when nothing matches, "Suggest a
  // tool"; or, when the list didn't load, Try again and the link to all tools.
  dialog.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || !close) return;
    e.preventDefault();
    const extra = panel?.tabStops() ?? { afterInput: [], afterClose: [] };
    const stops: HTMLElement[] = [input, ...extra.afterInput, close, ...extra.afterClose];
    if (failed && !failed.hidden) stops.push(...[retry, allTools].filter((el): el is HTMLElement => el !== null));
    const at = stops.indexOf(document.activeElement as HTMLElement);
    stops[(Math.max(at, 0) + (e.shiftKey ? stops.length - 1 : 1)) % stops.length]!.focus();
  });
  toggle?.addEventListener('click', open);
  // Start loading as soon as someone heads for the button, so the list is usually there on click.
  for (const type of ['pointerenter', 'focus', 'touchstart'] as const) {
    toggle?.addEventListener(
      type,
      () => {
        // After a failure, only an open (or Try again) starts the next load.
        if (!failedOnce) void load();
      },
      { passive: true },
    );
  }

  // While the list loads: record edits, Enter, arrow keys and pastes in order so replay matches what was done.
  input.addEventListener('input', () => {
    if (panel) return;
    const next = input.value;
    let start = 0;
    while (start < field.length && start < next.length && field[start] === next[start]) start++;
    let endOld = field.length;
    let endNew = next.length;
    while (endOld > start && endNew > start && field[endOld - 1] === next[endNew - 1]) {
      endOld--;
      endNew--;
    }
    queue.push({ kind: 'edit', deleted: endOld - start, fromEnd: field.length - endOld, insert: next.slice(start, endNew) });
    field = next;
  });
  input.addEventListener('keydown', (e) => {
    if (panel || e.isComposing) return;
    if (e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      queue.push({ kind: 'key', key: e.key });
    } else if (
      e.key === 'Backspace' &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      (input.selectionStart ?? 0) === 0 &&
      (input.selectionEnd ?? 0) === 0
    ) {
      // When the native field has nothing before the caret, Backspace emits no input event,
      // even though a queued paste may have populated offers or text ahead of it.
      e.preventDefault();
      queue.push({ kind: 'key', key: 'Backspace', fromEnd: input.value.length });
    }
  });
  // A paste while the list loads is read now, from this event, and offered or searched once it arrives.
  input.addEventListener('paste', (e) => {
    if (panel) return;
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!text) return;
    e.preventDefault();
    const len = input.value.length;
    const start = input.selectionStart ?? len;
    const end = input.selectionEnd ?? len;
    queue.push({ kind: 'paste', text, fromEndStart: len - start, fromEndEnd: len - end });
    // Remove any selected text the paste replaces (without inserting the pasted text) so later
    // typing diffs from the collapsed caret rather than replacing the old selection a second time.
    if (start !== end) {
      input.setRangeText('', start, end, 'end');
      field = input.value;
    }
  });

  const pageFilter = byId(PAGE_FILTER_ID);
  // On the home page the shortcuts belong to the in-page filter, which declares them itself.
  if (pageFilter) toggle?.removeAttribute('aria-keyshortcuts');

  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.altKey || e.isComposing) return;
    const cmdK = (e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'k';
    const slash = e.key === '/' && !e.metaKey && !e.ctrlKey;
    if (!cmdK && !slash) return;
    if (dialog.open) {
      // ⌘K toggles; `/` types into the search field as usual.
      if (cmdK) {
        e.preventDefault();
        dialog.close();
      }
      return;
    }
    // WebKit leaves focus on the search field of a just-closed dialog until its `close` event
    // restores it, so a shortcut pressed in between targets a field that is no longer shown.
    if (isTypingTarget(e.composedPath()) && !dialog.contains(e.target as Node)) return;
    e.preventDefault();
    if (pageFilter instanceof HTMLInputElement && pageFilter.getClientRects().length > 0) {
      pageFilter.focus();
      pageFilter.select();
    } else {
      open();
    }
  });

  // Don't come back from the back/forward cache with the dialog still open.
  window.addEventListener('pagehide', () => {
    if (dialog.open) dialog.close();
  });
}
