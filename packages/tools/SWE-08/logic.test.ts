import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readPages } from './json.ts';
import { formatPath, inspect, LIVE_BYTES, liveSized, MAX_BYTES, nextLink, pageRange, parsePath, type Inspection, type InspectOptions } from './logic.ts';
import { AUTO, GRAPHQL_SAMPLE, swe08Tool } from './tool.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

function run(text: string, options: Partial<InspectOptions> = {}): Inspection & { codes: string[] } {
  const result = inspect({ text }, { ...AUTO, ...options });
  if (!result.ok) throw new Error(result.diagnostics.map((d) => `${d.code}: ${d.message}`).join('\n'));
  return { ...result.output, codes: result.diagnostics.map((d) => d.code) };
}
function failure(text: string) {
  const result = inspect({ text }, AUTO);
  if (result.ok) throw new Error('expected an error');
  return result.diagnostics[0]!;
}
const pages = (...bodies: unknown[]) => bodies.map((body) => JSON.stringify(body)).join('\n');
const next = (out: Inspection) => out.pages.map((page) => page.next.value ?? page.next.state);

describe('fixtures', () => {
  it('reads a paged REST response to its end', () => {
    const out = run(fixture('cursor-pages.txt'));
    expect(out).toMatchObject({ recordsPath: 'data.items', key: 'id', records: 5, distinct: 5, duplicateCount: 0, changeCount: 0, codes: [] });
    expect(out.paging).toEqual({ kind: 'cursor', where: 'next_cursor', computed: false });
    expect(next(out)).toEqual(['c_5002', 'c_5004', 'end']);
    expect(out.pages.map((page) => [page.label, page.records])).toEqual([['page 1', 2], ['page 2', 2], ['page 3', 1]]);
    // Numbers keep their trailing zeros.
    expect(out.ndjson.split('\n')[0]).toBe('{"id":5001,"status":"paid","amount":42.50,"buyer":{"id":71,"country":"DE"}}');
  });

  it('reads a GraphQL connection through edges[].node', () => {
    const out = run(fixture('graphql-connection.txt'));
    expect(out).toMatchObject({ recordsPath: 'data.orders.edges[].node', key: 'id', records: 3, codes: [] });
    expect(out.paging).toEqual({ kind: 'graphql', where: 'data.orders.pageInfo.endCursor', computed: false });
    // The last page still has an endCursor. hasNextPage: false is what ends it.
    expect(next(out)).toEqual(['b3JkZXI6Mg==', 'end']);
    expect(out.recordsPathChoices.map((choice) => choice.path)).toEqual(['data.orders.edges[].node', 'data.orders.edges', '$']);
  });

  it('finds a cursor loop', () => {
    const out = run(fixture('cursor-loop.txt'));
    expect(out.pages.map((page) => page.loopsTo)).toEqual([null, null, 1]);
    expect(out.pages.map((page) => page.repeats)).toEqual([null, null, null]);
    expect(out.codes).toEqual([]);
  });

  it('finds a repeated page whose request ID and key order differ, and does not list its records as duplicates', () => {
    const out = run(fixture('repeated-page.txt'));
    expect(out.pages.map((page) => page.repeats)).toEqual([null, null, 2]);
    expect(out.paging).toEqual({ kind: 'offset', where: 'offset', computed: true });
    expect(next(out)).toEqual(['2', '4', 'end']);
    expect(out).toMatchObject({ records: 6, duplicateCount: 0 });
  });

  it('finds an ID on two pages without rounding large numbers together', () => {
    const out = run(fixture('duplicate-ids.txt'));
    expect(out.duplicates).toEqual([{ key: '9007199254740993', count: 2, pages: [1, 2], identical: false }]);
    expect(out).toMatchObject({ records: 4, distinct: 3 });
    expect(out.paging).toEqual({ kind: 'page', where: 'page', computed: true });
    expect(next(out)).toEqual(['2', 'end']);
  });

  it('finds fields that change type, disappear or are only null on a page', () => {
    const out = run(fixture('drifting-field.txt'));
    expect(out.paging).toEqual({ kind: 'next-url', where: 'next', computed: false });
    expect(out.changes).toEqual([
      { path: 'price', kind: 'type', groups: [{ holds: 'number', pages: [1, 3] }, { holds: 'string', pages: [2] }] },
      // buyer.name is not listed too: its parent is what is missing.
      { path: 'buyer', kind: 'missing', groups: [{ holds: 'object', pages: [1, 2] }, { holds: 'missing', pages: [3] }] },
      { path: 'coupon', kind: 'missing', groups: [{ holds: 'missing', pages: [1, 3] }, { holds: 'string', pages: [2] }] },
      { path: 'note', kind: 'null', groups: [{ holds: 'string', pages: [1, 3] }, { holds: 'null', pages: [2] }] },
    ]);
  });

  it('reads one unpaged response as one record', () => {
    const out = run(fixture('single-response.json'));
    expect(out).toMatchObject({ recordsPath: '$', records: 1, paging: null, codes: [], changeCount: 0 });
    expect(next(out)).toEqual(['unknown']);
    expect(out.recordsPathChoices.map((choice) => choice.path)).toContain('tags');
  });

  it('reads Link headers from curl -i output, with commas inside the URL', () => {
    const out = run(fixture('link-header.txt'));
    expect(out).toMatchObject({ recordsPath: '$', records: 3, key: 'id' });
    expect(out.paging).toEqual({ kind: 'link-header', where: 'Link header', computed: false });
    expect(next(out)).toEqual(['https://api.example.com/repos?page=2&q=a,b', 'end']);
    expect(out.pages.map((page) => page.status)).toEqual([200, 200]);
  });
});

describe('samples', () => {
  it('shows each kind of problem in the REST sample and none in the GraphQL one', () => {
    const rest = run(swe08Tool.sample.input.text);
    expect(rest).toMatchObject({ recordsPath: 'data.items', key: 'id', records: 6, distinct: 5, duplicateCount: 1, changeCount: 2 });
    expect(rest.pages.map((page) => page.loopsTo)).toEqual([null, null, 1]);
    const graphql = run(GRAPHQL_SAMPLE);
    expect(graphql).toMatchObject({ recordsPath: 'data.orders.edges[].node', records: 3, duplicateCount: 0, changeCount: 0, codes: [] });
  });
});

describe('pagination styles', () => {
  const rows = [{ id: 1 }, { id: 2 }];
  const style = (...bodies: unknown[]) => {
    const out = run(pages(...bodies));
    return [out.paging?.kind, out.paging?.where, ...next(out)];
  };
  it.each([
    ['OData', [{ value: rows, '@odata.nextLink': 'https://x.test/o?$skip=2' }, { value: rows.slice(1) }], ['next-url', '["@odata.nextLink"]', 'https://x.test/o?$skip=2', 'end']],
    ['HAL', [{ _embedded: { orders: rows }, _links: { self: { href: '/o' }, next: { href: '/o?page=2' } } }], ['next-url', '_links.next.href', '/o?page=2']],
    ['JSON:API', [{ data: rows, links: { self: '/o', next: '/o?page[after]=2' }, included: [{ id: 'x' }, { id: 'y' }, { id: 'z' }] }], ['next-url', 'links.next', '/o?page[after]=2']],
    ['FHIR bundle', [{ link: [{ relation: 'self', url: '/a' }, { relation: 'next', url: '/b' }], entry: [{ resource: { id: 'p1' } }] }], ['next-url', 'link (rel "next")', '/b']],
    ['nested after cursor', [{ results: rows, paging: { next: { after: '2' } } }, { results: rows.slice(1) }], ['cursor', 'paging.next.after', '2', 'end']],
    ['an empty string as the end', [{ members: rows, response_metadata: { next_cursor: 'dXNlcg==' } }, { members: rows.slice(1), response_metadata: { next_cursor: '' } }], ['cursor', 'response_metadata.next_cursor', 'dXNlcg==', 'end']],
    ['an object as the cursor', [{ Items: rows, LastEvaluatedKey: { pk: { S: 'a' } } }, { Items: rows.slice(1) }], ['cursor', 'LastEvaluatedKey', '{"pk":{"S":"a"}}', 'end']],
    ['continue token', [{ items: rows, metadata: { continue: 'abc' } }, { items: rows, metadata: { continue: '' } }], ['cursor', 'metadata.continue', 'abc', 'end']],
    ['next page number', [{ data: rows, meta: { page: 1, next_page: 2 } }, { data: rows, meta: { page: 2, next_page: null } }], ['page', 'meta.next_page', '2', 'end']],
    ['page with a total beside the list', [{ data: rows, page: 1, per_page: 2, total: 4 }, { data: rows, page: 2, per_page: 2, total: 4 }], ['page', 'page', '2', 'end']],
    ['page with the total one level up', [{ data: rows, total: 4, meta: { page: 2, per_page: 2 } }], ['page', 'meta.page', 'end']],
    ['zero-based page', [{ hits: rows, page: 0, nbPages: 2 }, { hits: rows, page: 1, nbPages: 2 }], ['page', 'page', '1', 'end']],
    ['Spring', [{ content: rows, pageable: { pageNumber: 1, pageSize: 2, offset: 2 }, last: true, number: 1, size: 2, totalPages: 2 }], ['page', 'number', 'end']],
    ['offset and limit', [{ data: rows, offset: 0, limit: 2, total: 3 }, { data: rows, offset: 2, limit: 2, total: 3 }], ['offset', 'offset', '2', 'end']],
    ['startIndex from 1', [{ Resources: rows, startIndex: 1, itemsPerPage: 2, totalResults: 3 }, { Resources: rows, startIndex: 3, itemsPerPage: 2, totalResults: 3 }], ['offset', 'startIndex', '3', 'end']],
    ['a flag and nothing else', [{ data: rows, has_more: true }, { data: rows, has_more: false }], ['flag', 'has_more', 'more', 'end']],
    ['a flag that ends a cursor', [{ data: rows, has_more: false, next_cursor: 'still-here' }], ['cursor', 'next_cursor', 'end']],
    ['null next beside an offset', [{ data: rows, next: null, offset: 0, limit: 2 }], ['next-url', 'next', 'end']],
    ['none', [{ data: rows }], [undefined, undefined, 'unknown']],
  ])('%s', (_, bodies, expected) => {
    expect(style(...bodies)).toEqual(expected);
  });

  it('follows the connection the records come from', () => {
    const info = (endCursor: string) => ({ hasNextPage: true, endCursor });
    const out = run(pages({ data: { tags: { nodes: [], pageInfo: info('T') }, users: { nodes: rows, pageInfo: info('U') } } }));
    expect(out.recordsPath).toBe('data.users.nodes');
    expect(next(out)).toEqual(['U']);
  });

  it('does not take data.orders for part of data.order', () => {
    const out = run(pages({ data: { orders: { next_cursor: 'WRONG' }, order: { items: rows, next_cursor: 'RIGHT' } } }));
    expect(out.recordsPath).toBe('data.order.items');
    expect(next(out)).toEqual(['RIGHT']);
  });

  it('says when a connection has more pages and no cursor', () => {
    const out = run(pages({ data: { users: { nodes: rows, pageInfo: { hasNextPage: true, endCursor: null } } } }));
    expect(out.pages[0]!.next).toEqual({ state: 'more', value: null });
    expect(out.codes).toEqual(['MORE_PAGES']);
  });

  it('does not call a scroll ID that stays the same a loop', () => {
    const body = (hits: unknown[]) => ({ _scroll_id: 'S', hits: { hits } });
    const out = run(pages(body([{ _id: 'a' }]), body([{ _id: 'b' }]), body([])));
    expect(out.paging?.kind).toBe('scroll');
    expect(out.recordsPath).toBe('hits.hits');
    expect(out.pages.map((page) => page.loopsTo)).toEqual([null, null, null]);
    expect(next(out)).toEqual(['S', 'S', 'end']);
  });

  it('ignores paging words inside the records', () => {
    expect(run(pages({ data: [{ id: 1, next_cursor: 'x', page: 4 }] })).paging).toBeNull();
    expect(run(pages({ id: 1, next: 'x', page: 4 })).paging).toBeNull();
  });
});

describe('Link headers (RFC 8288)', () => {
  it('reads rel with or without quotes, in any case, beside other values', () => {
    const header = (value: string) => nextLink([['link', value]]);
    expect(header('<https://x.test/?a=1,2;b>; rel=next')).toBe('https://x.test/?a=1,2;b');
    expect(header('</a>; title="x, rel=next"; rel="prev", </b>; REL="last NEXT"')).toBe('/b');
    expect(header('</a>; rel="prev"')).toBeNull();
    // rel= inside another quoted parameter is text, not the link's relation.
    expect(header('</a>; title="x; rel=next"; rel="prev"')).toBeNull();
    expect(header('</a>; title="x; rel=prev"; rel="next"')).toBe('/a');
    expect(header('</a>; title="a \\"; rel=prev"; rel="next"')).toBe('/a');
    expect(nextLink([['etag', 'x']])).toBeUndefined();
    expect(nextLink([['link', '</a>; rel="prev"'], ['link', '</b>; rel="next"']])).toBe('/b');
  });
});

describe('reading pages', () => {
  const read = (text: string) => readPages(text).map(({ label, status, body }) => [label, status, body === undefined ? 'none' : typeof body]);

  it('splits documents with no separator, with CRLF, and after a byte order mark', () => {
    expect(readPages('\uFEFF{"a":1}{"a":2}\r\n\r\n[3]')).toHaveLength(3);
    expect(read('{\n}\n\n--- two\n{}\n----\n{}')).toEqual([[null, null, 'object'], ['two', null, 'object'], [null, null, 'object']]);
  });

  it('skips redirects and interim responses, and keeps an empty 204', () => {
    const text = 'HTTP/1.1 301 Moved\r\nLocation: /b\r\n\r\nHTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nLink: </c>; rel="next"\r\n\r\n{"a":1}\r\nHTTP/1.1 204 No Content\r\n\r\n';
    expect(read(text)).toEqual([[null, 200, 'object'], [null, 204, 'none']]);
    expect(readPages(text)[0]!.headers).toEqual([['link', '</c>; rel="next"']]);
  });

  it('reads headers pasted without a status line', () => {
    expect(readPages('Link: </b>; rel="next"\n\n[1]')[0]!.headers).toHaveLength(1);
  });

  it('keeps odd keys and reads escapes', () => {
    const body = readPages('{"__proto__":1,"2":0,"1":"\\u00e9\\n\\ud83d\\ude00"}')[0]!.body as Map<string, unknown>;
    expect([...body.keys()]).toEqual(['__proto__', '2', '1']);
    expect(body.get('1')).toBe('é\n😀');
  });

  it('agrees with JSON.parse on what is valid', () => {
    const cases = ['{"a":[1,-0,1.5e+3,true,false,null,"\\/"]}', '[]', '{}', '[1,]', '{"a":1,}', '{a:1}', '[01]', '[1.]', '[.5]', '[+1]', '["\t"]', '["\\x"]', '["\\u12"]', '[NaN]', '[1 2]', '{"a" 1}', '["a]', '[tru]', '[', '{"a":', "['a']", '[1]]'];
    for (const text of cases) {
      let valid = true;
      try {
        JSON.parse(text);
      } catch {
        valid = false;
      }
      expect(inspect({ text }, AUTO).ok, text).toBe(valid);
    }
  });
});

describe('errors', () => {
  it('names the page, line and column of invalid JSON', () => {
    expect(failure('{"a":1}\n--- second\n{\n  "b": 2,\n}')).toMatchObject({ code: 'INVALID_JSON', message: 'Page 2 is not valid JSON at line 5, column 1: unexpected "}".' });
    expect(failure('{"a":').message).toBe('Page 1 is not valid JSON at line 1, column 6: the text ends too early.');
  });
  it('points to the HTTP status when an error page was pasted', () => {
    expect(failure('HTTP/1.1 502 Bad Gateway\ncontent-type: text/html\n\n<html>').message).toContain('It came with HTTP 502');
  });
  it('refuses empty, oversized, deep and endless input', () => {
    expect(failure(' \n').code).toBe('EMPTY_INPUT');
    expect(failure('---\n').code).toBe('EMPTY_INPUT');
    expect(failure('Link: </b>; rel="next"\n').code).toBe('INVALID_JSON');
    expect(failure(`"${'é'.repeat(MAX_BYTES / 2)}"`).code).toBe('INPUT_LIMIT');
    expect(inspect({ text: '['.repeat(128) + ']'.repeat(128) }, AUTO).ok).toBe(true);
    expect(failure('['.repeat(129) + ']'.repeat(129)).code).toBe('DEPTH_LIMIT');
    expect(failure('{}\n'.repeat(501))).toMatchObject({ code: 'PAGE_LIMIT', message: expect.stringContaining('NDJSON') });
    expect(failure(`[${'0,'.repeat(500_000)}0]`).code).toBe('VALUE_LIMIT');
  });
});

describe('correcting the path and key', () => {
  const text = pages({ groups: [{ name: 'a', items: [{ sku: 'x', n: 1 }] }, { name: 'b', items: [{ sku: 'x', n: 2 }] }], 'odd.key': [{ sku: 'z' }] });

  it('follows a path through an outer list and quoted keys', () => {
    expect(run(text, { recordsPath: 'groups[].items[]', key: 'sku' })).toMatchObject({ recordsPath: 'groups[].items', records: 2, duplicateCount: 1 });
    expect(run(text, { recordsPath: '$["odd.key"]' })).toMatchObject({ recordsPath: '["odd.key"]', records: 1 });
    expect(run(text, { recordsPath: '$' })).toMatchObject({ recordsPath: '$', records: 1 });
  });
  it('falls back, and says so, when the path or key is not there', () => {
    expect(run(text, { recordsPath: 'nope' })).toMatchObject({ recordsPath: 'groups', codes: ['PATH_NOT_FOUND'] });
    expect(run(text, { recordsPath: 'a..b' }).codes).toEqual(['PATH_NOT_FOUND']);
    expect(run(text, { key: 'nope' }).codes).toEqual(['KEY_NOT_FOUND']);
  });
  it('compares whole records when asked, and when nothing looks like a key', () => {
    const same = pages({ items: [{ a: 1, b: 2 }] }, { items: [{ b: 2, a: 1 }, { a: 3, b: 4 }] });
    expect(run(same)).toMatchObject({ key: '', duplicateCount: 1, distinct: 2 });
    expect(run(fixture('duplicate-ids.txt'), { key: '' }).duplicateCount).toBe(0);
  });
  it('keeps 1 and "1" apart and counts records with no key', () => {
    expect(run(pages({ items: [{ id: 1 }, { id: '1' }, { id: null }, { x: 1 }] }))).toMatchObject({ key: 'id', duplicateCount: 0, withoutKey: 2, distinct: 2 });
  });
  it('picks the most distinct *_id field when there is no id', () => {
    expect(run(pages({ items: [{ customer_id: 1, order_id: 1 }, { customer_id: 1, order_id: 2 }] })).key).toBe('order_id');
  });
  it('lists the key in use and the detected one past the 200-field cut', () => {
    const wide = { ...Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f${i}`, i])), id: 7 };
    const out = run(pages({ items: [wide] }), { key: 'f250' });
    expect(out).toMatchObject({ key: 'f250', keyDetected: 'id' });
    expect(out.keyChoices).toHaveLength(202);
    expect(out.keyChoices).toEqual(expect.arrayContaining(['f250', 'id']));
  });
  it('round-trips paths', () => {
    for (const path of ['$', 'a', 'a.b[].c', '["a b"].c', 'a["x\\"y"].z', '$[].items', '["$ref"]', '@odata.x']) {
      const steps = parsePath(path);
      expect(steps && formatPath(steps), path).toBe(path);
    }
    for (const path of ['.a', 'a.', 'a[]b', 'a[0]', 'a b', '["x"']) expect(parsePath(path), path).toBeNull();
  });
});

describe('pages that do not fit', () => {
  it('warns about HTTP errors, errors lists and pages without records', () => {
    const out = run(`HTTP/1.1 200 OK\n\n${pages({ data: { items: [{ id: 1 }] }, next_cursor: 'a' })}\nHTTP/1.1 429 Too Many Requests\n\n${pages({ message: 'slow down' })}`);
    expect(out.codes).toEqual(['HTTP_ERROR', 'RECORDS_MISSING']);
    expect(out.pages[1]).toMatchObject({ found: false, records: 0, status: 429 });
    expect(run(pages({ data: { items: [{ id: 1 }] }, errors: [{ message: 'x' }] })).codes).toEqual(['RESPONSE_ERRORS']);
  });
  it('warns when a page after the end follows, and when the last page is not the last', () => {
    expect(run(pages({ items: [{ id: 1 }], next_cursor: null }, { items: [{ id: 2 }], next_cursor: 'b' })).codes).toEqual(['PAGES_AFTER_END', 'MORE_PAGES']);
  });
  it('does not call two empty pages a repeat', () => {
    const out = run(pages({ items: [{ id: 1 }] }, { items: [] }, { items: [] }));
    expect(out.pages.map((page) => page.repeats)).toEqual([null, null, null]);
    expect(out.pages.map((page) => page.found)).toEqual([true, true, true]);
    expect(out.changeCount).toBe(0);
  });
  it('reads an empty GraphQL page as no records, not a missing path', () => {
    const body = (edges: unknown[]) => ({ data: { o: { edges, pageInfo: { hasNextPage: false, endCursor: null } } } });
    const out = run(pages(body([{ node: { id: 1 } }]), body([])));
    expect(out.recordsPath).toBe('data.o.edges[].node');
    expect(out.pages.map((page) => [page.found, page.records])).toEqual([[true, 1], [true, 0]]);
  });
  it('says when NDJSON was probably pasted', () => {
    expect(run('{"id":1}\n{"id":2}').codes).toEqual(['MAYBE_NDJSON']);
  });
  it('stops comparing fields at the limit', () => {
    const wide = Object.fromEntries(Array.from({ length: 1_001 }, (_, i) => [`f${i}`, 1]));
    expect(run(pages({ items: [wide] })).codes).toContain('FIELD_LIMIT');
  });
  it('handles records that are not objects', () => {
    expect(run(pages({ ids: [1, 2, 2] }, { ids: [3] }), { recordsPath: 'ids' })).toMatchObject({ records: 4, key: '', duplicateCount: 1, changeCount: 0, ndjson: '1\n2\n2\n3' });
  });
});

it('runs as you type up to 64 KiB of UTF-8, not 64 Ki characters', () => {
  expect(LIVE_BYTES).toBe(65_536);
  for (const [char, bytes] of [['x', 1], ['é', 2], ['日', 3], ['😀', 4]] as const) {
    const fits = char.repeat(LIVE_BYTES / bytes);
    expect(liveSized(fits), char).toBe(new TextEncoder().encode(fits).byteLength <= LIVE_BYTES);
    expect(liveSized(`${fits}${char}`), char).toBe(false);
  }
  expect(liveSized('日'.repeat(21_845) + 'x')).toBe(true);
  expect(liveSized('日'.repeat(21_845) + 'xx')).toBe(false);
  // 40,008 characters, 80,008 bytes.
  expect(liveSized(JSON.stringify({ n: 'é'.repeat(40_000) }))).toBe(false);
});

it('reads an empty list named after an object member', () => {
  const out = run(pages({ data: { constructor: [], pageInfo: { hasNextPage: false } } }));
  expect(out.recordsPathChoices.map((choice) => choice.path)).toEqual(['data.constructor', '$']);
});

it('writes page ranges', () => {
  expect(pageRange([2])).toBe('page 2');
  expect(pageRange([1, 2])).toBe('pages 1 and 2');
  expect(pageRange([1, 2, 3, 5])).toBe('pages 1–3 and 5');
});

it('reads a large set of pages within the time limit', () => {
  const page = (n: number) => ({ items: Array.from({ length: 1_000 }, (_, i) => ({ id: n * 1_000 + i, name: 'x'.repeat(60), nested: { a: i, b: null } })), next_cursor: `c${n}` });
  const text = pages(...Array.from({ length: 70 }, (_, n) => page(n)));
  const start = performance.now();
  expect(run(text)).toMatchObject({ records: 70_000, duplicateCount: 0, changeCount: 0 });
  expect(performance.now() - start).toBeLessThan(8_000);
});

it('rejects glued JSON primitives like 01 and truefalse while keeping concatenated objects and NDJSON', () => {
  for (const bad of ['01', 'truefalse', 'nullnull', '123true', '0{"a":1}']) {
    expect(() => readPages(bad), bad).toThrow(/not valid JSON/);
    const res = inspect({ text: bad }, AUTO);
    expect(res.ok, bad).toBe(false);
    if (!res.ok) expect(res.diagnostics[0]?.code).toBe('INVALID_JSON');
  }

  expect(readPages('{"a":1}{"a":2}')).toHaveLength(2);
  expect(readPages('[1][2]')).toHaveLength(2);
  expect(readPages('0\n1')).toHaveLength(2);
  expect(readPages('true\nfalse')).toHaveLength(2);
});
