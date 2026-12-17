import { z } from "zod";

import { channelFor, noticesOf } from "./realtime.ts";

import type { Dataset } from "./datasets.ts";
import type { ChangeNotice } from "./realtime.ts";
import type { PoolClient } from "pg";

export { DATASETS, isDataset } from "./datasets.ts";
export type { Dataset } from "./datasets.ts";

export interface ChangeRow {
  readonly dataset: Dataset;
  readonly scopeKey: string;
  readonly entity: string;
  readonly entityId: string;
  readonly op: "upsert" | "delete";
  readonly version: number;
  readonly payload: unknown;
}

/**
 * Tolerant reader of the producers' events (consumer-driven: no import of the owning modules). Producers' events are
 * fat, so the payload is the entity as the device needs it. Unknown shapes throw, and the bus retries or dead-letters.
 */
const Envelope = z.object({
  type: z.string(),
  tenantId: z.string(),
  data: z.record(z.string(), z.unknown()),
});
const str = z.string();
/** A required string field of the event data: a missing one is a producer bug, so it throws (retry, dead-letter). */
const need = (d: Record<string, unknown>, key: string): string => {
  const v = d[key];
  if (typeof v !== "string" || v === "") throw new Error(`sync.changes: event data lacks "${key}"`);
  return v;
};
const Balances = z.object({
  balances: z.array(
    z.object({
      locationId: str,
      batchId: str.nullable(),
      qty: str,
      reserved: str,
    }),
  ),
  variantId: str,
});

/** Program settings a terminal needs offline. An allowlist: any other key the producer sends is dropped here. */
const Settings = z.object({
  enabled: z.boolean(),
  currency: str,
  pointValueMinor: z.number().int(),
  offlineCapBps: z.number().int(),
  offlineCapMaxMinor: z.number().int().nullable(),
  pendingTtlMinutes: z.number().int(),
  version: z.number().int(),
});

const upsert = (
  dataset: Dataset,
  entity: string,
  entityId: string,
  data: unknown,
  version = 0,
  scopeKey = "all",
): ChangeRow => ({ dataset, scopeKey, entity, entityId, op: "upsert", version, payload: data });
const remove = (
  dataset: Dataset,
  entity: string,
  entityId: string,
  version = 0,
  scopeKey = "all",
): ChangeRow => ({
  dataset,
  scopeKey,
  entity,
  entityId,
  op: "delete",
  version,
  payload: null,
});
const versionOf = (d: Record<string, unknown>) => (typeof d.version === "number" ? d.version : 0);

/** The pure mapping: one event in, the change rows it causes out (empty for events sync does not carry). */
export function changesOf(payload: unknown): { tenantId: string; rows: ChangeRow[] } {
  const e = Envelope.parse(payload);
  const d = e.data;
  const rows = ((): ChangeRow[] => {
    switch (e.type) {
      case "catalog.product.upserted":
        return [upsert("catalog", "product", need(d, "productId"), d)];
      case "catalog.variant.upserted":
        return [upsert("catalog", "variant", need(d, "variantId"), d)];
      case "catalog.barcode.changed":
        // The full code set of one variant: a terminal replaces that variant's codes in its barcode map.
        return [upsert("catalog", "barcodes", need(d, "variantId"), d)];
      case "catalog.variant.archived":
        return [remove("catalog", "variant", need(d, "variantId"))];
      case "catalog.barcode_rules.updated": {
        // The whole in-store label layout list; the device skips a layout it cannot use (validateRule).
        const x = z
          .object({
            rules: z.array(z.record(z.string(), z.unknown())).max(10),
            version: z.number().int().min(1),
          })
          .parse(d);
        return [upsert("catalog", "barcode_rules", "tenant", { rules: x.rules }, x.version)];
      }
      case "pricing.price_list.upserted":
        return [upsert("prices", "price_list", need(d, "priceListId"), d, versionOf(d))];
      case "pricing.price.changed": {
        const x = z
          .object({
            priceListId: str,
            version: z.number().int(),
            changes: z.array(z.object({ variantId: str, priceMinor: z.number().int().nullable() })),
          })
          .parse(d);
        return x.changes.map((c) => {
          const id = `${x.priceListId}:${c.variantId}`;
          return c.priceMinor === null
            ? remove("prices", "price", id, x.version)
            : upsert(
                "prices",
                "price",
                id,
                { priceListId: x.priceListId, variantId: c.variantId, priceMinor: c.priceMinor },
                x.version,
              );
        });
      }
      case "pricing.fx_rate.recorded":
        return [upsert("prices", "fx_rate", need(d, "fxRateId"), d)];
      case "pricing.tax_region.upserted":
        return [upsert("tax", "tax_region", need(d, "taxRegionId"), d, versionOf(d))];
      case "pricing.fee.upserted":
        return [upsert("tax", "fee", need(d, "feeId"), d, versionOf(d))];
      case "pricing.promotion.published":
        return [upsert("promotions", "promotion", need(d, "promotionId"), d, versionOf(d))];
      case "pricing.promotion.archived":
        return [remove("promotions", "promotion", need(d, "promotionId"), versionOf(d))];
      case "inventory.movement.recorded": {
        // Informational balances of a branch's stock; the scope is the location (pull resolves a branch's locations).
        const x = Balances.parse(d);
        return x.balances.map((b) =>
          upsert(
            "stock_branch",
            "stock",
            `${b.locationId}:${x.variantId}:${b.batchId ?? "-"}`,
            { variantId: x.variantId, ...b },
            0,
            b.locationId,
          ),
        );
      }
      case "inventory.count.started":
      case "inventory.count.recount_requested": {
        // An open count a till may scan into, scoped to its location. Allowlist: never expected quantities or values
        // (a count can be blind). Events from before the till fields rode along carry no kind: skipped.
        const x = z
          .object({
            countId: str,
            locationId: str,
            kind: z.enum(["full", "cycle"]).optional(),
            blind: z.boolean().optional(),
            variantIds: z.array(str).nullable().optional(),
          })
          .parse(d);
        if (x.kind === undefined || x.blind === undefined) return [];
        return [
          upsert(
            "counts",
            "count",
            x.countId,
            {
              countId: x.countId,
              locationId: x.locationId,
              kind: x.kind,
              blind: x.blind,
              variantIds: x.variantIds ?? null,
            },
            0,
            x.locationId,
          ),
        ];
      }
      case "inventory.count.closed":
      case "inventory.count.cancelled":
        // Counting is over: the till drops the count (a recount reopens it with a new upsert).
        return [remove("counts", "count", need(d, "countId"), 0, need(d, "locationId"))];
      case "procurement.transfer.dispatched": {
        // A transfer on its way to a location of this branch, for the till to receive. Allowlist: never cost or value.
        // Events from before the version rode along are skipped (the till could not send a receive without it).
        const x = z
          .object({
            transferId: str,
            transferNo: z.number().int(),
            version: z.number().int().optional(),
            fromLocationId: str,
            toLocationId: str,
            lines: z.array(
              z.object({ line: z.number().int(), variantId: str, dispatchedQty: str }),
            ),
          })
          .parse(d);
        if (x.version === undefined) return [];
        return [
          upsert(
            "transfers",
            "transfer",
            x.transferId,
            {
              transferId: x.transferId,
              transferNo: x.transferNo,
              version: x.version,
              fromLocationId: x.fromLocationId,
              toLocationId: x.toLocationId,
              lines: x.lines.map((l) => ({
                line: l.line,
                variantId: l.variantId,
                dispatchedQty: l.dispatchedQty,
              })),
            },
            0,
            x.toLocationId,
          ),
        ];
      }
      case "procurement.transfer.received":
        // A dispatched transfer can only be received (never cancelled), so this is its one way off the till.
        return [remove("transfers", "transfer", need(d, "transferId"), 0, need(d, "toLocationId"))];
      case "loyalty.settings.updated": {
        const x = Settings.parse(d);
        return [upsert("loyalty", "settings", "settings", x, x.version)];
      }
      case "theming.theme.published": {
        // The design is validated on the device (parseThemeInput); a bad one falls back to the platform theme there.
        const x = z
          .object({
            themeId: str,
            version: z.number().int().min(1),
            name: str,
            input: z.record(z.string(), z.unknown()),
          })
          .parse(d);
        return [
          upsert(
            "theme",
            "theme",
            "tenant",
            { themeId: x.themeId, version: x.version, name: x.name, input: x.input },
            x.version,
          ),
        ];
      }
      case "theming.font.changed": {
        // Only id and version ride: the till fetches the file signed, so the storage key never leaves the server.
        const x = z
          .object({
            fontId: z.string(),
            version: z.number().int().min(1),
            key: z.string().nullable(),
          })
          .parse(d);
        return [
          x.key === null
            ? remove("theme", "font", "tenant", x.version)
            : upsert(
                "theme",
                "font",
                "tenant",
                { fontId: x.fontId, version: x.version },
                x.version,
              ),
        ];
      }
      case "theming.logo.changed": {
        // Only the receipt raster rides to tills (rides in the theme dataset: no new scope). The device re-checks its size.
        const x = z
          .object({
            version: z.number().int().min(1),
            receipt: z
              .object({ width: z.number().int(), height: z.number().int(), bits: z.string() })
              .nullable(),
          })
          .parse(d);
        return [
          x.receipt === null
            ? remove("theme", "receipt_logo", "tenant", x.version)
            : upsert("theme", "receipt_logo", "tenant", x.receipt, x.version),
        ];
      }
      case "theming.receipt_template.changed": {
        const x = z
          .object({
            templateId: str,
            branchId: str.nullable(),
            version: z.number().int().min(1),
            template: z
              .object({
                paper: z.enum(["58", "80"]),
                invoicePrefix: z.string(),
                footerText: z.string(),
                blocks: z.array(z.record(z.string(), z.unknown())),
              })
              .optional(),
          })
          .parse(d);
        // Events from before the template rode along: nothing to print with, the next save sends it.
        if (x.template === undefined) return [];
        return [
          upsert(
            "receipt_template",
            "receipt_template",
            x.branchId ?? "default",
            { templateId: x.templateId, branchId: x.branchId, version: x.version, ...x.template },
            x.version,
          ),
        ];
      }
      case "loyalty.points.earned":
      case "loyalty.points.redeemed":
      case "loyalty.points.reversed":
      case "loyalty.points.expired":
      case "loyalty.points.adjusted":
      case "loyalty.tier.changed":
      case "loyalty.redemption.flagged": {
        // shortcut: every account goes to every terminal (scope "all"), upgrade to branch-relevant accounts when performance.md size budget is hit
        const x = z
          .object({
            customerId: str,
            balanceAfter: z.number().int(),
            accountVersion: z.number().int(),
          })
          .parse(d);
        return [
          upsert(
            "loyalty",
            "account",
            x.customerId,
            { customerId: x.customerId, balance: x.balanceAfter, accountVersion: x.accountVersion },
            x.accountVersion,
          ),
        ];
      }
      default:
        return [];
    }
  })();
  return { tenantId: e.tenantId, rows };
}

export const SYNC_CHANGES_CONSUMER = "sync.changes";

export interface SyncChangesConsumer {
  readonly name: string;
  readonly events: readonly string[];
  readonly maxAttempts: number;
  readonly handle: (
    event: { readonly payload: unknown },
    ctx: { readonly client: PoolClient },
  ) => Promise<void>;
}

/** One statement for all the rows of an event (a price change can carry hundreds). */
export async function applyChanges(client: PoolClient, payload: unknown): Promise<number> {
  const { tenantId, rows } = changesOf(payload);
  await insertRows(client, tenantId, rows);
  return rows.length;
}

async function insertRows(
  client: PoolClient,
  tenantId: string,
  rows: readonly ChangeRow[],
): Promise<void> {
  if (rows.length === 0) return;
  await client.query(
    `insert into sync.sync_changes (tenant_id, dataset, scope_key, entity, entity_id, op, version, payload)
     select $1, r.dataset, r.scope_key, r.entity, r.entity_id, r.op, r.version, r.payload
     from jsonb_to_recordset($2::jsonb) as r(dataset text, scope_key text, entity text, entity_id text, op text,
       version bigint, payload jsonb)`,
    [
      tenantId,
      JSON.stringify(
        rows.map((r) => ({
          dataset: r.dataset,
          scope_key: r.scopeKey,
          entity: r.entity,
          entity_id: r.entityId,
          op: r.op,
          version: r.version,
          payload: r.payload,
        })),
      ),
    ],
  );
}

const EVENTS = [
  "catalog.product.upserted@v1",
  "catalog.variant.upserted@v1",
  "catalog.variant.archived@v1",
  "catalog.barcode.changed@v1",
  "catalog.barcode_rules.updated@v1",
  "pricing.price_list.upserted@v1",
  "pricing.price.changed@v1",
  "pricing.fx_rate.recorded@v1",
  "pricing.tax_region.upserted@v1",
  "pricing.fee.upserted@v1",
  "pricing.promotion.published@v1",
  "pricing.promotion.archived@v1",
  "inventory.movement.recorded@v1",
  "inventory.count.started@v1",
  "inventory.count.recount_requested@v1",
  "inventory.count.closed@v1",
  "inventory.count.cancelled@v1",
  "procurement.transfer.dispatched@v1",
  "procurement.transfer.received@v1",
  "loyalty.settings.updated@v1",
  "loyalty.points.earned@v1",
  "loyalty.points.redeemed@v1",
  "loyalty.points.reversed@v1",
  "loyalty.points.expired@v1",
  "loyalty.points.adjusted@v1",
  "loyalty.tier.changed@v1",
  "loyalty.redemption.flagged@v1",
  "theming.theme.published@v1",
  "theming.receipt_template.changed@v1",
  "theming.logo.changed@v1",
  "theming.font.changed@v1",
  // Carries no data rows: the token is minted at pull time. The consumer only nudges devices to pull it.
  "billing.entitlements.changed@v1",
] as const;

/**
 * Structural twin of @wise-biz/events ConsumerDefinition (the workers pass it to the bus by shape). `notify` hints
 * the realtime service that a dataset moved. It runs inside the handler's transaction, so a hint can beat the commit:
 * terminals treat it as "pull now" and keep a slow poll as the fallback (offline-sync.md). A failing notify never
 * fails the handler.
 */
export function createSyncChangesConsumer(
  notify?: (notice: ChangeNotice) => void,
): SyncChangesConsumer {
  return {
    name: SYNC_CHANGES_CONSUMER,
    events: EVENTS,
    maxAttempts: 5,
    handle: async (event, ctx) => {
      const env = Envelope.parse(event.payload);
      if (env.type === "billing.entitlements.changed") {
        // ADR 0040: a hint only. A lost one costs a slower pull (the token expires in 7 days; devices poll).
        try {
          notify?.({
            tenantId: env.tenantId,
            channel: channelFor("entitlements", "all"),
            dataset: "entitlements",
          });
        } catch {
          // best effort
        }
        return;
      }
      const { tenantId, rows } = changesOf(event.payload);
      await insertRows(ctx.client, tenantId, rows);
      if (notify === undefined) return;
      for (const n of noticesOf(tenantId, rows)) {
        try {
          notify(n);
        } catch {
          // best effort: the poll fallback covers a lost hint
        }
      }
    },
  };
}
