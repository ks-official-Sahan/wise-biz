/* eslint-disable @typescript-eslint/restrict-template-expressions -- HTTP bodies are read as loose JSON; the expect() calls are the typed part. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  appFor,
  balance,
  call,
  harness,
  line,
  orderBody,
  posSale,
  seedStock,
  T1,
  VARIANT_A,
} from "./helpers.ts";

import type { Harness } from "./helpers.ts";

let h: Harness;
beforeAll(async () => {
  h = await harness();
});
afterAll(async () => {
  await h.close();
});

const none = {};

describe("stock of 5, ten storefront orders of 1 confirmed at once", () => {
  it("exactly 5 confirm and 5 get 409, then a cancel frees a unit, then POS sales interleave safely", async () => {
    const app = appFor(h, T1, "owner");
    await seedStock(h, T1, VARIANT_A, "5");
    const mk = async () =>
      (
        await call(
          app,
          "POST",
          "/orders",
          orderBody({ channel: "storefront", lines: [line(VARIANT_A, "1")] }),
        )
      ).body.id as string;
    const ids = await Promise.all(Array.from({ length: 10 }, mk));

    const results = await Promise.all(
      ids.map((id) => call(app, "POST", `/orders/${id}/confirm`, none)),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 200, 409, 409, 409, 409, 409]);
    expect(await balance(h, T1, VARIANT_A)).toEqual({ qty: 5, reserved: 5 });
    // A failed confirm leaves its order pending, with no hold behind.
    const pending = ids.filter((_, i) => results[i]?.status === 409);
    for (const id of pending)
      expect((await call(app, "GET", `/orders/${id}`)).body.status).toBe("pending");

    // Cancelling a confirmed order frees its unit; a waiting order now confirms.
    const confirmed = ids.filter((_, i) => results[i]?.status === 200);
    expect((await call(app, "POST", `/orders/${confirmed[0]}/cancel`, none)).body.status).toBe(
      "cancelled",
    );
    expect(await balance(h, T1, VARIANT_A)).toEqual({ qty: 5, reserved: 4 });
    expect((await call(app, "POST", `/orders/${pending[0]}/confirm`, none)).status).toBe(200);
    expect((await call(app, "POST", `/orders/${pending[1]}/confirm`, none)).status).toBe(409);
    expect(await balance(h, T1, VARIANT_A)).toEqual({ qty: 5, reserved: 5 });

    // More stock arrives; POS sales and confirms now race on the same balance row.
    await seedStock(h, T1, VARIANT_A, "5");
    const racing = pending.slice(1);
    const mixed = await Promise.all([
      ...racing.map((id) => call(app, "POST", `/orders/${id}/confirm`, none)),
      ...Array.from({ length: 5 }, () =>
        posSale(h, T1, VARIANT_A, "1").then(() => "sold" as const),
      ),
    ]);
    const sales = mixed.filter((r) => r === "sold");
    expect(sales).toHaveLength(5); // a POS sale always succeeds
    const confirms = mixed.filter((r) => r !== "sold");
    expect(confirms.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    const won = confirms.filter((r) => r.status === 200).length;
    const open = await h.admin.query<{ n: string }>(
      "select coalesce(sum(qty), 0)::text as n from inventory.reservations where tenant_id = $1 and status = 'open'",
      [T1],
    );
    const after = await balance(h, T1, VARIANT_A);
    expect(after.qty).toBe(5);
    expect(after.reserved).toBe(Number(open.rows[0]?.n)); // the projection matches the open holds
    expect(after.reserved).toBe(5 + won);
  });
});
