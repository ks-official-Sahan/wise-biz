import { join } from "node:path";

import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { letterhead } from "../src/letterhead.ts";

import { createBusiness, inTenant, migrationsDir } from "./helpers.ts";

import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const modules = join(import.meta.dirname, "..", "..");

let db: TestDatabase;
let app: pg.Pool;
let worker: pg.Pool;
let tenantId: string;
let branchId: string;

beforeAll(async () => {
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: join(modules, "infra", "migrations") },
    { module: "audit", dir: join(modules, "audit", "migrations") },
    { module: "tenancy", dir: migrationsDir },
  ]);
  app = createPool(db.url("app"), { max: 2 });
  worker = createPool(db.url("worker"), { max: 2 });
  tenantId = await createBusiness(app, uuidv7(), "Corner Shop");
  const rows = (await inTenant(app, tenantId, (q) => q("select id from tenancy.branches"))) as {
    id: string;
  }[];
  branchId = rows[0]?.id ?? "";
});
afterAll(async () => {
  await app.end();
  await worker.end();
  await db.drop();
});

// Quote PDFs (wb_app) and customer status emails (wb_worker, grant in 0014) are signed with these names.
describe("letterhead", () => {
  const read = (pool: pg.Pool, t: string, b: string) =>
    withTenantTx(pool, { tenantId: t, requestId: "test" }, (tx) => letterhead(tx, t, b));

  it("returns business and branch names for wb_app and wb_worker", async () => {
    for (const pool of [app, worker]) {
      const l = await read(pool, tenantId, branchId);
      expect(l.businessName).toBe("Corner Shop");
      expect(l.branchName).toEqual(expect.any(String));
    }
  });

  it("gives a null branch for an unknown branch id", async () => {
    expect((await read(worker, tenantId, uuidv7())).branchName).toBeNull();
  });

  it("reveals nothing about another tenant (RLS)", async () => {
    const other = uuidv7();
    expect(await read(worker, other, branchId)).toEqual({ businessName: "", branchName: null });
  });
});
