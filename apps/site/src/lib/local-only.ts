// "Verify local-only" (#129): sorts the page's Resource Timing entries into requests to other sites
// and files from this site, so the privacy strip can show both. Pure: no DOM, no network.

export type AssetKind = 'script' | 'style' | 'font' | 'wasm' | 'image' | 'data' | 'other';

/** The one field of a PerformanceResourceTiming entry this reads. */
export interface ResourceEntry {
  name: string;
}

export interface AssetGroup {
  kind: AssetKind;
  label: string;
  /** Distinct paths, without query or fragment, in first-seen order. */
  paths: string[];
}

export interface LocalOnlyReport {
  /** http(s) requests to any origin but this one, counted per origin. */
  external: Array<{ origin: string; count: number }>;
  externalCount: number;
  /** Distinct files from this origin, grouped by kind in a fixed order. */
  sameOrigin: AssetGroup[];
  sameOriginCount: number;
  /** Entries with another scheme (browser extensions, blob:, data:): not network requests of this site. */
  otherSchemes: number;
}

const KIND_ORDER: ReadonlyArray<[AssetKind, string]> = [
  ['script', 'Scripts'],
  ['style', 'Stylesheets'],
  ['font', 'Fonts'],
  ['wasm', 'WebAssembly'],
  ['image', 'Images'],
  ['data', 'Data files'],
  ['other', 'Other files'],
];

export function assetKind(pathname: string): AssetKind {
  const ext = /\.([a-z0-9]+)$/i.exec(pathname)?.[1]?.toLowerCase() ?? '';
  if (ext === 'js' || ext === 'mjs') return 'script';
  if (ext === 'css') return 'style';
  if (ext === 'woff2' || ext === 'woff' || ext === 'ttf' || ext === 'otf') return 'font';
  if (ext === 'wasm') return 'wasm';
  if (['png', 'webp', 'avif', 'jpg', 'jpeg', 'gif', 'svg', 'ico'].includes(ext)) return 'image';
  if (ext === 'json' || ext === 'webmanifest' || ext === 'xml') return 'data';
  return 'other';
}

export function classifyResources(entries: readonly ResourceEntry[], origin: string): LocalOnlyReport {
  const external = new Map<string, number>();
  const groups = new Map<AssetKind, Set<string>>();
  let otherSchemes = 0;

  for (const entry of entries) {
    let url: URL;
    try {
      url = new URL(entry.name);
    } catch {
      otherSchemes += 1;
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      otherSchemes += 1;
    } else if (url.origin !== origin) {
      external.set(url.origin, (external.get(url.origin) ?? 0) + 1);
    } else {
      const kind = assetKind(url.pathname);
      const paths = groups.get(kind) ?? new Set<string>();
      paths.add(url.pathname);
      groups.set(kind, paths);
    }
  }

  const sameOrigin = KIND_ORDER.filter(([kind]) => groups.has(kind)).map(([kind, label]) => ({
    kind,
    label,
    paths: [...groups.get(kind)!],
  }));
  return {
    external: [...external].map(([o, count]) => ({ origin: o, count })),
    externalCount: [...external.values()].reduce((a, b) => a + b, 0),
    sameOrigin,
    sameOriginCount: sameOrigin.reduce((sum, g) => sum + g.paths.length, 0),
    otherSchemes,
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The one-line verdict shown above the file list. */
export function headline(report: LocalOnlyReport): string {
  const external =
    report.externalCount === 0
      ? '0 requests to other sites'
      : `${plural(report.externalCount, 'request')} to other sites`;
  const files = `${plural(report.sameOriginCount, 'file')} from this site`;
  return `${external}. ${files}.`;
}

/** A short "Scripts 12 · Stylesheets 3" summary of the groups. */
export function groupSummary(report: LocalOnlyReport): string {
  return report.sameOrigin.map((g) => `${g.label} ${g.paths.length}`).join(' · ');
}
