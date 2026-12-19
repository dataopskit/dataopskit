// Loaded first, so its z.config({ jitless: true }) runs before the schemas below are built:
// Zod otherwise probes `new Function` while building an object schema, which the CSP blocks.
import '@dataopskit/core';
import { z } from 'zod';
import type { ToolDef } from '@dataopskit/core';
import { inspect, MAX_BYTES, TIMEOUT_MS, type InspectInput, type Inspection, type InspectOptions } from './logic.ts';

/** Three pages with one problem of each kind: a shared ID, a changed type and a cursor that loops. */
const REST_SAMPLE = `--- page 1
{
  "data": { "items": [
    { "id": 5001, "status": "paid", "amount": 42.50, "buyer": { "id": 71, "country": "DE" } },
    { "id": 5002, "status": "open", "amount": 18.00, "buyer": { "id": 72, "country": "FR" } },
    { "id": 5003, "status": "open", "amount": 7.25, "buyer": { "id": 73, "country": "DE" } }
  ] },
  "next_cursor": "c_5003"
}
--- page 2
{
  "data": { "items": [
    { "id": 5003, "status": "paid", "amount": 7.25, "buyer": { "id": 73, "country": "DE" } },
    { "id": 5004, "status": "paid", "amount": 99.00, "buyer": { "id": 71, "country": "DE" }, "coupon": "JUNE" }
  ] },
  "next_cursor": "c_5004"
}
--- page 3
{
  "data": { "items": [
    { "id": 5005, "status": "open", "amount": "12.00", "buyer": { "id": 74, "country": "ES" } }
  ] },
  "next_cursor": "c_5003"
}`;

/** Two pages of a GraphQL connection, read to the end. */
export const GRAPHQL_SAMPLE = `--- first: 2
{
  "data": { "orders": {
    "edges": [
      { "cursor": "b3JkZXI6MQ==", "node": { "id": "order-1", "total": "42.50", "currency": "EUR" } },
      { "cursor": "b3JkZXI6Mg==", "node": { "id": "order-2", "total": "18.00", "currency": "EUR" } }
    ],
    "pageInfo": { "hasNextPage": true, "endCursor": "b3JkZXI6Mg==" }
  } }
}
--- first: 2, after: b3JkZXI6Mg==
{
  "data": { "orders": {
    "edges": [
      { "cursor": "b3JkZXI6Mw==", "node": { "id": "order-3", "total": "7.25", "currency": "USD" } }
    ],
    "pageInfo": { "hasNextPage": false, "endCursor": "b3JkZXI6Mw==" }
  } }
}`;

export const AUTO: InspectOptions = { recordsPath: null, key: null };

export const swe08Tool: ToolDef<InspectInput, InspectOptions, Inspection> = {
  id: 'SWE-08',
  slug: 'api-response-inspector',
  name: 'API Response and Pagination Inspector',
  summary: 'Paste pages of a REST or GraphQL API response to find its records and pagination, and catch repeated pages, cursor loops and duplicate IDs.',
  keywords: ['pagination', 'next cursor', 'api pages', 'rest api', 'graphql connection', 'link header', 'duplicate ids', 'cursor loop', 'json response', 'api extract'],
  category: 'software',
  roles: ['D', 'S', 'P'],
  inputs: ['Text', 'File'],
  outputs: ['Table', 'JSON'],
  network: 'assets-only',
  shareInput: 'never',
  status: 'beta',
  inputSchema: z.object({ text: z.string() }),
  optionsSchema: z.object({ recordsPath: z.string().nullable(), key: z.string().nullable() }),
  limits: {
    maxInputBytes: MAX_BYTES,
    timeoutMs: TIMEOUT_MS,
    notes: [
      'It reads responses you paste or open. It never calls an API, so it can’t fetch the next page or test a request.',
      'The records path, key and pagination style are guesses from your samples. Check them, and correct the path or key if they are wrong.',
      'Checks cover only the pages you give it, in the order you give them. A clean result says nothing about pages it hasn’t seen.',
      'UTF-8 JSON up to 8 MiB in total, 500 pages, 500,000 values and 128 nested levels. Each run stops after 8 seconds. XML, CSV and HAR files are not read.',
      'Duplicates are matched on one field or the whole record. Fields inside arrays are not compared between pages.',
    ],
  },
  sample: { label: 'Three pages of orders', input: { text: REST_SAMPLE }, options: AUTO },
  related: ['DAT-05', 'DAT-02', 'SQL-07'],
  async run(input, options) {
    return inspect(input, options);
  },
};
