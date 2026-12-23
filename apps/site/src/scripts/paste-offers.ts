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
import { detectPaste, PASTE_SOURCE, type PasteCandidate, type PasteKind } from '@dataopskit/core/detect-text';
import { sendHandoff, sessionStore } from '@dataopskit/core/handoff';
import { FLATTENER_ID } from '../lib/home-drop.ts';
import { exceedsToolLimit, PASTE_AS_FILE, pasteStatus, tooLargeNote, withFlattener, withHomeJwt, withLargeTable, type PasteTool } from '../lib/paste-offers.ts';

export interface PasteOffers {
  /** For the status line: what the paste looks like and what to do next. */
  status: string;
  /** One item per tool, best first. Empty when no tool here reads the paste. */
  items: HTMLLIElement[];
}

export interface PasteActions {
  /** Opens an in-place tool with the paste; absent where there is nowhere to open it (Quick-Open). */
  openInPlace?: (tool: PasteTool, candidate: PasteCandidate, rawText: string, snippet: PasteKind) => void;
  /** Says why a tool could not be opened, such as session storage being blocked. */
  report: (message: string) => void;
}

function toolHref(tool: PasteTool): string {
  return `/tools/${tool.slug}/`;
}

function offerItem(
  tool: PasteTool,
  candidate: PasteCandidate,
  actions: PasteActions,
  isTooLarge: boolean,
  overToolLimit: boolean,
  rawText: string,
  snippet: PasteKind,
): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'paste-offer';
  li.dataset.toolId = tool.id;
  const reason = document.createElement('span');
  reason.className = 'paste-offer-reason';
  let note = candidate.reason;
  const inPlace = !isTooLarge && tool.inPlace && Boolean(actions.openInPlace);
  const handoff = !isTooLarge && !inPlace && (!tool.inPlace || Boolean(tool.handoff));
  if (handoff || inPlace) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn';
    button.textContent = `Open in ${tool.name}`;
    button.addEventListener('click', () => {
      if (inPlace) {
        actions.openInPlace!(tool, candidate, rawText, snippet);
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
    note += isTooLarge
      ? tooLargeNote(tool, { overToolLimit, inQuickOpen: !actions.openInPlace })
      : tool.id === 'IDN-01'
        ? '. Paste it there: tokens are never passed between pages.'
        : '. Paste it there: private input is never passed between pages.';
  }
  reason.textContent = note;
  li.append(reason);
  return li;
}

function csvHomeOfferItem(): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'paste-offer';
  const link = document.createElement('a');
  link.className = 'btn';
  link.href = '/';
  link.textContent = 'Go to home page';
  const reason = document.createElement('span');
  reason.className = 'paste-offer-reason';
  reason.textContent = 'CSV can be pasted on the home page, or opened as a file in a CSV tool.';
  li.append(link, reason);
  return li;
}

/**
 * The offers for a paste, or null when it is blank (an image, say, or only whitespace).
 * Candidates for tools that aren't in `tools` (not live, or not reading pastes yet) are dropped.
 */
export function offersFor(text: string, tools: ReadonlyMap<string, PasteTool>, actions: PasteActions): PasteOffers | null {
  let detection = detectPaste(text);
  if (detection.kind === 'empty') return null;
  // Large TSV pastes (> 16 KiB) are recognised on both Home (in-place up to 256 KiB) and Quick-Open.
  detection = withLargeTable(detection, text, tools.get('DAT-20'));
  // Only where it can open in place: the Flattener's and JWT Inspector's pastes are never passed between pages.
  if (actions.openInPlace) {
    detection = withHomeJwt(detection, text, tools.get('IDN-01'));
    detection = withFlattener(detection, text, tools.get(FLATTENER_ID));
  }
  const items: HTMLLIElement[] = [];
  let tooLarge = 0;
  let skippedFileOnly = false;
  let overLimitTool: PasteTool | undefined;
  let quickOpenHomeHint = false;
  if (detection.kind === 'match') {
    for (const candidate of detection.candidates) {
      const tool = tools.get(candidate.id);
      if (!tool) continue;
      // These read files only: without a page to open them in place, there is nowhere to paste.
      if (!actions.openInPlace && PASTE_AS_FILE.has(tool.id)) {
        skippedFileOnly = true;
        continue;
      }
      const overToolLimit = tool.inPlace ? exceedsToolLimit(text, tool.maxInputBytes) : false;
      // In-place tools on Home use their own input limit, not the 16 KiB cross-page hand-off cap (#217).
      const isTooLarge =
        tool.inPlace && actions.openInPlace
          ? overToolLimit
          : candidate.tooLarge || overToolLimit;
      if (isTooLarge) {
        tooLarge += 1;
        if (overToolLimit && tool.maxInputBytes !== undefined && !overLimitTool) overLimitTool = tool;
        if (!actions.openInPlace && !overToolLimit && tool.id === 'DAT-20') quickOpenHomeHint = true;
      }
      items.push(offerItem(tool, candidate, actions, isTooLarge, overToolLimit, text, detection.snippet));
    }
    if (items.length === 0 && skippedFileOnly && detection.snippet === 'csv') {
      items.push(csvHomeOfferItem());
      return { status: pasteStatus(detection, 0, 0, { csvHomeOnly: true }), items };
    }
  }
  return {
    status: pasteStatus(detection, items.length, tooLarge, {
      ...(overLimitTool ? { overLimitBytes: overLimitTool.maxInputBytes, overLimitTool: overLimitTool.name } : {}),
      ...(quickOpenHomeHint ? { quickOpenHomeHint: true } : {}),
    }),
    items,
  };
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
