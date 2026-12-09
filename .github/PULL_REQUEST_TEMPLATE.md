<!--
Thanks for contributing. Keep each pull request to one tool or one concern, and put the tool ID
in the title (for example "feat(ORC-01): …"). Use synthetic data only: never real credentials,
tokens or company data, here or in fixtures.
-->

Closes #

## What changed


## How I tested it
- [ ] `npm run check` passes locally (typecheck, unit tests, build and Playwright)
- [ ] New or changed logic has fixtures and edge-case tests
- [ ] **Network check:** the tool makes no request built from input, and loads only its own pinned, same-origin files ([privacy model](https://github.com/dataopskit/dataopskit/blob/main/SECURITY.md#privacy-model))

## Limits and what's left
<!-- What this does not handle yet, and any follow-up. Update the tool's "Limits" box if they changed. -->

## Checklist
- [ ] User data is rendered as text (never `innerHTML`), and no user-provided code is run
- [ ] Shared links don't include input by default (identity and secret tools never do)
- [ ] A change visible on the site has a "What's new" entry in `apps/site/src/content/changelog.json` (not needed for tests, tooling or docs)
- [ ] Tool pages follow [docs/tool-layout-guide.md](https://github.com/dataopskit/dataopskit/blob/main/docs/tool-layout-guide.md), including its pre-PR checklist
