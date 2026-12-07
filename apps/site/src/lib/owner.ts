// Who built DataOpsKit, for the About page and the footer byline (#63).
// A `null` bio or link URL is left out of the page.

export interface OwnerLink {
  label: string;
  url: string | null;
}

export const OWNER: { name: string; bio: string | null; links: OwnerLink[] } = {
  name: 'Buvan',
  /** One or two sentences in your own words, for example your role and what you work on. Null hides it. */
  bio: null,
  links: [
    { label: 'LinkedIn', url: null },
    { label: 'Blog', url: null },
    { label: 'SQL Crack', url: 'https://sqlcrack.com/' },
  ],
};

export const REPO_URL = 'https://github.com/dataopskit/dataopskit';

/** Only the links the owner has filled in. */
export function ownerLinks(): Array<{ label: string; url: string }> {
  return OWNER.links.flatMap((l) => (l.url ? [{ label: l.label, url: l.url }] : []));
}
