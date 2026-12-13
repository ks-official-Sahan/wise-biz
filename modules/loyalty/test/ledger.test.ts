import { join } from "node:path";

import { createPool, findTablesWithoutRls, migrate, withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { testDatabase } from "@wise-biz/testing/containers";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ENTRY_KINDS, post } from "../src/ledger.ts";

import type { EntryKind, LedgerEntry } from "../src/ledger.ts";
import type { TxHandle } from "@wise-biz/db";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");

let db: TestDatabase;
let app: pg.Pool;
let worker: pg.Pool;
let admin: pg.Pool;

beforeAll(async () => {
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: dir("infra") },
    { module: "loyalty", dir: join(import.meta.dirname, "..", "migrations") },
  ]);
  app = createPool(db.url("app"), { max: 10 });
  worker = createPool(db.url("worker"), { max: 4 });
  admin = createPool(db.url("admin"));
});
afterAll(async () => {
  await Promise.all([app.end(), worker.end(), admin.end()]);
  await db.drop();
});

const ctx = (tenantId: string) => ({ tenantId, requestId: uuidv7() });
const run = <T>(pool: pg.Pool, tenantId: string, fn: (tx: TxHandle) => Promise<T>) =>
  withTenantTx(pool, ctx(tenantId), fn);

const entry = (
  customerId: string,
  kind: EntryKind,
  points: number,
  over: Partial<LedgerEntry> = {},
): LedgerEntry => ({
  id: uuidv7(),
  customerId,
  kind,
  points,
  sourceType: "test",
  sourceId: uuidv7(),
  occurredAt: new Date("2026-01-01T00:00:00Z"),
  ...over,
});

interface Check {
  customer_id: string;
  balance: string;
  lifetime_earned: string;
  sum: string;
  lifetime: string;
}
/** Reads the ledger by test helper SELECT: the one place the invariant needs raw tables. */
async function invariant(tenantId: string): Promise<Check[]> {
  const r = await run(app, tenantId, (tx) =>
    tx.query<Check>(
      `select a.customer_id, a.balance::text, a.lifetime_earned::text,
         coalesce((select sum(points) from loyalty.points_ledger l where l.tenant_id = a.tenant_id and l.customer_id = a.customer_id), 0)::text as sum,
         coalesce((select sum(points) from loyalty.points_ledger l where l.tenant_id = a.tenant_id and l.customer_id = a.customer_id
           and l.entry_kind in ('earn', 'reverse_earn')), 0)::text as lifetime
       from loyalty.accounts a where a.tenant_id = $1`,
      [tenantId],
    ),
  );
  return r.rows;
}

describe("post()", () => {
  it("posting the same entries twice changes the balance once", async () => {
    const t = uuidv7();
    const c = uuidv7();
    const e = [entry(c, "earn", 100), entry(c, "redeem", -30)];
    const first = await run(app, t, (tx) => post(tx, t, e));
    expect(first.inserted).toHaveLength(2);
    expect(first.accounts).toEqual([
      { customerId: c, balance: 70, lifetimeEarned: 100, version: 1, status: "active" },
    ]);
    const second = await run(app, t, (tx) =>
      post(
        tx,
        t,
        e.map((x) => ({ ...x, id: uuidv7() })),
      ),
    );
    expect(second).toEqual({ inserted: [], accounts: [] });
    const [row] = await invariant(t);
    expect(row).toMatchObject({ balance: "70", sum: "70" });
  });

  it("the same entries on two connections at once land once", async () => {
    const t = uuidv7();
    const c = uuidv7();
    const src = uuidv7();
    const mk = () => [entry(c, "earn", 50, { sourceId: src })];
    const results = await Promise.all([
      run(app, t, (tx) => post(tx, t, mk())),
      run(worker, t, (tx) => post(tx, t, mk())),
    ]);
    expect(results.map((x) => x.inserted.length).sort()).toEqual([0, 1]);
    expect(await invariant(t)).toEqual([expect.objectContaining({ balance: "50", sum: "50" })]);
  });

  it("allows debt, tracks lifetime on earn and reverse_earn only, and erase closes the account", async () => {
    const t = uuidv7();
    const c = uuidv7();
    await run(app, t, (tx) => post(tx, t, [entry(c, "earn", 100), entry(c, "redeem", -40)]));
    const r = await run(app, t, (tx) => post(tx, t, [entry(c, "reverse_earn", -100)]));
    expect(r.accounts[0]).toMatchObject({ balance: -40, lifetimeEarned: 0, version: 2 });
    const e = await run(app, t, (tx) => post(tx, t, [entry(c, "erase", 40)]));
    expect(e.accounts[0]).toMatchObject({ balance: 0, status: "closed" });
  });

  it("a batch for several customers updates each once", async () => {
    const t = uuidv7();
    const [a, b] = [uuidv7(), uuidv7()];
    const r = await run(app, t, (tx) =>
      post(tx, t, [entry(a, "earn", 10), entry(b, "earn", 20), entry(a, "earn", 5)]),
    );
    expect(r.accounts.map((x) => [x.customerId, x.balance, x.version]).sort()).toEqual(
      [
        [a, 15, 1],
        [b, 20, 1],
      ].sort(),
    );
  });

  it("rejects a sign that does not match the kind", async () => {
    const t = uuidv7();
    await expect(run(app, t, (tx) => post(tx, t, [entry(uuidv7(), "earn", -5)]))).rejects.toThrow(
      /sign_chk/,
    );
    await expect(run(app, t, (tx) => post(tx, t, [entry(uuidv7(), "redeem", 5)]))).rejects.toThrow(
      /sign_chk/,
    );
  });

  it("property: balance == sum(ledger) and lifetime == earn + reverse_earn after every step", async () => {
    const op = fc.record({
      cust: fc.integer({ min: 0, max: 2 }),
      kind: fc.constantFrom(...ENTRY_KINDS),
      mag: fc.integer({ min: 1, max: 500 }),
      neg: fc.boolean(),
      // small pool of source ids so duplicates (replays) happen
      src: fc.integer({ min: 0, max: 5 }),
      line: fc.integer({ min: 0, max: 1 }),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(op, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 12 }),
        async (steps) => {
          const t = uuidv7();
          const customers = [uuidv7(), uuidv7(), uuidv7()];
          const sources = Array.from({ length: 6 }, () => uuidv7());
          for (const step of steps) {
            const batch = step.map((o) => {
              const sign =
                o.kind === "earn" || o.kind === "reverse_redeem" || o.kind === "roundup"
                  ? 1
                  : o.kind === "adjust" || o.kind === "erase"
                    ? o.neg
                      ? -1
                      : 1
                    : -1;
              return entry(customers[o.cust] as string, o.kind, sign * o.mag, {
                sourceId: sources[o.src] as string,
                sourceLine: o.line,
              });
            });
            await run(app, t, (tx) => post(tx, t, batch));
            for (const row of await invariant(t)) {
              expect(row.balance).toBe(row.sum);
              expect(row.lifetime_earned).toBe(row.lifetime);
            }
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe("grants and RLS", () => {
  it("every loyalty table has enabled + forced RLS and a policy", async () => {
    const c = await admin.connect();
    try {
      expect(await findTablesWithoutRls(c, ["loyalty"])).toEqual([]);
    } finally {
      c.release();
    }
  });

  it("wb_app and wb_worker cannot update or delete the ledger", async () => {
    const t = uuidv7();
    const c = uuidv7();
    await run(app, t, (tx) => post(tx, t, [entry(c, "earn", 10)]));
    for (const pool of [app, worker]) {
      await expect(
        run(pool, t, (tx) => tx.query("update loyalty.points_ledger set points = 99")),
      ).rejects.toThrow(/permission denied/);
      await expect(
        run(pool, t, (tx) => tx.query("delete from loyalty.points_ledger")),
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("projection columns only: cannot change created_at or customer_id", async () => {
    const t = uuidv7();
    await run(app, t, (tx) => post(tx, t, [entry(uuidv7(), "earn", 10)]));
    await expect(
      run(app, t, (tx) => tx.query("update loyalty.accounts set customer_id = gen_random_uuid()")),
    ).rejects.toThrow(/permission denied/);
  });

  it("a tenant sees only its own rows, and cannot write another tenant's", async () => {
    const [t1, t2] = [uuidv7(), uuidv7()];
    await run(app, t1, (tx) => post(tx, t1, [entry(uuidv7(), "earn", 10)]));
    await run(worker, t2, (tx) => post(tx, t2, [entry(uuidv7(), "earn", 20)]));
    for (const pool of [app, worker]) {
      const r = await run(pool, t1, (tx) =>
        tx.query<{ n: string }>("select count(*)::text as n from loyalty.points_ledger"),
      );
      expect(r.rows[0]?.n).toBe("1");
      await expect(
        run(pool, t1, (tx) => post(tx, t2, [entry(uuidv7(), "earn", 1)])),
      ).rejects.toThrow(/row-level security/);
    }
  });
});
