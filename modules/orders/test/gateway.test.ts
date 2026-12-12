import { withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  BRANCH,
  harness,
  line,
  LOC,
  paymentsPort,
  PRICE_LIST,
  storefront,
  T1,
  T2,
  VARIANT_A,
} from "./helpers.ts";

import type { Harness } from "./helpers.ts";
import type { GatewayPayment } from "../src/index.ts";
import type { TxHandle } from "@wise-biz/db";

let h: Harness;
beforeAll(async () => {
  h = await harness();
});
afterAll(async () => {
  await h.close();
});

const run = <T>(fn: (tx: TxHandle) => Promise<T>, tenantId = T1) =>
  withTenantTx(h.pool, { tenantId, requestId: "t" }, fn);

/** One unit of A: 1000 + 10 % tax = 1100 USD minor. */
async function newOrder(): Promise<string> {
  const o = (await run((tx) =>
    storefront.create(
      tx,
      { tenantId: T1, customerId: uuidv7(), requestId: "r", now: new Date(), ids: { uuidv7 } },
      {
        branchId: BRANCH,
        locationId: LOC,
        priceListId: PRICE_LIST,
        notes: "",
        lines: [line(VARIANT_A, "1")],
      },
    ),
  )) as { id: string };
  return o.id;
}

const pay = (orderId: string, over: Partial<GatewayPayment> = {}): GatewayPayment => ({
  tenantId: T1,
  orderId,
  amountMinor: 1100,
  currency: "USD",
  method: "card",
  reference: "sim_ref",
  requestId: "req-pay",
  now: new Date(),
  ids: { uuidv7 },
  ...over,
});

describe("orders payments port", () => {
  it("reports what an order still owes; another tenant's order is null", async () => {
    const id = await newOrder();
    expect(await run((tx) => paymentsPort.balanceDue(tx, T1, id))).toEqual({
      currency: "USD",
      dueMinor: 1100,
      open: true,
    });
    expect(await run((tx) => paymentsPort.balanceDue(tx, T2, id), T2)).toBeNull();
  });

  it("records a deposit then the balance, with a system audit row and event per payment", async () => {
    const id = await newOrder();
    expect(
      await run((tx) => paymentsPort.recordGatewayPayment(tx, pay(id, { amountMinor: 400 }))),
    ).toEqual({
      accepted: true,
    });
    expect(
      await run((tx) => paymentsPort.recordGatewayPayment(tx, pay(id, { amountMinor: 700 }))),
    ).toEqual({
      accepted: true,
    });
    const rows = await h.admin.query<{ kind: string; amount_minor: string; method: string }>(
      `select kind, amount_minor::text, method from orders.payments where tenant_id = $1 and order_id = $2 order by recorded_at, id`,
      [T1, id],
    );
    expect(rows.rows).toEqual([
      { kind: "deposit", amount_minor: "400", method: "card" },
      { kind: "balance", amount_minor: "700", method: "card" },
    ]);
    expect(await run((tx) => paymentsPort.balanceDue(tx, T1, id))).toMatchObject({ dueMinor: 0 });
    const audit = await h.admin.query(
      `select actor_type, actor_id from audit.audit_log where tenant_id = $1 and entity_id = $2 and action = 'orders.payment.recorded'`,
      [T1, id],
    );
    expect(audit.rows).toEqual([
      { actor_type: "system", actor_id: "payments" },
      { actor_type: "system", actor_id: "payments" },
    ]);
    const ev = await h.admin.query<{ actor: unknown }>(
      `select payload->'actor' as actor from infra.outbox where tenant_id = $1 and payload->>'subject' = $2 and payload->>'type' like '%payment%'`,
      [T1, `order/${id}`],
    );
    expect(ev.rows).toHaveLength(2);
    expect(ev.rows[0]?.actor).toEqual({ type: "system", id: "payments" });
  });

  it("refuses overpayment, another currency, an unknown order and a cancelled order, writing nothing", async () => {
    const id = await newOrder();
    const refuse = (p: GatewayPayment, tenantId = T1) =>
      run((tx) => paymentsPort.recordGatewayPayment(tx, p), tenantId);
    expect(await refuse(pay(id, { amountMinor: 1101 }))).toEqual({
      accepted: false,
      reason: "overpaid",
    });
    expect(await refuse(pay(id, { currency: "EUR" }))).toEqual({
      accepted: false,
      reason: "currency",
    });
    expect(await refuse(pay(uuidv7()))).toEqual({ accepted: false, reason: "not_found" });
    expect(await refuse(pay(id, { tenantId: T2 }), T2)).toEqual({
      accepted: false,
      reason: "not_found",
    });
    await h.admin.query(
      `update orders.orders set status = 'cancelled' where tenant_id = $1 and id = $2`,
      [T1, id],
    );
    expect(await refuse(pay(id))).toEqual({ accepted: false, reason: "closed" });
    expect(await run((tx) => paymentsPort.balanceDue(tx, T1, id))).toMatchObject({ open: false });
    const n = await h.admin.query(
      `select 1 from orders.payments where tenant_id = $1 and order_id = $2`,
      [T1, id],
    );
    expect(n.rowCount).toBe(0);
  });
});
