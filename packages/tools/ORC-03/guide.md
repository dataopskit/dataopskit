## How to use

1. Enter an explicit ISO 8601 timestamp with seconds and either `Z` or a `±HH:mm` offset (for example `2026-12-02T18:30:00Z` or `2026-12-02T10:30:00-08:00`), or click **Try a sample**. For a local wall time without an offset (for example `2026-11-01 01:30`), also enter the **Source IANA timezone** it was recorded in.
2. Choose or type a destination IANA timezone (such as `America/New_York`, `Europe/London`, `Asia/Kolkata`, `Asia/Kathmandu`, or `Australia/Lord_Howe`).
3. Click **Convert locally** (or press `Enter`) to view the normalized UTC instant, destination local time with its exact date-specific offset, and Unix epoch seconds.
4. Copy the JSON summary or share a link (inputs are excluded from shared links by default). Opening a shared link fills the form; select **Convert locally** to run it.

## Worked examples

### 1. Crossing a Daylight Saving Time spring-forward boundary (`America/New_York`, 2026)
- `2026-03-08T06:59:59Z` → `2026-03-08T01:59:59-05:00` (EST)
- `2026-03-08T07:00:00Z` → `2026-03-08T03:00:00-04:00` (EDT — 02:00 local time does not exist)

### 2. Distinguishing repeated wall-clock times at fall-back (`America/New_York`, 2026)
- `2026-11-01T05:30:00Z` → `2026-11-01T01:30:00-04:00` (first 01:30, EDT)
- `2026-11-01T06:30:00Z` → `2026-11-01T01:30:00-05:00` (second 01:30, EST)

### 3. A wall time in a source timezone
- `2026-11-01 01:30` in `America/New_York` happens twice: at `-04:00` (`05:30Z`) and an hour later at `-05:00` (`06:30Z`). The result uses the earlier one and lists both; choose **Use the later instant** for the other.
- `2026-03-08 02:30` in `America/New_York` never happened: the clocks jumped from 02:00 to 03:00. The tool says so instead of shifting the time.

### 4. Non-integer offsets and 30-minute DST
- `2026-12-02T18:30:00Z` in `Asia/Kolkata` → `2026-12-03T00:00:00+05:30`
- `2026-12-02T18:30:00Z` in `Asia/Kathmandu` → `2026-12-03T00:15:00+05:45`
- `Australia/Lord_Howe` shifts by 30 minutes between winter (`+10:30`) and summer DST (`+11:00`).

## Common gotchas

- **A wall time needs its zone:** `2026-11-01T01:30:00` without an offset means nothing until you say where it was recorded, so the tool asks for a source timezone. Even then it can be ambiguous at a fall-back, or impossible in a spring-forward gap; both are called out, never guessed silently.
- **Runtime timezone database:** Offset and DST results depend on the IANA timezone database bundled with your browser or Node runtime. Regions with recently changed DST legislation may differ across older browsers.
- **Milliseconds vs. seconds:** Fractional seconds up to 3 digits (`.789`) are preserved in `utc`, `localIso`, and `unixSeconds` (as decimal seconds).

## FAQ

**Why does an instant need seconds and an offset?**
Pipeline logs, Airflow `logical_date` values, and warehouse timestamps are unambiguous only when anchored to an exact instant. A time without an offset is read as a wall time instead, which needs a source timezone and may hit a DST gap or repeated hour.

**Can I pass negative Unix timestamps or far-future dates?**
Yes. Any valid calendar date from year `1000` through `9999` is accepted; timestamps before `1970-01-01T00:00:00Z` produce negative `unixSeconds`.

**Does this tool make any network requests to fetch timezone data?**
No. All conversions run locally using the browser's built-in `Intl.DateTimeFormat` IANA timezone database.
