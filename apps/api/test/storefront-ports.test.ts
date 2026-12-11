import { join } from "node:path";

import { createPool, migrate, withTenantTx } from "@wise-biz/db";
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
const ports = storefrontPorts(undefined);
const read = <R>(fn: Parameters<typeof withTenantTx<R>>[2]): Promise<R> =>
  withTenantTx(pool, { tenantId: T, requestId: "req-12345678" }, fn);

beforeAll(async () => {
  db = await testDatabase();
  await migrate(
    db.url("migrator"),
    ["infra", "audit", "tenancy", "catalog", "pricing", "inventory", "theming", "search"].map(
      (module) => ({ module, dir: join(modulesDir, module, "migrations") }),
    ),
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

  it("prices variants from the default list and reports missing stock as absent", async () => {
    const at = new Date();
    const prices = await read((tx) => ports.prices(tx, T, [VARIANT], at));
    expect(prices.get(VARIANT)).toBe(125000);
    const stock = await read((tx) => ports.stock(tx, T, [VARIANT]));
    expect(stock.has(VARIANT)).toBe(false);
  });
});
