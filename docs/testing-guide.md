# Testing a tool change

Start with the tool’s guide, Limits and any local spec. Write down what someone should be able to rely on after the change. Check which other tools use the same code. Use synthetic data throughout, including file names, identifiers and tokens.

For a bug, write a regression that fails on the old code **for the reported reason**. A timeout during setup tells you nothing about a wrong result. Keep the test, make the smallest correction and run it again. See [which checks to run](../CONTRIBUTING.md#what-to-run-before-you-push) for the wider verification.

## Choose the evidence

Use a logic test for exact values and errors. Use a browser test when the outcome depends on rendering, user actions, a worker, browser storage or a download. Pick the risks that apply to the change.

| Area | Try | Check |
|---|---|---|
| Parsing and conversion | Ambiguous formats, repeated keys, quoted names, Unicode, a byte order mark, extreme numbers, null and empty strings | Compare with an independently written expected value. Check the chosen format, types, diagnostic codes and any loss of precision. A round trip can hide the same mistake in both directions. |
| Files and analytics | Missing or repeated keys, mixed numeric types, incomplete history, changes beyond the preview | Work out a small example by hand. Compare the counts, rows, warnings and actual exported data. Keep unknown values distinct from zero. |
| State transitions | Edit a sample, then add a file. Cancel and retry. Replace input while a read is pending. Clear, then undo. | User edits survive. Superseded work cannot overwrite the current result. Undo brings back nothing the tool promised to remove. Verify what can be copied or downloaded after the change. |
| Privacy | Put different markers in the previous, current and hidden inputs. Switch modes, share, replace and clear. | Inspect the decoded link and storage at each relevant step. Observe requests throughout the action. Follow the [privacy model](../SECURITY.md#privacy-model). |
| Resource limits | Exactly at the byte limit and one byte over, multibyte text, repeated headers, compact data with large expansions | Measure the fixture’s encoded size. Check the boundary error and recovery. Bound expanded work before large allocations. Record timings and data shape separately from correctness assertions. |
| Shared code | Find callers and exercise another affected tool where one exists | Check both the shared result and what each consumer promises. A passing test of a helper alone cannot establish that a caller uses it correctly. |

### Example — count rows independently

For a left join, give the left side keys `A, A, B, C` and the right side keys `A, A, A, B`. Each left A matches three rows, B matches one, and C remains as one unmatched row. Expect eight output rows, four more than the left input. Check the per-key contribution as well as the total. Computing the expected count with the production join helper would repeat any mistake it makes.

### Example — inspect what the recipient gets

For an opt-in tool with two modes, enter distinct valid synthetic values in each. Switch back to the first mode. Copy a default link, then explicitly opt in and copy another. Decode the actual fragments and check both the allowed value and the absence of the inactive value. Open the copied link in a fresh page and check the restored state and any required manual action. A hidden field can still be serialized. See the [consent tests](../tests/e2e/share-consent.spec.ts) and [shared-link journeys](../tests/e2e/shared-links.spec.ts).

## Prove a test can catch the failure

- **Errors.** Require the failure result and a specific diagnostic. A check inside an optional error branch can pass on success. Assert exact prose only when the wording itself is a requirement.
- **Cancellation.** Establish that the intended job started. Hold its reply, cancel or replace it, then release it and inspect the final state. Check that the observer saw the intended job before asserting that every observed job finished.
- **No automatic action.** Attach the observer before triggering the action. Define when the forbidden period ends. For example, a dropped SQL file must leave the query idle until Run. Check before opening another file that legitimately starts the engine. Then show that an explicit Run does produce an observable query.
- **Delayed work.** For a known debounce, install a controlled clock before scheduling it and advance beyond the delay. For real asynchronous work, prefer a completion signal or a held response. If a bounded observation window is necessary, document what it covers. Rendering two frames proves neither network completion nor the absence of timers. See the [list comparison tests](../tests/e2e/dat-21.spec.ts) and [SQL Studio tests](../tests/e2e/sql-04.spec.ts).
- **Network and storage.** Observe synthetic markers in the forms the tool handles, including encoded values. Check immediately after input and again after replacement or clearing. Cover navigation when it matters. Distinguish an attempted request blocked by policy from data actually sent. Use local test doubles and never send input to an external service.

When replacing a negative check, try a deliberate immediate failure and a delayed one on an isolated local test copy. Compare the old and replacement tests against the same faults. Confirm the intended assertion fails in each case, remove the faults and run the clean controls. Report any observation limits. A faster green run alone does not prove equivalent coverage.

For supported tools, [mutation testing](../CONTRIBUTING.md#checking-what-the-tests-catch) can identify additional missed behaviours. Investigate the surviving cases. A score alone cannot tell you whether the expected result is right.

## Review and handoff

The author records the expected result and its basis, what failed before the fix, what passed afterwards, affected consumers, commands run and any exclusions. Include the commit reviewed and the fixture needed to reproduce the result.

Before reading the author’s verification results, the reviewer derives a failure case from the requirements. Check it independently and record the expected and observed results, the full commit SHA, any remaining uncertainty and the verdict. For a [stable assessment](../CONTRIBUTING.md#release-checklist), identify the evidence for each applicable risk and explain known limits.
