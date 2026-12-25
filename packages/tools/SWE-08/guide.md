## How to use

1. Fetch two or three pages of one endpoint with your usual client and paste the responses one after another in the order you fetched them, or open or drop files (with one or more pages in each). For an API that pages with a `Link` header, paste the headers too (`curl -i` prints them above the body).
2. Check **Records path** and **Key for duplicates**. Both are guesses from your samples; pick another one from the list, or choose **Another path…** and type it.
3. Read the **Pages** table for the next-page value on each page, then review any duplicate keys or records and changed fields.
4. Click **Download NDJSON** or **Copy NDJSON** for the combined records, or **Send to JSON Flattener** for up to 16 KiB of pasted or sample records (file records stay out of session storage, so open the downloaded NDJSON in [JSON Flattener](/tools/json-flattener/) instead). For a `CREATE TABLE` statement, download the NDJSON and open it in [Schema to DDL](/tools/schema-to-ddl/).

The tool never calls an API, so a token in your request never comes near it. Responses can hold customer data or signed URLs. They stay in this tab, and this tool makes no share links.

## Worked examples

**A cursor that loops.** The sample has three pages of orders with the records in `data.items` and a `next_cursor` on each. Page 3 points to `c_5003`, the same next page as page 1, so an extract that follows it never ends. Order 5003 is on pages 1 and 2 with two different statuses. `amount` is a number on pages 1 and 2 and a string on page 3, and `coupon` appears on page 2 only.

**A GraphQL connection.** In the GraphQL sample, the records path is `data.orders.edges[].node` and the next value is `pageInfo.endCursor`. Page 2 still has an `endCursor`, but `hasNextPage` is `false`, so it is the end.

**An offset the server ignores.** Three pages with `"limit": 2, "total": 6` and offsets 0, 2 and 4 look complete: six records. If page 3 has the same records as page 2, the tool marks it **Same records as page 2**, even when its request ID or key order differs.

## Gotchas

- **How an API says "no more" varies.** GitHub [leaves out the `Link` header](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api) when everything fits on one page. Slack sends an [empty, null or missing `next_cursor`](https://docs.slack.dev/apis/web-api/pagination/), and warns that a short page is not the end. Stripe sends [`has_more`](https://docs.stripe.com/api/pagination) and no cursor: you pass the last object's ID as `starting_after`.
- **`Link` headers can hold several links.** [RFC 8288](https://www.rfc-editor.org/rfc/rfc8288#section-3) separates them with commas, and a URL can contain commas too. Read the one whose `rel` is `next`; don't split on commas or take the first.
- **In GraphQL, `hasNextPage` ends the loop, not `endCursor`.** The [cursor connections spec](https://relay.dev/graphql/connections.htm#sec-undefined.PageInfo) defines `endCursor` as the cursor of the last edge on the page, so the final page has one too.
- **HTTP 200 can still be a partial GraphQL response.** The spec lets a response carry [`errors` beside `data`](https://spec.graphql.org/October2021/#sec-Response-Format). The tool notes pages that have an errors list.
- **Offsets move when the data does.** If a row is added or deleted before your position while you read, a later page can repeat a record or skip one. A repeat shows here as a duplicate key. A skipped record doesn't show, so compare counts with the source.
- **Elasticsearch scroll IDs are not page cursors.** The ID [may or may not change](https://www.elastic.co/guide/en/elasticsearch/reference/current/paginate-search-results.html) between requests, so the tool doesn't call a repeated one a loop.
- **Optional fields look like drift.** A field that few records have can be missing from a whole page by chance. Check the API's schema before you call it a change. Objects keyed by an ID list every ID as a field that changes.
- **Page numbers and offsets are worked out.** When a response gives only its own page number or offset, the next value is that number plus 1, or plus the page size. The column heading says **worked out**.

## FAQ

**Can it fetch the next page for me?**
No. It reads only what you paste or open, and has no field for a URL or token. Get the pages with curl, your API client or your extract's logs.

**How are pages told apart?**
Each complete JSON document is one page, so you can paste them back to back. A line that starts with `---` can separate pages and name them. An array of responses, such as `jq -s` output, is read as one page: paste the responses themselves.

**What counts as a repeated page?**
A page with exactly the same records, in the same order, as an earlier one. The rest of the response can differ, and so can the order of keys in a record. Empty pages don't count.

**What counts as a cursor loop?**
A page that points to the same next page as an earlier page. An extract that follows it goes back to pages it has already read.

**Are large IDs compared exactly?**
Yes. Numbers are compared and exported as they were written, so two 19-digit IDs that differ in the last digit stay different. The number `1` and the text `"1"` are different keys.

**Why can't I send records straight to Schema to DDL?**
That tool opens files only, and its input is never put in browser storage, which is how values move between tools here. Download the NDJSON and open it there.
