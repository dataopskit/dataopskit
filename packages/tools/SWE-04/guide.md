## How to use

1. Choose a task: **Hash**, **Generate IDs** or **Inspect an ID**.
2. To hash, paste text or choose a local file. To check a download, paste the published hash into **Expected hash**, before or after hashing. The match updates as you type, without hashing the file again.
3. To generate, pick UUID v7, UUID v4 or ULID, how many (up to 1,000), the letter case and hyphens. Copy them all with the copy icon.
4. To inspect, paste one UUID or ULID to see its version, variant and the time inside it, in UTC.

Everything runs in this tab with the browser's Web Crypto ([SubtleCrypto.digest](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/digest), [Crypto.randomUUID](https://developer.mozilla.org/en-US/docs/Web/API/Crypto/randomUUID) and [Crypto.getRandomValues](https://developer.mozilla.org/en-US/docs/Web/API/Crypto/getRandomValues)). Your text, file and IDs are never uploaded, and share links never carry them.

## Worked examples

- `abc` hashes to SHA-256 `ba7816bf 8f01cfea 414140de 5dae2223 b00361a3 96177a9c b410ff61 f20015ad`, the example in [FIPS 180-4](https://csrc.nist.gov/pubs/fips/180-4/upd1/final)'s published [example values](https://csrc.nist.gov/projects/cryptographic-standards-and-guidelines/example-values). Paste it, spaces and all, as the expected hash and the tool reports a match. **Try a sample** does this.
- `abc` followed by a line break is a different hash: `edeaaff3…0efd18cb`. That is what `echo abc | sha256sum` prints, because `echo` adds the line break.
- `017F22E2-79B0-7CC3-98C4-DC0C0C07398F` is [RFC 9562](https://www.rfc-editor.org/rfc/rfc9562#appendix-A.6)'s UUID version 7 example. Its first 48 bits are Unix milliseconds: 1645557742000, or `2022-02-22T19:22:22.000Z`.
- `01ARYZ6S41TSV4RRFFQ69G5FAV` is a [ULID](https://github.com/ulid/spec). Its first 10 characters are the time, `2016-07-30T22:36:16.385Z`; the last 16 are random.

## Hashing gotchas

- **The bytes decide the hash.** Text is hashed as UTF-8, exactly as typed. A trailing line break, a Windows line ending or a byte order mark changes the hash, and the tool says when the text ends with a line break. To match a file byte for byte, hash the file, not text pasted from it.
- **No MD5.** Web Crypto offers SHA-1, SHA-256, SHA-384 and SHA-512 only ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/digest#supported_algorithms)). A 32-digit expected hash is probably MD5, and the tool says so instead of reporting a mismatch.
- **SHA-1 is for checksums only.** A practical SHA-1 collision, two different PDFs with the same hash, was published in 2017 ([SHAttered](https://shattered.io/)), and NIST has announced it is [retiring SHA-1](https://www.nist.gov/news-events/news/2022/12/nist-retires-sha-1-cryptographic-algorithm) by 2030. Don't use it for signatures, passwords or anything an attacker could choose.
- **A hash isn't a password store.** These are fast hashes. Passwords need a slow, salted function such as Argon2, scrypt or PBKDF2.
- **Expected hashes come in many forms.** The tool reads hex in any case with spaces, `sha256:<hex>` (Docker digests), `sha256-<Base64>` ([Subresource Integrity](https://developer.mozilla.org/en-US/docs/Web/Security/Subresource_Integrity)) and a `sha256sum` line. The length picks the algorithm. If a label such as `sha256:` doesn't fit the length, nothing is compared and the tool says why.

## ID gotchas

- **UUID v7 sorts by time; v4 doesn't.** Version 7 starts with a 48-bit Unix millisecond timestamp ([RFC 9562 §5.7](https://www.rfc-editor.org/rfc/rfc9562#section-5.7)), so new keys land at the end of a B-tree index. Version 4 is 122 random bits ([§5.4](https://www.rfc-editor.org/rfc/rfc9562#section-5.4)).
- **Time-ordered IDs reveal when they were made.** Anyone holding a v1, v6 or v7 UUID or a ULID can read its creation time, as Inspect shows. Use v4 where that matters.
- **Order within a millisecond.** In one batch here, an ID made in the same millisecond as the one before it is that one plus one ([RFC 9562 §6.2](https://www.rfc-editor.org/rfc/rfc9562#section-6.2), method 2; the ULID spec's monotonicity), so a batch sorts in the order it was made. Two separate batches, tabs or machines carry no such promise.
- **Version 1 can carry a MAC address.** Its node field may be the network card address of the machine that made it. Inspect says whether the multicast bit marks it as random instead.
- **ULID letters.** ULIDs use Crockford's base32, without I, L, O and U, and are case-insensitive. Some decoders read I and L as 1 and O as 0; this tool reports them instead of guessing.

## FAQ

**Why doesn't my hash match the one from the command line?**
Usually a line break: `echo` adds one, `printf '%s'` doesn't. Otherwise check the encoding and line endings, or hash the file itself.

**Can I hash a large file?**
Up to 256 MiB. The file is read whole into this tab's memory and never uploaded.

**Is a v7 UUID safe to use as a database key?**
Yes, and it indexes better than v4 because new keys arrive in order. It does reveal the creation time.

**Are these IDs random enough?**
They come from the browser's cryptographically secure generator, the same source as `crypto.randomUUID`.

**Can Inspect tell me whether an ID exists?**
No. It reads the format only. A well-formed ID may name nothing, and its time is only as right as the clock that wrote it.
