## How to use

1. Paste a 3-part JWS/JWT token (`header.payload.signature`) into the input box, or click **Try a sample** to load a synthetic token. A leading `Bearer ` or `Authorization: Bearer ` copied from a request header is removed for you, and the result notes it.
2. The token decodes once you stop typing; **Decode** (or `Cmd/Ctrl + Enter`) runs at once. Inspect the decoded JSON header, claims, and timestamp fields (`exp`, `nbf`, `iat`).
3. Review the timestamp observations (`Expiry timestamp is in the past` or `in the future`) against your local browser clock.
4. Click **Clear** when finished to remove the token and decoded claims from the page. Clear is final: Undo (`Cmd/Ctrl + Z`) does not bring the cleared token back.

**Strips.** One strip shows the header, payload and signature by length: select a part to jump to it. When the token has `exp` and `iat` or `nbf`, a second strip shows where now falls in its lifetime: elapsed, remaining, or red past expiry. Only lengths and times are drawn; the token stays in the text box.

## Worked examples

### 1. Checking an unexpired service token
- **Header:** `{"alg": "HS256", "typ": "JWT"}`
- **Claims:** `{"sub": "synthetic-user-001", "iss": "https://example.invalid", "exp": 1893456000}`
- **Result:** Displays `Expiry: 2030-01-01T00:00:00.000Z` (`Expiry timestamp is in the future`) alongside the **Signature NOT verified** warning.

### 2. Spotting an expired or not-yet-valid token
- When `exp` is in the past (or equal to the current timestamp), the inspector reports `Expiry timestamp is in the past`.
- When `nbf` (not-before) is in the future, it reports `Not-before timestamp is in the future`, which often explains sudden `401` errors caused by clock skew between identity providers and workers.

### 3. Detecting an encrypted JWE token
- A 5-part dot-separated token (`header.encrypted_key.iv.ciphertext.tag`) is an encrypted **JWE**, not a signed JWS. The inspector rejects it explicitly with `JWE_NOT_SUPPORTED` instead of showing garbled output.

## Common gotchas

- **Decoding is not verification:** Anyone can forge a syntactically valid JWT with `alg: "none"` or an arbitrary future `exp` timestamp. Never treat decoded claims as authenticated or authorized without verifying the cryptographic signature, `iss`, `aud`, and `exp` on a trusted backend or identity provider.
- **`alg: "none"` and empty signatures:** RFC 7518 §3.6 defines `none` as an unsecured JWS with no signature. The inspector warns with `ALG_NONE` (any letter case) so you can check that your verifier rejects it ([RFC 7518](https://www.rfc-editor.org/rfc/rfc7518#section-3.6)). A token with a non-`none` algorithm and an empty signature segment also raises an `EMPTY_SIGNATURE` warning.
- **Invalid `NumericDate` types:** RFC 7519 defines `exp`, `nbf`, and `iat` as numbers of seconds since the Unix epoch (not millisecond timestamps or ISO date strings). Unreadable `exp`, `nbf`, or `iat` values produce an `INVALID_NUMERIC_DATE` warning ([RFC 7519 §2](https://www.rfc-editor.org/rfc/rfc7519#section-2)). A number above 100,000,000,000 (past the year 5000 in seconds) is almost always milliseconds, so the inspector adds a `LIKELY_MILLISECONDS` warning with the date it gives as milliseconds.
- **Repeated names:** `{"admin": false, "admin": true}` is readable JSON, but programs disagree about which value counts. The JWT standard says names must be unique, and lets a reader either reject the token or keep the last value ([RFC 7519 §4](https://www.rfc-editor.org/rfc/rfc7519#section-4)). The inspector shows the last value and warns with the full path, such as `claims.admin`, for the header and the claims, nested objects included. Don't assume your verifier reads the same value.
- **Hidden Unicode characters:** Bidirectional direction-control characters (such as `U+202E` Right-to-Left Override) and zero-width characters in headers or claims can make a value look different from what a verifier reads. The inspector flags them with `HIDDEN_UNICODE_CHARS` and displays them as `\uXXXX` escapes in the formatted JSON.
- **Long numbers:** the decoded header and claims show and copy each number exactly as the token writes it. A numeric ID above 9,007,199,254,740,991 can still change in code that reads JSON numbers as 64-bit floats, as JavaScript does ([RFC 8259 §6](https://www.rfc-editor.org/rfc/rfc8259#section-6)), so issuers should send such IDs as strings.
- **Very deep nesting:** a header or claims set nested more than 128 levels deep is refused with `NESTING_LIMIT`.
- **Employer security policy:** Even though the inspector runs 100% locally and never stores or transmits tokens, prefer synthetic or redacted tokens and follow your organization's secret-handling policy.

## FAQ

**Does the JWT Inspector ever upload my JWT or put it in a shared link?**
No. It runs entirely in your browser. Tokens are never sent over the network, never placed in the URL `#hash`, and never written to browser storage.

**Why does the JWT Inspector refuse to verify signatures?**
Safe signature verification requires trusted JWKS/key handling, algorithm allowlists, and a dedicated security review. The inspector stays strictly decode-only so it never gives false confidence.

**What happens if I paste a token with invalid UTF-8 or non-object JSON?**
The inspector uses strict base64url validation and fatal UTF-8 decoding, returning a structured error (`INVALID_BASE64URL`, `INVALID_UTF8`, `INVALID_JSON`, or `NON_OBJECT_SEGMENT`) without rendering unsafe markup.
