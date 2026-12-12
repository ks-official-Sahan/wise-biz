import { isDomainError } from "@wise-biz/errors";
import { mediaObjectKey } from "@wise-biz/module-catalog";
import { searchVariants } from "@wise-biz/module-search";

import type { TxHandle } from "@wise-biz/db";
import type { Mailer } from "@wise-biz/mailer";
import type { MEDIA_WIDTHS } from "@wise-biz/module-catalog";
import type { createCustomers } from "@wise-biz/module-customers";
import type { createOrders, OrderView } from "@wise-biz/module-orders";
import type { PaymentsStorefront } from "@wise-biz/module-payments";
import type { SfImage, SfOrder, SfProduct, StorefrontPorts } from "@wise-biz/module-storefront";

type ContentType = Parameters<typeof mediaObjectKey>[2];

interface ProductRow {
  id: string;
  name: string;
  description: string | null;
  category_id: string | null;
  updated_at: Date;
}

/** Minor units come back from bigint as strings; anything past 2^53 is a data error, not a price. */
function minor(v: string): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error("price out of safe integer range");
  return n;
}

/** What checkout borrows from the customers and orders modules and the mailer (P2-07c). */
export interface CheckoutDeps {
  customers: Pick<ReturnType<typeof createCustomers>, "findOrCreateByEmail">;
  orders: ReturnType<typeof createOrders>["storefront"];
  /** Pay online on the gateway's hosted page (P2-08b). */
  payments: PaymentsStorefront;
  mailer: Mailer;
}

/** The shopper's view of an order: drops staff, payment detail and stock fields. */
const toSfOrder = (
  o: OrderView,
  names: ReadonlyMap<string, string>,
  accepts: (currency: string) => boolean,
): SfOrder => ({
  id: o.id,
  orderRef: o.orderRef,
  status: o.status,
  currency: o.currency,
  discountMinor: o.discountMinor,
  taxMinor: o.taxMinor,
  totalMinor: o.totalMinor,
  paidMinor: o.paidMinor,
  payOnline:
    o.status !== "completed" &&
    o.status !== "cancelled" &&
    o.totalMinor > o.paidMinor &&
    accepts(o.currency),
  createdAt: o.createdAt,
  lines: o.lines.map((l) => ({
    variantId: l.variantId,
    name: names.get(l.variantId) ?? l.variantId,
    qty: l.qty,
    unitPriceMinor: l.unitPriceMinor,
    totalMinor: l.totalMinor,
  })),
});

/** Shopper-facing line names, one batched query per order (no N+1). A lone default variant reads as the product. */
async function lineNames(
  tx: TxHandle,
  tenantId: string,
  o: OrderView,
): Promise<Map<string, string>> {
  const r = await tx.query<{ id: string; product: string; variant: string; siblings: number }>(
    `select v.id, p.name as product, v.name as variant,
            (select count(*)::int from catalog.variants s where s.product_id = v.product_id
               and s.tenant_id = v.tenant_id and s.archived_at is null) as siblings
       from catalog.variants v join catalog.products p on p.id = v.product_id and p.tenant_id = v.tenant_id
      where v.tenant_id = $1 and v.id = any($2::uuid[])`,
    [tenantId, o.lines.map((l) => l.variantId)],
  );
  return new Map(
    r.rows.map((v) => [v.id, v.siblings > 1 ? `${v.product} · ${v.variant}` : v.product]),
  );
}

/**
 * Storefront reads catalogue, pricing, inventory and tenancy rows. Same bridge pattern as orders-ports.ts: indexed
 * queries in the caller's tenant transaction (RLS applies), so modules never read each other's tables.
 * `mediaBaseUrl` is the public (CDN) origin of the media bucket; unset means products carry no images.
 */
export function storefrontPorts(
  mediaBaseUrl: string | undefined,
  checkout: CheckoutDeps,
): StorefrontPorts {
  /** Variants and confirmed images for a page of products: two queries whatever the page size. */
  async function hydrate(
    tx: TxHandle,
    tenantId: string,
    rows: readonly ProductRow[],
  ): Promise<SfProduct[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const [variants, media] = await Promise.all([
      tx.query<{
        id: string;
        product_id: string;
        name: string;
        sku: string;
        attributes: Record<string, unknown>;
      }>(
        `select id, product_id, name, sku, attributes from catalog.variants
          where tenant_id = $1 and product_id = any($2::uuid[]) and archived_at is null
          order by product_id, id`,
        [tenantId, ids],
      ),
      mediaBaseUrl === undefined
        ? Promise.resolve({ rows: [] })
        : tx.query<{
            product_id: string;
            variant_id: string | null;
            asset_key: string;
            alt: string | null;
            content_type: ContentType;
            sizes: string[];
          }>(
            `select product_id, variant_id, asset_key, alt, content_type, sizes from catalog.product_media
              where tenant_id = $1 and product_id = any($2::uuid[]) and uploaded_at is not null
              order by product_id, position, id`,
            [tenantId, ids],
          ),
    ]);
    const byProduct = new Map<
      string,
      { variants: SfProduct["variants"][number][]; images: SfImage[] }
    >(ids.map((id) => [id, { variants: [], images: [] }]));
    for (const v of variants.rows) {
      byProduct
        .get(v.product_id)
        ?.variants.push({ id: v.id, name: v.name, sku: v.sku, attributes: v.attributes });
    }
    for (const m of media.rows) {
      // A width the uploader skipped falls back to the original.
      const url = (w: (typeof MEDIA_WIDTHS)[number]) =>
        `${mediaBaseUrl ?? ""}/${mediaObjectKey(m.asset_key, m.sizes.includes(w) ? w : "original", m.content_type)}`;
      byProduct.get(m.product_id)?.images.push({
        variantId: m.variant_id,
        alt: m.alt,
        src: { 128: url("128"), 512: url("512"), 1024: url("1024") },
      });
    }
    return rows.map((r) => {
      const extra = byProduct.get(r.id) ?? { variants: [], images: [] };
      return {
        id: r.id,
        name: r.name,
        description: r.description,
        categoryId: r.category_id,
        updatedAt: r.updated_at.toISOString(),
        variants: extra.variants,
        images: extra.images,
      };
    });
  }

  return {
    store: async (tx, tenantId) => {
      const r = await tx.query<{ name: string; currency: string; theme: unknown }>(
        `select t.name,
            (select th.input from theming.themes th
              where th.tenant_id = t.tenant_id and th.status = 'published') as theme,
            coalesce(
            (select pl.currency from pricing.price_lists pl
              where pl.tenant_id = t.tenant_id and pl.branch_id is null and pl.customer_group is null
                and pl.archived_at is null
                and (pl.valid_from is null or pl.valid_from <= now())
                and (pl.valid_to is null or pl.valid_to > now())
              order by pl.created_at, pl.id limit 1),
            t.currency,
            'XXX') as currency
           from tenancy.tenants t where t.tenant_id = $1`,
        [tenantId],
      );
      // XXX (ISO 4217 "no currency") only before onboarding sets one; such a store has no prices to show either.
      return r.rows[0];
    },

    categories: async (tx, tenantId) => {
      const r = await tx.query<{ id: string; parent_id: string | null; name: string }>(
        "select id, parent_id, name from catalog.categories where tenant_id = $1 order by path, name",
        [tenantId],
      );
      return r.rows.map((c) => ({ id: c.id, parentId: c.parent_id, name: c.name }));
    },

    products: async (tx, tenantId, q) => {
      // Keyset on uuidv7 id (insertion order); one extra row tells us whether a next page exists.
      const r = await tx.query<ProductRow>(
        `select id, name, description, category_id, updated_at from catalog.products
          where tenant_id = $1 and archived_at is null
            and ($2::uuid is null or id > $2) and ($3::uuid is null or category_id = $3)
          order by id limit $4`,
        [tenantId, q.after ?? null, q.categoryId ?? null, q.limit + 1],
      );
      const page = r.rows.slice(0, q.limit);
      const products = await hydrate(tx, tenantId, page);
      return { products, next: r.rows.length > q.limit ? (page.at(-1)?.id ?? null) : null };
    },

    product: async (tx, tenantId, id) => {
      const r = await tx.query<ProductRow>(
        `select id, name, description, category_id, updated_at from catalog.products
          where tenant_id = $1 and id = $2 and archived_at is null`,
        [tenantId, id],
      );
      return (await hydrate(tx, tenantId, r.rows))[0];
    },

    search: async (tx, tenantId, q, limit) => {
      // Variant hits (RLS-scoped projection) collapse to products in best-rank order; over-fetch since
      // several variants of one product can match.
      const hits = await searchVariants(tx, tenantId, q, Math.min(limit * 3, 150));
      const ids = [...new Set(hits.map((h) => h.productId))].slice(0, limit);
      if (ids.length === 0) return [];
      const r = await tx.query<ProductRow>(
        `select id, name, description, category_id, updated_at from catalog.products
          where tenant_id = $1 and id = any($2::uuid[]) and archived_at is null`,
        [tenantId, ids],
      );
      const rank = new Map(ids.map((id, i) => [id, i]));
      const rows = r.rows.toSorted((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
      return hydrate(tx, tenantId, rows);
    },

    prices: async (tx, tenantId, variantIds, at) => {
      if (variantIds.length === 0) return new Map();
      // The tenant-wide default list: no branch, no customer group, valid now; oldest first wins.
      const r = await tx.query<{ variant_id: string; price_minor: string }>(
        `with list as (
           select id from pricing.price_lists
            where tenant_id = $1 and branch_id is null and customer_group is null and archived_at is null
              and (valid_from is null or valid_from <= $3) and (valid_to is null or valid_to > $3)
            order by created_at, id limit 1)
         select p.variant_id, p.price_minor from pricing.prices p join list on p.price_list_id = list.id
          where p.tenant_id = $1 and p.variant_id = any($2::uuid[])`,
        [tenantId, variantIds, at],
      );
      return new Map(r.rows.map((p) => [p.variant_id, minor(p.price_minor)]));
    },

    stock: async (tx, tenantId, variantIds) => {
      if (variantIds.length === 0) return new Map();
      // shortcut: counts all locations, upgrade when store picks a pickup location
      const r = await tx.query<{ variant_id: string; available: string }>(
        `select variant_id, sum(qty - reserved)::text as available from inventory.stock_balances
          where tenant_id = $1 and variant_id = any($2::uuid[]) group by variant_id`,
        [tenantId, variantIds],
      );
      return new Map(
        r.rows.map((s) => [s.variant_id, Math.max(0, Math.floor(Number(s.available)))]),
      );
    },

    ordersByDay: async (tx, tenantId, fromDay) => {
      // One query, UTC days. shortcut: no (tenant_id, channel, created_at) index yet, so the scan reads every storefront
      // order of the tenant; orders_channel_idx covers the equality. Add the index in the orders module when volume shows.
      const r = await tx.query<{ day: string; orders: string }>(
        `select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::text as orders
           from orders.orders
          where tenant_id = $1 and channel = 'storefront' and created_at >= $2::timestamp at time zone 'UTC'
          group by 1 order by 1`,
        [tenantId, fromDay],
      );
      return r.rows.map((d) => ({ day: d.day, orders: Number(d.orders) }));
    },

    checkoutPriceList: async (tx, tenantId, at) => {
      // Same list the public prices come from (see `prices`), so the shopper pays what the page showed.
      const r = await tx.query<{ id: string; currency: string }>(
        `select id, currency from pricing.price_lists
          where tenant_id = $1 and branch_id is null and customer_group is null and archived_at is null
            and (valid_from is null or valid_from <= $2) and (valid_to is null or valid_to > $2)
          order by created_at, id limit 1`,
        [tenantId, at],
      );
      return r.rows[0];
    },

    shopperCustomer: async (tx, ctx, email) =>
      (await checkout.customers.findOrCreateByEmail(tx, ctx, email)).customerId,

    placeOrder: async (tx, ctx, input) => {
      const o = await checkout.orders.create(tx, ctx, { ...input, lines: [...input.lines] });
      return toSfOrder(o, await lineNames(tx, ctx.tenantId, o), checkout.payments.accepts);
    },

    order: async (tx, ctx, id) => {
      try {
        const o = await checkout.orders.get(tx, ctx, id);
        return toSfOrder(o, await lineNames(tx, ctx.tenantId, o), checkout.payments.accepts);
      } catch (e) {
        // Someone else's order, or not a storefront order: the port says "not yours" with undefined.
        if (isDomainError(e) && e.code === "NOT_FOUND") return undefined;
        throw e;
      }
    },

    openPayment: (tx, ctx, orderId) => checkout.payments.open(tx, ctx, orderId),
    paymentRedirect: (pool, ctx, paymentId, returnUrl, log) =>
      checkout.payments.redirect(pool, ctx, paymentId, returnUrl, log),

    sendSignInCode: ({ to, code, storeName }) =>
      checkout.mailer.send({
        to,
        subject: `${code} is your ${storeName} sign-in code`,
        text: `Your sign-in code for ${storeName} is ${code}.\n\nIt expires in 10 minutes. If you did not ask for it, ignore this email.`,
      }),
  };
}
