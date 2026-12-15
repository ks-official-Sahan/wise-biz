# 0039. Own platform invoices, paid by pay link or bank transfer

Status: Accepted
Date: 2026-12-15

## Context

P2-09 needs a way to bill tenants. The step left the choice open between a third-party subscription-billing service and our own invoicing. Many such services do not serve Sri Lankan merchants, which is our first market. Our payment gateway adapters cannot charge a stored card (no merchant-initiated charges). P2-08 already ships hosted pay links.

## Decision

- wise-biz issues its own **platform invoices**: one per subscription period, and a monthly one for pay-as-you-go usage.
- A tenant pays through a hosted pay link or by bank transfer. A platform admin marks a bank transfer as paid. A pay-link payment marks the invoice paid when the payment is confirmed.
- Late payment drives the subscription lifecycle: past due, then grace, then suspended.
- No third-party subscription-billing service.
- Stored-card auto-charge is deferred. It needs merchant-initiated charges in the gateway adapters and gets its own ADR and step.

## Consequences

- Billing calls the gateway adapters directly with wise-biz's own merchant credentials, passed as secret parameters. There is no internal "platform tenant": a platform invoice is not a tenant's pay link.
- Platform invoices are priced in the tenant's base currency (LKR or USD first), carry VAT at a platform-set rate, and use one gapless platform-wide number.
- Collection is manual or tenant-initiated, so the past-due rate depends on owner notices.
- Revisit this ADR when card-on-file support lands.
