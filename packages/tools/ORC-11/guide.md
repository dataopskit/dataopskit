## How to use

Open the <a href="/tools/dbt-artifact-analyzer/#sample" target="_blank" rel="noopener noreferrer">built-in example</a> in a new tab to see the result without choosing a file.

1. Run `dbt build` (or `run`, `test`, `seed`, `snapshot`). dbt writes `manifest.json` and `run_results.json` to `target/`.
2. Drop both files on the page, or choose them. Each file is routed by its `dbt_schema_version`, so the order doesn't matter. `run_results.json` is optional. You can also choose everything in `target/`: the page reads the first manifest and the first run results, and names each file it didn't use, with the reason.
3. Read the report top-down: failures and warnings, timing and the critical path, test and documentation coverage, then lineage. Select any resource name to see what it reads from and what reads from it.
4. Lineage opens as a **Graph** on a wide screen: upstream to the left, downstream to the right. Borders show each resource's run status: red for an error or failure, amber for a warning, grey for a skip, green for success. Select a node, or focus the graph and press Enter on one, to center the lineage on it. Tick **Highlight the critical path** to trace it, and click **Download SVG** to save the picture. **Tree** lists every resource.

5. Under **Data dictionary**, click **CSV** or **Markdown** to save one row per model column (model, column, declared type, description, tests, tags), or **Copy dictionary as Markdown** to paste it into a docs page or ticket.

## Compare two manifests

Use this in a pull request review or a migration, to see what the change does to the project's models, columns, tests and documentation.

1. Build or parse your main branch (`dbt parse` is enough) and keep its `target/manifest.json`. Do the same on your branch. dbt overwrites the file each time, so copy the first one somewhere else.
2. Click **Compare two manifests**. Put the earlier file under **Baseline manifest** and the later one under **Current manifest**. Or choose or drop both manifests together in Analyze (64 MiB total). The first file becomes Baseline. Check the order and use **Swap** if needed.
3. Start with **Changed resources and what depends on them**. Open a count to see the models downstream.

A removed and an added column are listed as two facts. The tool doesn't guess that one was renamed to the other.

## Worked example

- **Input:** the sample, a synthetic `dbt build` of an invented shop project.
- **Result:** `int_customer_lifetime` errored (division by zero), so `dim_customers` and its two tests were skipped. An `accepted_values` test on `stg_shop__orders.status` failed with 3 rows, and a warn-severity `unique` test returned 2. `fct_orders` took 4 min 09 s, and the critical path runs from `stg_shop__orders` to `rpt_weekly_sales`. Four of ten models have no tests.

## Gotchas

- **Ephemeral models** have no run result, so they show no time, but they still sit on the critical path.
- **The graph draws the 60 nearest resources.** A bigger lineage says how many are left out; the Tree lists them all. A cycle draws as an edge that loops back below the nodes.
- **Coverage** counts only the root project's models, not installed packages.
- **Types in the data dictionary** are blank unless the project declares `data_type` in its YAML. dbt records warehouse types in `catalog.json` (from `dbt docs generate`), which this tool doesn't read.
- **CSV and spreadsheets.** A name or description that starts with `=`, `+`, `-` or `@` is saved as it is, because changing it would change your data. A spreadsheet can run it as a formula, so import a CSV you don't trust as text.
- **A column that leaves the YAML** may still be in the table. The comparison reads what the project declares, not the warehouse.
- **A test with new arguments gets a new ID** from dbt, so it shows as removed and added. When the same test is on the same column in both, the note says so, and it isn't counted as lost.
- **A disabled model** leaves the manifest's models, so it shows as removed, with a note that it was disabled.
- **catalog.json** also opens with `metadata` and `nodes`; the home page may offer this tool for it, and the tool names the file as a catalog.

## FAQ

**Does this tool upload my artifacts?**
No. Both files are read and analyzed in this tab. Artifacts hold compiled SQL and paths, so share links never include them.

**Which dbt versions work?**
Manifest v12 and run_results v6, written by dbt 1.8 to 2.0. Older artifacts back to dbt 1.3 are read with a warning.
