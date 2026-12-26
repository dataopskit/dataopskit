/**
 * Quick-open tool search on every page (issue #69): `/` or ⌘K / Ctrl+K, or the header's Search
 * button, opens a modal dialog. Typing ranks the server-rendered tool list (BaseLayout.astro) by
 * ID, name, category, summary and keywords, allows one typo when nothing matches exactly, and
 * offers "Did you mean" tools after that (#187). Arrow keys move the selection, Enter opens the
 * selected tool, and Esc closes and returns focus. A search about drawing SQL also offers SQL Crack,
 * as the home page does (#33, #58): a fixed external link that never carries the search.
 * No network and no storage: the list is built from the registry at build time, and the query
 * lives only in the input.
 *
 * Paste anything (issue #7): pasting a snippet a tool reads (a JWT, cron expression, Unix time, IP
 * address or CIDR, JSON or SQL) into the field offers those tools instead of searching for the text.
 * The paste never lands in the field; a click passes it to the tool's page through the
 * sessionStorage hand-off (scripts/paste-offers.ts), never in the URL. Other pastes search as usual.
 */
import { quickOpenResults, resultLabel, suggestionLabel, type RankableTool } from '../lib/tool-filter.ts';
import { homeResultLabel, wantsSpreadsheetWorkbook, wantsSqlVisualization } from '../lib/home-search.ts';
import { offersFor, readPasteCatalog } from './paste-offers.ts';

/**
 * The home page's own tool filter (pages/index.astro). When it is on screen, the shortcuts focus
 * it instead of opening the dialog: it filters the same tools in place, with category and role chips.
 */
const PAGE_FILTER_ID = 'tool-filter';

/**
 * True when the key press happens where typing goes: a field, a contenteditable (the SQL Studio
 * CodeMirror editor is one) or anything inside them, including through shadow roots.
 */
export function isTypingTarget(path: readonly EventTarget[]): boolean {
  return path.some(
    (el) => el instanceof HTMLElement && (el.isContentEditable || el.matches('input, textarea, select')),
  );
}

export function initQuickOpen() {
  const dialogEl = document.getElementById('quick-open');
  const inputEl = document.getElementById('quick-open-input');
  const listEl = document.getElementById('quick-open-list');
  const statusEl = document.getElementById('quick-open-status');
  const emptyEl = document.getElementById('quick-open-empty');
  if (
    !(dialogEl instanceof HTMLDialogElement) ||
    !(inputEl instanceof HTMLInputElement) ||
    !listEl ||
    !statusEl ||
    !emptyEl
  ) {
    return;
  }
  const dialog: HTMLDialogElement = dialogEl;
  const input: HTMLInputElement = inputEl;
  const list: HTMLElement = listEl;
  const status: HTMLElement = statusEl;
  const empty: HTMLElement = emptyEl;
  const toggle = document.getElementById('quick-open-toggle');
  const suggest = document.getElementById('quick-open-suggest');
  const emptyText = document.getElementById('quick-open-empty-text');
  const suggestTool = document.getElementById('quick-open-suggest-tool');
  const sqlCrack = document.getElementById('quick-open-sql-crack');
  const sqlCrackLink = document.getElementById('quick-open-sql-crack-link');
  const excelHint = document.getElementById('quick-open-excel-hint');
  const excelLink = document.getElementById('quick-open-excel-paste-link');
  const pasteList = document.getElementById('quick-open-paste-offers');
  const pasteTools = readPasteCatalog(dialog.dataset.paste);

  const options = [...list.querySelectorAll<HTMLAnchorElement>('a[role="option"]')];
  // Each option renders its ID, name and category label, in that order, as three spans, and
  // carries its whole search text (summary and keywords too) in data-search, and its keywords
  // alone in data-keywords, which rank above a summary match.
  const tools: RankableTool[] = options.map((a) => {
    const [id = '', name = '', category = ''] = [...a.children].map((span) => span.textContent ?? '');
    return {
      id,
      name,
      search: a.dataset.search ?? `${id} ${name} ${category}`.toLowerCase(),
      keywords: a.dataset.keywords ?? '',
    };
  });
  let shown = options;
  let active = -1;
  let returnTo: HTMLElement | null = null;

  function select(index: number) {
    shown[active]?.setAttribute('aria-selected', 'false');
    active = shown.length ? (index + shown.length) % shown.length : -1;
    const option = shown[active];
    if (option) {
      option.setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', option.id);
      option.scrollIntoView({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  }

  /** The controls of the paste offers while they show, in order. */
  function pasteControls(): HTMLElement[] {
    return pasteList && !pasteList.hidden ? [...pasteList.querySelectorAll<HTMLElement>('button, a')] : [];
  }

  function clearPaste() {
    if (!pasteList) return;
    pasteList.replaceChildren();
    pasteList.hidden = true;
    list.hidden = false;
  }

  function update() {
    clearPaste();
    const result = quickOpenResults(tools, input.value);
    shown = result.shown.map((i) => options[i]!);
    for (const option of options) {
      option.setAttribute('aria-selected', 'false');
      option.parentElement!.hidden = true;
    }
    // Appending moves each match, best first, to the end of the list in rank order.
    for (const option of shown) {
      option.parentElement!.hidden = false;
      list.append(option.parentElement!);
    }
    active = -1;
    select(0);
    const crack = Boolean(sqlCrack) && wantsSqlVisualization(input.value);
    const excel = Boolean(excelHint) && wantsSpreadsheetWorkbook(input.value);
    const extraSuggestions = (crack ? 1 : 0) + (excel ? 1 : 0);
    if (sqlCrack) sqlCrack.hidden = !crack;
    if (excelHint) excelHint.hidden = !excel;
    if (suggest) suggest.hidden = !result.suggested;
    // When a suggestion under the search is the only result, the search hasn't failed (#33, #58).
    empty.hidden = (shown.length > 0 && !result.suggested) || (extraSuggestions > 0 && shown.length === 0);
    if (emptyText) emptyText.textContent = result.suggested ? 'Not these?' : 'No tools match.';
    input.setAttribute('aria-expanded', String(shown.length > 0));
    status.textContent = result.suggested
      ? suggestionLabel(result.shown.map((i) => tools[i]!.name))
      : extraSuggestions > 0
        ? homeResultLabel(shown.length, options.length, extraSuggestions)
        : resultLabel(shown.length, options.length);
  }

  function open() {
    if (dialog.open) return;
    returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input.value = '';
    update();
    dialog.showModal();
    input.focus();
  }

  dialog.addEventListener('close', () => {
    returnTo?.focus();
    returnTo = null;
  });

  // A click on the backdrop lands on the <dialog> itself: .quick-open-box fills the whole box.
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  const close = document.getElementById('quick-open-close');
  close?.addEventListener('click', () => dialog.close());
  // Keep Tab inside the dialog (the APG dialog pattern): its tab stops are the field, any visible
  // paste offers, Close, any suggestion links under the search and, when nothing matches, "Suggest a tool".
  dialog.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || !close) return;
    e.preventDefault();
    const stops: HTMLElement[] = [input, ...pasteControls(), close];
    if (sqlCrackLink && sqlCrack && !sqlCrack.hidden) stops.push(sqlCrackLink);
    if (excelLink && excelHint && !excelHint.hidden) stops.push(excelLink);
    if (suggestTool && !empty.hidden) stops.push(suggestTool);
    const at = stops.indexOf(document.activeElement as HTMLElement);
    stops[(Math.max(at, 0) + (e.shiftKey ? stops.length - 1 : 1)) % stops.length]!.focus();
  });
  toggle?.addEventListener('click', open);

  input.addEventListener('input', update);
  input.addEventListener('paste', (e) => {
    if (!pasteList) return;
    const text = e.clipboardData?.getData('text/plain') ?? '';
    const view = offersFor(text, pasteTools, {
      report: (message) => {
        status.textContent = message;
      },
    });
    // Text no tool reads is a search, pasted into the field as usual.
    if (!view || view.items.length === 0) return;
    e.preventDefault();
    input.value = '';
    // The offers take the list's place until the field is edited or dismissed.
    shown[active]?.setAttribute('aria-selected', 'false');
    active = -1;
    list.hidden = true;
    for (const el of [empty, suggest, sqlCrack, excelHint]) el?.setAttribute('hidden', '');
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    pasteList.replaceChildren(...view.items);
    pasteList.hidden = false;
    status.textContent = view.status;
  });
  pasteList?.addEventListener('keydown', (e) => {
    const pasted = pasteControls();
    if (pasted.length === 0) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const at = pasted.indexOf(document.activeElement as HTMLElement);
      const next = (Math.max(at, 0) + (e.key === 'ArrowDown' ? 1 : pasted.length - 1)) % pasted.length;
      pasted[next]!.focus();
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      update();
      input.focus();
    }
  });
  input.addEventListener('keydown', (e) => {
    const pasted = pasteControls();
    if (pasted.length > 0) {
      if (e.key === 'Enter' && !e.isComposing) {
        // Enter takes the best offer, as it opens the best match after a search.
        e.preventDefault();
        pasted[0]!.click();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        // Move real focus onto the visible paste offers instead of mutating the hidden tool listbox.
        pasted[e.key === 'ArrowDown' ? 0 : pasted.length - 1]!.focus();
      } else if (e.key === 'Backspace' && input.value === '') {
        e.preventDefault();
        update();
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      select(active + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter' && !e.isComposing) {
      const option = shown[active];
      if (option) {
        e.preventDefault();
        dialog.close();
        window.location.assign(option.href);
      }
    }
  });

  const pageFilter = document.getElementById(PAGE_FILTER_ID);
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
