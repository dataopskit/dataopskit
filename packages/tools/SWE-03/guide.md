## How to use

Choose or drop a UTF-8 file on either side (up to 128 KiB each), or paste text. Selecting a file replaces only that side.

Paste the earlier version in Before and the newer version in After. Choose Text lines for a patch-style view, or JSON or YAML to compare values by path. Select Compare or press Ctrl+Enter (⌘+Enter on Mac).

## Worked example

The sample moves the service key without changing its value. That move is ignored. The number of replicas changes from a number to a string. The second region changes at `$.regions[1]`. A minus sign marks the previous value and a plus sign marks its replacement.

## Gotchas

Line mode represents a replacement as a removal followed by an addition. Structured mode compares parsed values and ignores comments. Numbers are compared by their exact value, so `1.50` equals `1.5`, while `9007199254740992.0` and `9007199254740993.0` are different even though JavaScript reads both as the same number. Choose line mode to review formatting or comments. Quote YAML keys such as `true` when they are intended as text.

## FAQ

**How are arrays aligned?**
The first item is compared with the first item, starting at index zero. Inserting a new first item can change all later positions.

**Can I compare a secret locally?**
Inputs stay in your browser. A copied report can contain the original values, so review it before sharing.
