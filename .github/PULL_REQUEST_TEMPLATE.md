<!--
Thanks for contributing. Keep each pull request to one tool or one concern, and put the tool ID
in the title (for example "feat(ORC-01): …"). Use synthetic data only: never real credentials,
tokens or company data, here or in fixtures.
-->

Closes #

## What changed


## How I tested it
- [ ] The [local checks that match this change](https://github.com/dataopskit/dataopskit/blob/main/CONTRIBUTING.md#what-to-run-before-you-push) pass: `npm run verify:tool -- <ID>` for one tool, `npm run check` for shared code, CI or several tools
- [ ] New or changed logic has fixtures and edge-case tests
- [ ] **Network check:** the tool makes no request built from input, and loads only its own pinned, same-origin files ([privacy model](https://github.com/dataopskit/dataopskit/blob/main/SECURITY.md#privacy-model))

### For UI changes
<!-- List viewport sizes (including 320 px) and themes checked. Screenshots are optional. -->
- [ ] Checked keyboard access, mobile actions and light and dark themes
- [ ] Checked applicable empty, loading, error, success and stale states

## Limits and what's left
<!-- What this does not handle yet, and any follow-up. Update the tool's "Limits" box if they changed. -->

## Checklist
- [ ] User data is rendered as text (never `innerHTML`), and no user-provided code is run
- [ ] Shared links don't include input by default (identity and secret tools never do)
- [ ] If this adds a tool or a significant capability, or materially corrects results, privacy, reliability or a task, it has a "What's new" entry in `apps/site/src/content/changelog/`, new or added to an unreleased one (not needed for minor visible or internal changes)
- [ ] Tool pages follow [docs/tool-layout-guide.md](https://github.com/dataopskit/dataopskit/blob/main/docs/tool-layout-guide.md), including its pre-PR checklist
