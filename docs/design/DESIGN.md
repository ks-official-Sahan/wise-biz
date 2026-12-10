---
version: beta
name: wise-biz
description: "Shelf-edge price label. Product UI for a multi-tenant POS and its console, drawn from the store's own signage: a tenant-colored rail, label cards with a colored top strip, notched shelf tags for status, big heavy numerals for money. Neutral data surfaces, one tenant hue, light by default, dark for evening shifts."
register: product
dials: { variance: 4, motion: 2, density: 6 }

typography:
  family: { body: Archivo, label: "Archivo Narrow", numeric: Archivo }
  weights: { regular: 400, semibold: 600, bold: 800 }
  size: { xs: 12, sm: 14, md: 16, lg: 20, xl: 24, 2xl: 32, 3xl: 40, 4xl: 48 }
  lineHeight: { heading: 1.2, body: 1.5 }
  money: { fontFeature: tnum, letterSpacing: 0 }
  total: { compact: 32, comfortable: 48 }

rounded: { control: 8, card: 12, pill: 999 }
spacing: [0, 2, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64]
target: { min: 48, minPointer: 24, gap: 8 }
control: { compact: { control: 48, key: 48 }, comfortable: { control: 52, key: 56 }, field: { large: 56 } }
signage: { promo: "#ffd500", onPromo: "#111418", clear: "#d7261e", onClear: "#ffffff" }
motion: { press: 140, enter: 220, exit: 160, cascadeStep: 20, cascadeCap: 10, easeOut: [0.23, 1, 0.32, 1], easeSheet: [0.32, 0.72, 0, 1] }
---

# DESIGN.md: wise-biz

Distilled reference for agents building UI. It does not replace `docs/design/ui-principles.md` (binding build rules),
`docs/design/theming.md` (tenant theming) or ADR 0011 (engine). ADR 0031 records this visual language and wins
where older text disagrees. Token names and numbers match `packages/theme/src/scales.ts` and `defaults.ts`.
Console component classes live in `apps/console/src/components/ui.module.css`. Screen layouts: `docs/design/ux.md`.

## Overview

A cashier under store light, scanning fast, queue waiting. An owner on a phone in the back office. The world is
the shelf edge they look at all day: a price label with a colored strip, a heavy number, a short narrow caption,
and a yellow or red tag when something needs doing. Speed and legibility beat decoration. This is product UI, not
a landing page: no hero bands, gradients, scroll reveals or bento grids.

## Colors

Colors are generated, never hand-picked per screen (HCT tonal palettes from the tenant brand seed, ADR 0011). Use
semantic roles only, never hex in components. The only fixed colors are the two signage colors below.

| Role | Light tone | Dark tone | Use |
|---|---|---|---|
| `canvas` | neutral 98 | neutral 6 | App background (deep grey in dark, never `#000`) |
| `surface` | neutral 99 | neutral 10 | Cards, sheets, inputs, tables |
| `surfaceRaised` | neutral 99 | neutral 17 | Keypad keys, hovered or selected rows |
| `surfaceSunken` | neutral 95 | neutral 4 | Plain tags, wells, skeletons |
| `border` / `borderStrong` | variant 87 / 50 | variant 30 / 60 | Hairline / input and control edges (3:1) |
| `text` / `textMuted` | neutral 10 / variant 30 | neutral 92 / variant 80 | Body / secondary |
| `accent`, `accentPressed`, `accentSubtle`, `accentText` | brand 40, 30, 92, 40 | brand 80, 75, 25, 80 | Rail, label strip, primary action, selection, focus |
| `danger`, `warning`, `success`, `info` (+ `Subtle`, `Text`) | locked seeds | locked seeds | Form and system status. Never brandable |

Signage (console-local CSS variables, `--wb-sign-*`, not in `@wise-biz/theme`):

| Token | Value | Use |
|---|---|---|
| `promo` / `onPromo` | `#ffd500` / `#111418` | "Act soon" tag: low stock, pending invite, draft |
| `clear` / `onClear` | `#d7261e` / `#ffffff` | "Act now" tag: overdue, out of stock, failed |

Rules:
- One tenant hue for both modes. The rail is `accent` and its text is `textOnAccent`, contrast-checked by the
  engine. There is no per-mode brand override.
- The tenant hue covers the rail plus at most about 10% of the content area: label strips, the primary action,
  selection, focus. Tables, cart and totals stay neutral.
- Signage colors appear only on tags, never as fills for buttons, cards or text.
- Status is never color alone: a tag carries a word, an alert carries an icon and text. Text 4.5:1, large text and
  totals 3:1, input borders and focus ring 3:1.

## Typography

Archivo for body and numbers, Archivo Narrow for labels and tags. Three weights: 400, 600, 800.

| Style | Size | Weight | Notes |
|---|---|---|---|
| `total` | 32 compact, 48 comfortable | 800 | Cart total and label-card figure. `tnum` |
| `title` | 24 | 800 | Screen and sheet titles |
| `heading` | 20 | 600 | Section and card heading |
| `button` | 17 | 600 | Primary and secondary button label, verb plus object |
| `body` | 16 | 400 | Default |
| `body-sm` | 14 | 400 | Tables, helper text, dense console rows |
| `label` | 14 | 600 | Archivo Narrow. Form labels, column headers, card captions, tags |
| `caption` | 12 | 400 | Meta, timestamps. 4.5:1 minimum |

- Money, quantities, SKUs and any column of numbers: `tnum`, right-aligned, never letter-spaced.
- Sentence case everywhere. No uppercase eyebrows above headings.
- Tighten tracking only at 32 px and above (about -0.02em). Body, tables and money stay at 0.
- Fonts are system fallbacks until the Archivo and Archivo Narrow WOFF2 files are self-hosted (OFL, needs approval
  to download). Layout must hold with the fallback stack.

## Layout and spacing

8-point grid. Steps 4, 8, 12, 16, 24, 32, 48 cover almost everything (full scale in the frontmatter).

- Cards: 24 outer gap between cards, 16 to 20 inner padding, 8 between related items. Inner radius equals outer
  radius minus padding.
- Single-purpose forms (sign-in, sign-up, invite accept): 56 px fields, label above, 16 between fields, 32 before
  the submit button.
- Targets 48 px minimum, 8 between adjacent targets. Console table controls may drop to 40 px on fine pointers
  only.
- Console shell: tenant rail on the left at 900 px and up; below that a bottom nav of the top four destinations plus
  a "More" sheet. Filters fold behind one "Filters" control below 900 px.

## Elevation and depth

| Level | Treatment | Use |
|---|---|---|
| 0 | `canvas`, no border | Page |
| 1 | `surface` + 1 px `border` | Cards, tables, inputs |
| 1L | Level 1 + 4 px `accent` top strip | Label card |
| 2 | `surfaceRaised` + 1 px `border` | Keypad keys, hovered rows, menus |
| 3 | Tinted shadow (light) or accent glow (dark), at most 8 px blur, no border | Dialog, sheet, palette |
| Focus | 2 px `focusRing`, offset 2 px | Every interactive element |

No drop shadows on cards. Never a shadow and a border on the same element.

## Shapes

Controls 8, cards and sheets 12, pills full. Never above 16 on a card. Buttons are 8 px controls, not pills. Tags
are notched: a 10 px point on the left with a punched hole, like a shelf tag.

## Components

- **Rail.** Tenant `accent` background, brand name 20/800, nav grouped under short narrow headings (Sell, Stock,
  People, Business). Active item is an `accentPressed` pill. The rail is the one large color field.
- **Label card.** Level 1L. Narrow caption on top, the figure in `total` style, an optional strip of supporting
  numbers, and at most one link. Linked cards are one target; press scales to 0.98.
- **Count tile.** A label card without a link: caption plus one figure. A row of tiles is a `ul`, not a grid of
  equal-weight cards with icons.
- **Tag.** Notched shelf tag, Archivo Narrow 14/600, 28 px tall. Plain (`surfaceSunken`), `promo` or `clear`.
- **Button.** 48 px tall, 24 px side padding, 17/600 label, verb plus object ("Save view", "Pay LKR 1,403.00").
  `primary` (accent), `secondary` (surface + `borderStrong`), `ghost` (`accentText`), `danger`. One primary per view.
  Pressed: scale 0.97 over 140 ms.
- **Input.** `surface`, `borderStrong`, focus swaps the border to `accent` plus the 2 px ring. `large` is 56 px with a
  17 px value. Label above, error below with an icon. Placeholder is never the label.
- **Command palette.** Opens in under 150 ms with Cmd/Ctrl+K. The input is the largest, heaviest element. First
  result selected, matched characters wrapped in `<mark>`, shortcuts shown right-aligned, results grouped like the
  rail.
- **Table (console).** Header in `label` style, `textMuted`, sentence case, 1 px row dividers, numeric columns
  right-aligned. Virtualized rows with stable keys.
- **Keypad key (POS).** `surfaceRaised`, `control.key` tall, 800 numerals. No animation on key input.
- **Toast.** Inverse (`text` bg, `surface` fg). 200 to 250 ms enter, faster exit.
- **Sheets and dialogs.** Level 3. Enter 220 ms with `easeSheet`. Focus trapped, Escape closes.
- **States.** Every data view ships loading (skeleton in the final shape), empty (what to do next), error (what
  happened, retry) and offline.

## Motion

Feedback within 100 ms, transitions done within 300 ms, ease-out or spring only, never ease-in.

- Press feedback on every button and linked card.
- List cascade: rows of a freshly loaded list fade and rise 20 ms apart, capped at the tenth row (180 ms).
- Skeletons pulse opacity only.
- Never animate scan, add line, quantity or tender keys.
- Transform and opacity only. Reduced motion removes movement and the cascade; skeletons hold still.

## Do

- Reach for a role token, then a scale token, then ask. No new raw values outside the signage pair.
- Show the one number that matters biggest; put the rest in a narrow strip under it.
- Use a tag, not a colored dot, to flag a row.
- Check light and dark, reduced motion, 375 / 768 / 1280 widths and 4.5:1 text contrast before merging.

## Don't

- No gradients, gradient text, glassmorphism, side-stripe accent borders, nested cards, or decorative status dots.
- No identical icon-card grids, no hero-metric template with a giant number and a sparkline, no eyebrow labels, no
  monospace as costume.
- No weights other than 400, 600, 800. No all-caps sentences, no em dashes in UI copy, no "please", "successfully"
  or "!".
- No dark patterns: no preselected upsells, no confirm-shaming, no hidden cancel.
- Do not copy a real retailer's signage, logo or hex palette. Tenants own the brand; this file owns structure.

## Provenance

Replaced on 2026-12-10 after the UX audit in `docs/design/ux-audit-2026-12.md`. The previous world (neutral
hairline UI distilled from public design-analysis files, Geist, weights 400/500) is retired; see ADR 0031. The
shelf-edge direction was chosen from sketches in `.impeccable/mocks/decision/`. Signage colors are generic retail
yellow and red, not taken from any brand.
