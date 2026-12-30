## Convert an epoch or timestamp

1. Choose **Epoch → ISO UTC** or **ISO instant → Epoch**.
2. Paste an integer epoch or a timestamp with seconds and an explicit offset. For epoch input, select the unit explicitly where possible.
3. The result updates once you stop typing; **Convert epoch** runs at once. Inspect ISO UTC and the four epoch columns.
4. Copy the value in the required unit. Clear removes the current input and result; opening a shared link fills the form without running it. Select **Convert epoch** to see the result; after that, it updates as you type again.

## Worked examples

- `0` seconds gives `1970-01-01T00:00:00.000Z`. `-1` millisecond gives `1969-12-31T23:59:59.999Z`.
- `2024-02-29T12:34:56.123456789Z` retains all nine fractional digits in its nanosecond epoch and converts back without rounding.
- `2147483647` seconds is `2038-01-19T03:14:07.000Z`, the maximum signed 32-bit Unix-second value. The next second is valid here but needs a wider representation in a downstream system.

## Units, negative epochs and precision

Contemporary epochs often have 10 digits in seconds, 13 in milliseconds, 16 in microseconds and 19 in nanoseconds. Digit count does not identify the unit reliably for small or historical values. Auto is explicitly a heuristic: absolute magnitude below 10^11 means seconds, below 10^14 milliseconds, below 10^17 microseconds, otherwise nanoseconds. The assumed unit appears in the result and a warning. Choose an explicit unit to resolve ambiguity.

All arithmetic uses integers and the result exposes decimal strings, not JavaScript floating-point epochs. Coarser columns use floor division toward negative infinity: at `-1` nanosecond, the seconds, milliseconds and microseconds columns are all `-1`. Only the nanosecond column and ISO retain the full instant; a coarser column cannot round-trip finer data.

## Limits and timestamp profile

2 KiB UTF-8 input; outer whitespace is ignored. Epoch input is a signed decimal integer without fractions, exponent notation or hexadecimal. UTC years are 0000–9999 in the proleptic Gregorian calendar. ISO input accepts T or a space between date and time, and requires seconds, Z or ±HH:MM, and at most nine fractional digits. Offset hours are 00–23, minutes 00–59. The UTC result must remain within the year bounds.

Leap seconds, 24:00, expanded years and naive timestamps are unsupported. `-00:00` is refused as an unknown local offset; use Z or +00:00 for known UTC. See the offset convention in [RFC 3339 §4.3](https://www.rfc-editor.org/rfc/rfc3339#section-4.3). This is a bounded timestamp profile, not every ISO 8601 notation. Unix time here uses 86,400-second days without leap-second accounting.

No live clock or timezone database is consulted. If you choose a paste suggestion that opens this tool, the browser stores the text in this tab until the tool reads it. The tool discards transfers older than 60 seconds. Share links omit input by default; opting in makes it visible to anyone with the link, including in browser history and chat logs.

## FAQ

**Why does auto choose seconds for a small microsecond value?**
Magnitude alone is ambiguous. Select microseconds explicitly.

**Why is a negative epoch column lower than truncating toward zero?**
The converter floors to the preceding whole unit, keeping the instant’s calendar placement consistent before 1970.

**Is Y2038 a limit of this tool?**
No. The indicator describes signed 32-bit Unix seconds, while this converter uses BigInt and supports the documented wider calendar range.

## Related tools

Use the [UTC & Timezone Converter](/tools/utc-timezone-converter/) for zone offsets, or the [Scheduler-aware Cron Lab](/tools/scheduler-cron-lab/) for schedule boundaries.
