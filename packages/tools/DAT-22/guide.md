## How to use

1. Open or drop a **CSV**, **Parquet** or **JSON** file, or click **Try a sample**.
2. Choose the **Key columns** that should be unique (or switch to **Whole row**), pick how **NULL key values** compare (**NULL equals NULL** or **NULL is distinct**), and choose the **Row to keep when deduplicating** (**First row in file**, **Last row in file**, **Largest value in column…** or **Smallest value in column…**).
3. Click **Find duplicates** and review the repeated groups side by side: differing columns are highlighted so you can tell exact copies from versioned records.
4. Use **Download repeated rows** (to inspect or share with upstream owners) or **Download deduplicated file** in CSV, JSON, NDJSON or Parquet.

## Worked examples

- **Exact copies vs conflicting versions:** In the sample CSV (`orders-with-duplicates.csv`), order `1001` appears twice with identical columns (safe to deduplicate), while order `1002` appears twice with `status` changing from `pending` to `paid` and `updated_at` advancing from `2026-12-01` to `2026-12-03`. Selecting **Largest value in `updated_at`** keeps the `2026-12-03` row and states exactly how many rows will be removed before you download.
- **NULL keys:** Two rows have a blank (`NULL`) `order_id`. Under **NULL equals NULL**, they form one duplicate group; under **NULL is distinct**, they are left untouched and never counted as duplicates (matching [Data diff](/tools/data-diff/) and [Join checker](/tools/join-checker/)).
- **Case and space near-matches:** Switching the key to `customer_code` compares exact values by default and flags `CUST-10 ↔ cust-10` and `CUST-20 ↔ CUST-20 ` as near-matches without silently merging them.

## Common gotchas

- **Conflicting duplicates are often versions, not copies:** Always check the highlighted differing columns before deduplicating. Removing rows arbitrarily can silently drop an order update or refund.
- **Ties on largest/smallest value:** When two duplicate rows share the exact same maximum or minimum value in the chosen order column, the tool warns how many groups tied and breaks ties by keeping the row that appeared first in the file.
- **Exact key matching:** Letter case and leading/trailing spaces matter by default so `"CUST-10"` and `"cust-10"` are not silently collapsed. Near-matches on text key columns are reported separately.
- **CSV and spreadsheets:** A column name or value that starts with `=`, `+`, `-` or `@` is saved as it is, because changing it would change your data. A spreadsheet can run it as a formula, so import a CSV you don't trust as text.

## FAQ

**Does my file get uploaded anywhere?**
No. The file is read and queried inside this browser tab with DuckDB-WASM. Nothing is uploaded, and no share links are created.

**How is this different from Data Diff or Join Checker?**
[Data diff](/tools/data-diff/) and [Join checker](/tools/join-checker/) compare two files. Duplicate Finder checks uniqueness inside a single file and lets you export the duplicates or a deduplicated copy directly.
