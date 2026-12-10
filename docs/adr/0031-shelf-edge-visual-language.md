# 0031. Shelf-edge visual language

Status: Accepted
Date: 2026-12-10

## Context

The December UX audit (`docs/design/ux-audit-2026-12.md`) found the console flat and hard to scan. Every card
looked the same, the type had no hierarchy (two weights, a 14 px label cap), nothing told staff what needed action,
44 px controls missed the 48 px target, and the dark theme swapped the tenant hue for a fixed amber. The owner
asked to replace the visual world rather than polish it. ADR 0011 (theme engine) and the old `DESIGN.md` pinned
several of these choices, so changing them needs a recorded decision.

## Decision

1. **World.** The UI borrows from the shelf-edge price label: a tenant-colored rail, label cards with a 4 px accent
   top strip, notched shelf tags for status, heavy numerals for money. `docs/design/DESIGN.md` is rewritten to this
   world and is the agent reference.
2. **Weights 400, 600, 800.** `@wise-biz/theme` scales gain `semibold: 600` and `bold: 800`. This supersedes the
   "no weight above 500" rule. `medium: 500` stays in the scale for existing native screens and is not used in new
   console work.
3. **No 14 px label cap.** Buttons use a 17 px semibold label. Labels and tags use Archivo Narrow at 14/600.
4. **Compact controls are 48.** The compact density's `control` rises from 44 to 48 to meet the 48 px target.
   Comfortable stays 52, keys stay 48 and 56. Single-purpose forms use 56 px fields.
5. **One tenant hue for both modes.** The dark-mode amber override in `defaults.ts` is removed. Dark mode uses the
   tenant's own accent at the dark tones the engine already generates; contrast is still checked by the engine.
6. **Archivo body font.** `archivo` joins `BODY_FONTS` and becomes the default body font; Archivo Narrow is the label
   face. Both are OFL. Until the WOFF2 files are self-hosted, the CSS falls back to system fonts.
7. **Console-local signage colors.** A fixed yellow (`#ffd500` on `#111418`) and red (`#d7261e` on `#ffffff`) live
   only as CSS variables in the console (`--wb-sign-*`), only on tags. They are not tenant-brandable and not in
   `@wise-biz/theme`, so POS and storefront are unaffected.
8. **Accent rail.** The console sidebar background is the tenant `accent`, with `textOnAccent` for its text. Below
   900 px it becomes a bottom nav plus a "More" sheet.

## Consequences

- Tenants see their brand color more (the rail) in both modes. A low-contrast brand seed is still corrected by the
  engine's contrast checks, so no tenant can produce an unreadable rail.
- Theme tests that asserted 44 px controls, the amber dark accent and the Geist default were updated to the new
  values; no test was removed.
- POS and native apps keep their screens but inherit the 48 px compact control and Archivo default on next theme
  compile. Their own restyle is a follow-up.
- Fonts need a one-time download of Archivo and Archivo Narrow WOFF2 files into the repo.
