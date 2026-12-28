# Tool layout guide

How a DataOpsKit tool page is laid out, so tools built by different people and agents look and
behave alike (issue #127). It describes what the live tools already do. When a tool does it
differently, follow this guide in new work, and fix the old tool only in that tool's own PR.

The [privacy model](../SECURITY.md#privacy-model) and the [release checklist](../CONTRIBUTING.md#release-checklist) still decide what may ship. This
guide covers layout and markup.

## 1. What the page gives you

`apps/site/src/layouts/ToolLayout.astro` renders, in this order:

1. Breadcrumb, then the `<h1>` with the tool name, its status badge, the "Local only" pill and the star.
2. The tool itself (your `ui.tsx`), inside a section named "<tool name> workbench".
3. The privacy strip with "How to verify".
   The pill and the strip make the promise for every tool, so don't repeat "stays in this browser" or
   "never uploaded" in drop areas, hints, summaries, messages or Limits. Do say what a share link
   contains and what is kept in memory or stored.
4. **Limits**, from `limits.notes` in `tool.ts`. Don't repeat them in the UI.
5. Your `guide.md`, then Related tools (the tool's own `related` list of one to four live tools, checked by `tool-contract.test.ts`, with a link to the full catalog), then the feedback links.

Your UI starts below an `<h1>`, so its top headings are `<h2>`.

A workbench with wide tables or graphs can pass `fullWidth` to `ToolLayout` (issue #8). The page
then shows a **Full width** button beside the star, on screens 1,200 px wide or more. When it is on,
only the workbench section (`.tool-workbench-section`) widens past the 1,120 px column; the title, Limits
and guide keep it. The choice is a UI preference saved under `dataopskit:full-width`, applied before
the first paint by `header-boot.js`, and cleared with the other local preferences. It is never input.

## 2. Inputs

- Wrap each input in `.field-group`, with a `<label className="field-label" htmlFor=…>`. Generate
  ids with `useId()`. No placeholder-only labels.
- Put examples and format notes in a `.field-hint` under the input, not in the label.
- Use `.text-input` (`.text-input mono` for code, timestamps and addresses). Turn off
  `autoComplete` and `spellCheck` for code-like input.
- For tools with an explicit Run action only, clear the old result and message when input changes. A field that only changes how a finished result is read keeps it and updates that part at once, with a polite `role="status"` announcement (SWE-04's **Expected hash**). For [live results](#live-results), mark retained output as updating or stale and disable copying and sending it.

### Local files

Use [FilePicker](../packages/ui/src/file-picker.tsx) from `@dataopskit/ui`. Give it a short, unique
`label` (for example, “Left document” and “Right document”) and a `hint` with formats and limits.
Use `accept` to guide the system chooser. Validate both chosen and dropped files in the same
`onFiles` callback. Check counts and byte limits before reading, and use fatal UTF-8 decoding
for UTF-8 text. Report refusals through the tool's visible alert, including `onReject` messages.

| Mode | Button | Drop |
|---|---|---|
| `single` (default) | Choose a file | One file |
| `multiple` | Choose files | One or more files |
| `folder` | Choose folder | Directory roots passed to `onFolders` |
| `files-and-folder` | Choose files and Choose folder | Individual files only |

The buttons are plain by default, because the run button is the main one. Pass `primary` only while
a file is what the tool needs next (see [One main button](#one-main-button)). Pass **Try a sample**
(and any sibling sample button) in `actions` so it sits beside the file button, visible without
scrolling on laptops and phones. `tests/e2e/sample-button-placement.spec.ts` checks this at 1366×768
and 390×844.

A chosen folder passes files with `webkitRelativePath` to `onFiles`. For a dropped folder,
walk the entries in `onFolders` within the tool's limits. When a larger panel also accepts
drops, spread `useFileDrop(options).dropProps` on it. A nested picker handles its own drop once.

Pass accepted names and byte sizes as `selection` (an array of `{ name, size }`). Keep the old
selection on refusal, clear it on Clear, sample or manual replacement, and ignore late reads
after input changes. Keep file data, metadata and paths out of links, storage and requests.
Test keyboard selection and reselection, drop, refusal and long names at 320 px in both themes
and forced colors. Keep the picker outside other buttons and labels.

## 3. Actions

One `.button-row` under the inputs, in this order:

| Button | Class | Notes |
|---|---|---|
| The run action, named for what it does ("Convert epoch", "Calculate"), without "locally": the Local only pill says that | `btn btn-primary`, `type="submit"` | Runs at once when selected. Heavy tools run only then; small tools also run as you type (see Live results). A page opened with no link or hand-off may show the sample already run, as a manual run so no live run follows. NET-01 and ORC-03 do, as do CLD-03, DAT-21, IDN-01, NET-02, NET-03, OBS-03, ORC-04, ORC-14, SQL-12, SQL-13, SQL-24, SWE-01, SWE-07, SWE-08 and DAT-02 (which waits for its worker). |
| **Try a sample** | `btn` | Fills the inputs from `tool.sample` and runs it. In tools with a `FilePicker`, group it beside the file button (via `FilePicker`'s `actions` prop) so it is visible without scrolling; in text-only tools, keep it in the bottom `.button-row`. Where a tool offers two samples, name each clearly (**Try a REST sample** and **Try a GraphQL sample** in SWE-08; **Try a CSV sample** in the file viewer tools) and list the primary sample button in `tests/e2e/harness/tool-samples.ts`. SQL Studio (SQL-04) has **Load sample data**, which loads without running SQL. |
| **Clear** | `btn` | Empties input and result, and unticks "Include input in link". Always stays in the bottom `.button-row` beside the run action. |

- Undo brings back what **Try a sample** or **Clear** replaced. Call `replaceFieldText(id, text)` from
  `@dataopskit/core/replace-field-text` for each text field, first in the click handler, then set the
  state as usual. It covers up to 128 KiB of text, because a larger edit freezes Chrome. The history is
  the browser's own, in memory only: never keep an earlier input anywhere else. List the tool in
  `tests/e2e/replace-undo.spec.ts`. Settings (lists, checkboxes, short numbers) aren't covered.
- Multi-line inputs also run on **Ctrl+Enter** or **⌘+Enter**. End the button row with `RunShortcut`
  from `@dataopskit/ui`, which shows the right key for the device, so hints don't repeat it.
- While the built-in sample is loaded, show **Sample data** beside the field's label (`LabelRow`) or the
  file's name (`FilePicker`'s `sample` prop, or `SampleBadge`). Work it out by comparing what is on screen
  with the sample, so an edit, Clear, a file or undo is enough. `tests/e2e/sample-badge.spec.ts` checks
  every tool, and the shortcut hints.
- A `#state=` link fills the form and says so, but never runs it. A link that doesn't decode shows
  an `INVALID_HASH` alert and runs nothing (NET-01 and ORC-03 show both).
- Work that can take more than a moment runs in a worker (`trustedWorker` from
  `@dataopskit/core/trusted-types`). While it runs, set `aria-busy`, show what is happening and offer
  **Cancel**; an edit cancels it too (ORC-02).

### One main button

Show one `btn-primary` at a time, on the step that comes next, so it stands out.

- A tool that takes typed text or a file: the run button, always (SWE-03, SWE-07, DAT-23).
- A tool that can't run without a file: the picker (`primary={!file}`) until one is open, then the run
  button, which is a plain `btn` until then (DAT-22, DAT-24, DBX-07).
- Several pickers: the first one still empty that the tool needs, never two (ORC-11).

The **View result** button of `ResultCue` floats over the page and doesn't count.
`tests/e2e/main-button.spec.ts` checks every tool that uses `FilePicker`; add a new one there.

### Live results

Small tools whose run takes a moment run on their own once typing pauses for about 200 ms (#6),
with `useLiveRun` from `@dataopskit/core/live`. File, SQL and other heavy tools keep an explicit
action to run. Examples include SQL Studio (SQL-04), Join checker (DAT-18) and Hash and UUID workbench (SWE-04).

- Keep the primary button: it runs at once and is the accessible way to run. Call
  `live.handled(values)` before a manual run, Try a sample or Clear, so the same values do not run
  again 200 ms later.
- A `#state=` link calls `live.pause()` before it fills the form, on mount and on `hashchange`, so
  it still waits for one explicit action (D-012). The pause ends at the next manual run.
- Keep the last valid result visible while a change waits or runs, and put `LiveStatus` from
  `@dataopskit/ui` in the result header with `data-live` on the result panel.
- A live run that fails keeps that result and shows the errors under the field with `FieldError`,
  linked by `aria-describedby` and `aria-invalid`. It is a polite `role="status"` region, not an
  alert, because it can change at every pause while someone is still typing. A manual run shows
  its errors in the result panel's `role="alert"` as usual.
- While that result is kept from the last valid input, put `StaleNotice` from `@dataopskit/ui` at
  the top of the result, in place of any "valid" message, and outside the result's own live region,
  so the field's error stays the only announcement (#81).
- While the result is updating or stale, turn off everything that copies or sends on its output:
  header copy buttons, per-value copies, `CodeBlock` (its `disabled` prop) and send-to buttons.
  Copy share link stays on: it copies the settings, not the result.
- A live run leaves the toast message alone, so "Link copied" stays when the copy comes right after
  an edit. Every edit and every manual run clears it, so an older message never lingers.
- Run in the tool's worker where it has one, and ignore a reply to an older run. Turn live runs off
  (`enabled: false`) for input too large to run on every pause (DAT-02 above 64 KiB).

### Results off the screen

On a phone, most results start below the button that made them, so a run can look as if nothing
happened (#220). `ResultCue` from `@dataopskit/ui` then shows "Result ready" with a **View result**
button at the bottom of the screen. It stays away when the start of the result is already in view.

```tsx
// A live tool passes the run's promise (NET-02).
const cue = useResultCue({ ready: !!output && !locked });
cue.arm(classify(address));

// A tool with its own busy flag passes that instead (DAT-22).
const cue = useResultCue({ ready: !!report, busy });
cue.arm();
setBusy(true);

<div className="button-row">…</div>
<ResultCue cue={cue} />
<section ref={cue.resultRef} className="tool-panel result-panel" …>
```

- Call `cue.arm()` only for a run someone asked for: the main button, Try a sample or a chosen file.
  Not for live runs, or for a sample shown as the page opens.
- Each `cue.arm()` is good for one run. A run that fails, is cleared or is replaced by an edit shows
  no cue, and leaves none for the next live result.
- Without a promise, set `busy` in the same event as `cue.arm()`. Otherwise the run counts as over
  before it has started.
- Don't use `disabled` on the button that was just pressed while its run is busy: that drops keyboard
  focus to the top of the page. Use `aria-disabled={busy || undefined}` and return early in its
  handler (DAT-22).
- A tool that scrolls to its result itself doesn't need the cue (DAT-18, SQL-04).
- `tests/e2e/result-cue.spec.ts` finds and checks every tool that uses the cue. It needs no entry.

### Share link

Below the actions, a `.share-box`: **Copy share link** (`btn btn-subtle`) and, for
`shareInput: "opt-in"` tools, an **Include input in link** checkbox (off by default). A
`.field-hint` under it says what the link will contain. Tools with `shareInput: "never"` show no
checkbox, and their links never carry input (`url-state.ts` enforces this).

A tick covers the document on screen, not the next one. Keep it while the user edits, and untick it
when the input is replaced: Clear, a sample, a shared link, a file, a value from a list, an emptied
field, or a paste over the whole field. `useShareConsent` from `@dataopskit/core/share-consent` holds
the box. Give its `field` as the `ref` of each text field that goes in the link, and call `reset()`
wherever the page itself sets the input. Unticking on every edit is also fine (DAT-05 and DAT-20 do).
`tests/e2e/share-consent.spec.ts` checks every opt-in tool and fails if one isn't listed there.

In a tool that also opens on the home page, build the link from the tool's slug
(`/tools/<slug>/`), not from `location.pathname`, which is `/` there. `tests/source-rules.test.ts`
checks this.

## 4. The result panel

```tsx
<section className="tool-panel result-panel" aria-label="Epoch conversion result">
  <h2 className="panel-title">Result</h2>
  …
</section>
```

- **Before a run:** one `.muted-copy` line saying what to do.
- **Errors:** `<div role="alert" className="diagnostic-list">`. Each is
  `<p className="diagnostic diagnostic-error"><DiagnosticText code={code} message={message} /></p>`,
  from `@dataopskit/ui`: the plain sentence first, then the code from `logic.ts`, so users can
  search for it.
- **Warnings and notes on a good result:** `.result-note` or `.diagnostic`, without an alert role.
  Give `DiagnosticText` the `level`. Only an error shows its code: on a good result a code such as
  `ROW_LIMIT` means nothing to a visitor, so it stays in `logic.ts` and in the `data-note`
  attribute, which tests use. A warning that changes how to read the result goes above it.
- **The answer first:** what people came for leads the result. Statistics about it go below, in
  `<dl className="kv-line">` of plain `<div>`s (DAT-02).
- **Headline numbers:** `<dl className="kpi-grid">` of `<div className="kpi-card">`, each holding
  only `<dt className="kpi-label">` and `<dd className="kpi-value">`. A second line goes in a
  second `<dd className="kpi-sub">`, never a `<p>` (OBS-03).
- **Key and value pairs:** `<dl className="kv-grid">` of `<div className="kv-item">`. A per-item
  action goes in its own `<dd className="kv-action">` (ORC-04's Copy buttons).
- **Secondary details under the headline:** `<dl className="kv-list">` of plain `<div>`s, each
  holding one `<dt>` and its `<dd>`: one outer border with hairline rows, not a box per field
  (NET-01's masks). Use it when the facts read as a list; keep `kv-grid` for side-by-side tiles.
- **Font weights:** stay inside the self-hosted fonts' ranges, Inter 400–700 and JetBrains Mono
  400–600. A `.kpi-value` set in `.mono` is 600.
- **Wide tables:** inside `<div className="studio-table-wrap" tabIndex={0} role="region"
  aria-label=…>`, so they scroll on their own and keyboard users can reach them. The page itself
  never scrolls sideways.
- **Copy feedback:** one `<p className="toast-status" role="status" aria-live="polite">` at the end
  of the tool, which the Copy and share actions write to.
- **Result announcements:** never put `role="status"` or `aria-live` on the whole result container;
  announce a short summary in a separate status element instead, and leave it unchanged when a live
  run fails so `FieldError` stays the only announcement.
- **Read-only code and output** (raw JSON, generated SQL, lists to paste elsewhere): `CodeBlock`
  from `@dataopskit/ui`, not a bare `<pre>`. It is focusable, so Cmd/Ctrl + A selects only its text,
  and it has a copy icon that reports its own result beside it (#53). An editable query box gets a
  `CopyButton` in its corner, as SQL Studio's editor does.
- **Test hooks:** put `data-field="…"` on values the tests read, rather than matching CSS classes.
- **Charts:** colours from the `--viz-*` tokens, on a `.stage-grid` backdrop where it helps. Give the
  chart one name (the `<svg>`'s label or a caption). Draw it with `@dataopskit/charts`, which
  needs no inline styles; a bar chart with many dates thins its labels with `labelRoom`, as
  SNF-01's daily chart does. Size a chart from its frame with `useFrameWidth` from
  `@dataopskit/charts`, so a phone draws it at its own width instead of shrinking a 600-wide
  drawing and its text (#180). Items too small to tap pass `pick` to `ChartFrame`, which then reads
  the nearest one, as `LineChart` does.

## 5. The guide (`guide.md`)

Rendered under Limits. Its headings start at `##`.

1. `## How to use` (or a task name, such as "Convert an epoch or timestamp"): numbered steps.
2. `## Worked examples`: real inputs and what the tool shows for them.
3. `## Gotchas` (or a heading that ends in "Gotchas", such as "Common gotchas"): the traps the tool
   exists to catch, with sources for vendor behaviour.
4. `## FAQ`: each entry is a paragraph that starts with a bold question ending in `?`, and the
   answer follows on the next line. `extractFaq` in `apps/site/src/lib/seo.ts` turns these into the
   page's FAQ structured data, so keep that exact form.
5. `## Related tools` is optional: the page already lists them.

Keep the markdown plain. At build time, `apps/site/src/lib/guide-folds.ts` folds a `## FAQ` section
and any `##` section whose heading ends in "Gotchas" behind a native `<details>` (#125). The heading
stays outside the fold, and every word stays in the static HTML.

Limits belong in `tool.ts`, not in the guide.

## 6. Checklist before the PR

Privacy and security ([privacy model](../SECURITY.md#privacy-model)):

- [ ] No `innerHTML` or `dangerouslySetInnerHTML`. User data is rendered as text (`tests/source-rules.test.ts` checks it).
- [ ] No `style` attribute and no `<style>` element anywhere, including ones a library adds:
  `style-src 'self'` blocks them. Put styles in a stylesheet under `apps/site/src/styles/`, not in
  the page's `<style>` block, and scope them to a class on the tool's root, not the page's root id:
  the home drop zone mounts the tool elsewhere and loads that stylesheet (`home-open-*.ts`, #180).
- [ ] No request built from input. Only pinned same-origin assets load.
- [ ] The `shareInput` policy is right, and identity and secret tools use `"never"`.
- [ ] User code is parsed, never run.

Accessibility (WCAG 2.1 AA):

- [ ] Headings don't skip a level: `<h1>` comes from the page, so the tool uses `<h2>` and below.
- [ ] A `<dl>` holds only `<dt>` and `<dd>`, optionally grouped in a `<div>`.
- [ ] `aria-label` goes only on landmarks and elements with a role (`section`, `nav`, `svg`,
  `role="group"`, `role="region"`), never on a bare `<div>`, `<span>` or `<g>`.
- [ ] Every input has a visible label. Errors use `role="alert"`, and status messages use `role="status"`.
  The exception is live-run errors under a field (`FieldError`), which are polite (see Live results).
- [ ] On a touch screen, a control that stands on its own is at least 32 px tall. `global.css` sets
  this for shared controls under `(pointer: coarse)`; a control with its own style needs its own rule.
- [ ] A drop zone's idle outline uses `--field-border`, not `--line`.
- [ ] Everything works at 320 px wide without the page scrolling sideways, in light and dark.
- [ ] On a small screen, a run whose result is off the screen says so (`ResultCue`), and keyboard focus
  stays on the button.
  Include a long name with no spaces, such as a 70-letter file name: text that repeats a file or
  column name needs `overflow-wrap: anywhere` (#148).
- [ ] One main button at a time (see [One main button](#one-main-button)).
- [ ] A selected state doesn't rely on a colour that forced-colors mode replaces: use system colours
  there, as `.chip[aria-pressed='true']` does.
- [ ] Focus stays visible in forced-colors mode (Windows High Contrast drops `box-shadow`): use an
  outline, or add one under `@media (forced-colors: active)`.
- [ ] Text fields are at least 16 px on phones, so iOS Safari does not zoom in. `global.css` does
  this for `input`, `textarea` and `select`; a custom editor reads `--editor-font-size`, as SQL-04's does.

Tests:

- [ ] Add the tool to `tests/e2e/harness/tool-samples.ts` with the selector its sample result
  shows. `reflow.spec.ts` (320 px reflow) and `result-markup.spec.ts` (the heading, `<dl>` and
  `aria-label` rules above) then cover it.
- [ ] The tool's own e2e spec covers the network check (no input-carrying requests) and at least one
  error state.
