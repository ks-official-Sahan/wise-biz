import { appendFileSync } from "node:fs";
import { join } from "node:path";

import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MAX_EXPORT_ROWS, runExports } from "../src/export-job.ts";

import type { ObjectStore } from "@wise-biz/storage";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

/**
 * Opt-in (WB_BENCH=1): one export job over MAX_EXPORT_ROWS sale lines against the 256 MB worker budget. It runs the
 * real job (database pages, both writers, upload) and samples this process's RSS, which also holds vitest, so the
 * figure is an upper bound for a bare worker.
 */
const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");
const LINES_PER_SALE = 5;
const SALES = MAX_EXPORT_ROWS / LINES_PER_SALE;
const MB = 1024 * 1024;
const report = (line: string) => {
  const out = process.env.WB_BENCH_OUT;
  if (out === undefined) console.log(line);
  else appendFileSync(out, `${line}\n`);
};

describe.skipIf(process.env.WB_BENCH !== "1")("export job at a million lines", () => {
  const tenantId = uuidv7();
  let db: TestDatabase;
  let worker: pg.Pool;
  let admin: pg.Pool;
  beforeAll(async () => {
    db = await testDatabase();
    await migrate(db.url("migrator"), [
      { module: "infra", dir: dir("infra") },
      { module: "audit", dir: dir("audit") },
      { module: "reporting", dir: join(import.meta.dirname, "..", "migrations") },
    ]);
    worker = createPool(db.url("worker"), { max: 4 });
    admin = createPool(db.url("migrator"));
    await withTenantTx(admin, { tenantId, requestId: "bench" }, async (tx) => {
      await tx.query("set local statement_timeout = 0");
      await tx.query(
        `insert into reporting.sale_facts (tenant_id, sale_id, branch_id, terminal_id, business_date, currency,
           subtotal_minor, discount_minor, fee_minor, tax_minor, payable_minor, lines, tenders, operator_id)
         select $1, uuidv7(), b, t, date '2026-01-01' + (i % 365), 'LKR', 50000, 0, 0, 4000, 54000,
                (select jsonb_agg(jsonb_build_object('variantId', uuidv7(), 'sku', 'SKU-' || (i * 7 + k) % 90000,
                   'qty', '1.250', 'discountMinor', 0, 'taxMinor', 800, 'totalMinor', 10800, 'unitCostMinor', 7000))
                   from generate_series(1, $2::int) k),
                '[{"kind":"cash","amountMinor":54000}]'::jsonb, o
           from generate_series(1, $3::int) i,
                lateral (select uuidv7() as b, uuidv7() as t, uuidv7() as o) x`,
        [tenantId, LINES_PER_SALE, SALES],
      );
    });
    await admin.query("vacuum analyze reporting.sale_facts");
  }, 600_000);
  afterAll(async () => {
    await worker.end();
    await admin.end();
    await db.drop();
  });

  // Counts bytes like the real store sends them, without keeping the file a second time.
  let stored = 0;
  const store: ObjectStore = {
    presignPut: () => "",
    presignGet: () => "",
    put: (_key: string, body: Uint8Array | string | readonly Uint8Array[]) => {
      const parts =
        typeof body === "string" ? [Buffer.from(body)] : Array.isArray(body) ? body : [body];
      stored = (parts as readonly Uint8Array[]).reduce((n, p) => n + p.byteLength, 0);
      return Promise.resolve();
    },
    delete: () => Promise.resolve(),
  } as unknown as ObjectStore;

  it.each(["xlsx", "csv"] as const)(
    "builds the %s file inside the budget",
    async (format) => {
      await withTenantTx(admin, { tenantId, requestId: "bench" }, (tx) =>
        tx.query(
          `insert into reporting.exports (tenant_id, id, kind, params, requested_by)
         values ($1, $2, 'sales_lines', $3, $4)`,
          [
            tenantId,
            uuidv7(),
            { format, from: "2026-01-01", to: "2026-12-31", branchIds: null },
            uuidv7(),
          ],
        ),
      );
      global.gc?.();
      const base = process.memoryUsage().rss;
      let peak = base;
      const timer = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().rss);
      }, 10);
      const t0 = performance.now();
      const built = await runExports({
        pool: worker,
        store,
        ids: { uuidv7 },
        now: () => new Date(),
      });
      clearInterval(timer);
      peak = Math.max(peak, process.memoryUsage().rss);
      // Vitest hides a passing test's console; WB_BENCH_OUT names a file to keep the figures.
      report(
        `${format}: ${String(MAX_EXPORT_ROWS)} lines, file ${(stored / MB).toFixed(1)} MB, ` +
          `${((performance.now() - t0) / 1000).toFixed(1)} s, rss ${(base / MB).toFixed(0)} -> ${(peak / MB).toFixed(0)} MB`,
      );
      expect(built).toBe(1);
      const row = await withTenantTx(admin, { tenantId, requestId: "bench" }, (tx) =>
        tx.query<{ status: string; row_count: string }>(
          "select status, row_count::text from reporting.exports where tenant_id = $1 order by created_at desc limit 1",
          [tenantId],
        ),
      );
      expect(row.rows[0]).toEqual({ status: "ready", row_count: String(MAX_EXPORT_ROWS) });
      expect(peak - base).toBeLessThan(256 * MB);
    },
    600_000,
  );
});
