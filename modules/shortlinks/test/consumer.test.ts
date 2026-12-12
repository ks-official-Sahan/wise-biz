import { receiptCode } from "@wise-biz/receipt";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyReceiptLink, applyTenantLogo } from "../src/index.ts";

import { consumer, inTenantTx, logoEvent, logoKey, saleEvent, setup } from "./helpers.ts";

import type { Fixture } from "./helpers.ts";

interface DataLink {
  tenant_id: string;
  code: string;
  sale_id: string;
  snapshot: Record<string, unknown>;
}

const TENANT_A = "0192f8c6-0000-7000-8000-00000000000a";
const TENANT_B = "0192f8c6-0000-7000-8000-00000000000b";
const SALE = "0192f8c6-0000-7000-8000-0000000000aa";

let fx: Fixture;

beforeAll(async () => {
  fx = await setup();
});
afterAll(async () => {
  await fx.drop();
});

describe("sales.sale.completed consumer", () => {
  it("writes the link under the event's tenant with the code the terminal printed", async () => {
    const ev = saleEvent(TENANT_A, SALE);
    await inTenantTx(fx.worker, TENANT_A, (c) => applyReceiptLink(c, ev));
    const r = await inTenantTx(fx.migrator, TENANT_A, (c) =>
      c.query<DataLink>(
        "select tenant_id, code, sale_id, snapshot from shortlinks.receipt_links where sale_id = $1",
        [SALE],
      ),
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]?.tenant_id).toBe(TENANT_A);
    expect(r.rows[0]?.code).toBe(receiptCode(SALE));
    expect(JSON.stringify(r.rows[0]?.snapshot)).not.toContain("customerId");
  });

  it("is idempotent on (tenant_id, sale_id): a redelivery inserts nothing and keeps the first snapshot", async () => {
    const SALE2 = "0192f8c6-0000-7000-8000-0000000000bb";
    const first = await inTenantTx(fx.worker, TENANT_A, (c) =>
      applyReceiptLink(c, saleEvent(TENANT_A, SALE2, { payableMinor: 1000 })),
    );
    const again = await inTenantTx(fx.worker, TENANT_A, (c) =>
      applyReceiptLink(c, saleEvent(TENANT_A, SALE2, { payableMinor: 9999 })),
    );
    expect(first).toBe(true);
    expect(again).toBe(false);
    const r = await inTenantTx(fx.migrator, TENANT_A, (c) =>
      c.query<DataLink>("select snapshot from shortlinks.receipt_links where sale_id = $1", [
        SALE2,
      ]),
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]?.snapshot).toMatchObject({ payableMinor: 1000 });
  });

  it("handle() runs the same write through the consumer definition", async () => {
    const SALE3 = "0192f8c6-0000-7000-8000-0000000000cc";
    expect(consumer.events).toEqual(["sales.sale.completed@v1", "theming.logo.changed@v1"]);
    await inTenantTx(fx.worker, TENANT_A, (client) =>
      consumer.handle(
        { type: "sales.sale.completed", payload: saleEvent(TENANT_A, SALE3) },
        { client },
      ),
    );
    const r = await inTenantTx(fx.migrator, TENANT_A, (c) =>
      c.query("select 1 from shortlinks.receipt_links where sale_id = $1", [SALE3]),
    );
    expect(r.rowCount).toBe(1);
  });

  it("RLS backstop: a transaction scoped to tenant B cannot write tenant A's event", async () => {
    const SALE4 = "0192f8c6-0000-7000-8000-0000000000dd";
    await expect(
      inTenantTx(fx.worker, TENANT_B, (c) => applyReceiptLink(c, saleEvent(TENANT_A, SALE4))),
    ).rejects.toThrow(/row-level security/);
  });

  it("a malformed event throws (the bus retries, then dead-letters)", async () => {
    const bad = saleEvent(TENANT_A, SALE) as { data: { lines: unknown } };
    bad.data.lines = "nope";
    await expect(
      inTenantTx(fx.worker, TENANT_A, (c) => applyReceiptLink(c, bad)),
    ).rejects.toThrow();
  });
});

describe("theming.logo.changed consumer", () => {
  const logo = (tenantId: string) =>
    inTenantTx(fx.migrator, tenantId, (c) =>
      c.query<{ light_key: string | null; version: number }>(
        "select light_key, version from shortlinks.tenant_logos",
      ),
    ).then((r) => r.rows);

  it("keeps the newest light logo per tenant; an older or repeated version changes nothing", async () => {
    const apply = (version: number, light: string | null) =>
      inTenantTx(fx.worker, TENANT_A, (c) =>
        applyTenantLogo(c, logoEvent(TENANT_A, version, light)),
      );
    expect(await apply(2, logoKey(TENANT_A, 2))).toBe(true);
    expect(await apply(2, logoKey(TENANT_A, 2))).toBe(false);
    expect(await apply(1, logoKey(TENANT_A, 1))).toBe(false);
    expect(await logo(TENANT_A)).toEqual([{ light_key: logoKey(TENANT_A, 2), version: 2 }]);
    // Removed: the row stays as a tombstone so the late version 1 above can never return.
    expect(await apply(3, null)).toBe(true);
    expect(await logo(TENANT_A)).toEqual([{ light_key: null, version: 3 }]);
  });

  it("handle() dispatches on the event type", async () => {
    await inTenantTx(fx.worker, TENANT_B, (client) =>
      consumer.handle(
        {
          type: "theming.logo.changed",
          payload: logoEvent(TENANT_B, 1, logoKey(TENANT_B, 1, "webp")),
        },
        { client },
      ),
    );
    expect(await logo(TENANT_B)).toEqual([{ light_key: logoKey(TENANT_B, 1, "webp"), version: 1 }]);
  });

  it("rejects a key outside the event tenant's own prefix, and a write for another tenant", async () => {
    const C = "0192f8c6-0000-7000-8000-00000000000c";
    await expect(
      inTenantTx(fx.worker, C, (c) => applyTenantLogo(c, logoEvent(C, 1, logoKey(TENANT_A, 9)))),
    ).rejects.toThrow(/check constraint/);
    await expect(
      inTenantTx(fx.worker, C, (c) =>
        applyTenantLogo(c, logoEvent(TENANT_A, 9, logoKey(TENANT_A, 9))),
      ),
    ).rejects.toThrow(/row-level security/);
    expect(await logo(C)).toEqual([]);
  });
});

describe("tables are closed to the API role", () => {
  it("wb_app cannot read or write receipt_links directly, even as its own tenant", async () => {
    await expect(fx.pool.query("select 1 from shortlinks.receipt_links")).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      fx.pool.query(
        "insert into shortlinks.receipt_links (tenant_id, code, sale_id, snapshot) values ($1,'AAAAAAAAAA',$2,'{}')",
        [TENANT_A, SALE],
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it("wb_app cannot read tenant_logos directly", async () => {
    await expect(fx.pool.query("select 1 from shortlinks.tenant_logos")).rejects.toThrow(
      /permission denied/,
    );
  });
});
