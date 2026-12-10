/**
 * Paste anywhere (issue #7): which live tools the home page and Quick-Open offer for a pasted
 * snippet, and what they say about it. Detection itself is @dataopskit/core/detect-text; this file
 * only decides which of its candidates can be opened here, and how. Built into each page as data,
 * so the paste scripts load no tool code.
 */
import type { PasteDetection } from '@dataopskit/core/detect-text';
import type { ToolDef } from '@dataopskit/core';

/**
 * Tools whose own page reads a paste through the sessionStorage hand-off (takeHandoff), fills its
 * form and waits for the user, with a #state= link winning over it. paste-offers.test.ts checks that
 * each one's UI calls takeHandoff.
 */
export const PASTE_RECEIVERS: ReadonlySet<string> = new Set(['DAT-02', 'NET-01', 'NET-02', 'NET-03', 'ORC-01', 'ORC-02', 'ORC-03', 'ORC-04', 'SQL-04']);

/**
 * Tools whose input is never put in browser storage (shareInput "never"): the home page opens
 * them in place with the paste, as it does a dropped file. Elsewhere they are offered as a plain
 * link to the tool, without the paste.
 */
export const PASTE_IN_PLACE: ReadonlySet<string> = new Set(['IDN-01']);

export interface PasteTool {
  id: string;
  name: string;
  slug: string;
  /** True when the paste is never passed to the tool's page, only opened in place on Home. */
  inPlace: boolean;
}

/** The live tools a paste can open, in registry order. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function pasteCatalog(tools: readonly ToolDef<any, any, any>[]): PasteTool[] {
  return tools.flatMap((t) => {
    const inPlace = PASTE_IN_PLACE.has(t.id);
    if (!inPlace && !PASTE_RECEIVERS.has(t.id)) return [];
    // A tool that never shares its input must never get it through storage either.
    if (!inPlace && t.shareInput === 'never') return [];
    return [{ id: t.id, name: t.name, slug: t.slug, inPlace }];
  });
}

/** What the tools here read, for the message when a paste matches none of them. */
export const PASTE_KINDS_TEXT = 'a JWT, cron expression, Unix time, ISO 8601 time, IP address or CIDR, JSON or SQL';

/** The status line for a paste, given how many tools it can be opened in. Never repeats the paste. */
export function pasteStatus(d: PasteDetection, offered: number, tooLarge: number): string {
  if (d.kind !== 'match' || offered === 0) {
    return `No tool here recognizes that paste. Try ${PASTE_KINDS_TEXT}.`;
  }
  if (tooLarge === offered) {
    return `Pasted text: ${d.label}. It is too large to pass on, so open the tool and paste it there.`;
  }
  return `Pasted text: ${d.label}. Open it in ${offered === 1 ? 'the tool' : 'a tool'} below; nothing runs until you run it there.`;
}
