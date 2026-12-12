# ADR 0034: Font uploads accept TTF and OTF as well as WOFF2

Status: accepted · 2026-12-12 · owner decision · amends `docs/design/theming.md` (custom fonts)

## Context

The body-font upload (P1-13c) took WOFF2 only, on the belief that every target loads it. Browsers and the Electron
desktop till do. The iOS and Android tills (Expo, `expo-font`) do not: CoreText and Android `Typeface` load TTF and
OTF, not WOFF2. An owner who has only a WOFF2 file would see their font on web and desktop tills but never on a phone
or tablet till. The owner chose to accept TTF and OTF uploads rather than limit the custom font to web and desktop.

## Decision

- `POST /v1/theming/font/uploads` takes `format`: `woff2` (default, so older consoles keep working), `ttf` or `otf`.
  The signed key ends in that extension and the presigned PUT is bound to `font/woff2`, `font/ttf` or `font/otf`.
- The key's extension is the format. Saving checks the first four bytes against it: `wOF2` for WOFF2,
  `00 01 00 00` or `true` for TTF, `OTTO` for OTF. A mismatch (a renamed file or an image) is refused with 422.
- `GET /v1/theming/font/file` re-checks the same signature as it streams (the upload URL outlives the save) and sends
  the key's own type with `nosniff`. Anything else is a 404, as before.
- One font per business, as before. The console accepts all three and previews any of them through `FontFace`.
  Converting between formats is out of scope: no font tooling runs on the server.

## Consequences

- A business that wants its font on every till uploads TTF or OTF; browsers load those too, at two to three times
  the bytes of WOFF2 (still capped at 2 MiB).
- TTF and OTF are parsed by the OS font engine on iOS and Android, which does not sanitise tables the way browsers
  (OTS) do. The exposure is bounded: only a business's own writer can upload, and only that business's devices load
  the file. The signature check is a type check, not validation of the font tables.
- The POS does not load the uploaded font yet. That needs a device-authenticated font route, an offline cache, and
  `expo-font` loading on the till; it is a follow-up, recorded in PROGRESS.

## Status note (2026-12-12)

The follow-up above is built; the decision is unchanged. `GET /v1/theming/font/file` also accepts a signed till
request (tenant from the device, 404 for another business). `theming.font.changed@v1` reaches tills through the
`theme` sync dataset. iOS and Android tills keep one TTF or OTF file in the app's document folder and register it with
`expo-font`; web and desktop tills load the bytes through `FontFace` without an offline copy. The font loads in the
background: the curated body font shows until it lands, and on any failure.
