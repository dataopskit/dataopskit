# Self-hosted fonts (issue #137)

Vite bundles these files from `global.css` into `/_astro/*.woff2`, so they are same-origin,
cached as immutable, and listed in `offline-manifest.json` with everything else. Budget: 80 KiB
for both together.

| File | Source | Axis kept | Size |
|---|---|---|---|
| `inter-latin-wght.woff2` | `@fontsource-variable/inter@5.3.0`, `files/inter-latin-wght-normal.woff2` | wght 400–700 | 28.3 KB |
| `jetbrains-mono-latin-wght.woff2` | `@fontsource-variable/jetbrains-mono@5.3.0`, `files/jetbrains-mono-latin-wght-normal.woff2` | wght 400–600 | 28.5 KB |

Both are licensed under the SIL Open Font License 1.1 (texts beside them). Neither declares a
Reserved Font Name, so the subsets keep their names. `fonts.pins.json` records each file's
SHA-256; `lib/third-party-notices.ts` checks it and lists both fonts on `/notices/`.

## Rebuilding

With [fonttools](https://github.com/fonttools/fonttools) 4.60.1 and `brotli` in a virtualenv:

```bash
fonttools varLib.instancer inter-latin-wght-normal.woff2 wght=400:700 -o inter.ttf
pyftsubset inter.ttf --flavor=woff2 --no-hinting --desubroutinize --name-IDs='*' \
  --layout-features=kern,liga,calt,ccmp,locl,mark,mkmk,tnum,case \
  --unicodes=U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD \
  --output-file=inter-latin-wght.woff2
```

JetBrains Mono is the same with `wght=400:600`. Then update the SHA-256 in `fonts.pins.json`.
The unicode range is Fontsource's Latin range; other characters fall back to system fonts.
