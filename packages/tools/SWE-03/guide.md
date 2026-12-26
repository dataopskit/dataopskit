## How to use

1. Under **Compare as**, choose **YAML** or **JSON** to compare values by key path, or **Text lines** for a patch-style view of every line.
2. Put the earlier version in **Before** and the newer one in **After**. Paste the text, or use **Choose a file** or drop a UTF-8 file on that side, up to 128 KiB each. A file replaces only its own side.
3. Select **Compare**, or press Ctrl+Enter (⌘+Enter on Mac) in either box.
4. Read the counts, then **Differences**. Each change starts with its kind and path, such as `Changed · $.image.tag`. A minus sign marks the old value and a plus sign the new one. The copy button copies the whole report.

**Try a sample** compares two versions of a small deployment file.

## Worked examples

**A Helm values change.** Before is a Helm values file with `replicaCount: 2` and, under `image`, `tag: "1.4.2"`, and under `resources.limits`, `memory: 512Mi`. In After, `replicaCount: 3` moves to the top, the tag becomes `"1.5.0"` and the memory `768Mi`. As **YAML**, the tool reports 3 changes, all **Changed**:

- `$.image.tag` from `"1.4.2"` to `"1.5.0"`
- `$.replicaCount` from `2` to `3`
- `$.resources.limits.memory` from `"512Mi"` to `"768Mi"`

The moved key is not a change. As **Text lines**, the same pair gives 6 changes, 3 added and 3 removed, because a moved line counts as removed and added.

**A YAML type surprise.** Before has `tag: "1.10"` under `image`, and After has `tag: 1.10` without the quotes. The tool reports **Type changed** at `$.image.tag`, from `"1.10"` to `1.1`. Without quotes, YAML reads `1.10` as a number, so the trailing zero is gone. A deploy that expects the image tag `1.10` would ask for `1.1`. Quote version numbers and tags.

**A reordered Compose file.** Before lists the `web` service, then `db`. After lists `db` first, and the keys inside each service are in a different order. As **YAML**, the result is `No differences`. As **Text lines**, it is 10 changes, 5 added and 5 removed. Compare as YAML or JSON when only the values matter.

## Gotchas

- **This tool reads YAML 1.2.** Only `true` and `false` (and `True`, `TRUE` and so on) are booleans, so `debug: no` is the text `"no"`. Comparing `debug: false` with `debug: no` gives **Type changed**, from `false` to `"no"`. A leading zero is decimal: `0755` is 755, and only `0o755` is octal, 493 ([YAML 1.2 changes](https://yaml.org/spec/1.2.2/ext/changes/)). Parsers that follow YAML 1.1 read `yes`, `no`, `on` and `off` as booleans and `010` as octal ([YAML 1.1 boolean type](https://yaml.org/type/bool.html)). Check which version your own tools follow, or quote the value.
- **Merge keys are not expanded.** YAML 1.2 removed the `<<` merge key ([YAML 1.2 changes](https://yaml.org/spec/1.2.2/ext/changes/)), but Docker Compose still applies it ([Compose fragments](https://docs.docker.com/reference/compose-file/fragments/)). Here `<<: *env` is an ordinary key. If the anchor's `LOG_LEVEL` changes, the tool reports it twice: at `$["x-env"].LOG_LEVEL` and at `$.services.api.environment["<<"].LOG_LEVEL`. What changed is right, but the second path is not the one Compose uses.
- **Quotes change the type.** `replicas: 2` and `replicas: "2"` are a number and a string, so the tool reports **Type changed**. Helm's guide makes the same point about `false` and `"false"`, and suggests quoting all strings ([Helm values](https://helm.sh/docs/chart_best_practices/values/)).
- **Numbers compare by exact value.** `1.50` equals `1.5`, and `1.10` equals `1.1`. In JSON, `9007199254740993` and `9007199254740992` are different, even though JavaScript reads both as the same number.
- **Lists compare by position.** Adding `"9090:9090"` at the top of a `ports` list gives 3 changes: `$.ports[0]` and `$.ports[1]` change, and `$.ports[2]` is added.
- **Comments and formatting are ignored** in YAML and JSON. `a: 1 # one` and `a: 1` give `No differences`. Choose **Text lines** to review comments or indentation.
- **One document per side.** A YAML file with `---` between documents gives `Before — Compare one YAML document per side.` Split a multi-document file, such as a Kubernetes manifest, and compare each part. A repeated key is an error too: `Map keys must be unique`, with its line and column.

## FAQ

**Why doesn't a moved key show as a change?**
YAML and JSON compare values by key path and ignore key order. Choose Text lines to see moved lines.

**Why are my lists full of changes?**
Lists compare by position, so one item inserted near the top shifts every item after it.

**Why does it say "Quote non-string YAML keys before comparing"?**
A key such as `1:` or `true:` is a number or a boolean in YAML, not text. Quote it, as `"1":`, and compare again.

**Can I compare a secret locally?**
Yes. Both versions stay in your browser, and share links never include them. A copied report can contain the old and new values, so check it before you share it.
