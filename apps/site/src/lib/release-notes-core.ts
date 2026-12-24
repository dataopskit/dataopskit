// The What's new rules without the data, so Playwright, which can't run Vite's import.meta.glob,
// can use them too (tests/e2e/changelog.spec.ts). release-notes.ts re-exports all of it.

export interface ReleaseNote {
  id: string;
  published: string;
  title: string;
  detail: string;
  tools?: string[];
  pullRequests?: number[];
  /**
   * Part of the launch catalog (#124): everything that shipped before the public launch. Its tools
   * are the baseline and never get a New badge; the entry keeps its real date on What's new and in
   * the feed. Leave it off every entry added after launch.
   */
  launch?: boolean;
}

/** Newest first. Entries published in the same second go in `id` order, so file order never matters. */
export function sortReleaseNotes(notes: readonly ReleaseNote[]): ReleaseNote[] {
  return [...notes].sort(
    (a, b) => Date.parse(b.published) - Date.parse(a.published) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** How many of the newest entries What's new shows before its first fold. */
export const RECENT_SHOWN = 10;

/** One month of What's new: the entries that show, then the ones folded behind a native <details>. */
export interface ReleaseMonth {
  /** The UTC month, as "2026-12". */
  id: string;
  /** "December 2026". */
  label: string;
  shown: ReleaseNote[];
  folded: ReleaseNote[];
}

const monthLabel = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** The element ID of a month's heading. release-notes.test.ts checks no entry ID takes one. */
export function monthAnchor(id: string): string {
  return `month-${id}`;
}

/**
 * Groups entries (newest first) by UTC month. The newest month shows its first `shown` entries and
 * folds the rest; every older month folds whole. The feed never uses this, so it stays one list.
 */
export function groupReleaseNotes(notes: readonly ReleaseNote[], shown: number = RECENT_SHOWN): ReleaseMonth[] {
  const months: ReleaseMonth[] = [];
  for (const note of notes) {
    const id = new Date(note.published).toISOString().slice(0, 7);
    let month = months.at(-1);
    if (month?.id !== id) {
      month = { id, label: monthLabel.format(new Date(note.published)), shown: [], folded: [] };
      months.push(month);
    }
    (months.length === 1 && month.shown.length < shown ? month.shown : month.folded).push(note);
  }
  return months;
}

export const CHANGELOG_PATH = '/changelog/';
export const RSS_PATH = '/rss.xml';
const DAY_MS = 86_400_000;

/** Tools first listed in a launch-catalog entry: the baseline that never shows as New. */
export function launchToolIds(notes: readonly ReleaseNote[]): Set<string> {
  return new Set(notes.filter((note) => note.launch).flatMap((note) => note.tools ?? []));
}

/**
 * Tools first added within the last 30 UTC calendar days, leaving out the launch catalog: a tool
 * listed in any launch entry is part of the baseline, even if a later entry mentions it again.
 */
export function newToolIds(notes: readonly ReleaseNote[], buildTime: Date): Set<string> {
  const today = Math.floor(buildTime.getTime() / DAY_MS);
  const baseline = launchToolIds(notes);
  const firstAdded = new Map<string, number>();
  for (const note of notes) {
    const day = Math.floor(Date.parse(note.published) / DAY_MS);
    for (const id of note.tools ?? []) firstAdded.set(id, Math.min(firstAdded.get(id) ?? day, day));
  }
  return new Set(
    [...firstAdded]
      .filter(([id, day]) => !baseline.has(id) && today - day >= 0 && today - day < 30)
      .map(([id]) => id),
  );
}

const escapes: Readonly<Record<string, string>> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
};

function xml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => escapes[character]!);
}

export function releaseFeed(notes: readonly ReleaseNote[], site: URL): string {
  const changelog = new URL(CHANGELOG_PATH, site);
  const self = new URL(RSS_PATH, site);
  const items = notes.map((entry) => {
    const link = xml(new URL(`#${entry.id}`, changelog).href);
    return `    <item>
      <title>${xml(entry.title)}</title>
      <description>${xml(entry.detail)}</description>
      <link>${link}</link>
      <guid>${link}</guid>
      <pubDate>${new Date(entry.published).toUTCString()}</pubDate>
    </item>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>DataOpsKit updates</title>
    <link>${xml(changelog.href)}</link>
    <description>New tools and notable changes in DataOpsKit.</description>
    <atom:link href="${xml(self.href)}" rel="self" type="application/rss+xml" />
${items}
  </channel>
</rss>
`;
}
