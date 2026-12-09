# 0029. Earn rules, operator points, campaigns and loyalty cards (P2-05e)

Status: Accepted
Date: 2026-12-09

## Context

P2-05e closes P2-05. It adds category and promotion earn rules, operator points, RFM campaigns and a loyalty card
designer, and it closes three gaps left by P2-05d (ADR 0028): moved points lost their expiry, a void of a pre-merge
earn reversed the nominal amount, and the console could not ask which permissions the caller holds.

Constraints: modules talk through events and contracts only; ledgers are insert-only; no new dependency without a
bundle and licence check; PII never leaves the customers module in plaintext.

## Decision

1. **Merge keeps expiry.** The merge consumer posts one `merge_in` row per open lot of the source (`source_line`
   0..n, each with the lot's `expires_at`; lifetime moves on line 0). Open lots come from a pure domain function that
   lets debits consume credits oldest-expiry first, the same rule the expiry watermark uses. A new ledger column
   `origin_id` points a carried lot at the credit it came from. A void or return after a merge finds the original earn
   row on any customer of the alias chain, and counts expiry taken from both the original and the carried lot, so it
   reverses only what is still live.
2. **Caller permissions.** `GET /v1/tenancy/me/permissions` returns the catalog permissions the signed-in caller holds
   in the current tenant, evaluated with the same policy matrix as `authorize`. It is a hint for the UI only; every
   route still authorizes on its own.
3. **Earn rules.** Loyalty owns `earn_rules` (kind `category` or `promotion`, target id, `multiplier_bps`, optional
   window, active flag, `version` for If-Match). Sale lines carry no category, so loyalty projects
   variant to category ids from `catalog.variant.upserted`. A line's rate is the highest of: matching category rules,
   promotion rules for any id in the sale's `promotionIds`, and 10000 (base). Rules do not stack. Earned points are
   `floor(sum(lineNet * lineBps) * tierBps / (10^8 * earnMinorPerPoint))`, rules evaluated at `completedAt`. The rate
   used is recorded on `sale_postings` so reversals use the same rate. A sale whose variant projection is missing earns
   the base rate (no retro-adjust).
4. **Operator points.** Opt-in per tenant (off by default). An insert-only `operator_activity` table, one row per
   source event, fed from `sales.sale.completed` and `sales.sale.voided`. Rules are fixed and shown in the console:
   one point per `minorPerPoint` of net sale, an upsell bonus for sales at or above a line-count threshold, and a
   monthly bonus when the operator's void rate is under a threshold. Voids never subtract points. The leaderboard is
   per branch and month, shows only points, and never shows void counts. Permission `loyalty:read`.
5. **Campaigns v1.** Customers owns an RFM projection (`customer_stats`, fed by `sales.sale.completed`, keyed by the
   alias-resolved customer) and campaigns (name, subject, text body, segment: recency days, minimum frequency,
   minimum monetary, optional group). Sending is a job inside customers: it selects the segment, keeps only customers
   whose latest `marketing` consent is granted and who have an email, decrypts the address in process, and sends
   through the `@wise-biz/mailer` port. `campaign_deliveries` is unique on (campaign, customer), so a re-run never
   sends twice. Events and logs carry ids and counts only. Body is plain text (no HTML templating in v1).
6. **Loyalty cards.** Theming owns card templates (front and back blocks: logo, name, number, QR or Code128 of the
   `WBC1:` card code, tier, free text; colours from theme tokens). The console renders a CR80 (85.6 x 54 mm) print
   sheet with CSS `@page`; the browser's print-to-PDF is the PDF. No PDF library is added.
7. **Deferred.** Apple and Google Wallet passes need signing certificates and issuer accounts per tenant; deferred to
   a later phase. Campaign HTML bodies, scheduling and SMS are deferred.

## Consequences

- Carried lots keep their dates, so a merge never extends or shortens expiry.
- Category rules depend on catalog events having reached loyalty; a brand-new variant sold before its event lands
  earns the base rate.
- The RFM projection is eventually consistent with sales; a campaign may miss a sale from the last few seconds.
- Print quality depends on the browser; tenants needing a print shop file use print-to-PDF.
