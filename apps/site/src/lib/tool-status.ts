// What a tool's status means to a visitor (#124), from the release checklist in CONTRIBUTING.md and the status rule in AGENTS.md: only tools that
// work and have tests are on the site, as beta or stable. Stable also means the full release checklist
// is done. The status badge (components/StatusBadge.astro) and /about/ both use this text.

/** Short meaning of each public status, written to follow the status word: "beta: works …". */
export const STATUS_NOTES: Readonly<Record<string, string>> = {
  beta: 'works and is tested, but may still change',
  stable: 'tested, and passed the full release checklist',
};

/** The badge's tooltip, e.g. "Beta: works and is tested, but may still change." Empty when unknown. */
export function statusTitle(status: string): string {
  const note = STATUS_NOTES[status];
  return note ? `${status.charAt(0).toUpperCase()}${status.slice(1)}: ${note}.` : '';
}
