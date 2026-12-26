# Security policy

DataOpsKit's core promise is that **your input never leaves your machine**. Anything that breaks that promise is a security issue, and we want to hear about it.

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report it privately through GitHub: **[Report a vulnerability](https://github.com/dataopskit/dataopskit/security/advisories/new)** (the repository's **Security** tab → **Report a vulnerability**). Only the maintainer sees the report, and you can discuss the fix there before anything is public.

If you can't use GitHub, email **security@dataopskit.com**.

Please include:
- what you found and why it matters;
- steps to reproduce, using synthetic data only (never real credentials, tokens or company data);
- the browser and version, and the affected page or tool ID (e.g. `IDN-01`).

This is a side project maintained by one person. Expect an acknowledgement within **7 days** and a plan or fix as soon as practical. We follow coordinated disclosure: please give us up to **90 days**, or until a fix ships, before publishing. We are happy to credit you unless you'd rather stay anonymous.

## Privacy model

The site treats two kinds of traffic differently:

- **Application assets** (page scripts, the DuckDB-WASM worker and `.wasm` files, styles) are same-origin, pinned and content-hashed. Pages may load them lazily, and the service worker serves them from its cache once a page is saved for offline use.
- **Tool processing** runs locally. The site never builds network requests from your inputs or results.

These controls back that up:

- **Content Security Policy.** Every response carries `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types dataopskit-script-url`. No third-party origin is allowed, and no CDN is used. The headers are defined once, in [`apps/site/worker/security-headers.js`](apps/site/worker/security-headers.js), and apply to workers and `.wasm` files as well as pages.
- **Engine network features off.** DuckDB-WASM's HTTP and S3 reads and extension auto-loading are disabled. The extensions it needs are served from the site itself, so a query like `read_parquet('https://…')` can't go out.
- **Automated network check.** Playwright tests record every request while tools run with samples and edge-case inputs. They fail on any request that isn't a same-origin GET for a known asset, or that carries a body or query string. A separate test in a fresh browser profile checks that saved pages work offline.
- **Output rendered as text.** User data is rendered with `textContent` or framework escaping, never `innerHTML`, and Trusted Types is enforced.
- **Limits.** Workers, file size caps, row caps and timeouts keep a hostile file from locking up the page.
- **Preferences and offline files.** The browser remembers theme, layout, favorite and recent tool IDs and offline status. The offline cache contains site assets. Each file must match the SHA-256 listed for that release, or the new copy isn't saved and any earlier copy stays. Use **Offline → Remove offline copy** to keep your preferences or **Clear preferences and offline copy** in the footer to remove both, along with any unread transfer in the same tab.
- **Transfers between pages.** Choosing **Send to** or a paste suggestion can put one value in this tab’s `sessionStorage` under `dok:handoff` (16 KiB including metadata). The [receiving code](packages/core/src/handoff.ts) removes the record on read and rejects values older than 60 seconds. There is no deletion timer. An unread record can remain until it is read, replaced or the tab session ends. The transfer uses neither the URL nor a network request. Files and JWTs are excluded. You can send an individual numeric time claim from the JWT inspector, and the combined records from the API response inspector to the JSON flattener.
- **Shared links.** Input is excluded by default. Where a tool offers the option, including input puts it in the URL fragment after `#`. Anyone with the link can read it, including from browser history. Files and identity or secret tool inputs are excluded.
- **No tracking.** Tools have no analytics. Any site-level counts come from aggregate Cloudflare edge statistics, with no cookies, and never include tool input or output.
- **Cloudflare network error reports.** Cloudflare, which serves the site, adds `NEL` and `Report-To` headers to its responses, set to report failed requests only (`success_fraction` 0). After such a failure (a DNS, connection or TLS error, for example), the browser may send a report to `a.nel.cloudflare.com` with the request URL, the error type and the server address. Browsers remove the `#fragment` from that URL, and shared links keep tool state only in the fragment, so a report never carries tool input. The Content Security Policy does not cover these reports. [Cloudflare Network Error Logging](https://developers.cloudflare.com/network-error-logging/) · [W3C Network Error Logging, "Deliver a network report"](https://w3c.github.io/network-error-logging/#deliver-a-network-report)
- **Decode, not verify.** Identity tools decode tokens and say plainly that they don't verify signatures.

Running in the browser doesn't override your employer's data policy. Check it before using work data.

## Supported versions

There are no numbered releases. Only the latest `main` branch, and the site built from it, receives fixes.

## What we treat as a vulnerability

The threat model assumes **every input is untrusted**: pasted text, dropped files and shared links may be malformed or hostile on purpose.

- **Input leaving the machine:** any request that carries pasted or dropped data, or data derived from it. This includes engine features (for example a DuckDB query reading a remote URL), share links that include input when they should not, and analytics.
- **Script injection:** input rendered as HTML or script (XSS), including through file names, column names, log lines, SQL comments or JSON keys.
- **Content Security Policy bypass:** loading scripts, workers or WASM from another origin, or opening a network path the policy is meant to block.
- **Executing untrusted content:** any path where uploaded Python, shell, Terraform or other code is run instead of parsed, or where SQL runs anywhere other than the sandboxed local engine. That engine is DuckDB-WASM with network access, remote reads and extension auto-loading turned off. Users may explicitly run SQL in SQL Studio. Automatically executing SQL embedded in an imported file or shared link is a vulnerability. That SQL reaching the network, a remote database, or any file the user didn't open in the tool is a vulnerability.
- **Misleading security results:** an identity tool that presents a token, assertion or certificate as *verified* when it only decoded it.
- **Persistence:** storing tokens or files, saving pasted text outside the explicit transfer described above, or reusing a consumed or expired transfer.
- **Supply chain:** compromised or unpinned dependencies, WASM or worker files, or build steps.

## Usually not in scope

- Browser extensions, or a compromised browser or device. These sit outside the page's control.
- A single tab slowing down or running out of memory on a very large file. Please report it as a normal bug, unless it can be triggered remotely, for example through a shared link.
- Incorrect calculations or parsing results that have no security impact. Please open a normal issue.
- Whether your employer allows using browser tools on work data. That is a policy question; DataOpsKit can't decide it for you.

## Scope of future versions

A CLI, an MCP server, a Docker image and a desktop app are planned but don't exist yet. They will have different threat models, for example file-system access, and this policy will be updated before any of them ships.
