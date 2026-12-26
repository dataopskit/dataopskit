/**
 * The Quick-Open list, loaded on first use by scripts/quick-open.ts (issue #69). It builds the
 * options from the catalog file (lib/quick-open-catalog.ts) with DOM text APIs only, ranks them as
 * the user types by ID, name, category, summary and keywords, allows one typo when nothing matches
 * exactly, and offers "Did you mean" tools after that (#187). Arrow keys move the selection and
 * Enter opens the selected tool. A search about drawing SQL also offers SQL Crack, as the home page
 * does (#33, #58): a fixed external link that never carries the search.
 *
 * Paste anything (issue #7): pasting a snippet a tool reads (a JWT, cron expression, Unix time, IP
 * address or CIDR, JSON or SQL) into the field offers those tools instead of searching for the text.
 * The paste never lands in the field; a click passes it to the tool's page through the
 * sessionStorage hand-off (scripts/paste-offers.ts), never in the URL. Other pastes search as usual.
 */
import { quickOpenResults, resultLabel, suggestionLabel, type RankableTool } from '../lib/tool-filter.ts';
import { homeResultLabel, wantsSpreadsheetWorkbook, wantsSqlVisualization } from '../lib/home-search.ts';
import type { QuickOpenCatalog } from '../lib/quick-open-catalog.ts';
import { offersFor } from './paste-offers.ts';
import type { QuickOpenPanel, QuickOpenShell, QueuedKey } from './quick-open.ts';

function optionFor(tool: QuickOpenCatalog['tools'][number]): HTMLLIElement {
  const li = document.createElement('li');
  li.setAttribute('role', 'none');
  const a = document.createElement('a');
  a.setAttribute('role', 'option');
  a.id = `quick-open-${tool.id}`;
  a.href = `/tools/${tool.slug}/`;
  a.tabIndex = -1;
  a.setAttribute('aria-selected', 'false');
  const parts: Array<[string, string]> = [
    ['id-pill mono', tool.id],
    ['quick-open-name', tool.name],
    ['quick-open-cat', tool.category],
  ];
  for (const [className, text] of parts) {
    const span = document.createElement('span');
    span.className = className;
    span.textContent = text;
    a.append(span);
  }
  li.append(a);
  return li;
}

export function mountQuickOpen(shell: QuickOpenShell, catalog: QuickOpenCatalog): QuickOpenPanel {
  const { dialog, input, list, status, empty, suggest, emptyText, sqlCrack, sqlCrackLink, excelHint, excelLink, pasteList, suggestTool } = shell;
  const pasteTools = new Map(catalog.paste.map((t) => [t.id, t]));
  list.replaceChildren(...catalog.tools.map(optionFor));
  const options = [...list.querySelectorAll<HTMLAnchorElement>('a[role="option"]')];
  const tools: RankableTool[] = catalog.tools.map((t) => ({ id: t.id, name: t.name, search: t.search, keywords: t.keywords }));
  let shown = options;
  let active = -1;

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

  /** Shows the offers for a paste, or returns false when no tool here reads it. */
  function offerPaste(text: string): boolean {
    if (!pasteList) return false;
    const view = offersFor(text, pasteTools, {
      report: (message) => {
        status.textContent = message;
      },
    });
    if (!view || view.items.length === 0) return false;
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
    return true;
  }

  function openOption(option: HTMLAnchorElement | undefined): boolean {
    if (!option) return false;
    dialog.close();
    window.location.assign(option.href);
    return true;
  }

  input.addEventListener('input', update);
  input.addEventListener('paste', (e) => {
    // Text no tool reads is a search, pasted into the field as usual.
    if (offerPaste(e.clipboardData?.getData('text/plain') ?? '')) e.preventDefault();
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
      if (openOption(shown[active])) e.preventDefault();
    }
  });

  return {
    update,
    replayEdit(deleted: number, fromEnd: number, insert: string) {
      const end = Math.max(0, input.value.length - fromEnd);
      const start = Math.max(0, end - deleted);
      input.setRangeText(insert, start, end, 'end');
      update();
    },
    replayKey(key: QueuedKey, fromEnd = 0): boolean {
      const pasted = pasteControls();
      if (key === 'Enter') {
        if (pasted.length > 0) {
          const target = pasted.includes(document.activeElement as HTMLElement)
            ? (document.activeElement as HTMLElement)
            : pasted[0]!;
          target.click();
          return true;
        }
        return openOption(shown[active]);
      }
      if (key === 'Backspace') {
        if (pasted.length > 0) {
          update();
          input.focus();
        } else {
          const caret = input.value.length - fromEnd;
          if (caret > 0) {
            input.setRangeText('', caret - 1, caret, 'end');
            update();
          }
        }
        return false;
      }
      if (pasted.length > 0) {
        const at = pasted.indexOf(document.activeElement as HTMLElement);
        const next =
          at === -1
            ? key === 'ArrowDown'
              ? 0
              : pasted.length - 1
            : (at + (key === 'ArrowDown' ? 1 : pasted.length - 1)) % pasted.length;
        pasted[next]!.focus();
      } else {
        select(active + (key === 'ArrowDown' ? 1 : -1));
      }
      return false;
    },
    replayPaste(text: string, fromEndStart: number, fromEndEnd: number) {
      if (offerPaste(text)) return;
      // A search: the text goes where the caret was, as the paste would have put it.
      const start = Math.max(0, input.value.length - fromEndStart);
      const end = Math.max(start, input.value.length - fromEndEnd);
      input.setRangeText(text, start, end, 'end');
      update();
    },
    tabStops() {
      const stops = pasteControls();
      return {
        afterInput: stops,
        afterClose: [
          ...(sqlCrackLink && sqlCrack && !sqlCrack.hidden ? [sqlCrackLink] : []),
          ...(excelLink && excelHint && !excelHint.hidden ? [excelLink] : []),
          ...(suggestTool && !empty.hidden ? [suggestTool] : []),
        ],
      };
    },
  };
}
