/**
 * The universal drop zone's results (issue #62), loaded on the first file. Detection reads
 * only the file's first bytes, in this tab, and offers the tools whose `detects` match. Opening one
 * mounts it here, in its own lazy chunk, with the same File object: nothing is uploaded, put in the
 * URL or stored. File names are shown with textContent only.
 */
import { rememberTool } from '../lib/tool-preferences.ts';
import { detectFile, SNIFF_BYTES, type Detection, type ToolMatch } from '@dataopskit/core/detect';
import { formatSize, offersDiagnosis, type DropTool, type Opener } from '../lib/home-drop.ts';

type Close = () => Promise<void>;
type Mount = (root: HTMLElement, file: File, toolId: string) => Promise<Close>;

/** Each opener is its own lazy chunk: opening a JWT never loads Data Studio. */
const OPENERS: Record<Opener, () => Promise<{ mount: Mount }>> = {
  studio: () => import('./home-open-studio.ts'),
  jwt: () => import('./home-open-jwt.ts'),
  metering: () => import('./home-open-metering.ts'),
  dbt: () => import('./home-open-dbt.ts'),
  doctor: () => import('./home-open-doctor.ts'),
};

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
}

const section = element('home-drop');
const choose = element<HTMLButtonElement>('home-drop-choose');
const status = element('home-drop-status');
const offers = element('home-drop-offers');
const unknown = element('home-drop-unknown');
const workbench = element('home-workbench');
const title = element('home-workbench-title');
const toolLink = element<HTMLAnchorElement>('home-workbench-link');
const root = element('home-tool-root');

const catalog = JSON.parse(section.dataset.catalog ?? '[]') as DropTool[];
const byId = new Map(catalog.map((t) => [t.id, t]));
const doctor = JSON.parse(section.dataset.doctor ?? 'null') as DropTool | null;
let selection = 0;
let close: Close | null = null;

function clearOffers() {
  offers.replaceChildren();
  offers.hidden = true;
  unknown.hidden = true;
}

async function closeTool() {
  const running = close;
  close = null;
  workbench.hidden = true;
  title.textContent = '';
  if (running) await running();
  root.replaceChildren();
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

function show(file: File, d: Detection) {
  clearOffers();
  const size = formatSize(file.size);
  if (d.kind === 'empty') {
    status.textContent = `${file.name} is empty. Choose a file with data in it.`;
    return;
  }
  if (d.kind === 'unknown' && doctor && offersDiagnosis(file.name)) {
    // A CSV no tool can open, such as one that isn't UTF-8: the Doctor says why, and can repair it (#43).
    const tooLarge = doctor.maxInputBytes !== undefined && file.size > doctor.maxInputBytes;
    const match: ToolMatch = { id: doctor.id, specific: false, tooLarge, ...(doctor.maxInputBytes !== undefined ? { maxInputBytes: doctor.maxInputBytes } : {}) };
    offers.append(offerItem(file, match, doctor, `Diagnose in ${doctor.name}`));
    offers.hidden = false;
    status.textContent = tooLarge
      ? `${file.name} (${d.label}, ${size}): no tool can open it here, and it is too large for ${doctor.name}.`
      : `${file.name} (${d.label}, ${size}): no tool can open it as data. ${doctor.name} can find out why.`;
    return;
  }
  if (d.kind === 'unknown') {
    status.textContent = `${file.name} (${d.label}, ${size}): no tool for this file yet.`;
    unknown.hidden = false;
    return;
  }
  const usable = d.matches.filter((m) => !m.tooLarge).length;
  offers.append(
    ...d.matches.flatMap((m) => {
      const tool = byId.get(m.id);
      return tool ? [offerItem(file, m, tool)] : [];
    }),
  );
  offers.hidden = false;
  status.textContent =
    usable === 0
      ? `${file.name} (${d.label}, ${size}) is too large for the tools that read it.`
      : `${file.name} (${d.label}, ${size}): ${usable === 1 ? '1 tool' : `${usable} tools`} can open it here.`;
}

/** Checks a dropped or chosen file and offers the tools that can open it. */
export async function take(file: File): Promise<void> {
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
  show(file, detectFile({ name: file.name, size: file.size, type: file.type, head }, catalog));
}

async function openTool(file: File, tool: DropTool) {
  const id = ++selection;
  await closeTool();
  status.textContent = `Opening ${file.name} in ${tool.name}…`;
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
    cleanup = await mount(host, file, tool.id);
  } catch {
    host.remove();
    // Only the current open may touch the workbench: a newer one may already be showing.
    if (id !== selection) return;
    await closeTool();
    status.textContent = `${file.name} could not be opened in ${tool.name}.`;
    return;
  }
  if (id !== selection) {
    // Closed, or replaced by another open, while mounting: undo this mount now (unmount, stop its engine).
    await cleanup();
    host.remove();
    return;
  }
  close = cleanup;
  rememberTool(tool.id);
  clearOffers();
  // The tool's own status line says which file is active and whether it loaded (#42): the file may
  // still fail to load (the engine, say), and the user can open another file inside the tool.
  status.textContent = `Opened ${tool.name} below.`;
  title.focus();
}

element('home-workbench-close').addEventListener('click', () => {
  ++selection;
  void closeTool().then(() => {
    clearOffers();
    status.textContent = 'File closed. Nothing was kept.';
    choose.focus();
  });
});
