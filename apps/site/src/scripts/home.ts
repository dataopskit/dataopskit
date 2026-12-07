/**
 * Homepage quick-jump: chips narrow by category and role, Enter opens the first match. The query
 * matches names, summaries and keywords, allows one typo when nothing matches exactly, and offers
 * "Did you mean" links after that (#187). `/` and
 * ⌘K / Ctrl+K focus the filter through the site-wide handler in scripts/quick-open.ts. No network,
 * no storage: filter state lives only in this page.
 */
import { initHomePreferences, initToolStars } from './tool-preferences.ts';
import { resultLabel, searchTools, type FilterState, type SearchItem } from '../lib/tool-filter.ts';

function init() {
  const panel = document.getElementById('tool-filters');
  const field = document.getElementById('tool-filter');
  const statusEl = document.getElementById('tool-filter-status');
  const emptyEl = document.getElementById('tool-filter-empty');
  const clear = document.getElementById('tool-filter-clear');
  if (!panel || !(field instanceof HTMLInputElement) || !statusEl || !emptyEl) return;
  const input: HTMLInputElement = field;
  const status: HTMLElement = statusEl;
  const empty: HTMLElement = emptyEl;

  const grid = document.getElementById('tool-grid');
  if (!grid) return;
  const toolGrid: HTMLElement = grid;
  const cards = [...toolGrid.querySelectorAll<HTMLElement>('[data-tool-card]')];
  const chips = [...panel.querySelectorAll<HTMLButtonElement>('button[data-chip]')];
  const state: FilterState = { query: '', category: '', role: '' };
  const suggest = document.getElementById('tool-filter-suggest');
  const items: SearchItem[] = cards.map((card) => ({
    search: card.dataset.search ?? '',
    category: card.dataset.category ?? '',
    roles: (card.dataset.roles ?? '').split(' ').filter(Boolean),
  }));

  const firstVisible = () => toolGrid.querySelector<HTMLAnchorElement>(
    '[data-tool-card]:not([hidden]) a.tool-card-link',
  );

  /** "Did you mean A, B or C?", each a link to the tool page. Text only: names come from the cards. */
  function showSuggestions(indexes: readonly number[]) {
    if (!suggest) return;
    suggest.replaceChildren();
    suggest.hidden = indexes.length === 0;
    if (!indexes.length) return;
    suggest.append('Did you mean ');
    indexes.forEach((index, n) => {
      const card = cards[index]!;
      const link = document.createElement('a');
      link.href = card.querySelector<HTMLAnchorElement>('a.tool-card-link')?.href ?? '/';
      link.textContent = card.querySelector('h3')?.textContent ?? '';
      if (n > 0) suggest.append(n === indexes.length - 1 ? ' or ' : ', ');
      suggest.append(link);
    });
    suggest.append('?');
  }

  function apply() {
    const result = searchTools(items, state);
    const matches = new Set(result.matches);
    cards.forEach((card, i) => {
      card.hidden = !matches.has(i);
    });
    const shown = matches.size;
    showSuggestions(result.suggestions);
    for (const chip of chips) {
      const kind = chip.dataset.chip as 'category' | 'role';
      chip.setAttribute('aria-pressed', String(state[kind] === (chip.dataset.value ?? '')));
    }
    empty.hidden = shown > 0;
    status.textContent = resultLabel(shown, cards.length);
  }

  function reset() {
    state.query = '';
    state.category = '';
    state.role = '';
    input.value = '';
    apply();
  }

  input.addEventListener('input', () => {
    state.query = input.value;
    apply();
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = firstVisible();
      if (first) {
        e.preventDefault();
        window.location.assign(first.href);
      }
    } else if (e.key === 'ArrowDown') {
      const first = firstVisible();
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
      const kind = chip.dataset.chip as 'category' | 'role';
      const value = chip.dataset.value ?? '';
      // Clicking the active chip again returns to "All".
      state[kind] = state[kind] === value ? '' : value;
      apply();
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
  panel.hidden = false;
  state.query = input.value;
  apply();
}

/**
 * The universal drop zone (issue #62): only the listeners load with the page. The first
 * file loads detection and the results UI (home-drop-zone.ts), which then loads a tool only when
 * one is opened. Nothing here reads, sends or stores the file.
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

  async function take(file: File) {
    try {
      const { take: detect } = await import('./home-drop-zone.ts');
      await detect(file);
    } catch {
      status.textContent = 'The file check could not load. Check your connection, then try again.';
    }
  }

  const hasFiles = (e: DragEvent) => Boolean(e.dataTransfer?.types.includes('Files'));
  // Drops on an open tool belong to that tool; everywhere else on the page they come here.
  const onTool = (target: EventTarget | null) => !bench.hidden && target instanceof Node && root.contains(target);

  choose.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    const file = picker.files?.[0];
    picker.value = '';
    if (file) void take(file);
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
    const file = e.dataTransfer?.files[0];
    if (file) void take(file);
  });
}

init();
initDropZone();
