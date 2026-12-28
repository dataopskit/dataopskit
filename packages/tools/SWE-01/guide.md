## Encode or decode text

1. Choose Base64, Base64URL, URL component or a form URL-encoded value, then select Encode or Decode.
2. Paste UTF-8 text. Set the applicable padding, whitespace or component-escaping option.
3. The result updates once you stop typing; **Encode** or **Decode** (or `Cmd/Ctrl + Enter`) runs at once. Inspect the byte counts and read-only output, then copy it.
4. **Swap output → input** also reverses direction, without running. Clear removes the current input and result.

## Worked examples

- `foobar` encodes to `Zm9vYmFy` in standard Base64. `f` becomes `Zg==`; this tool requires standard Base64 padding where needed.
- `😀` encodes as `8J+YgA==` in Base64 or `8J-YgA` in unpadded Base64URL. UTF-8 bytes are encoded first; raw Unicode is never passed directly to `btoa`.
- `a b+c` becomes `a%20b%2Bc` as a URL component or `a+b%2Bc` as one form value. Literal `+` stays plus when decoding a component, but becomes a space in form mode.

## Base64 variants and strict decoding

[Base64 (RFC 4648 §4)](https://www.rfc-editor.org/rfc/rfc4648#section-4) uses + and /, while [Base64URL (§5)](https://www.rfc-editor.org/rfc/rfc4648#section-5) uses - and _. JWT segments use the URL-safe variant; inspecting or decoding one does not verify a signature.

Standard Base64 is padded here; Base64URL accepts padded or unpadded input, and its encode-padding checkbox controls only Base64URL output. Padding in the wrong place, a body length equal to 1 modulo 4, wrong alphabets and nonzero unused trailing bits are rejected. For example, `Zh==` is refused instead of silently treating it as canonical `Zg==`.

ASCII whitespace is rejected unless the explicit strip toggle is on during Base64 decoding. That toggle removes space, tab, CR, LF, form feed and vertical tab; it does not strip arbitrary Unicode whitespace. Encoding always preserves input whitespace as data.

## URL and form values

[URL component escaping (RFC 3986)](https://www.rfc-editor.org/rfc/rfc3986#section-2.1) works on one component, not a complete URL. Its strict option additionally escapes !, apostrophe, parentheses and *. Turning it off uses encodeURIComponent-compatible escaping. Unreserved ~ stays unchanged.

[Form URL encoding](https://url.spec.whatwg.org/#application/x-www-form-urlencoded) operates on a single value here, not a whole query string. It uses + for a space, keeps *, and escapes ~. Decoding is deliberately strict: malformed percent escapes or invalid UTF-8 bytes are errors rather than replacement characters.

## Limits and privacy

2 MiB UTF-8 input and 6 MiB output. Empty text is valid. Unpaired UTF-16 surrogates are refused rather than replaced, and a leading Unicode BOM is preserved. Decoded bytes must be valid UTF-8 text; this is not an image or arbitrary binary file decoder. Encoding is not encryption, and no output is interpreted as HTML, a URL or code.

Processing is bounded and local, with no requests derived from input and no browser-storage persistence.

## Share links never carry input

**Copy share link** copies the codec options only, and there is no setting to add your text. Base64 often holds HTTP Basic authorization headers and Kubernetes secrets, which encoding does not protect, and links end up in browser history and chat logs. If an older link carries input, this tool ignores it. Opening a link applies the options without running anything.

## FAQ

**How do I send someone the input too?**
Share it separately, through a channel suited to how sensitive it is. The link only sets up the codec options.

**Why does /w== fail decoding?**
It represents a byte that is not valid UTF-8 text. Binary data needs a file-oriented decoder.

**Why did + turn into a space?**
Form mode gives + that meaning. Use URL component mode for a literal plus, or encode it as %2B.

**Does decoding a JWT verify it?**
No. This tool transforms text only; it does not authenticate tokens or signatures.

## Related tools

Use the [JWT Inspector](/tools/jwt-inspector/) for token structure and expiry without signature verification, or the [JSON Formatter & Validator](/tools/json-formatter/) for decoded JSON text.
