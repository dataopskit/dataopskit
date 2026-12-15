// What's new: one JSON file per entry in src/content/changelog/, named after the entry's id, so
// pull requests add a file instead of editing one shared list. Read at build time, never shipped
// as JS. Playwright reads the same files itself (tests/e2e/changelog.spec.ts).
import { sortReleaseNotes, type ReleaseNote } from './release-notes-core.ts';

export * from './release-notes-core.ts';

const files = import.meta.glob<ReleaseNote>('../content/changelog/*.json', { eager: true, import: 'default' });

/** Every entry, newest first. release-notes.test.ts checks each file's name and fields. */
export const releaseNotes: readonly ReleaseNote[] = sortReleaseNotes(Object.values(files));
