/**
 * SWE-08: reads API responses the user pasted or dropped, finds where the records are and how the
 * endpoint pages, and checks the pages against each other. Pure TypeScript, no DOM. It never builds
 * or sends a request: the next-page values it reports are text.
 */
import type { Diagnostic, ToolResult } from '@dataopskit/core';
import { JsonNumber, readPages, ReadError, type Json, type JsonObject, type RawPage } from './json.ts';

export const MAX_BYTES = 8 * 1024 * 1024;
export const LIVE_BYTES = 64 * 1024;
export const TIMEOUT_MS = 8_000;
export const MAX_FIELDS = 1_000;
/** How many duplicate keys and field changes the result lists. The counts always cover all of them. */
export const MAX_LISTED = 200;
const MAX_LIST_DEPTH = 8;
const MAX_LISTS = 100;
const ROOT = '$';

export interface InspectInput {
  text: string;
}
export interface InspectOptions {
  /** Where the records are, such as `data.items` or `data.orders.edges[].node`. Null detects it. */
  recordsPath: string | null;
  /** The field that identifies a record. Null detects it; an empty string compares whole records. */
  key: string | null;
}

export type PagingKind = 'link-header' | 'graphql' | 'next-url' | 'cursor' | 'page' | 'offset' | 'scroll' | 'flag';

export interface Paging {
  kind: PagingKind;
  /** The field or header it was read from. */
  where: string;
  /** True when the next value is worked out from the current page number or offset. */
  computed: boolean;
}

/** `more`: the response says another page follows, but gives no value for it. */
export type NextPage = { state: 'next'; value: string } | { state: 'end' | 'more' | 'unknown'; value: null };

export interface PageReport {
  number: number;
  label: string | null;
  status: number | null;
  /** False when this page has nothing at the records path. */
  found: boolean;
  records: number;
  /** The response has a non-empty top-level `errors` list, as GraphQL does with HTTP 200. */
  errors: boolean;
  next: NextPage;
  /** The earlier page with exactly the same records. */
  repeats: number | null;
  /** The earlier page that points to the same next page. */
  loopsTo: number | null;
}

export interface PathChoice {
  path: string;
  records: number;
  pages: number;
}

export interface Duplicate {
  key: string;
  count: number;
  pages: number[];
  /** True when every copy of the record is the same. */
  identical: boolean;
}

export interface FieldChange {
  path: string;
  kind: 'type' | 'missing' | 'null';
  /** What the field holds on which pages, such as "string" on 1 and 2, "missing" on 3. */
  groups: { holds: string; pages: number[] }[];
}

export interface Inspection {
  pages: PageReport[];
  recordsPath: string;
  recordsPathDetected: string;
  recordsPathChoices: PathChoice[];
  /** Empty when whole records are compared. */
  key: string;
  keyDetected: string;
  keyChoices: string[];
  paging: Paging | null;
  records: number;
  distinct: number;
  /** Records with no value at the key. They are not checked for duplicates. */
  withoutKey: number;
  duplicates: Duplicate[];
  duplicateCount: number;
  changes: FieldChange[];
  changeCount: number;
  ndjson: string;
  ndjsonBytes: number;
}

type Step = { key: string } | 'each';

const isObject = (value: Json | undefined): value is JsonObject => value instanceof Map;

// ---------------------------------------------------------------------------------------------
// Paths

const PLAIN_KEY = /^[^\s.[\]"$][^\s.[\]"]*$/;

export function formatPath(steps: readonly Step[]): string {
  let out = '';
  for (const step of steps) {
    if (step === 'each') out += out ? '[]' : ROOT + '[]';
    else if (PLAIN_KEY.test(step.key)) out += (out ? '.' : '') + step.key;
    else out += `[${JSON.stringify(step.key)}]`;
  }
  return out || ROOT;
}

/** Reads a path the user typed. Null when it is not one. */
export function parsePath(text: string): Step[] | null {
  const path = text.trim().replace(/^\$\.?/, '');
  const steps: Step[] = [];
  const token = /\[\]|\[("(?:[^"\\]|\\.)*")\]|(\.?)([^\s.[\]"]+)/y;
  while (token.lastIndex < path.length) {
    const first = token.lastIndex === 0;
    const found = token.exec(path);
    if (!found) return null;
    if (found[0] === '[]') steps.push('each');
    else if (found[1]) {
      try {
        steps.push({ key: JSON.parse(found[1]) as string });
      } catch {
        return null;
      }
    } else {
      // A dot between names, and none before the first one.
      if (first === (found[2] === '.')) return null;
      steps.push({ key: found[3]! });
    }
  }
  // `items[]` and `items` name the same records.
  if (steps.at(-1) === 'each') steps.pop();
  return steps;
}

/** The records at a path, or null when the page has nothing there. One object is one record. */
function recordsAt(body: Json | undefined, steps: readonly Step[]): Json[] | null {
  if (body === undefined) return null;
  let values: Json[] = [body];
  let mapped = false;
  for (const step of steps) {
    const next: Json[] = [];
    let found = false;
    for (const value of values) {
      if (step === 'each') {
        if (!Array.isArray(value)) continue;
        found = true;
        for (const item of value) next.push(item);
      } else if (isObject(value) && value.has(step.key)) {
        found = true;
        next.push(value.get(step.key)!);
      }
    }
    // An empty list on the way, as in `edges: []`, is a page with no records.
    if (!found && !(mapped && values.length === 0)) return null;
    mapped ||= step === 'each';
    values = next;
  }
  if (mapped) return values.flatMap((value) => (Array.isArray(value) ? value : [value]));
  const only = values[0]!;
  if (Array.isArray(only)) return only;
  return only === null ? [] : [only];
}

// ---------------------------------------------------------------------------------------------
// Where the records are

/** A name without case, underscores, dashes or prefixes: `@odata.nextLink` is `odatanextlink`. */
const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

const LIST_NAMES = new Set(['data', 'items', 'item', 'results', 'result', 'records', 'value', 'values', 'entries', 'entry', 'rows', 'hits', 'nodes', 'objects', 'resources', 'list', 'content', 'elements', 'documents', 'docs', 'collection', 'member', 'members']);
const SIDE_LISTS = new Set(['errors', 'warnings', 'messages', 'links', 'link', 'included', 'facets', 'aggregations', 'tags', 'labels', 'fields', 'columns', 'headers', 'sort', 'scopes', 'permissions']);
/** Lists whose entries wrap the record: GraphQL connections and FHIR bundles. */
const WRAPPERS: ReadonlyMap<string, string> = new Map([['edges', 'node'], ['entry', 'resource']]);

interface Found {
  steps: Step[];
  score: number;
}

function findLists(body: Json): Found[] {
  const found: Found[] = [];
  const queue: { value: Json; steps: Step[] }[] = [{ value: body, steps: [] }];
  for (let i = 0; i < queue.length && i < 5_000 && found.length < MAX_LISTS; i++) {
    const { value, steps } = queue[i]!;
    if (Array.isArray(value)) {
      const last = steps.at(-1);
      const name = last && last !== 'each' ? plain(last.key) : '';
      const some = value.slice(0, 20);
      const objects = some.length > 0 && some.every((item) => isObject(item) || item === null);
      let score = -4 * steps.length + Math.min(10, 2 * Math.log2(value.length + 1));
      if (steps.length === 0) score += 60;
      if (LIST_NAMES.has(name)) score += 30;
      if (SIDE_LISTS.has(name)) score -= 40;
      if (!some.length) score += 6;
      else score += objects ? 20 : some.some((item) => Array.isArray(item)) ? 0 : -20;
      if (name === 'nodes' && i > 0 && pageInfoBeside(body, steps)) score += 40;
      const inner = WRAPPERS.get(name);
      if (inner && (objects || !some.length) && some.every((item) => item === null || (isObject(item) && item.has(inner)))) {
        if (some.length || pageInfoBeside(body, steps)) found.push({ steps: [...steps, 'each', { key: inner }], score: score + 60 });
      }
      found.push({ steps, score });
    } else if (isObject(value) && steps.length < MAX_LIST_DEPTH) {
      for (const [key, child] of value) {
        if (Array.isArray(child) || isObject(child)) queue.push({ value: child, steps: [...steps, { key }] });
      }
    }
  }
  return found;
}

function pageInfoBeside(body: Json, steps: readonly Step[]): boolean {
  let value: Json | undefined = body;
  for (const step of steps.slice(0, -1)) value = step !== 'each' && isObject(value) ? value.get(step.key) : undefined;
  return isObject(value) && [...value.keys()].some((key) => plain(key) === 'pageinfo');
}

function detectPath(pages: readonly RawPage[]): { steps: Step[]; choices: Step[][] } {
  const scores = new Map<string, Found & { pages: number }>();
  for (const page of pages) {
    if (page.body === undefined) continue;
    for (const { steps, score } of findLists(page.body)) {
      const path = formatPath(steps);
      const known = scores.get(path);
      if (known) {
        known.score += score;
        known.pages++;
      } else scores.set(path, { steps, score, pages: 1 });
    }
  }
  const ranked = [...scores.values()].sort((a, b) => b.score - a.score);
  const choices = ranked.slice(0, MAX_LISTS).map((found) => found.steps);
  if (!scores.has(ROOT)) choices.push([]);
  // With no list that looks like records, each response is one record.
  return { steps: ranked[0] && ranked[0].score > 0 ? ranked[0].steps : [], choices };
}

// ---------------------------------------------------------------------------------------------
// How it pages

const URL_NAMES = new Set(['nexturl', 'nextlink', 'odatanextlink', 'nextpageurl', 'nextpageuri', 'nextpagelink', 'nextrecordsurl', 'nexturi', 'nexthref']);
const CURSOR_NAMES = new Set(['nextcursor', 'nextpagecursor', 'nextpagetoken', 'nexttoken', 'nextcontinuationtoken', 'continuationtoken', 'continuation', 'nextmarker', 'nextkey', 'nextpagekey', 'nextpageid', 'nextstartkey', 'lastevaluatedkey', 'endcursor', 'continue']);
const MORE_NAMES = new Set(['hasmore', 'hasnext', 'hasnextpage', 'moreresults', 'moreitemsinresponse', 'morepages', 'istruncated']);
/** A boolean with one of these names is true on the final page (Spring, Jira). */
const FINAL_NAMES = new Set(['last', 'islast', 'lastpage', 'islastpage']);
const PAGE_NAMES = new Set(['page', 'pagenumber', 'currentpage', 'pageindex', 'pageno', 'pagenum']);
const LAST_PAGE_NAMES = new Set(['totalpages', 'lastpage', 'pagecount', 'numpages', 'nbpages', 'pages', 'pagestotal']);
const OFFSET_NAMES = new Set(['offset', 'currentoffset', 'skip', 'startat', 'startindex', 'start', 'from']);
const SIZE_NAMES = new Set(['limit', 'pagesize', 'perpage', 'maxresults', 'itemsperpage', 'size', 'take']);
const TOTAL_NAMES = new Set(['total', 'totalcount', 'totalresults', 'totalrecords', 'totalitems', 'totalsize', 'totalelements', 'totalhits', 'numfound']);

/** How far a signal can be trusted, best first. A value the API gives beats one worked out here. */
const RANK = { 'link-header': 0, graphql: 1, 'next-url': 2, cursor: 3, page: 4, offset: 4, scroll: 5 } as const;
const COMPUTED = 6;
const WEAK_CURSOR = 8;
const FLAG = 9;

interface Signal {
  where: string;
  kind: PagingKind;
  rank: number;
  computed: boolean;
  next: NextPage;
  /** True when it sits in the same object as the records list, or above it. */
  near: boolean;
}

interface Field {
  steps: { key: string }[];
  name: string;
  value: Json;
}

const END: NextPage = { state: 'end', value: null };
const MORE: NextPage = { state: 'more', value: null };
const nextOf = (value: string | null): NextPage => (value === null ? END : { state: 'next', value });

function whole(value: Json | undefined): number | null {
  const text = value instanceof JsonNumber ? value.raw : typeof value === 'string' ? value : '';
  return /^\d{1,15}$/.test(text) ? Number(text) : null;
}

/** A value that names the next page, or null for the ways APIs say there is none. */
function token(value: Json): string | null {
  if (value === null || typeof value === 'boolean' || value === '') return null;
  if (typeof value === 'string') return value;
  if (value instanceof JsonNumber) return value.raw;
  if (isObject(value)) return value.size ? canonical(value) : null;
  return null;
}

const looksLikeUrl = (value: string) => /^(?:https?:\/\/|\/|\?)/i.test(value);

/**
 * The target of rel="next" in a Link header (RFC 8288): undefined without a Link header, null when
 * the header has no next link. A comma or semicolon may sit inside <...> or quotes.
 */
export function nextLink(headers: readonly (readonly [string, string])[]): string | null | undefined {
  let seen = false;
  for (const [name, value] of headers) {
    if (name !== 'link') continue;
    seen = true;
    for (const [, target, params] of value.matchAll(/<([^>]*)>((?:[^,"]|"(?:[^"\\]|\\.)*")*)/g)) {
      // Whole parameters at a time, so a quoted title that says "; rel=next" is not read as one.
      const rel = [...params!.matchAll(/;\s*([^\s=;,"]+)(?:\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;,"]*)))?/g)].find(([, name]) => name!.toLowerCase() === 'rel');
      if ((rel?.[2] ?? rel?.[3] ?? '').toLowerCase().split(/\s+/).includes('next')) return target!;
    }
  }
  return seen ? null : undefined;
}

/** True when a formatted path is `outer` or inside it. `data.orders` is not inside `data.order`. */
const within = (path: string, outer: string) => outer === ROOT || path === outer || path.startsWith(`${outer}.`) || path.startsWith(`${outer}[`);

/** Every single value outside the records: the response's own fields. */
function envelope(body: Json | undefined, path: string): { fields: Field[]; links: Field[] } {
  const fields: Field[] = [];
  const links: Field[] = [];
  const queue: { value: Json; steps: { key: string }[] }[] = body === undefined ? [] : [{ value: body, steps: [] }];
  for (let i = 0; i < queue.length && i < 1_000; i++) {
    const { value, steps } = queue[i]!;
    if (!isObject(value) || formatPath(steps) === path) continue;
    for (const [key, child] of value) {
      const next = [...steps, { key }];
      const name = plain(key);
      if (Array.isArray(child)) {
        if (name === 'links' || name === 'link') links.push({ steps: next, name, value: child });
      } else if (isObject(child) && !CURSOR_NAMES.has(name)) {
        if (next.length < 6) queue.push({ value: child, steps: next });
      } else fields.push({ steps: next, name, value: child });
    }
  }
  return { fields, links };
}

function signals(page: RawPage, path: string, container: string, recordCount: number, zeroBased: boolean): Signal[] {
  const out: Signal[] = [];
  const add = (where: string, kind: PagingKind, rank: number, computed: boolean, next: NextPage, near = true) =>
    out.push({ where, kind, rank, computed, next, near });

  const link = nextLink(page.headers);
  if (link !== undefined) add('Link header', 'link-header', RANK['link-header'], false, nextOf(link));

  const { fields, links } = envelope(page.body, path);
  for (const { steps, value } of links) {
    const next = (value as Json[]).find((item): item is JsonObject => isObject(item) && [item.get('rel'), item.get('relation')].includes('next'));
    const target = next?.get('href') ?? next?.get('url') ?? null;
    add(`${formatPath(steps)} (rel "next")`, 'next-url', RANK['next-url'], false, nextOf(token(target)));
  }

  const groups = new Map<string, Field[]>();
  for (const field of fields) {
    const parent = formatPath(field.steps.slice(0, -1));
    const group = groups.get(parent);
    if (group) group.push(field);
    else groups.set(parent, [field]);
  }

  let more: boolean | null = null;
  let moreWhere = '';
  for (const [parent, group] of groups) {
    const pick = (names: ReadonlySet<string>) => group.find((field) => names.has(field.name));
    const near = within(container, parent) || within(parent, container);
    const flag = pick(MORE_NAMES);
    const endCursor = group.find((field) => field.name === 'endcursor');
    if (endCursor && flag && typeof flag.value === 'boolean') {
      const cursor = token(endCursor.value);
      const next = !flag.value ? END : cursor === null ? MORE : nextOf(cursor);
      // A response can hold several connections: the one the records come from wins.
      add(formatPath(endCursor.steps), 'graphql', RANK.graphql, false, next, within(parent, container));
      continue;
    }
    if (flag && typeof flag.value === 'boolean' && more === null) {
      more = flag.value;
      moreWhere = formatPath(flag.steps);
    }
    const final = pick(FINAL_NAMES);
    if (final && typeof final.value === 'boolean' && more === null) {
      more = !final.value;
      moreWhere = formatPath(final.steps);
    }

    for (const field of group) {
      const { steps, value } = field;
      const above = steps.at(-2) ? plain(steps.at(-2)!.key) : '';
      // links.next.href and paging.next.url: the name that matters is the parent's.
      const name = (field.name === 'href' || field.name === 'url' || field.name === 'link') && above ? above : field.name;
      const where = formatPath(steps);
      const text = token(value);
      const digits = whole(value) !== null;
      const explicit = (kind: 'next-url' | 'cursor' | 'page' | 'offset') => add(where, kind, RANK[kind], false, nextOf(text), near);
      if (name === 'next' || name === 'nextpage' || URL_NAMES.has(name)) {
        explicit(text !== null && looksLikeUrl(text) ? 'next-url' : name === 'nextpage' && (digits || text === null) ? 'page' : text === null || URL_NAMES.has(name) ? 'next-url' : 'cursor');
      } else if (name === 'nextoffset') explicit('offset');
      else if (name === 'nextpagenumber') explicit('page');
      else if (CURSOR_NAMES.has(name) || (name === 'after' && (above === 'next' || above === 'data' || steps.length === 1))) explicit('cursor');
      else if (name === 'scrollid' && text !== null) add(where, 'scroll', RANK.scroll, false, recordCount ? nextOf(text) : END, near);
      else if (name === 'cursor' && typeof value !== 'boolean') add(where, 'cursor', WEAK_CURSOR, false, nextOf(text), near);
    }

    // The total often sits one level above or below the page number.
    const numberFor = (names: ReadonlySet<string>) => whole((pick(names) ?? fields.find((field) => names.has(field.name)))?.value);
    const size = numberFor(SIZE_NAMES);
    const total = numberFor(TOTAL_NAMES);
    const last = numberFor(LAST_PAGE_NAMES) ?? (total !== null && size ? Math.ceil(total / size) : null);
    const current = pick(PAGE_NAMES) ?? (last === null ? undefined : group.find((field) => field.name === 'number'));
    const pageNumber = whole(current?.value);
    if (current && pageNumber !== null) {
      const done = last === null ? recordCount === 0 : pageNumber >= last - (zeroBased ? 1 : 0);
      add(formatPath(current.steps), 'page', COMPUTED, true, done ? END : nextOf(String(pageNumber + 1)), near);
    }
    const start = pick(OFFSET_NAMES);
    const offset = whole(start?.value);
    // "from" and "start" are also ordinary words: they count only beside a size or a total.
    if (start && offset !== null && (size !== null || total !== null || start.name === 'offset')) {
      const next = offset + (size || recordCount);
      const first = start.name === 'startindex' ? 1 : 0;
      const done = recordCount === 0 || (total !== null && next - first >= total);
      add(formatPath(start.steps), 'offset', COMPUTED + 1, true, done ? END : nextOf(String(next)), near);
    }
  }

  if (more !== null) {
    if (!more) for (const signal of out) if (signal.kind !== 'link-header' && signal.kind !== 'graphql') signal.next = END;
    add(moreWhere, 'flag', FLAG, false, more ? MORE : END);
  }
  return out;
}

/** Page numbers that start at 0: Spring's `number`, Algolia's `nbPages`, or any page that says 0. */
function startsAtZero(pages: readonly RawPage[], path: string): boolean {
  return pages.some((page) => {
    const { fields } = envelope(page.body, path);
    return fields.some((field) => field.name === 'nbpages' || (PAGE_NAMES.has(field.name) && whole(field.value) === 0))
      || (fields.some((field) => field.name === 'number' && whole(field.value) !== null) && fields.some((field) => field.name === 'totalpages'));
  });
}

/** One way of paging for the whole endpoint, with each page's next value read that way. */
function detectPaging(pages: readonly RawPage[], steps: readonly Step[], counts: readonly number[]): { paging: Paging | null; next: NextPage[] } {
  const path = formatPath(steps);
  const each = steps.indexOf('each');
  const container = formatPath((each < 0 ? steps : steps.slice(0, each)).slice(0, -1));
  const zeroBased = startsAtZero(pages, path);
  const perPage = pages.map((page, i) => signals(page, path, container, counts[i]!, zeroBased));

  const byPlace = new Map<string, { best: Signal; live: boolean; pages: number }>();
  for (const list of perPage) {
    for (const signal of list) {
      const live = signal.next.state !== 'end';
      const known = byPlace.get(signal.where);
      if (!known) byPlace.set(signal.where, { best: signal, live, pages: 1 });
      else {
        known.pages++;
        // A null on the last page doesn't say whether the field holds a URL or a cursor.
        if (live && !known.live) {
          known.best = signal;
          known.live = true;
        }
      }
    }
  }
  const order = (a: { best: Signal; live: boolean; pages: number }, b: typeof a) =>
    Number(b.best.rank < COMPUTED) - Number(a.best.rank < COMPUTED)
    || Number(b.live) - Number(a.live)
    || a.best.rank - b.best.rank
    || Number(b.best.near) - Number(a.best.near)
    || b.pages - a.pages;
  const chosen = [...byPlace.values()].sort(order)[0]?.best;
  if (!chosen) return { paging: null, next: pages.map(() => ({ state: 'unknown', value: null })) };
  return {
    paging: { kind: chosen.kind, where: chosen.where, computed: chosen.computed },
    next: perPage.map((list) => list.find((signal) => signal.where === chosen.where)?.next ?? END),
  };
}

// ---------------------------------------------------------------------------------------------
// Comparing pages

/** Compact JSON with numbers as they were written. */
export function compact(value: Json): string {
  if (value instanceof JsonNumber) return value.raw;
  if (Array.isArray(value)) return `[${value.map(compact).join(',')}]`;
  if (isObject(value)) return `{${[...value].map(([key, child]) => `${JSON.stringify(key)}:${compact(child)}`).join(',')}}`;
  return JSON.stringify(value);
}

/** The same text for the same record, whatever order its keys are in. */
function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value)) {
    const keys = [...value.keys()].sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value.get(key)!)}`).join(',')}}`;
  }
  return compact(value);
}

const TYPES = ['object', 'array', 'string', 'number', 'boolean', 'null'] as const;
const OBJECT = 1;
const NULL = 32;
const SCALAR = 4 | 8;

function typeBit(value: Json): number {
  if (value === null) return NULL;
  if (value instanceof JsonNumber) return 8;
  if (Array.isArray(value)) return 2;
  if (isObject(value)) return OBJECT;
  return typeof value === 'string' ? 4 : 16;
}

/** One field across all records, with a bit set of the types it has on each page. */
interface FieldNode {
  path: string;
  steps: { key: string }[];
  children: Map<string, FieldNode>;
  types: number[];
  records: number;
}

function readFields(pages: readonly Json[][]): { root: FieldNode; all: FieldNode[]; truncated: boolean } {
  const node = (steps: { key: string }[]): FieldNode => ({ path: formatPath(steps), steps, children: new Map(), types: pages.map(() => 0), records: 0 });
  const root = node([]);
  const all: FieldNode[] = [];
  let truncated = false;
  const visit = (value: Json, at: FieldNode, page: number) => {
    at.types[page]! |= typeBit(value);
    at.records++;
    if (!isObject(value)) return;
    for (const [key, child] of value) {
      let next = at.children.get(key);
      if (!next) {
        if (all.length >= MAX_FIELDS) {
          truncated = true;
          continue;
        }
        next = node([...at.steps, { key }]);
        at.children.set(key, next);
        all.push(next);
      }
      visit(child, next, page);
    }
  };
  pages.forEach((records, page) => records.forEach((record) => visit(record, root, page)));
  return { root, all, truncated };
}

function fieldChanges(root: FieldNode): FieldChange[] {
  const changes: FieldChange[] = [];
  const check = (parent: FieldNode) => {
    // A field can only be missing where its parent is an object, so a missing parent is listed once.
    const pages = parent.types.flatMap((types, page) => (types & OBJECT ? [page] : []));
    for (const field of parent.children.values()) {
      let union = 0;
      let missing = false;
      let onlyNull = false;
      const holds = new Map<string, number[]>();
      for (const page of pages) {
        const types = field.types[page]!;
        union |= types;
        missing ||= types === 0;
        onlyNull ||= types === NULL;
        const names = types === 0 ? 'missing' : TYPES.filter((_, bit) => types & (1 << bit)).join(' or ');
        const same = holds.get(names);
        if (same) same.push(page + 1);
        else holds.set(names, [page + 1]);
      }
      const real = union & ~NULL;
      const kind = real & (real - 1) ? 'type' : missing ? 'missing' : onlyNull && real ? 'null' : null;
      if (kind) changes.push({ path: field.path, kind, groups: [...holds].map(([what, on]) => ({ holds: what, pages: on })) });
      check(field);
    }
  };
  check(root);
  const order = { type: 0, missing: 1, null: 2 };
  return changes.sort((a, b) => order[a.kind] - order[b.kind]);
}

function valueAt(record: Json, steps: readonly { key: string }[]): Json | undefined {
  let value: Json | undefined = record;
  for (const { key } of steps) value = isObject(value) ? value.get(key) : undefined;
  return value;
}

/** "1" and 1 are different keys. */
const keyText = (value: Json) => (typeof value === 'string' ? JSON.stringify(value) : compact(value));

const KEY_NAMES = new Set(['id', 'uuid', 'guid', 'key', 'pk', 'sysid', 'objectid', 'gid']);

function detectKey(fields: readonly FieldNode[], records: readonly Json[]): string {
  const union = (field: FieldNode) => field.types.reduce((all, types) => all | types, 0);
  const usable = fields.filter((field) => (union(field) & ~(SCALAR | NULL)) === 0 && union(field) & SCALAR && field.records * 2 >= records.length);
  const top = usable.filter((field) => field.steps.length === 1);
  const exact = top.find((field) => field.path === 'id' || field.path === '_id') ?? top.find((field) => KEY_NAMES.has(plain(field.path)));
  if (exact) return exact.path;
  let best = '';
  let most = 0;
  for (const field of top) {
    if (!/(?:_id|Id|ID|_key|Key|_uuid|Uuid)$/.test(field.steps[0]!.key)) continue;
    const distinct = new Set(records.map((record) => keyText(valueAt(record, field.steps) ?? null))).size;
    if (distinct > most) {
      best = field.path;
      most = distinct;
    }
  }
  return best || (usable.find((field) => field.steps.length === 2 && plain(field.steps[1]!.key) === 'id')?.path ?? '');
}

// ---------------------------------------------------------------------------------------------

const list = new Intl.ListFormat('en', { type: 'conjunction' });

/** "page 2", "pages 1–3 and 5". */
export function pageRange(numbers: readonly number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < numbers.length; i++) {
    const start = i;
    while (numbers[i + 1] === numbers[i]! + 1) i++;
    if (i - start > 1) parts.push(`${numbers[start]}–${numbers[i]}`);
    else parts.push(...numbers.slice(start, i + 1).map(String));
  }
  const shown = parts.length > 8 ? [...parts.slice(0, 7), 'others'] : parts;
  return `page${numbers.length === 1 ? '' : 's'} ${list.format(shown)}`;
}

const error = (code: string, message: string): { ok: false; diagnostics: Diagnostic[] } => ({ ok: false, diagnostics: [{ level: 'error', code, message }] });

export function tooLarge(text: string): boolean {
  return text.length > MAX_BYTES || (text.length * 3 > MAX_BYTES && new TextEncoder().encode(text).byteLength > MAX_BYTES);
}

/** Small enough to run as you type, in UTF-8 bytes. Text has at least as many bytes as UTF-16 units, so long text is never encoded. */
export const liveSized = (text: string) => text.length <= LIVE_BYTES && new TextEncoder().encode(text).byteLength <= LIVE_BYTES;

export function inspect({ text }: InspectInput, options: InspectOptions): ToolResult<Inspection> {
  if (tooLarge(text)) return error('INPUT_LIMIT', 'The responses are larger than 8 MiB together. Use fewer pages: a few are enough to see how an endpoint behaves.');
  let raw: RawPage[];
  try {
    raw = readPages(text);
  } catch (failure) {
    if (failure instanceof ReadError) return error(failure.code, failure.message);
    throw failure;
  }
  if (!raw.length) return error('EMPTY_INPUT', 'Paste at least one JSON response.');

  const diagnostics: Diagnostic[] = [];
  const warn = (code: string, message: string) => void diagnostics.push({ level: 'warning', code, message });

  const detected = detectPath(raw);
  let steps = detected.steps;
  if (options.recordsPath !== null) {
    const wanted = parsePath(options.recordsPath);
    if (wanted && raw.some((page) => recordsAt(page.body, wanted) !== null)) steps = wanted;
    else warn('PATH_NOT_FOUND', `Nothing is at “${options.recordsPath}” on any page. Showing ${formatPath(steps)} instead.`);
  }
  const recordsPath = formatPath(steps);
  const choices = detected.choices.some((choice) => formatPath(choice) === recordsPath) ? detected.choices : [steps, ...detected.choices];

  const perPage = raw.map((page) => recordsAt(page.body, steps));
  const lists = perPage.map((records) => records ?? []);
  const records = lists.flat();
  const { paging, next } = detectPaging(raw, steps, lists.map((page) => page.length));

  // Repeated pages: the same records in the same order. The rest of the response can differ, since
  // a request ID or timestamp changes on every call.
  const seenPages = new Map<string, number>();
  const repeats = lists.map((page, i) => {
    if (!page.length) return null;
    const same = page.map(canonical).join('\n');
    const first = seenPages.get(same);
    if (first === undefined) seenPages.set(same, i + 1);
    return first ?? null;
  });

  // A next value that came up before sends an extract back to a page it has read. A scroll ID is
  // meant to stay the same, and a flag has no value to compare.
  const seenNext = new Map<string, number>();
  const loops = next.map((page, i) => {
    if (page.state !== 'next' || paging?.kind === 'scroll') return null;
    const first = seenNext.get(page.value);
    if (first === undefined) seenNext.set(page.value, i + 1);
    return first ?? null;
  });

  const { root, all, truncated } = readFields(lists);
  const keyFields = all.filter((field) => field.types.some((types) => types & SCALAR));
  const keyDetected = detectKey(all, records);
  let key = keyDetected;
  if (options.key !== null) {
    if (options.key === '' || keyFields.some((field) => field.path === options.key)) key = options.key;
    else warn('KEY_NOT_FOUND', `No record has a text or number at “${options.key}”. Comparing ${key ? `on ${key}` : 'whole records'} instead.`);
  }
  const keySteps = key ? all.find((field) => field.path === key)!.steps : null;

  // Pages that repeat a whole page are reported as that, not again as a duplicate per record.
  const groups = new Map<string, { record: Json; page: number }[]>();
  let withoutKey = 0;
  lists.forEach((page, i) => {
    if (repeats[i] !== null) return;
    for (const record of page) {
      const value = keySteps ? valueAt(record, keySteps) : record;
      if (value === undefined || (keySteps && value === null)) {
        withoutKey++;
        continue;
      }
      const id = keySteps ? keyText(value) : canonical(record);
      const group = groups.get(id);
      if (group) group.push({ record, page: i + 1 });
      else groups.set(id, [{ record, page: i + 1 }]);
    }
  });
  const duplicated = [...groups].filter(([, group]) => group.length > 1);
  const duplicates = duplicated.slice(0, MAX_LISTED).map(([id, group]): Duplicate => ({
    key: id,
    count: group.length,
    pages: [...new Set(group.map((entry) => entry.page))],
    identical: new Set(group.map((entry) => canonical(entry.record))).size === 1,
  }));

  const pages = raw.map((page, i): PageReport => {
    const errors = isObject(page.body) ? page.body.get('errors') : undefined;
    return {
      number: i + 1,
      label: page.label,
      status: page.status,
      found: perPage[i] !== null,
      records: lists[i]!.length,
      errors: Array.isArray(errors) && errors.length > 0,
      next: next[i]!,
      repeats: repeats[i]!,
      loopsTo: loops[i]!,
    };
  });
  const on = (test: (page: PageReport) => boolean) => pages.filter(test).map((page) => page.number);

  const failed = on((page) => page.status !== null && page.status >= 400);
  if (failed.length) warn('HTTP_ERROR', `An HTTP error status came with ${pageRange(failed)}. An extract should stop or retry there, not read it as a page.`);
  const withErrors = on((page) => page.errors);
  if (withErrors.length) warn('RESPONSE_ERRORS', `There is an errors list on ${pageRange(withErrors)}, so its data may be partial. GraphQL servers can send this with HTTP 200.`);
  const absent = on((page) => !page.found);
  if (absent.length) warn('RECORDS_MISSING', `Nothing is at ${recordsPath} on ${pageRange(absent)}. Counted as 0 records.`);
  const early = on((page) => page.found && page.next.state === 'end' && page.number < pages.length);
  if (paging && early.length) warn('PAGES_AFTER_END', `More pages come after ${pageRange(early)}, which should be the end. Check the order, and that every page is from the same request.`);
  const last = pages.at(-1)!;
  // A loop says its own thing: following it gives no new records.
  if (last.loopsTo === null && (last.next.state === 'more' || (last.next.state === 'next' && paging?.kind !== 'scroll'))) {
    warn('MORE_PAGES', `Page ${last.number} points to another page, so these are not all the records.`);
  }
  if (truncated) warn('FIELD_LIMIT', `The records have more than ${MAX_FIELDS.toLocaleString('en-US')} different fields. Only the first ones were compared. Objects keyed by an ID can cause this.`);
  if (raw.length > 1 && !paging && !steps.length && raw.every((page) => isObject(page.body) && page.status === null && !page.headers.length && page.label === null)) {
    warn('MAYBE_NDJSON', `Each of the ${raw.length} JSON documents is read as one page with one record. If this is NDJSON, it has no pages to compare.`);
  }

  const changes = fieldChanges(root);
  const ndjson = records.map(compact).join('\n');
  return {
    ok: true,
    diagnostics,
    output: {
      pages,
      recordsPath,
      recordsPathDetected: formatPath(detected.steps),
      recordsPathChoices: choices.map((choice) => {
        const found = raw.map((page) => recordsAt(page.body, choice));
        return { path: formatPath(choice), records: found.reduce((sum, page) => sum + (page?.length ?? 0), 0), pages: found.filter((page) => page !== null).length };
      }),
      key,
      keyDetected,
      // The key in use and the detected one are always listed, so the list can show them.
      keyChoices: keyFields.filter((field, i) => i < MAX_LISTED || field.path === key || field.path === keyDetected).map((field) => field.path),
      paging,
      records: records.length,
      distinct: groups.size,
      withoutKey,
      duplicates,
      duplicateCount: duplicated.length,
      changes: changes.slice(0, MAX_LISTED),
      changeCount: changes.length,
      ndjson,
      ndjsonBytes: new TextEncoder().encode(ndjson).byteLength,
    },
  };
}
