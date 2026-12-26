/**
 * The universal drop zone's results (issue #62), loaded on the first file or paste. Detection reads
 * only the file's first bytes, in this tab, and offers the tools whose `detects` match. Opening one
 * mounts it here, in its own lazy chunk, with the same File object: nothing is uploaded, put in the
 * URL or stored. File names are shown with textContent only.
 *
 * A paste (issue #7) is offered the tools that read that kind of snippet (scripts/paste-offers.ts).
 * Most open on their own page through the sessionStorage hand-off; the JWT Inspector, whose input is
 * never stored, opens here in place, filled in and not yet run.
 *
 * JSON or NDJSON whose records nest, dropped or pasted, is also offered to the JSON Flattener (#153),
 * which opens here in place the same way, within its own input limit.
 */
import { rememberTool } from '../lib/tool-preferences.ts';
import { detectFile, SNIFF_BYTES, type Detection, type ToolMatch } from '@dataopskit/core/detect';
import type { PasteCandidate, PasteKind } from '@dataopskit/core/detect-text';
import { createMountGuard, formatSize, IN_PLACE, multiFileNotice, offersDiagnosis, offersFlattener, type DropTool, type MultiFileNotice, type Opener } from '../lib/home-drop.ts';
import { stripJwtPaste, type PasteTool } from '../lib/paste-offers.ts';
import { offersFor, readPasteCatalog } from './paste-offers.ts';

type Close = () => Promise<void>;
/** `pasted`: the file holds a paste, which the tool fills in without running it (#7). */
type Mount = (
  root: HTMLElement,
  file: File,
  toolId: string,
  opts?: { pasted?: boolean; options?: Record<string, unknown> },
) => Promise<Close>;

/** Each opener is its own lazy chunk: opening a JWT never loads Data Studio. */
const OPENERS: Record<Opener, () => Promise<{ mount: Mount }>> = {
  studio: () => import('./home-open-studio.ts'),
  jwt: () => import('./home-open-jwt.ts'),
  metering: () => import('./home-open-metering.ts'),
  dbt: () => import('./home-open-dbt.ts'),
  doctor: () => import('./home-open-doctor.ts'),
  flatten: () => import('./home-open-flattener.ts'),
  config: () => import('./home-open-config.ts'),
  diff: () => import('./home-open-diff.ts'),
  hash: () => import('./home-open-hash.ts'),
  lists: () => import('./home-open-lists.ts'),
  table: () => import('./home-open-table.ts'),
  duplicates: () => import('./home-open-duplicates.ts'),
  delta: () => import('./home-open-delta.ts'),
};

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
}

const section = element('home-drop');
const choose = element<HTMLButtonElement>('home-drop-choose');
const status = element('home-drop-status');
const extra = document.getElementById('home-drop-extra');
const offers = element('home-drop-offers');
const unknown = element('home-drop-unknown');
const workbench = element('home-workbench');
const title = element('home-workbench-title');
const toolLink = element<HTMLAnchorElement>('home-workbench-link');
const root = element('home-tool-root');

const catalog = JSON.parse(section.dataset.catalog ?? '[]') as DropTool[];
const byId = new Map(catalog.map((t) => [t.id, t]));
const doctor = JSON.parse(section.dataset.doctor ?? 'null') as DropTool | null;
const flattener = JSON.parse(section.dataset.flattener ?? 'null') as DropTool | null;
const pasteTools = readPasteCatalog(section.dataset.paste);
let selection = 0;
const mounted = createMountGuard<HTMLElement>();
/** What the open tool holds, for the message when it closes. */
let opened: 'file' | 'paste' = 'file';

function clearOffers() {
  offers.replaceChildren();
  offers.hidden = true;
  unknown.hidden = true;
  if (extra) {
    extra.replaceChildren();
    extra.hidden = true;
  }
}

function showExtra(notice: MultiFileNotice | null) {
  if (!extra) return;
  extra.replaceChildren();
  if (!notice?.compareLinks) {
    extra.hidden = true;
    return;
  }
  const diff = document.createElement('a');
  diff.href = '/tools/data-diff/';
  diff.textContent = 'Data Diff and Reconciliation';
  const join = document.createElement('a');
  join.href = '/tools/join-checker/';
  join.textContent = 'Join Checker';
  extra.append('To compare or join two data files, open ', diff, ' or ', join, '.');
  extra.hidden = false;
}

async function closeTool() {
  await mounted.close(
    () => {
      workbench.hidden = true;
      title.textContent = '';
    },
    (host) => {
      host.remove();
    },
  );
}

function offerItem(file: File, match: ToolMatch, tool: DropTool, label = `Open in ${tool.name}`): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'home-drop-offer';
  li.dataset.toolId = tool.id;
  if (match.tooLarge) {
    const note = document.createElement('span');
    note.className = 'home-drop-offer-note';
    note.textContent = `${tool.name}: files over ${formatSize(match.maxInputBytes ?? 0)} are not read.`;
    li.append(note);
    return li;
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn';
  button.textContent = label;
  button.addEventListener('click', () => void openTool(file, tool));
  li.append(button);
  return li;
}

function show(file: File, d: Detection, head: Uint8Array, notice: MultiFileNotice | null = null) {
  clearOffers();
  offers.setAttribute('aria-label', 'Tools that can open this file');
  const suffix = notice?.statusSuffix ?? '';
  showExtra(notice);
  const size = formatSize(file.size);
  if (d.kind === 'empty') {
    status.textContent = `${file.name} is empty. Choose a file with data in it.${suffix}`;
    return;
  }
  if (d.kind === 'unknown' && doctor && offersDiagnosis(file.name)) {
    // A CSV no tool can open, such as one that isn't UTF-8: the Doctor says why, and can repair it (#43).
    const tooLarge = doctor.maxInputBytes !== undefined && file.size > doctor.maxInputBytes;
    const match: ToolMatch = { id: doctor.id, specific: false, tooLarge, ...(doctor.maxInputBytes !== undefined ? { maxInputBytes: doctor.maxInputBytes } : {}) };
    offers.append(offerItem(file, match, doctor, `Diagnose in ${doctor.name}`));
    offers.hidden = false;
    status.textContent = (tooLarge
      ? `${file.name} (${d.label}, ${size}): no tool can open it here, and it is too large for ${doctor.name}.`
      : `${file.name} (${d.label}, ${size}): no tool can open it as data. ${doctor.name} can find out why.`) + suffix;
    return;
  }
  if (d.kind === 'unknown') {
    status.textContent = `${file.name} (${d.label}, ${size}): no tool for this file yet.${suffix}`;
    unknown.hidden = false;
    return;
  }
  const offered = d.matches.flatMap((m) => {
    const tool = byId.get(m.id);
    return tool ? [[m, tool] as const] : [];
  });
  if (flattener && offersFlattener(flattener, file, head)) {
    // Nested records (#153): after a tool made for this very file (a dbt manifest), before the rest.
    const match: ToolMatch = { id: flattener.id, specific: false, tooLarge: false, ...(flattener.maxInputBytes !== undefined ? { maxInputBytes: flattener.maxInputBytes } : {}) };
    const at = offered.findIndex(([m]) => !m.specific);
    offered.splice(at < 0 ? offered.length : at, 0, [match, flattener]);
  }
  const usable = offered.filter(([m]) => !m.tooLarge).length;
  offers.append(...offered.map(([m, tool]) => offerItem(file, m, tool)));
  offers.hidden = false;
  status.textContent =
    (usable === 0
      ? `${file.name} (${d.label}, ${size}) is too large for the tools that read it.`
      : `${file.name} (${d.label}, ${size}): ${usable === 1 ? '1 tool' : `${usable} tools`} can open it here.`) + suffix;
}

/** Checks a dropped or chosen file (and notes if additional files were dropped) and offers tools. */
export async function take(file: File, allFiles: readonly File[] = [file]): Promise<void> {
  const id = ++selection;
  clearOffers();
  status.textContent = `Checking ${file.name}…`;
  let head: Uint8Array;
  try {
    // Only the first bytes: detection never reads a large file whole.
    head = new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer());
  } catch {
    if (id === selection) status.textContent = `${file.name} could not be read.`;
    return;
  }
  if (id !== selection) return;
  show(file, detectFile({ name: file.name, size: file.size, type: file.type, head }, catalog), head, multiFileNotice(allFiles));
}

/** Offers the tools that can open a paste. Pasted text is never shown back, only what it looks like. */
export function takePaste(text: string): void {
  const id = ++selection;
  const view = offersFor(text, pasteTools, {
    openInPlace: (tool, candidate, rawText, snippet) => void openPaste(tool, candidate, rawText, snippet),
    report: (message) => {
      if (id === selection) status.textContent = message;
    },
  });
  if (!view) return;
  clearOffers();
  offers.setAttribute('aria-label', 'Tools that can open this paste');
  offers.append(...view.items);
  offers.hidden = view.items.length === 0;
  status.textContent = view.status;
}

/** Opens an in-place tool with the paste, as a file that never leaves this page. */
async function openPaste(tool: PasteTool, candidate: PasteCandidate, rawText: string, snippet: PasteKind) {
  const opener = IN_PLACE[tool.id];
  const drop: DropTool | undefined =
    byId.get(tool.id) ??
    (tool.id === flattener?.id ? flattener : undefined) ??
    (tool.id === doctor?.id ? doctor : undefined) ??
    (opener ? { id: tool.id, name: tool.name, slug: tool.slug, opener, detects: [] } : undefined);
  const input = candidate.handoff.input;
  // Keep cleaned tokens for single-token tools (IDN-01, SWE-04), recovering the cleaned JWT from
  // rawText when handoff.input was stripped or omitted above 16 KiB; use rawText for content tools
  // so large pastes (> 16 KiB) and whitespace/line endings survive intact (#217, #226).
  const text =
    tool.id === 'IDN-01'
      ? (input?.token ?? stripJwtPaste(rawText))
      : tool.id === 'SWE-04'
        ? (input?.id ?? input?.expected)
        : rawText;
  if (!drop || typeof text !== 'string') return;
  const options =
    candidate.handoff.options ??
    (snippet === 'yaml' || snippet === 'toml'
      ? { sourceFormat: snippet, format: snippet }
      : undefined);
  const isCsv = tool.id === 'DAT-03' || tool.id === 'DAT-19';
  const fileName = isCsv ? 'pasted.csv' : (candidate.handoff.what ?? 'the paste');
  const mime = isCsv ? 'text/csv' : 'text/plain';
  await openTool(new File([text], fileName, { type: mime }), drop, true, options);
}

async function openTool(file: File, tool: DropTool, pasted = false, options?: Record<string, unknown>) {
  const id = ++selection;
  await closeTool();
  if (id !== selection) return;
  // A paste's "file name" is a phrase such as "the pasted JWT"; the paste itself is never shown.
  const what = file.name;
  const What = what.charAt(0).toUpperCase() + what.slice(1);
  status.textContent = `Opening ${what} in ${tool.name}…`;
  let mount: Mount;
  try {
    ({ mount } = await OPENERS[tool.opener]());
  } catch {
    if (id === selection) status.textContent = `${tool.name} could not load. Check your connection, then try again.`;
    return;
  }
  if (id !== selection) return;
  title.textContent = tool.name;
  toolLink.href = `/tools/${tool.slug}/#guide`;
  workbench.hidden = false;
  // Each mount gets its own host, so a mount still in flight never shares a React container with a newer one.
  const host = document.createElement('div');
  root.replaceChildren(host);
  let cleanup: Close;
  try {
    cleanup = await mount(host, file, tool.id, { pasted, options });
  } catch {
    host.remove();
    // Only the current open may touch the workbench: a newer one may already be showing.
    if (id !== selection) return;
    await closeTool();
    status.textContent = `${What} could not be opened in ${tool.name}.`;
    return;
  }
  if (id !== selection) {
    // Closed, or replaced by another open, while mounting: undo this mount now (unmount, stop its engine).
    await cleanup();
    host.remove();
    return;
  }
  mounted.mount({ host, close: cleanup });
  opened = pasted ? 'paste' : 'file';
  rememberTool(tool.id);
  clearOffers();
  // The tool's own status line says which file is active and whether it loaded (#42): the file may
  // still fail to load (the engine, say), and the user can open another file inside the tool.
  status.textContent = `Opened ${tool.name} below.`;
  title.focus();
}

element('home-workbench-close').addEventListener('click', () => {
  const id = ++selection;
  const closedKind = opened;
  void closeTool().then(() => {
    if (id !== selection) return;
    clearOffers();
    status.textContent = `${closedKind === 'paste' ? 'Paste' : 'File'} closed. Nothing was kept.`;
    choose.focus();
  });
});
