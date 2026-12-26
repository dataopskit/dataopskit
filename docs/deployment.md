# Deployment (owner only)

The site is one Cloudflare Worker with static assets (`apps/site/wrangler.jsonc`). It is served only at the `dataopskit.com` Custom Domain: `workers_dev` and `preview_urls` are off, so there is no `*.workers.dev` copy. There is no deploy workflow yet; the owner deploys from a clean checkout of `main`.

In the release PR, first edit the release's new ["What's new" entries](../apps/site/src/content/changelog/) as a whole: group related ones, drop minor ones and check that each says what changed for the visitor. Don't delete, rename or merge released entries, because links and feed readers use their `id`. Then set the new entries' `published` times to the release time. The changelog, the RSS feed and the New badges use that time.

Then, from that checkout:

```bash
npm ci && npm run check
```

```bash
cd apps/site && npx wrangler login && npx wrangler deploy
```

- `npm run check` builds `apps/site/dist` (pages, `_headers`, the offline manifest and the DuckDB files) and tests it; `wrangler deploy` uploads that folder and the Worker. Don't deploy a `dist` from `npm run dev`.
- The first deploy creates the Custom Domain's DNS record and certificate. The `dataopskit.com` zone must be on the same Cloudflare account, and the apex must not already have a CNAME record.
- After deploying, check the live headers: `curl -sI https://dataopskit.com/tools/jwt-inspector/` and `curl -sI https://dataopskit.com/no-such-page/` (status 404) should both show the [security headers](../apps/site/worker/security-headers.js), including `Strict-Transport-Security`.
- Keep two zone settings in the Cloudflare dashboard as they are. Cloudflare's defaults can change either one:
  - **Speed → Real user monitoring: disabled.** When it's on, Cloudflare injects its Web Analytics beacon (`static.cloudflareinsights.com`) into every HTML page a browser requests. The CSP blocks it, so each page logs a console error. The local preview doesn't run through Cloudflare, so the tests can't catch this. Check in a real browser: the page should load no script from another origin. `curl` alone isn't enough, because Cloudflare only injects into requests that look like a browser's.
  - **SSL/TLS → Edge Certificates → Always Use HTTPS: on.** Plain HTTP requests then get a 301 redirect to HTTPS.
- To deploy from GitHub Actions later, the owner creates a Cloudflare API token with the "Edit Cloudflare Workers" template, adds it as the `CLOUDFLARE_API_TOKEN` repository secret (plus `CLOUDFLARE_ACCOUNT_ID`), and adds a workflow that runs `npm run check` and then `wrangler deploy`. Contributors never need these.

## Verify and roll back

Record the deployed commit with `git rev-parse HEAD` and keep the last verified revision handy. After checking the headers above, open the [SQL Studio sample](https://dataopskit.com/tools/sql-studio/#sample) in a fresh browser profile. Confirm the editor waits for **Run**, then run the query and open **Chart**. Save an offline copy, wait for **Ready** and reload offline.

If a release breaks a core journey, return to the repository root and create a separate checkout of the last verified commit. Replace `KNOWN_GOOD_SHA` with its recorded hash.

```bash
git worktree add --detach ../dataopskit-rollback KNOWN_GOOD_SHA
cd ../dataopskit-rollback
npm ci && npm run check
```

Only after the checks pass, repeat the deployment command from that checkout and verify the live site again. For a browser with a saved copy, reconnect and choose **Offline → Update offline copy** if offered. Record the restored revision and the failing steps for the fix.

## Edge analytics and search indexing

1. After the first deployment, open the live homepage and sitemap index over HTTPS. Confirm that the index and the sitemaps it lists return XML. Use the production hostname. [DataOpsKit sitemap index](https://dataopskit.com/sitemap-index.xml)
2. In Cloudflare, select the `dataopskit.com` zone and use aggregate **Page views** under Analytics → HTTP Traffic. Page views count successful HTML responses, so they should be used for the launch baseline. The Free dashboard documents request totals rather than a Page views panel. If the panel lacks Page views, check whether the zone exposes `sum.pageViews` through the GraphQL Analytics API and use only that aggregate. Keep the baseline unset if the metric is unavailable. The privacy disclosure lives on [the About page](https://dataopskit.com/about/). [Cloudflare zone analytics](https://developers.cloudflare.com/analytics/account-and-zone-analytics/zone-analytics/) · [Cloudflare GraphQL examples](https://developers.cloudflare.com/analytics/graphql-api/migration-guides/zone-analytics/)
3. Add `dataopskit.com` as a Domain property in Google Search Console. Add the TXT record shown by Google to the zone apex and verify the property. Submit the live sitemap index from the Sitemaps report and check that Google can read it. [Google domain verification](https://support.google.com/webmasters/answer/9008080#domain_name_provider) · [Google Sitemaps report](https://support.google.com/webmasters/answer/7451001)
4. Add `https://dataopskit.com/` in Bing Webmaster Tools. Verify it using Bing’s DNS CNAME, keeping the verification CNAME DNS-only with flattening off. Submit the same sitemap index and check its status in Bing. [Bing site verification](https://www.bing.com/webmasters/help/add-and-verify-site-12184f8b) · [Bing sitemap submission](https://www2.bing.com/webmasters/help/sitemaps-3b5cf6ed) · [Cloudflare CNAME verification](https://developers.cloudflare.com/dns/manage-dns-records/troubleshooting/cname-domain-verification/)

The site’s measurements use Cloudflare edge counts. Search verification uses DNS, and the app keeps the existing CSP and browser code.

## Manual UX release checklist

Use synthetic data in the Worker preview. Repeat the privacy and offline checks on the live site after deployment.

- [ ] Search for `json` and `unix`. Check that Enter opens the first suggestion and the first card agrees.
- [ ] Open the SQL Studio sample from the homepage. Confirm the query waits for Run, then check the table and chart.
- [ ] Format valid JSON and then break it. Check that the previous output is clearly marked and cannot be copied as current.
- [ ] At 375 × 812, check that the main action is easy to reach. At 320 px wide, check for horizontal page scrolling.
- [ ] Check labels, results and errors in light and dark themes.
- [ ] Use only the keyboard to find a tool, load a sample, run it and copy output. Check focus at each step.
- [ ] In DevTools, confirm that requests stay on the site and carry no input. Save an offline copy, wait for Ready and retry a sample offline.
- [ ] Check the [README](../README.md) links and compare its screenshot with the current sample.
