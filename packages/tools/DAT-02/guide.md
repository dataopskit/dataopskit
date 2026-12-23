## How to format JSON

1. Paste a JSON document. Select **Try a sample** to load and format a built-in example in one click.
2. Choose pretty print with 2 spaces, 4 spaces or a tab, or choose compact output.
3. Optionally sort object keys recursively. Up to 64 KiB, the result updates as you type; select **Format JSON** to run at once, and for larger documents, which don't format as you type.
4. Inspect the parsed statistics, then **Copy formatted output**. Clear removes this tool's input and result from the page.

## Worked examples

- Pretty print `{"pipeline":"orders","owners":["data","platform"]}` with two spaces to make the object and array easier to scan.
- Compact `{ "enabled": true, "retries": 3 }` to `{"enabled":true,"retries":3}` to remove insignificant whitespace.
- Sort `{"z":{"b":2,"a":1},"a":0}` in compact mode to produce `{"a":0,"z":{"a":1,"b":2}}`. Sorting is lexical by UTF-16 code units, even for numeric-looking keys. Arrays keep their order. This helps text diffs but is not a canonicalization scheme for signatures.

## Strict JSON and gotchas

Your browser's own `JSON.parse` decides whether the document is valid. JSON5, comments, single-quoted strings, trailing commas, `undefined`, `NaN`, and newline-delimited documents are refused. A scalar such as `null`, `true` or `42` is valid JSON too. See [RFC 8259](https://www.rfc-editor.org/rfc/rfc8259).

Numbers are written exactly as they were read: `9007199254740993`, `1.10` and `1e400` keep every digit and their notation. A warning appears when a number's value would change if JavaScript read it with `JSON.parse` and wrote it back with `JSON.stringify`. Other programs that use 64-bit floats may change it too. The warning doesn't cover every rounded number: JavaScript stores `1152921504606847000` as a slightly different value, but writes the same digits back. Quote exact identifiers or monetary values as strings before passing the document on.

When a key is repeated in one object, only its last value is kept, as `JSON.parse` does. A warning names up to three repeated keys and their lines, and the statistics count each key once. Keys otherwise stay in the order you wrote them unless you sort them. String escapes are normalized, so `\u00e9` becomes `é`.

Statistics use UTF-8 byte counts. The root container has depth 1; a scalar root has depth 0. Objects and arrays include the root. Error lines and columns are one-based and measured in UTF-16 code units; the offset is zero-based. Some browsers do not provide a parser location, so it is omitted there.

## Limits and privacy

Up to 4 MiB input, 8 MiB output, 128 container levels and 100,000 parsed values. The browser worker has a five-second deadline and a Cancel control. Output expansion can hit its limit even for small, deeply nested input; try compact mode. The pure logic enforces the byte, depth and value caps; the browser enforces the deadline outside the worker.

There is no JSON Schema validation. If you choose a paste suggestion that opens this tool, the browser stores the text in this tab until the tool reads it. The tool discards transfers older than 60 seconds. Share links exclude JSON by default; explicitly including it puts the text in the URL fragment, visible to anyone who has the link. Opening a link fills the form without running it. Large links are refused by the common 16 KiB state limit.

## Secret warning

A note appears beside **Include my JSON in link** when the text looks like it holds a secret. It never blocks formatting or copying, and the check runs only in this tab. The note names the matched words, not your keys or values. It looks for:

- a key at any depth whose name contains `secret` (so also `client_secret`), `token`, `password`, `passwd`, `api_key` or `apikey`, `authorization`, or `private_key`. Case is ignored, and `-`, `.` or a space may stand in for the underscore;
- text shaped like a JWT: three dot-separated Base64URL parts beginning `eyJ`.

Matching part of a name is deliberate, so `access_token` and `clientSecret` are caught. The price is that harmless names such as `token_count`, `max_tokens` or `secretName` are flagged too. The check does not recognise other credential formats, secrets under neutral names such as `value`, or JSON encoded inside a string, so no warning does not mean a document is safe to share. Text over 16 KiB is not checked because it cannot be put in a link.

## FAQ

**Why does a number have a warning if it didn't change?**
This tool keeps it, but the next program may not. JavaScript reads `9007199254740993` as `9007199254740992`, for example.

**Why did a repeated key disappear?**
Only the last value of a key repeated in one object is kept. The warning shows which key and line to check.

**Does sorting also sort arrays?**
No. Only object keys are sorted; array order is part of the data.

**Can I use this offline?**
Select **Make available offline**, wait for **Ready**, then disconnect. All processing stays on your machine.

## Related tools

Open the [Parquet, CSV & JSON Viewer](/tools/parquet-csv-json-viewer/) to inspect JSON records as a table, or the [JWT Inspector](/tools/jwt-inspector/) to decode JWT JSON without verifying a signature.
