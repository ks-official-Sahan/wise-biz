import { OpenAPIHono } from "@hono/zod-openapi";
import { withTenantTx } from "@wise-biz/db";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { openEntitlements } from "@wise-biz/module-kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  orders,
  terminal,
  appFor,
  BRANCH,
  call,
  CUSTOMER,
  FULFILLER,
  grants,
  harness,
  line,
  LOC,
  orderBody,
  OTHER_BRANCH,
  PRICE_LIST,
  salesById,
  seedStock,
  SELLER,
  T1,
  T2,
  TERMINAL,
  VARIANT_A,
} from "./helpers.ts";

import type { Harness } from "./helpers.ts";
import type { TerminalOrderContext } from "../src/index.ts";
import type { TxHandle } from "@wise-biz/db";
import type { AppEnv } from "@wise-biz/module-kit";

const B64 = Buffer.alloc(32).toString("base64");
const meta = () => ({ deviceSeq: 1, prevHash: B64, hash: B64, signature: B64 });

let h: Harness;
beforeAll(async () => {
  h = await harness();
  grants.set(FULFILLER, new Set(["orders:fulfil"]));
  grants.set(SELLER, new Set(["sales:sell"]));
});
afterAll(async () => {
  await h.close();
});

const tctx = (tenantId = T1, branchId = BRANCH): TerminalOrderContext => ({
  tenantId,
  terminalId: TERMINAL,
  branchId,
  requestId: "req-terminal",
  now: new Date(),
  ids: { uuidv7 },
});
const run = <T>(tenantId: string, fn: (tx: TxHandle) => Promise<T>) =>
  withTenantTx(h.pool, { tenantId, requestId: "t" }, fn);

const quoteBody = () => ({
  branchId: BRANCH,
  locationId: LOC,
  customerId: CUSTOMER,
  priceListId: PRICE_LIST,
  lines: [line(VARIANT_A, "2")],
});

/** A confirmed order (stock held) created through the console routes, as the till sees it. */
async function confirmedOrder(tenantId = T1, over: Record<string, unknown> = {}) {
  await seedStock(h, tenantId, VARIANT_A, "10");
  const app = appFor(h, tenantId, "owner");
  const o = await call(app, "POST", "/orders", orderBody(over));
  await call(app, "POST", `/orders/${o.body.id as string}/confirm`, {});
  return o.body.id as string;
}

describe("terminal order commands", () => {
  it("advances a branch order and records the device as actor", async () => {
    const id = await confirmedOrder();
    const out = await run(T1, (tx) =>
      terminal.advance(tx, tctx(), {
        orderId: id,
        operatorId: FULFILLER,
        to: "picking",
        meta: meta(),
      }),
    );
    expect(out).toMatchObject({ replayed: false, body: { status: "picking" } });
    const a = await h.admin.query<{ actor_type: string; device_id: string }>(
      "select actor_type, device_id from audit.audit_log where tenant_id = $1 and entity_id = $2 and action = 'orders.order.advanced'",
      [T1, id],
    );
    expect(a.rows).toEqual([{ actor_type: "device", device_id: TERMINAL }]);
  });

  it("refuses an order from another branch as not found, and leaves it unchanged", async () => {
    const id = await confirmedOrder();
    await expect(
      run(T1, (tx) =>
        terminal.advance(tx, tctx(T1, OTHER_BRANCH), {
          orderId: id,
          operatorId: FULFILLER,
          to: "picking",
          meta: meta(),
        }),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const r = await h.admin.query<{ status: string }>(
      "select status from orders.orders where id = $1",
      [id],
    );
    expect(r.rows[0]?.status).toBe("confirmed");
  });

  it("refuses an operator without orders:fulfil as not found", async () => {
    const id = await confirmedOrder();
    await expect(
      run(T1, (tx) =>
        terminal.advance(tx, tctx(), {
          orderId: id,
          operatorId: SELLER,
          to: "picking",
          meta: meta(),
        }),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      run(T1, (tx) =>
        terminal.advance(tx, tctx(), {
          orderId: id,
          operatorId: uuidv7(),
          to: "picking",
          meta: meta(),
        }),
      ),
    ).rejects.toBeInstanceOf(DomainError);
  });

  it("completes only a paid order, through the same rules as the console", async () => {
    const id = await confirmedOrder();
    for (const to of ["picking", "packed", "ready"] as const) {
      await run(T1, (tx) =>
        terminal.advance(tx, tctx(), { orderId: id, operatorId: FULFILLER, to, meta: meta() }),
      );
    }
    const cmd = { orderId: id, operatorId: FULFILLER, outcome: "picked_up" as const, meta: meta() };
    await expect(run(T1, (tx) => terminal.complete(tx, tctx(), cmd))).rejects.toMatchObject({
      code: "CONFLICT",
    });
    const app = appFor(h, T1, "owner");
    await call(app, "POST", `/orders/${id}/payments`, {
      kind: "balance",
      amountMinor: 2200,
      method: "cash",
    });
    const out = await run(T1, (tx) => terminal.complete(tx, tctx(), cmd));
    expect(out.body).toMatchObject({ status: "completed", outcome: "picked_up" });
  });
});

describe("terminal quote redeem", () => {
  async function sentQuote(tenantId = T1) {
    const app = appFor(h, tenantId, "owner");
    const q = await call(app, "POST", "/quotes", quoteBody());
    await call(app, "POST", `/quotes/${q.body.id as string}/send`, {});
    return q.body.id as string;
  }

  /** A completed sale at the till's branch, as sales would have stored it first in the device chain. */
  function sale(branchId = BRANCH) {
    const id = uuidv7();
    salesById.set(id, branchId);
    return id;
  }

  it("marks the quote converted with the sale that carried it", async () => {
    const quoteId = await sentQuote();
    const saleId = sale();
    const out = await run(T1, (tx) =>
      terminal.redeemQuote(tx, tctx(), { quoteId, saleId, operatorId: SELLER, meta: meta() }),
    );
    expect(out).toMatchObject({ replayed: false, body: { status: "converted" } });
    const r = await h.admin.query<{ status: string; converted_sale_id: string }>(
      "select status, converted_sale_id from orders.quotes where id = $1",
      [quoteId],
    );
    expect(r.rows[0]).toEqual({ status: "converted", converted_sale_id: saleId });
  });

  it("replays the same sale and refuses a different one", async () => {
    const quoteId = await sentQuote();
    const saleId = sale();
    const cmd = { quoteId, saleId, operatorId: SELLER, meta: meta() };
    await run(T1, (tx) => terminal.redeemQuote(tx, tctx(), cmd));
    const again = await run(T1, (tx) => terminal.redeemQuote(tx, tctx(), cmd));
    expect(again).toMatchObject({ replayed: true, body: { status: "converted" } });
    await expect(
      run(T1, (tx) => terminal.redeemQuote(tx, tctx(), { ...cmd, saleId: sale() })),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("refuses a sale that does not exist or was rung at another branch", async () => {
    const quoteId = await sentQuote();
    for (const saleId of [uuidv7(), sale(OTHER_BRANCH)]) {
      await expect(
        run(T1, (tx) =>
          terminal.redeemQuote(tx, tctx(), { quoteId, saleId, operatorId: SELLER, meta: meta() }),
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    }
    const r = await h.admin.query<{ status: string }>(
      "select status from orders.quotes where id = $1",
      [quoteId],
    );
    expect(r.rows[0]?.status).toBe("sent");
  });

  it("refuses an expired quote", async () => {
    const quoteId = await sentQuote();
    await h.admin.query("update orders.quotes set valid_until = '2020-01-01' where id = $1", [
      quoteId,
    ]);
    await expect(
      run(T1, (tx) =>
        terminal.redeemQuote(tx, tctx(), {
          quoteId,
          saleId: uuidv7(),
          operatorId: SELLER,
          meta: meta(),
        }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("refuses a quote from another branch and an operator without sales:sell", async () => {
    const quoteId = await sentQuote();
    await expect(
      run(T1, (tx) =>
        terminal.redeemQuote(tx, tctx(T1, OTHER_BRANCH), {
          quoteId,
          saleId: uuidv7(),
          operatorId: SELLER,
          meta: meta(),
        }),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      run(T1, (tx) =>
        terminal.redeemQuote(tx, tctx(), {
          quoteId,
          saleId: uuidv7(),
          operatorId: FULFILLER,
          meta: meta(),
        }),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

/** The signed terminal's view: the device middleware is stubbed by setting `device` like the real verifier does. */
function terminalApp(tenantId: string, branchId: string) {
  const app = new OpenAPIHono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", "req-12345678");
    c.set("device", { deviceId: TERMINAL, tenantId, branchId, status: "active" });
    await next();
  });
  orders.routes(app, {
    pool: h.pool,
    clock: { now: () => Date.now() },
    ids: { uuidv7 },
    entitlements: openEntitlements,
  });
  app.onError((err, c) => {
    const problem = toProblem(err, "req-12345678");
    return c.json(problem, problem.status as 404);
  });
  return app;
}

describe("signed terminal reads", () => {
  it("queue lists only the device branch's open orders, with lines", async () => {
    const open = await confirmedOrder(T2);
    const mine = terminalApp(T2, BRANCH);
    const q = await mine.request("/v1/orders/terminal/queue");
    expect(q.status).toBe(200);
    const body = (await q.json()) as { items: { id: string; lines: { variantId: string }[] }[] };
    const hit = body.items.find((i) => i.id === open);
    expect(hit?.lines).toEqual([expect.objectContaining({ variantId: VARIANT_A })]);
    const other = await terminalApp(T2, OTHER_BRANCH).request("/v1/orders/terminal/queue");
    expect((await other.json()) as { items: unknown[] }).toEqual({ items: [] });
  });

  it("by-no returns a sent quote of the branch, and not found for another branch or number", async () => {
    const app = appFor(h, T2, "owner");
    const q = await call(app, "POST", "/quotes", quoteBody());
    await call(app, "POST", `/quotes/${q.body.id as string}/send`, {});
    const no = Number((q.body.quoteRef as string).slice(2));
    const mine = await terminalApp(T2, BRANCH).request(
      `/v1/orders/terminal/quotes/by-no/${String(no)}`,
    );
    expect(mine.status).toBe(200);
    const printed = await terminalApp(T2, BRANCH).request(
      `/v1/orders/terminal/quotes/by-no/${q.body.quoteRef as string}`,
    );
    expect(printed.status).toBe(200);
    expect(await mine.json()).toMatchObject({
      status: "sent",
      lines: [expect.objectContaining({ variantId: VARIANT_A, unitPriceMinor: 1000 })],
    });
    const other = await terminalApp(T2, OTHER_BRANCH).request(
      `/v1/orders/terminal/quotes/by-no/${String(no)}`,
    );
    expect(other.status).toBe(404);
    expect(
      (await terminalApp(T2, BRANCH).request("/v1/orders/terminal/quotes/by-no/999999")).status,
    ).toBe(404);
  });
});

describe("terminal queue plan", () => {
  it("can use the partial branch queue index (EXPLAIN, seq scan off to prove the predicate matches)", async () => {
    const plan = await run(T1, async (tx) => {
      await tx.query("set local enable_seqscan = off");
      const r = await tx.query<{ "QUERY PLAN": string }>(
        `explain select id from orders.orders where tenant_id = $1 and branch_id = $2
           and status in ('confirmed', 'picking', 'packed', 'ready') order by id limit 200`,
        [T1, BRANCH],
      );
      return r.rows.map((x) => x["QUERY PLAN"]).join("\n");
    });
    expect(plan).toContain("orders_branch_queue_idx");
  });
});
