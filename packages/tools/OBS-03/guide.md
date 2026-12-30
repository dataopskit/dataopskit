## Calculate an error budget

1. Enter a percentage strictly between 0 and 100, or select a common-nines preset. For 99.9%, enter `99.9`, not `0.999`.
2. Choose fixed days, or a custom window from 1 to 3650 days.
3. Optionally enter total events and a current burn-rate multiplier. The result updates once you stop typing; **Calculate budget** runs at once.
4. Read the separate time/event allowances and the projection assumptions. Copy JSON for exact rational values, or copy the summary.

**Charts.** The burn-down chart shows the budget left over the window at 1×, 2×, 6× and 14.4× burn (and your own rate, if you enter one), with the day each runs out listed below it. The bar chart compares allowed downtime per 30 days at common targets, with yours highlighted.

## Worked examples

- 99.9% over 30 days allows 0.1% error: **43m 12s** of time-based unavailability. At 1,000,000 events the separate event-based allowance is **1,000** whole bad events.
- 99.99% over 365 fixed days allows **52m 33.6s** of time-based unavailability.
- At 2× constant burn a full unused 30-day budget lasts **15d**. This is a projection, not a measurement of the budget you have left.

## Time, events and compliance windows

A time-based SLI measures unavailable time. An event-based SLI measures bad events divided by total eligible events. Equal percentages do not make their observations interchangeable, especially with uneven traffic. Event allowances are floored to whole events.

Every day here is 86,400 seconds. Rolling windows age old observations out; calendar windows can have varying month lengths or DST effects. This calculator models a fixed duration, without used-budget history, rolling-window replenishment, deployment exclusions or actual monitoring data. Exhaustion assumes a full unused budget at constant burn and, for event-based timing, steady traffic relative to the compliance-window average. Zero burn does not exhaust it.

## Burn-rate alert references

The [Google SRE Workbook’s alerting chapter](https://sre.google/workbook/alerting-on-slos/) supplies 30-day examples of 14.4× with 1h/5m lookbacks and 6× with 6h/30m lookbacks. Its code also illustrates 3× with 24h/2h; its recommendation table includes 1× with 3d/6h for tickets. Compare the same threshold over both lookbacks, not a Prometheus `for` hold duration. Low traffic needs care.

This tool scales those lookbacks with the selected compliance window while preserving the fraction of budget consumed. The 1×/100%-over-the-window row is an arithmetic baseline, not a recommended alert. Rows implying more than 100% bad events are marked unattainable. The formulas are `budget consumed = burn × lookback / compliance window` and `full-budget exhaustion = compliance window / burn` under the stated traffic assumption.

## Exact arithmetic and limits

2 KiB combined input, up to 9 percentage/burn decimal places, integer days 1–3650, event counts of up to 60 digits, and burn rates from 0 to 10^12. Use decimal text without % suffixes, exponent notation or negative values. A burn implying an error rate above 100% is refused.

Scaled integers preserve target percentages and event budgets without floating-point artifacts. Fixed-window downtime is exact. Repeating burn projections display an approximate value truncated at 0.000001 milliseconds; copied JSON retains the exact numerator and denominator. These projections are scenarios and do not create or send alerts.

Inputs are never saved to browser storage or uploaded. Links omit target, custom days, counts and burn rate unless opted in. Anyone with an opted-in link can read them; opening it fills the form without running. Select **Calculate budget** to see the result.

## FAQ

**Why is the event allowance a whole number?**
A fractional bad event cannot be spent. The exact fractional allowance is rounded down.

**Does time-to-exhaustion account for budget already consumed?**
No. It starts from a full unused budget. Actual remaining budget needs monitoring history.

**Why do the alert windows change when I select 7 days?**
The tool preserves the same budget fraction and burn rate, scaling the lookbacks from the 30-day reference.

## Related tools

Use the [UTC & Timezone Converter](/tools/utc-timezone-converter/) to inspect actual instants and zone offsets when setting monitoring boundaries.
