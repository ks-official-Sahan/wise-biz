# 0037. Change to points: an opt-in round-up credited to loyalty

Status: Accepted
Date: 2026-12-13

## Context

P2-08 grill question Q2 first read as "the till rounds every cash bill up and credits the extra as points". The
follow-up answers (2026-12-13) narrowed it:

- In LKR rounding up the cents is trivial; in USD or GBP the extra is real money. So the round-up is always the
  customer's choice, and so is the amount (2.37 to 2.40, 2.50 or 3.00; 1,299 to 1,300).
- Without a customer on the sale, nothing is rounded up. The till asks for a mobile number first; the cashier may
  skip it.
- Only cash rounds. A card-only sale never does; in a split sale only the cash that finishes the sale does.
- The extra is credited at the point value. Points stay whole: the part of a point is carried until it adds up.
- Round-up points do not count toward the tier. A void takes them back; a return keeps them (the extra is not
  refunded).

Price lists already carry `cashIncrementMinor`, rounded half-up by the pricing engine. In some countries that rounding
is required by law (no 1-cent coins), so it rounds down as often as up and is not the customer's choice.

## Decision

- **Two separate things.** Price-list cash rounding stays as it is: `cashRoundingMinor`, part of the priced total,
  re-derived by the server. The new step is **change to points**: after the cash is entered, the till offers to
  turn some or all of the change into points. It is not part of pricing.
- **Sale command and event.** `changeToPointsMinor` (integer, ≥ 0, default 0) on the sale command, the sale row
  (sales migration 0004) and `sales.sale.completed@v1`. The field is additive, and older events read as 0. The server
  accepts a positive value only when the sale has a customer and a cash tender. It must also equal what the cash
  tenders kept: the sum over cash tenders of `receivedMinor - amountMinor - changeMinor`. So it can never be more
  than the change due. A sale that breaks this is refused (422); it is not flagged and kept.
- **Cash drawer.** The kept change is cash in the drawer. The shift's expected cash adds it for sales in the shift,
  and subtracts it again for sales voided in the shift. The Z-report shows it on its own line.
- **Loyalty.** Two new ledger kinds: `roundup` (points > 0) and `reverse_roundup` (points < 0). Neither moves
  `lifetime_earned`, so neither moves the tier. Round-up credits carry no `expires_at`, so they never expire: the
  customer paid money for them. Each account keeps `pending_minor`, the carried part of a point, always below one
  point's value at the time of the credit.
  - Credit: `total = pending_minor + changeToPointsMinor`. The account gets `floor(total / pointValueMinor)` points,
    and the remainder becomes the new `pending_minor`.
  - The program must be on and in the sale's currency. Otherwise the till does not offer the step, and the server
    keeps the cash but credits nothing; it does not refuse a sale that the till already completed offline.
  - Void: the same amount comes back off. It is taken from `pending_minor` first, then from whole points (rounded
    up), with the leftover returned to `pending_minor`. `sale_postings` records the credit, so a redelivery, or a void
    that arrives before its sale, changes nothing twice.
- **Mobile-only join.** The till creates the customer offline with only a mobile number, through the existing
  `create_customer` outbox command. The display name is a placeholder that the console can edit later. No marketing
  consent is asked or implied. If the number already belongs to someone, the existing possible-duplicate flag catches
  it, so the sale is not stranded.

## Consequences

- The work is in two steps: P2-08f (server: sales and loyalty) and P2-08g (till: offer, mobile join, receipt and
  customer display).
- Reports count sales at the priced total. The kept change is a loyalty liability, not revenue; it shows only in the
  shift's cash and in loyalty.
- If the point value changes later, `pending_minor` stays in money and the next credit converts it at the new value.
- Round-up points never expire, while earned points may (ADR 0026 program expiry). A future rule "paid value can
  expire" would need a new ADR.
