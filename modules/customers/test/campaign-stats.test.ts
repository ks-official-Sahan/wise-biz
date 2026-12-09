import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  appFor,
  call,
  deliver,
  mk,
  saleEvent,
  setup,
  teardown,
  voidEvent,
} from "./campaign-fixtures.ts";

import type { Env } from "./campaign-fixtures.ts";

const T = uuidv7();
let e: Env;
beforeAll(async () => {
  e = await setup();
});
afterAll(() => teardown(e));

const stats = async (customerId: string) =>
  (
    await e.admin.query(
      "select last_sale_at, sale_count, monetary_minor::int as m, currency from customers.customer_stats where tenant_id = $1 and customer_id = $2",
      [T, customerId],
    )
  ).rows[0] as { last_sale_at: Date; sale_count: number; m: number; currency: string } | undefined;

describe("customer stats consumer", () => {
  it("applies a sale; replay does not double count; last_sale_at is the greatest", async () => {
    const app = appFor(e.app, T);
    const c = await mk(app, { displayName: "Stats One" });
    const s1 = saleEvent(T, { customerId: c, payable: 700, at: "2026-03-05T00:00:00.000Z" });
    await deliver(e.worker, s1);
    await deliver(e.worker, s1);
    await deliver(
      e.worker,
      saleEvent(T, { customerId: c, payable: 300, at: "2026-03-01T00:00:00.000Z" }),
    );
    const s = await stats(c);
    expect(s).toMatchObject({ sale_count: 2, m: 1000, currency: "LKR" });
    expect(s?.last_sale_at.toISOString()).toBe("2026-03-05T00:00:00.000Z");
  });

  it("skips walk-in sales and a differing currency", async () => {
    const app = appFor(e.app, T);
    const c = await mk(app, { displayName: "Stats Cur" });
    await deliver(e.worker, saleEvent(T, { customerId: null }));
    await deliver(e.worker, saleEvent(T, { customerId: c, payable: 500 }));
    const usd = saleEvent(T, { customerId: c, payable: 900, currency: "USD" });
    await deliver(e.worker, usd);
    expect(await stats(c)).toMatchObject({ sale_count: 1, m: 500, currency: "LKR" });
    // voiding the uncounted sale must not subtract
    await deliver(e.worker, voidEvent(T, (usd.payload.data as { saleId: string }).saleId));
    expect(await stats(c)).toMatchObject({ sale_count: 1, m: 500 });
  });

  it("resolves the alias after a merge, through a chain", async () => {
    const app = appFor(e.app, T);
    const a = await mk(app, { displayName: "Chain A" });
    const b = await mk(app, { displayName: "Chain B" });
    const c = await mk(app, { displayName: "Chain C" });
    expect((await call(app, "POST", `/${a}/merge`, { intoId: b })).status).toBe(200);
    expect((await call(app, "POST", `/${b}/merge`, { intoId: c })).status).toBe(200);
    await deliver(e.worker, saleEvent(T, { customerId: a, payable: 250 }));
    expect(await stats(a)).toBeUndefined();
    expect(await stats(b)).toBeUndefined();
    expect(await stats(c)).toMatchObject({ sale_count: 1, m: 250 });
  });

  it("void subtracts once and never goes below zero; a void before its sale blocks the sale", async () => {
    const app = appFor(e.app, T);
    const c = await mk(app, { displayName: "Void One" });
    const s1 = saleEvent(T, { customerId: c, payable: 400 });
    const s2 = saleEvent(T, { customerId: c, payable: 100 });
    await deliver(e.worker, s1);
    await deliver(e.worker, s2);
    const v = voidEvent(T, (s1.payload.data as { saleId: string }).saleId);
    await deliver(e.worker, v);
    await deliver(e.worker, v);
    expect(await stats(c)).toMatchObject({ sale_count: 1, m: 100 });
    // the void of s1 arrives again under another id: still once
    await deliver(e.worker, voidEvent(T, (s1.payload.data as { saleId: string }).saleId));
    expect(await stats(c)).toMatchObject({ sale_count: 1, m: 100 });

    const early = saleEvent(T, { customerId: c, payable: 5000 });
    await deliver(e.worker, voidEvent(T, (early.payload.data as { saleId: string }).saleId));
    await deliver(e.worker, early);
    expect(await stats(c)).toMatchObject({ sale_count: 1, m: 100 });
  });

  it("a void after the customer was merged subtracts from the target", async () => {
    const app = appFor(e.app, T);
    const a = await mk(app, { displayName: "Vm A" });
    const b = await mk(app, { displayName: "Vm B" });
    const s = saleEvent(T, { customerId: a, payable: 600 });
    await deliver(e.worker, s);
    await deliver(e.worker, saleEvent(T, { customerId: b, payable: 100 }));
    await call(app, "POST", `/${a}/merge`, { intoId: b });
    await deliver(e.worker, voidEvent(T, (s.payload.data as { saleId: string }).saleId));
    expect(await stats(b)).toMatchObject({ sale_count: 1, m: 100 });
  });

  it("merge folds the source's stats into the target and drops the source row", async () => {
    const app = appFor(e.app, T);
    const a = await mk(app, { displayName: "Fold A" });
    const b = await mk(app, { displayName: "Fold B" });
    await deliver(
      e.worker,
      saleEvent(T, { customerId: a, payable: 300, at: "2026-04-01T00:00:00.000Z" }),
    );
    await deliver(
      e.worker,
      saleEvent(T, { customerId: a, payable: 200, at: "2026-04-02T00:00:00.000Z" }),
    );
    await deliver(
      e.worker,
      saleEvent(T, { customerId: b, payable: 50, at: "2026-03-01T00:00:00.000Z" }),
    );
    expect((await call(app, "POST", `/${a}/merge`, { intoId: b })).status).toBe(200);
    expect(await stats(a)).toBeUndefined();
    const s = await stats(b);
    expect(s).toMatchObject({ sale_count: 3, m: 550 });
    expect(s?.last_sale_at.toISOString()).toBe("2026-04-02T00:00:00.000Z");
    // target without stats takes the source's row
    const c = await mk(app, { displayName: "Fold C" });
    const d = await mk(app, { displayName: "Fold D" });
    await deliver(e.worker, saleEvent(T, { customerId: c, payable: 70 }));
    await call(app, "POST", `/${c}/merge`, { intoId: d });
    expect(await stats(d)).toMatchObject({ sale_count: 1, m: 70 });
  });

  it("a void of a sale folded in from a differing currency does not subtract money", async () => {
    const app = appFor(e.app, T);
    const a = await mk(app, { displayName: "Mix A" });
    const b = await mk(app, { displayName: "Mix B" });
    const usd = saleEvent(T, { customerId: a, payable: 900, currency: "USD" });
    await deliver(e.worker, usd);
    await deliver(e.worker, saleEvent(T, { customerId: b, payable: 500 }));
    await call(app, "POST", `/${a}/merge`, { intoId: b });
    expect(await stats(b)).toMatchObject({ sale_count: 2, m: 500, currency: "LKR" });
    await deliver(e.worker, voidEvent(T, (usd.payload.data as { saleId: string }).saleId));
    expect(await stats(b)).toMatchObject({ sale_count: 1, m: 500 });
  });

  it("erase deletes the customer's stats and detaches their sales", async () => {
    const app = appFor(e.app, T);
    const a = await mk(app, { displayName: "Erase Stats" });
    const s = saleEvent(T, { customerId: a, payable: 400 });
    await deliver(e.worker, s);
    expect(await stats(a)).toBeDefined();
    expect((await call(app, "POST", `/${a}/erase`, {})).status).toBe(200);
    expect(await stats(a)).toBeUndefined();
    const left = await e.admin.query(
      "select customer_id from customers.stat_sales where tenant_id = $1 and sale_id = $2",
      [T, (s.payload.data as { saleId: string }).saleId],
    );
    expect((left.rows[0] as { customer_id: string | null }).customer_id).toBeNull();
    await deliver(e.worker, voidEvent(T, (s.payload.data as { saleId: string }).saleId));
  });

  it("the worker role cannot touch other tables or tenants' rows", async () => {
    await expect(
      e.worker.query("select count(*) from customers.customer_stats"),
    ).resolves.toMatchObject({
      rows: [{ count: "0" }],
    }); // no tenant set: RLS hides every row
    await expect(e.worker.query("delete from customers.customer_stats")).rejects.toThrow(
      /permission denied/,
    );
  });
});
