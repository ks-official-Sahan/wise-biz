# Console UX audit, 2026-12-10

Swept the console at 1440, 834 and 375 wide, light and dark, signed in as the demo owner.
Playwright 1.64 cannot install chromium on macOS 13, so the sweep ran in the desktop app's browser.
Findings are ranked by impact. Each names the law or spec it breaks and the fix that ships in the
shelf-edge redesign (ADR 0031, `docs/design/DESIGN.md`).

## Navigation and structure

| # | Finding | Law / spec | Fix |
|---|---|---|---|
| 1 | Sidebar lists 23 links in one flat column; the lower half sits below the fold at 900px tall. | Hick, Chunking, Proximity | Group into Sell, Stock, People, Business with section labels. |
| 2 | On phones only 5 sections are reachable; the other 18 need Ctrl K, which has no visible trigger below 900px. | Jakob, Fitts | Add a "More" tab that opens the command palette; show a search button in the top bar. |
| 3 | Rail is a pale surface with a pale active state; the tenant's colour appears only on tiny marks. | Von Restorff | Rail is the tenant hue; the active link is the deep tone with white text. |
| 4 | Light theme accent is green, dark theme accent is amber: two identities for one business. | Jakob (consistency) | One tenant hue drives both themes; dark mode lifts its tone. |

## Hierarchy and type

| # | Finding | Law / spec | Fix |
|---|---|---|---|
| 5 | Every weight is 400 or 500; page titles, KPI figures and labels read at the same loudness. | Von Restorff, Peak-end | Archivo 400/600/800; figures 800, titles 800, labels 600. |
| 6 | KPI figures use a monospace face; currency and decimals are the same size as the units. | Proximity | Shelf-label price: 48/800 figure, small top-aligned currency, raised decimals. |
| 7 | Each KPI card repeats an underlined "Open …" link as a second target. | Hick, Fitts | The whole card is one link. |
| 8 | Button labels are 14px; primary buttons are 44px. | Spec: 48px, 16–17px semibold | Buttons 48px, 0 24px padding, 16px/600. |

## Forms and density

| # | Finding | Law / spec | Fix |
|---|---|---|---|
| 9 | Catalog on a phone: four filter selects fill the first screen before any product. | Goal-gradient, Tesler | Filters fold into a "Filters" disclosure below 900px. |
| 10 | Inputs are 44px with a 1px edge that measures under 3:1 on the light canvas. | Spec: 3:1 edges | Inputs 48px (56px on sign-in) with a strong border token checked at 3:1. |
| 11 | Sign-in field spacing does not follow the 16/32 rhythm. | Spec: login | 16px between fields, 32px before the button, label above. |

## Feedback and motion

| # | Finding | Law / spec | Fix |
|---|---|---|---|
| 12 | Skeletons pulse but lists pop in whole. | Doherty, spec: cascade | Rows fade in with a 20ms stagger, ease-out, cut under reduced motion. |
| 13 | Command palette: first result not marked until arrow key; matches not highlighted; no shortcuts shown. | Spec: palette | First result selected, matched letters bold, shortcut hints, opens in 150ms. |

## Status and colour

| # | Finding | Law / spec | Fix |
|---|---|---|---|
| 14 | Low stock and near-expiry use the same pill badge as every other status. | Von Restorff | Shelf tag chips: yellow for low stock, red for expiry; "in range" is plain text. |
| 15 | Dark mode uses card borders and flat grey; text is full white. | Spec: dark mode | Deep grey ground, 87% white text, lifted accent, no shadows. |

## Not a design finding

- Dev-only CSP warnings with the empty-string hash come from the Next dev overlay, not app code.
- Coverage gate: `useHeldPermissions` in `apps/console/src/lib/permissions.ts` has no test (88.46% functions vs 90%).
