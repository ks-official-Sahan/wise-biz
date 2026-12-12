import { join } from "node:path";

import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { DomainError } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { seedDemoTenant } from "@wise-biz/module-tenancy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { storefrontPorts } from "../src/storefront-ports.ts";

import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

/** The storefront bridge against the real tenancy, catalogue, pricing, inventory and theming schemas. */
const modulesDir = join(import.meta.dirname, "..", "..", "..", "modules");
const T = uuidv7();
const OWNER = uuidv7();
const CAT = uuidv7();
const PRODUCT = uuidv7();
const VARIANT = uuidv7();
const LIST = uuidv7();

let db: TestDatabase;
let pool: pg.Pool;
let admin: pg.Pool;
const unwired = () => Promise.reject(new Error("checkout deps are not used by these read tests"));
const ports = storefrontPorts(undefined, {
  customers: { findOrCreateByEmail: unwired },
  orders: { create: unwired, get: unwired },
  payments: { accepts: () => false, open: unwired, redirect: unwired },
  mailer: { send: unwired },
});
const read = <R>(fn: Parameters<typeof withTenantTx<R>>[2]): Promise<R> =>
  withTenantTx(pool, { tenantId: T, requestId: "req-12345678" }, fn);

beforeAll(async () => {
  db = await testDatabase();
  await migrate(
    db.url("migrator"),
    [
      "infra",
      "audit",
      "tenancy",
      "catalog",
      "pricing",
      "inventory",
      "theming",
      "search",
      "orders",
    ].map((module) => ({ module, dir: join(modulesDir, module, "migrations") })),
  );
  pool = createPool(db.url("app"));
  admin = createPool(db.url("admin"));
  await seedDemoTenant(pool, {
    tenantId: T,
    ownerUserId: OWNER,
    members: [],
    now: new Date(),
    ids: { uuidv7 },
    requestId: "req-12345678",
  });
  await admin.query(
    "insert into catalog.categories (id, tenant_id, name, path) values ($1, $2, 'Tea', array[$1]::uuid[])",
    [CAT, T],
  );
  await admin.query(
    `insert into catalog.products (id, tenant_id, name, description, category_id, created_by, updated_by)
     values ($1, $2, 'Ceylon black tea', 'Loose leaf', $3, $4, $4)`,
    [PRODUCT, T, CAT, OWNER],
  );
  await admin.query(
    `insert into catalog.variants (id, tenant_id, product_id, sku, name, created_by, updated_by)
     values ($1, $2, $3, 'TEA-100', '100 g', $4, $4)`,
    [VARIANT, T, PRODUCT, OWNER],
  );
  const region = uuidv7();
  await admin.query(
    `insert into pricing.tax_regions (id, tenant_id, code, name, inclusive, strategy)
     values ($1, $2, 'lk', 'LK', false, 'per-line')`,
    [region, T],
  );
  await admin.query(
    `insert into pricing.price_lists (id, tenant_id, name, currency, tax_region_id)
     values ($1, $2, 'Retail', 'LKR', $3)`,
    [LIST, T, region],
  );
  await admin.query(
    "insert into pricing.prices (tenant_id, price_list_id, variant_id, price_minor) values ($1, $2, $3, 125000)",
    [T, LIST, VARIANT],
  );
});
afterAll(async () => {
  await pool.end();
  await admin.end();
  await db.drop();
});

describe("storefrontPorts", () => {
  it("reads the store name and the default price list currency", async () => {
    const store = await read((tx) => ports.store(tx, T));
    expect(store).toMatchObject({ currency: "LKR", theme: null });
    expect(typeof store?.name).toBe("string");
  });

  it("returns nothing for an unknown tenant", async () => {
    const other = uuidv7();
    const store = await withTenantTx(pool, { tenantId: other, requestId: "req-12345678" }, (tx) =>
      ports.store(tx, other),
    );
    expect(store).toBeUndefined();
  });

  it("lists categories and products with their variants", async () => {
    const cats = await read((tx) => ports.categories(tx, T));
    expect(cats).toEqual([{ id: CAT, parentId: null, name: "Tea" }]);
    const page = await read((tx) => ports.products(tx, T, { limit: 10, categoryId: CAT }));
    expect(page.next).toBeNull();
    expect(page.products.map((p) => p.id)).toEqual([PRODUCT]);
    const one = await read((tx) => ports.product(tx, T, PRODUCT));
    expect(one?.variants.map((v) => v.sku)).toEqual(["TEA-100"]);
  });

  it("picks the default price list for checkout, the one public prices come from", async () => {
    const list = await read((tx) => ports.checkoutPriceList(tx, T, new Date()));
    expect(list).toEqual({ id: LIST, currency: "LKR" });
    const before = await read((tx) => ports.checkoutPriceList(tx, uuidv7(), new Date()));
    expect(before).toBeUndefined();
  });

  it("prices variants from the default list and reports missing stock as absent", async () => {
    const at = new Date();
    const prices = await read((tx) => ports.prices(tx, T, [VARIANT], at));
    expect(prices.get(VARIANT)).toBe(125000);
    const stock = await read((tx) => ports.stock(tx, T, [VARIANT]));
    expect(stock.has(VARIANT)).toBe(false);
  });
});

describe("storefrontPorts with media, search and checkout", () => {
  const sent: { to: string; subject: string; text: string }[] = [];
  let getResult: () => Promise<unknown> = unwired;
  const OTHER = uuidv7();
  const order = {
    id: uuidv7(),
    orderRef: "WEB-0001",
    status: "open",
    currency: "LKR",
    discountMinor: 0,
    taxMinor: 0,
    totalMinor: 250000,
    paidMinor: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    lines: [
      { variantId: VARIANT, qty: "2", unitPriceMinor: 125000, totalMinor: 250000 },
      { variantId: OTHER, qty: "1", unitPriceMinor: 0, totalMinor: 0 },
    ],
  };
  const full = storefrontPorts("https://cdn.test", {
    customers: { findOrCreateByEmail: () => Promise.resolve({ customerId: "c-1" }) as never },
    orders: {
      create: () => Promise.resolve(order) as never,
      get: () => getResult() as never,
    },
    payments: {
      accepts: (currency) => currency === "LKR",
      open: () => Promise.resolve("pay-1"),
      redirect: () => Promise.resolve("http://gw.test/pay/1"),
    },
    mailer: {
      send: (m) => {
        sent.push(m);
        return Promise.resolve();
      },
    },
  });
  const ctx = { tenantId: T } as never;

  it("serves confirmed images only, falling back to the original for a skipped width", async () => {
    await admin.query(
      `insert into catalog.product_media (tenant_id, product_id, asset_key, alt, content_type, sizes, uploaded_at, position)
       values ($1, $2, 'tea/tin', 'Tea tin', 'image/webp', '{original,128}', now(), 0),
              ($1, $2, 'tea/pending', null, 'image/webp', '{original}', null, 1)`,
      [T, PRODUCT],
    );
    const p = await read((tx) => full.product(tx, T, PRODUCT));
    expect(p?.images).toEqual([
      {
        variantId: null,
        alt: "Tea tin",
        src: {
          128: "https://cdn.test/tea/tin/128.webp",
          512: "https://cdn.test/tea/tin/original.webp",
          1024: "https://cdn.test/tea/tin/original.webp",
        },
      },
    ]);
    expect(await read((tx) => full.product(tx, T, uuidv7()))).toBeUndefined();
  });

  it("pages products by id and says when there is a next page", async () => {
    const second = uuidv7();
    await admin.query(
      `insert into catalog.products (id, tenant_id, name, created_by, updated_by)
       values ($1, $2, 'Green tea', $3, $3)`,
      [second, T, OWNER],
    );
    const first = await read((tx) => full.products(tx, T, { limit: 1 }));
    expect(first.products.map((p) => p.id)).toEqual([PRODUCT]);
    expect(first.next).toBe(PRODUCT);
    const rest = await read((tx) => full.products(tx, T, { limit: 1, after: PRODUCT }));
    expect(rest.products.map((p) => [p.id, p.variants])).toEqual([[second, []]]);
    expect(rest.next).toBeNull();
  });

  it("collapses variant search hits to products and returns nothing for no hits", async () => {
    await admin.query(
      `insert into search.search_documents
         (tenant_id, kind, entity_id, product_id, title, sku, tsv, source_time)
       values ($1, 'variant', $2, $3, 'Ceylon black tea 100 g', 'TEA-100',
               search.doc_tsv('Ceylon black tea 100 g', 'TEA-100', '{}', '{}'), now())`,
      [T, VARIANT, PRODUCT],
    );
    const hits = await read((tx) => full.search(tx, T, "ceylon", 10));
    expect(hits.map((p) => p.id)).toEqual([PRODUCT]);
    expect(await read((tx) => full.search(tx, T, "qqqxxzz", 10))).toEqual([]);
  });

  it("skips the queries for empty variant lists", async () => {
    const empty = await read(async (tx) => ({
      prices: await full.prices(tx, T, [], new Date()),
      stock: await full.stock(tx, T, []),
    }));
    expect(empty.prices.size + empty.stock.size).toBe(0);
  });

  it("places and reads an order with shopper line names, and hides orders that are not the shopper's", async () => {
    expect(await read((tx) => full.shopperCustomer(tx, ctx, "a@example.test"))).toBe("c-1");
    const placed = await read((tx) => full.placeOrder(tx, ctx, { lines: [] } as never));
    expect(placed.lines.map((l) => l.name)).toEqual(["Ceylon black tea", OTHER]);
    // The shopper sees the balance, never staff, tender or refund detail.
    expect(placed).toMatchObject({ paidMinor: 0, payOnline: true });
    for (const k of ["payments", "cancelRefundMinor", "customerId", "branchId", "notes"])
      expect(placed).not.toHaveProperty(k);
    getResult = () => Promise.resolve({ ...order, paidMinor: 250000 });
    expect((await read((tx) => full.order(tx, ctx, order.id)))?.payOnline).toBe(false);
    getResult = () => Promise.resolve({ ...order, status: "cancelled" });
    expect((await read((tx) => full.order(tx, ctx, order.id)))?.payOnline).toBe(false);
    getResult = () => Promise.resolve({ ...order, currency: "USD" });
    expect((await read((tx) => full.order(tx, ctx, order.id)))?.payOnline).toBe(false);
    expect(await read((tx) => full.openPayment(tx, ctx, order.id))).toBe("pay-1");
    getResult = () => Promise.resolve(order);
    expect((await read((tx) => full.order(tx, ctx, order.id)))?.orderRef).toBe("WEB-0001");
    getResult = () => Promise.reject(new DomainError("NOT_FOUND", "no such order"));
    expect(await read((tx) => full.order(tx, ctx, order.id))).toBeUndefined();
    getResult = () => Promise.reject(new Error("db down"));
    await expect(read((tx) => full.order(tx, ctx, order.id))).rejects.toThrow("db down");
  });

  it("mails the sign-in code with the store name", async () => {
    await full.sendSignInCode({ to: "a@example.test", code: "123456", storeName: "Demo Tea" });
    expect(sent).toEqual([
      expect.objectContaining({
        to: "a@example.test",
        subject: "123456 is your Demo Tea sign-in code",
      }),
    ]);
    expect(sent[0]?.text).toContain("expires in 10 minutes");
  });
});

describe("storefrontPorts.ordersByDay", () => {
  it("counts storefront orders per UTC day from fromDay, leaving out other channels and tenants", async () => {
    const other = uuidv7();
    const row = (tenant: string, n: number, channel: string, createdAt: string) =>
      admin.query(
        `insert into orders.orders (tenant_id, id, order_no, channel, kind, fulfilment, status,
           branch_id, location_id, price_list_id, currency, total_minor, created_by, created_at)
         values ($1, $2, $3, $4, 'standard', 'pickup', 'confirmed', $5, $5, $5, 'LKR', 1000, $6, $7)`,
        [tenant, uuidv7(), n, channel, uuidv7(), OWNER, createdAt],
      );
    await row(T, 1, "storefront", "2026-01-02T10:00:00Z");
    await row(T, 2, "storefront", "2026-01-02T23:59:59Z");
    await row(T, 3, "storefront", "2026-01-03T00:00:00Z");
    await row(T, 4, "counter", "2026-01-02T12:00:00Z");
    await row(T, 5, "storefront", "2026-01-01T23:59:59Z");
    await row(other, 1, "storefront", "2026-01-02T12:00:00Z");

    const days = await read((tx) => ports.ordersByDay(tx, T, "2026-01-02"));
    expect(days).toEqual([
      { day: "2026-01-02", orders: 2 },
      { day: "2026-01-03", orders: 1 },
    ]);
  });
});
