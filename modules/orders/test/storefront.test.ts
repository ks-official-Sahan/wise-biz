import { withTenantTx } from "@wise-biz/db";
import { DomainError } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BRANCH, harness, line, LOC, PRICE_LIST, storefront, T1, VARIANT_A } from "./helpers.ts";

import type { Harness } from "./helpers.ts";
import type { ShopperOrderContext } from "../src/index.ts";
import type { TxHandle } from "@wise-biz/db";

let h: Harness;
beforeAll(async () => {
  h = await harness();
});
afterAll(async () => {
  await h.close();
});

const run = <T>(fn: (tx: TxHandle) => Promise<T>) =>
  withTenantTx(h.pool, { tenantId: T1, requestId: "t" }, fn);
const shopper = (customerId: string): ShopperOrderContext => ({
  tenantId: T1,
  customerId,
  requestId: "req-shop",
  now: new Date(),
  ids: { uuidv7 },
});
const input = { branchId: BRANCH, locationId: LOC, priceListId: PRICE_LIST, notes: "" };

describe("storefront orders", () => {
  it("creates a pending pickup order for the shopper, with a system audit row and event", async () => {
    const me = uuidv7();
    const out = await run((tx) =>
      storefront.create(tx, shopper(me), { ...input, lines: [line(VARIANT_A, "2")] }),
    );
    const o = out as { id: string; status: string; channel: string; customerId: string };
    expect(o).toMatchObject({ status: "pending", channel: "storefront", customerId: me });
    const audit = await h.admin.query(
      `select actor_type, actor_id from audit.audit_log where tenant_id = $1 and entity_id = $2`,
      [T1, o.id],
    );
    expect(audit.rows).toEqual([{ actor_type: "system", actor_id: "storefront" }]);
    const ev = await h.admin.query<{ actor: unknown }>(
      `select payload->'actor' as actor from infra.outbox where tenant_id = $1 and payload->>'subject' = $2`,
      [T1, `order/${o.id}`],
    );
    expect(ev.rows[0]?.actor).toEqual({ type: "system", id: "storefront" });
  });

  it("shows an order to its shopper only; anyone else gets not found", async () => {
    const me = uuidv7();
    const o = (await run((tx) =>
      storefront.create(tx, shopper(me), { ...input, lines: [line(VARIANT_A, "1")] }),
    )) as { id: string };
    const mine = (await run((tx) => storefront.get(tx, shopper(me), o.id))) as { id: string };
    expect(mine.id).toBe(o.id);
    await expect(run((tx) => storefront.get(tx, shopper(uuidv7()), o.id))).rejects.toSatisfy(
      (e: unknown) => e instanceof DomainError && e.code === "NOT_FOUND",
    );
    await expect(run((tx) => storefront.get(tx, shopper(me), uuidv7()))).rejects.toSatisfy(
      (e: unknown) => e instanceof DomainError && e.code === "NOT_FOUND",
    );
  });
});
