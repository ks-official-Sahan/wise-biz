import { join } from "node:path";

import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");

let db: TestDatabase;
let app: pg.Pool;

beforeAll(async () => {
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: dir("infra") },
    { module: "audit", dir: dir("audit") },
    { module: "loyalty", dir: join(import.meta.dirname, "..", "migrations") },
  ]);
  app = createPool(db.url("app"), { max: 2 });
});
afterAll(async () => {
  await app.end();
  await db.drop();
});

// Gate tables are written by the consumer and settlement code, which run as wb_worker (apps/workers). The HTTP role
// wb_app only reads them, so it must not be able to insert: a forged gate row would skip the event's checks.
describe("wb_app grants on loyalty gate tables", () => {
  for (const table of [
    "sale_postings",
    "earn_reversals",
    "pending_reversals",
    "redemption_settlements",
  ]) {
    it(`cannot INSERT into loyalty.${table}`, async () => {
      const tenantId = uuidv7();
      const err = await withTenantTx(app, { tenantId, requestId: "grant-test" }, (tx) =>
        tx.query(`insert into loyalty.${table} default values`),
      ).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err?.message).toMatch(new RegExp(`permission denied for table ${table}`));
    });
  }
});
