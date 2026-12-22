/**
 * Paste anywhere (issue #7): the offers the home page and Quick-Open show for a pasted snippet.
 * Built with DOM text APIs only: the paste and the reasons are set with textContent, never as markup.
 *
 * A click passes the paste to the tool's page through the sessionStorage hand-off, which the tool
 * reads once and deletes, and never through the URL. A tool whose input is never stored (IDN-01)
 * opens in place on Home, or is offered elsewhere as a plain link without the paste. Nested JSON or
 * NDJSON is also offered to the JSON Flattener on Home only, in place (#153). Nothing runs:
 * the tool fills its form and says so, and the user runs it (#42).
 */
import { detectPaste, PASTE_SOURCE, type PasteCandidate } from '@dataopskit/core/detect-text';
import { sendHandoff, sessionStore } from '@dataopskit/core/handoff';
import { FLATTENER_ID } from '../lib/home-drop.ts';
import { PASTE_AS_FILE, pasteStatus, withFlattener, type PasteTool } from '../lib/paste-offers.ts';

export interface PasteOffers {
  /** For the status line: what the paste looks like and what to do next. */
  status: string;
  /** One item per tool, best first. Empty when no tool here reads the paste. */
  items: HTMLLIElement[];
}

export interface PasteActions {
  /** Opens an in-place tool with the paste; absent where there is nowhere to open it (Quick-Open). */
  openInPlace?: (tool: PasteTool, candidate: PasteCandidate) => void;
  /** Says why a tool could not be opened, such as session storage being blocked. */
  report: (message: string) => void;
}

function toolHref(tool: PasteTool): string {
  return `/tools/${tool.slug}/`;
}

function offerItem(tool: PasteTool, candidate: PasteCandidate, actions: PasteActions): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'paste-offer';
  li.dataset.toolId = tool.id;
  const reason = document.createElement('span');
  reason.className = 'paste-offer-reason';
  let note = candidate.reason;
  const handoff = !candidate.tooLarge && !tool.inPlace;
  const inPlace = !candidate.tooLarge && tool.inPlace && actions.openInPlace;
  if (handoff || inPlace) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn';
    button.textContent = `Open in ${tool.name}`;
    button.addEventListener('click', () => {
      if (inPlace) {
        actions.openInPlace!(tool, candidate);
        return;
      }
      const sent = sendHandoff(sessionStore(), PASTE_SOURCE, tool, candidate.handoff);
      if (sent.ok) window.location.assign(sent.href);
      else actions.report(`${tool.name} can't be opened with your paste. ${sent.message}`);
    });
    li.append(button);
  } else {
    // Too large to pass on, or a tool whose input is never stored: a plain link, without the paste.
    const link = document.createElement('a');
    link.className = 'btn';
    link.href = toolHref(tool);
    link.textContent = `Open ${tool.name}`;
    li.append(link);
    note += candidate.tooLarge
      ? '. Too large to pass on: paste it there.'
      : tool.id === 'IDN-01'
        ? '. Paste it there: tokens are never passed between pages.'
        : '. Paste it there: private input is never passed between pages.';
  }
  reason.textContent = note;
  li.append(reason);
  return li;
}

/**
 * The offers for a paste, or null when it is blank (an image, say, or only whitespace).
 * Candidates for tools that aren't in `tools` (not live, or not reading pastes yet) are dropped.
 */
export function offersFor(text: string, tools: ReadonlyMap<string, PasteTool>, actions: PasteActions): PasteOffers | null {
  let detection = detectPaste(text);
  if (detection.kind === 'empty') return null;
  // Only where it can open in place: the Flattener's paste is never passed between pages.
  if (actions.openInPlace) detection = withFlattener(detection, text, tools.get(FLATTENER_ID));
  const items: HTMLLIElement[] = [];
  let tooLarge = 0;
  if (detection.kind === 'match') {
    for (const candidate of detection.candidates) {
      const tool = tools.get(candidate.id);
      if (!tool) continue;
      // These read files only: without a page to open them in place, there is nowhere to paste.
      if (!actions.openInPlace && PASTE_AS_FILE.has(tool.id)) continue;
      if (candidate.tooLarge) tooLarge += 1;
      items.push(offerItem(tool, candidate, actions));
    }
  }
  return { status: pasteStatus(detection, items.length, tooLarge), items };
}

/** The paste catalog a page carries in a data attribute, by tool ID. */
export function readPasteCatalog(json: string | undefined): Map<string, PasteTool> {
  try {
    const tools = JSON.parse(json ?? '[]') as PasteTool[];
    return new Map(tools.map((t) => [t.id, t]));
  } catch {
    return new Map();
  }
}
