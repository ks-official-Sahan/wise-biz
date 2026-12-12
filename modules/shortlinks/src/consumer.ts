import { receiptCode } from "@wise-biz/receipt";
import { z } from "zod";

import { SaleCompletedEnvelope, snapshotOf } from "./snapshot.ts";

import type { PoolClient } from "pg";

export const SHORTLINKS_CONSUMER = "shortlinks.receipt-links";
const SALE_COMPLETED = "sales.sale.completed@v1";
const LOGO_CHANGED = "theming.logo.changed@v1";

/**
 * Writes the receipt link of one sale inside the consumer's transaction (the bus has set app.tenant_id to the event's
 * tenant, so RLS WITH CHECK rejects a row for any other tenant). Idempotent on (tenant_id, sale_id): a redelivery
 * inserts nothing and returns false. The code is recomputed from the sale id, the same way the terminal printed it.
 */
export async function applyReceiptLink(client: PoolClient, payload: unknown): Promise<boolean> {
  const e = SaleCompletedEnvelope.parse(payload);
  const r = await client.query(
    `insert into shortlinks.receipt_links (tenant_id, code, sale_id, snapshot)
     values ($1, $2, $3, $4::jsonb)
     on conflict (tenant_id, sale_id) do nothing`,
    [e.tenantId, receiptCode(e.data.saleId), e.data.saleId, JSON.stringify(snapshotOf(e.data))],
  );
  return r.rowCount === 1;
}

// Only the fields the receipt page needs; theming's own schema validated the rest before it emitted.
const LogoChangedEnvelope = z.object({
  tenantId: z.uuid(),
  data: z.object({ version: z.number().int().min(1), light: z.string().nullable() }),
});

/**
 * Projects a tenant's light logo for the public receipt page, inside the consumer's transaction. Only a newer version
 * overwrites, so redelivered and out-of-order events change nothing (returns false). A null key keeps the row as a
 * tombstone. The table's CHECK rejects a key outside the tenant's own prefix.
 */
export async function applyTenantLogo(client: PoolClient, payload: unknown): Promise<boolean> {
  const e = LogoChangedEnvelope.parse(payload);
  const r = await client.query(
    `insert into shortlinks.tenant_logos (tenant_id, light_key, version)
     values ($1, $2, $3)
     on conflict (tenant_id) do update
       set light_key = excluded.light_key, version = excluded.version, updated_at = now()
       where tenant_logos.version < excluded.version`,
    [e.tenantId, e.data.light, e.data.version],
  );
  return r.rowCount === 1;
}

export interface ReceiptLinkConsumer {
  readonly name: string;
  readonly events: readonly string[];
  readonly maxAttempts: number;
  readonly handle: (
    event: { readonly type: string; readonly payload: unknown },
    ctx: { readonly client: PoolClient },
  ) => Promise<void>;
}

/** Structural twin of @wise-biz/events ConsumerDefinition (the workers pass it to the bus, which accepts it by shape). */
export function createReceiptLinkConsumer(): ReceiptLinkConsumer {
  return {
    name: SHORTLINKS_CONSUMER,
    events: [SALE_COMPLETED, LOGO_CHANGED],
    maxAttempts: 5,
    handle: async (event, ctx) => {
      // The bus delivers only the subscribed events; `type` is the bare name (no @vN).
      if (event.type === "theming.logo.changed") await applyTenantLogo(ctx.client, event.payload);
      else await applyReceiptLink(ctx.client, event.payload);
    },
  };
}
