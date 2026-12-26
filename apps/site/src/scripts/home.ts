/**
 * Homepage search (#34, #24): the hero's "Find a tool" field filters the catalog, and the top three
 * matches show right under it, so a match is in view without scrolling. Category chips and the
 * role filters (behind "Filters") narrow the catalog. Enter opens the first match. The query
 * matches names, summaries and keywords, allows one typo when nothing matches exactly, and offers
 * "Did you mean" links after that (#187). A search for SQL diagrams offers SQL Crack, a fixed
 * external link that never carries the query; it counts as a result, so the catalog then says "No
 * matching DataOpsKit tools" rather than "No tools match" (#33). While a search is typed, narrow
 * screens hide the sample preview so the matches come first (home.css). `/` and ⌘K / Ctrl+K focus the field through the
 * site-wide handler in scripts/quick-open.ts. No network, no storage: filter state lives only in
 * this page; starred and recent tools are read as tool IDs (scripts/tool-preferences.ts).
 */
import { initHomePreferences, initToolStars, onPreferencesChanged } from './tool-preferences.ts';
import { orderedToolIds, readToolPreferences } from '../lib/tool-preferences.ts';
import { homeResultLabel, wantsSpreadsheetWorkbook, wantsSqlVisualization } from '../lib/home-search.ts';
import { homeSearchResults, type FilterState } from '../lib/tool-filter.ts';
import { copyText, COPY_MESSAGES } from '@dataopskit/ui/copy';
import { keepSelectAllInside } from '@dataopskit/ui/select-all';
import { initHomeTitle } from './home-title.ts';
import { isTypingTarget } from './quick-open.ts';

/** How many matches the hero lists under the search field. */
const TOP_MATCHES = 3;
/** How many starred and recent tools the hero lists on a return visit. */
const SHORTCUTS = 4;

const cardLink = (card: HTMLElement) => card.querySelector<HTMLAnchorElement>('a.tool-card-link');
const cardName = (card: HTMLElement) => card.querySelector('h3')?.textContent?.trim() ?? '';

/** A link to a card's tool page. Text only: the name comes from the card. */
function toolLink(card: HTMLElement): HTMLAnchorElement {
  const link = document.createElement('a');
  link.href = cardLink(card)?.getAttribute('href') ?? '/';
  link.textContent = cardName(card);
  return link;
}

function init() {
  const panel = document.getElementById('tool-filters');
  const searchBox = document.getElementById('home-search');
  const field = document.getElementById('tool-filter');
  const statusEl = document.getElementById('tool-filter-status');
  const emptyEl = document.getElementById('tool-filter-empty');
  const clear = document.getElementById('tool-filter-clear');
  if (!panel || !searchBox || !(field instanceof HTMLInputElement) || !statusEl || !emptyEl) return;
  const input: HTMLInputElement = field;
  const status: HTMLElement = statusEl;
  const empty: HTMLElement = emptyEl;

  const grid = document.getElementById('tool-grid');
  if (!grid) return;
  const toolGrid: HTMLElement = grid;
  const cards = [...toolGrid.querySelectorAll<HTMLElement>('[data-tool-card]')];
  const byId = new Map(cards.map((card) => [card.dataset.toolId!, card]));
  const catalog = [...byId.keys()];
  cards.sort((a, b) => Number(a.dataset.registryIndex) - Number(b.dataset.registryIndex));
  const chips = [...panel.querySelectorAll<HTMLButtonElement>('button[data-chip]')];
  const state: FilterState = { query: '', category: '', role: '', status: '' };
  const suggest = document.getElementById('tool-filter-suggest');
  const results = document.getElementById('home-results');
  const matchList = document.getElementById('home-matches');
  const sqlCrack = document.getElementById('home-sql-crack');
  const excelHint = document.getElementById('home-excel-hint');
  const resultsNone = document.getElementById('home-results-none');
  const hero = document.getElementById('home-drop');
  const emptyNone = document.getElementById('tool-filter-none');
  const emptySuggested = document.getElementById('tool-filter-none-suggested');
  // On phones, category chips fold behind "Categories"; role and status filters sit behind "Filters".
  const categoryRow = document.getElementById('tool-category-filters');
  const categoriesToggle = document.getElementById('tool-categories-toggle');
  const toggle = document.getElementById('tool-filters-toggle');
  const extraPanel = document.getElementById('tool-extra-filters');
  const filterCount = document.getElementById('tool-filters-count');
  const items = cards.map((card) => ({
    id: card.dataset.toolId!,
    name: cardName(card),
    keywords: card.dataset.keywords ?? '',
    search: card.dataset.search ?? '',
    category: card.dataset.category ?? '',
    status: card.dataset.toolStatus ?? '',
    roles: (card.dataset.roles ?? '').split(' ').filter(Boolean),
  }));

  // Visible cards in page order, which favorites and recents may have changed.
  const visibleCards = () => [...toolGrid.querySelectorAll<HTMLElement>('[data-tool-card]:not([hidden])')];
  const firstVisible = () => {
    const card = visibleCards()[0];
    return card ? cardLink(card) : null;
  };

  /** "Did you mean A, B or C?", each a link to the tool page. Text only: names come from the cards. */
  function showSuggestions(indexes: readonly number[]) {
    if (!suggest) return;
    suggest.replaceChildren();
    suggest.hidden = indexes.length === 0;
    if (!indexes.length) return;
    suggest.append('Did you mean ');
    indexes.forEach((index, n) => {
      if (n > 0) suggest.append(n === indexes.length - 1 ? ' or ' : ', ');
      suggest.append(toolLink(cards[index]!));
    });
    suggest.append('?');
  }

  /**
   * The hero's list under the search field: the first matches, then SQL Crack / Excel guidance
   * when they fit, with "No matching DataOpsKit tools" when only hints show. Returns how many
   * suggestion boxes are visible under the search.
   */
  function showTopMatches(suggestions: readonly number[]): number {
    const query = state.query.trim();
    hero?.classList.toggle('home-hero-searching', query !== '');
    if (!results || !matchList) return 0;
    matchList.replaceChildren();
    if (!query) {
      if (sqlCrack) sqlCrack.hidden = true;
      if (excelHint) excelHint.hidden = true;
      results.hidden = true;
      return 0;
    }
    const shown = visibleCards();
    const top = shown.length ? shown.slice(0, TOP_MATCHES) : suggestions.map((i) => cards[i]!);
    if (!shown.length && top.length) {
      const li = document.createElement('li');
      li.className = 'home-matches-note';
      li.textContent = 'No exact match. Did you mean:';
      matchList.append(li);
    }
    for (const card of top) {
      const li = document.createElement('li');
      const link = toolLink(card);
      link.className = 'home-match';
      li.append(link);
      matchList.append(li);
    }
    if (shown.length > TOP_MATCHES) {
      const li = document.createElement('li');
      const more = document.createElement('a');
      more.href = '#available-tools-heading';
      more.className = 'home-matches-more';
      more.textContent = `All ${shown.length} matches below`;
      li.append(more);
      matchList.append(li);
    }
    matchList.hidden = matchList.childElementCount === 0;
    const crack = Boolean(sqlCrack) && wantsSqlVisualization(query);
    const excel = Boolean(excelHint) && wantsSpreadsheetWorkbook(query);
    const extraSuggestions = (crack ? 1 : 0) + (excel ? 1 : 0);
    if (sqlCrack) sqlCrack.hidden = !crack;
    if (excelHint) excelHint.hidden = !excel;
    if (resultsNone) resultsNone.hidden = !(extraSuggestions > 0 && matchList.hidden);
    results.hidden = matchList.hidden && extraSuggestions === 0;
    return extraSuggestions;
  }

  function apply() {
    const result = homeSearchResults(items, state);
    // Move the cards themselves so Tab, the top links and Enter all follow the same order.
    const order = state.query.trim()
      ? result.matches.map((i) => cards[i]!)
      : orderedToolIds(readToolPreferences(), catalog).map((id) => byId.get(id)!);
    const focused = document.activeElement;
    order.forEach((card, index) => {
      const before = toolGrid.children.item(index);
      if (card !== before) toolGrid.insertBefore(card, before);
    });
    if (focused instanceof HTMLElement && toolGrid.contains(focused) && document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }

    const matches = new Set(result.matches);
    cards.forEach((card, i) => {
      card.hidden = !matches.has(i);
    });
    const shown = matches.size;
    showSuggestions(result.suggestions);
    const extraSuggestions = showTopMatches(result.suggestions);
    for (const chip of chips) {
      const kind = chip.dataset.chip as 'category' | 'role' | 'status';
      chip.setAttribute('aria-pressed', String((state[kind] ?? '') === (chip.dataset.value ?? '')));
    }
    const extraActive = (state.role ? 1 : 0) + (state.status ? 1 : 0);
    if (filterCount) filterCount.textContent = extraActive ? ` · ${extraActive}` : '';
    empty.hidden = shown > 0;
    if (emptyNone && emptySuggested) {
      emptyNone.hidden = extraSuggestions > 0;
      emptySuggested.hidden = extraSuggestions === 0;
    }
    status.textContent = homeResultLabel(shown, cards.length, extraSuggestions);
  }

  function reset() {
    state.query = '';
    state.category = '';
    state.role = '';
    state.status = '';
    input.value = '';
    apply();
  }

  // On phones, category chips fold behind "Categories" until opened.
  categoriesToggle?.addEventListener('click', () => {
    if (!categoryRow) return;
    const open = !categoryRow.classList.contains('home-categories-expanded');
    categoryRow.classList.toggle('home-categories-expanded', open);
    categoriesToggle.setAttribute('aria-expanded', String(open));
  });

  // Role and status filters sit behind "Filters".
  toggle?.addEventListener('click', () => {
    if (!extraPanel) return;
    const open = extraPanel.hidden;
    extraPanel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  });

  input.addEventListener('input', () => {
    state.query = input.value;
    apply();
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const firstSuggested =
        matchList && !matchList.hidden ? matchList.querySelector<HTMLAnchorElement>('a.home-match') : null;
      const first = firstVisible() ?? firstSuggested;
      if (first) {
        e.preventDefault();
        window.location.assign(first.href);
      }
    } else if (e.key === 'ArrowDown') {
      const firstResultLink =
        results && !results.hidden
          ? [...results.querySelectorAll<HTMLAnchorElement>('a')].find((link) => !link.closest('[hidden]'))
          : null;
      const first = firstResultLink || firstVisible();
      if (first) {
        e.preventDefault();
        first.focus();
      }
    } else if (e.key === 'Escape') {
      if (input.value) {
        e.preventDefault();
        input.value = '';
        state.query = '';
        apply();
      } else {
        input.blur();
      }
    }
  });

  for (const chip of chips) {
    chip.addEventListener('click', () => {
      const kind = chip.dataset.chip as 'category' | 'role' | 'status';
      const value = chip.dataset.value ?? '';
      // Clicking the active chip again returns to "All".
      state[kind] = (state[kind] ?? '') === value ? '' : value;
      apply();
      // On phones with Categories collapsed, clearing the retained active chip hides it:
      // keep focus on a visible control instead of letting it drop to document.body.
      if (kind === 'category' && state.category === '' && chip.getClientRects().length === 0) {
        const target =
          categoriesToggle && categoriesToggle.getClientRects().length > 0
            ? categoriesToggle
            : panel.querySelector<HTMLButtonElement>('button[data-chip="category"][data-value=""]');
        target?.focus();
      }
    });
  }

  clear?.addEventListener('click', () => {
    reset();
    input.focus();
  });

  // A browser may restore the field's text on Back; keep the list in step with it.
  window.addEventListener('pageshow', () => {
    state.query = input.value;
    apply();
  });

  initToolStars();
  initHomePreferences(toolGrid);
  initShortcuts(cards);
  searchBox.hidden = false;
  panel.hidden = false;
  state.query = input.value;
  onPreferencesChanged(apply);
}

/**
 * Return visits (#24): starred tools, then recently used ones, as links next to the search. Read
 * from this browser's tool preferences (tool IDs only); nothing shows on a first visit.
 */
function initShortcuts(cards: readonly HTMLElement[]) {
  const box = document.getElementById('home-shortcuts');
  const list = document.getElementById('home-shortcuts-list');
  if (!box || !list) return;
  const byId = new Map(cards.map((card) => [card.dataset.toolId ?? '', card]));
  onPreferencesChanged(() => {
    const { favorites, recent } = readToolPreferences();
    const starred = new Set(favorites);
    const ids = [...new Set([...favorites, ...recent])].filter((id) => byId.has(id)).slice(0, SHORTCUTS);
    list.replaceChildren(
      ...ids.map((id) => {
        const li = document.createElement('li');
        const link = toolLink(byId.get(id)!);
        if (starred.has(id)) {
          const star = document.createElement('span');
          star.className = 'home-shortcut-star';
          star.setAttribute('aria-hidden', 'true');
          star.textContent = '★';
          link.prepend(star, ' ');
          link.setAttribute('aria-label', `${link.textContent?.replace('★', '').trim()} (starred)`);
        }
        li.append(link);
        return li;
      }),
    );
    box.hidden = ids.length === 0;
  });
}

/**
 * The universal drop zone (issue #62): only the listeners load with the page. The first
 * file loads detection and the results UI (home-drop-zone.ts), which then loads a tool only when
 * one is opened. Nothing here reads, sends or stores the file.
 *
 * Pasting anywhere on the page outside a text field (issue #7) does the same for the pasted text:
 * it offers the tools that read it, and nothing opens or runs until one is chosen.
 */
function initDropZone() {
  const zone = document.getElementById('home-drop-zone');
  const choose = document.getElementById('home-drop-choose');
  const picker = document.getElementById('home-drop-input');
  const statusEl = document.getElementById('home-drop-status');
  const benchEl = document.getElementById('home-workbench');
  const rootEl = document.getElementById('home-tool-root');
  if (!zone || !(choose instanceof HTMLButtonElement) || !(picker instanceof HTMLInputElement) || !statusEl || !benchEl || !rootEl) return;
  const status: HTMLElement = statusEl;
  const bench: HTMLElement = benchEl;
  const root: HTMLElement = rootEl;

  async function take(files: readonly File[]) {
    const file = files[0];
    if (!file) return;
    try {
      const { take: detect } = await import('./home-drop-zone.ts');
      await detect(file, files);
    } catch {
      status.textContent = 'The file check could not load. Check your connection, then try again.';
    }
  }

  const hasFiles = (e: DragEvent) => Boolean(e.dataTransfer?.types.includes('Files'));
  // Drops on an open tool belong to that tool; everywhere else on the page they come here.
  const onTool = (target: EventTarget | null) => !bench.hidden && target instanceof Node && root.contains(target);

  choose.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    const files = picker.files ? [...picker.files] : [];
    picker.value = '';
    if (files.length > 0) void take(files);
  });

  let dragDepth = 0;
  const setDragging = (on: boolean) => zone.classList.toggle('home-drop-zone-active', on);
  document.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || onTool(e.target)) return;
    dragDepth += 1;
    setDragging(true);
  });
  document.addEventListener('dragleave', (e) => {
    if (!hasFiles(e) || onTool(e.target)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDragging(false);
  });
  document.addEventListener('dragover', (e) => {
    if (hasFiles(e) && !onTool(e.target)) e.preventDefault();
  });
  document.addEventListener('drop', (e) => {
    dragDepth = 0;
    setDragging(false);
    if (!hasFiles(e) || onTool(e.target)) return;
    // Stop here, so the browser doesn't open the file and an open tool's page-wide drop handler doesn't take it too.
    e.preventDefault();
    e.stopPropagation();
    const files = e.dataTransfer?.files ? [...e.dataTransfer.files] : [];
    if (files.length > 0) void take(files);
  });

  // A paste into a field (the search, an open tool's editor) belongs to that field.
  document.addEventListener('paste', (e) => {
    if (e.defaultPrevented || isTypingTarget(e.composedPath()) || onTool(e.target)) return;
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (text.trim() === '') return;
    e.preventDefault();
    void import('./home-drop-zone.ts')
      .then(({ takePaste }) => takePaste(text))
      .catch(() => {
        status.textContent = 'The paste check could not load. Check your connection, then try again.';
      });
  });
}

initHomeTitle();
init();
initDropZone();

// The preview's SQL (#53): Cmd/Ctrl + A selects only the query, and the icon copies it. Plain DOM
// helpers from @dataopskit/ui, so the home page still loads no React or tool code.
const previewSql = document.getElementById('home-preview-sql-code');
const previewCopy = document.getElementById('home-preview-sql-copy');
const previewStatus = document.getElementById('home-preview-sql-status');
if (previewSql && previewCopy && previewStatus) {
  previewSql.addEventListener('keydown', (event) => keepSelectAllInside(event, previewSql));
  let cleared: ReturnType<typeof setTimeout> | undefined;
  previewCopy.addEventListener('click', () => {
    clearTimeout(cleared);
    previewStatus.textContent = '';
    void copyText(previewSql.textContent ?? '').then((outcome) => {
      previewStatus.textContent = COPY_MESSAGES[outcome];
      if (outcome === 'copied') cleared = setTimeout(() => (previewStatus.textContent = ''), 2000);
    });
  });
}
