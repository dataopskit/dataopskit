## Find out why a file won't load

Open the <a href="/tools/csv-file-load-doctor/#sample" target="_blank" rel="noopener noreferrer">built-in example</a> in a new tab to see the result without choosing a file.

1. Drop the file on the page, or choose it. It is read in this tab and never uploaded.
2. Read the result: the encoding, the delimiter, quote and escape, and any notes. Ragged records and mojibake are listed with their line numbers.
3. If the reading is wrong, set the encoding, delimiter, quote or escape under **Reading**. The file is read again at once.
4. Under **Cleaned file**, choose what to do with short and long records, and whether to repair mojibake. Then download the cleaned file: UTF-8, one delimiter, one line ending, and every repair listed.

## Worked examples

**A Windows export with semicolons (the sample).** `orders-export.csv` has accented names that aren't valid UTF-8, semicolons between fields, decimal commas, and Windows (CRLF) line endings. The doctor reads it as Windows-1252 (Latin-1), because byte 48 (`0xEB`, the `ë` in Zoë) is not valid UTF-8. It finds the semicolon, one value that holds a line break, and two ragged records: record 4 on line 6 has 4 fields, and record 5 on line 7 has 6, where the header has 5. No file is built until you choose. With **Pad with empty fields** and **Cut the extra fields**, the repairs read:

- Re-encoded from Windows-1252 (Latin-1) to UTF-8.
- Changed the delimiter from semicolon to comma.
- Changed 7 line endings (CRLF) to LF.
- Padded 1 short record with empty fields (line 6).
- Cut 1 long record to 5 fields (line 7), losing 1 non-empty value.

The decimal commas stay in one value each: the cleaned file writes `"12,50"`.

**Mojibake.** A file that was saved as UTF-8, opened as Windows-1252 and saved again shows `CafÃ©` for `Café`. The doctor reports `MOJIBAKE: 1 value looks like UTF-8 read as Windows-1252` and lists each value beside what it would read as. Tick **Repair mojibake** to fix it in the cleaned file. A value is changed only when its characters form valid UTF-8 again, so `São Paulo` and `Ångström` stay as they are.

## Gotchas

- **Latin-1 is Windows-1252.** Browsers decode the `latin1` and `iso-8859-1` labels as `windows-1252` ([WHATWG Encoding, names and labels](https://encoding.spec.whatwg.org/#names-and-labels)), so the doctor names it that way. Its five undefined bytes (`0x81`, `0x8D`, `0x8F`, `0x90`, `0x9D`) become control characters and are reported as `CONTROL_CHARACTERS`.
- **Detected is a guess.** Any byte sequence reads as Windows-1252, so a file in another single-byte encoding (Mac Roman, ISO-8859-2, Windows-1251) is read as Windows-1252 too. Check the accented letters in the preview.
- **Nothing is repaired silently.** Ragged records stop the cleaned file until you choose to pad, cut or drop them, and cutting reports how many non-empty values were lost.
- **Backslash escapes.** Some exporters write `\"` inside quotes rather than RFC 4180's doubled `""` ([RFC 4180, section 2](https://www.rfc-editor.org/rfc/rfc4180#section-2)). The doctor detects which one the file uses and writes doubled quotes.
- **A stray quote can swallow a file.** A quote that opens a value and never closes makes the rest of the file one value. On **Detect**, the doctor then reads quotes as ordinary characters and says so (`QUOTES_AS_TEXT`); choose **Double quote** to see the line where it starts.
- **Line breaks inside values are kept.** Only the breaks between records change to the line ending you choose.

## FAQ

**Is my file uploaded?**
No. The file is read with JavaScript in this tab, the cleaned file is built in the tab, and the page sends nothing. Your browser's developer tools show no request carrying it.

**Why is the download button missing?**
The file has ragged records and no choice for them yet. Choose what to do with short and long records under **Cleaned file**.

**Should I add a byte order mark?**
Only if the program that opens the file needs one to recognise UTF-8. Some spreadsheet programs do (unverified for current versions); data loaders generally read UTF-8 without one.

**Can it write Snowflake, Databricks or DuckDB load options?**
Not yet. Loader options are planned for a later version, once each is checked against the vendor's documentation.
