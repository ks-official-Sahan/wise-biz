import { join } from "node:path";

import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createLoyaltyConsumer } from "../src/consumer.ts";

import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");

let db: TestDatabase;
let worker: pg.Pool;
let admin: pg.Pool;
const consumer = createLoyaltyConsumer();

beforeAll(async () => {
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: dir("infra") },
    { module: "loyalty", dir: join(import.meta.dirname, "..", "migrations") },
  ]);
  worker = createPool(db.url("worker"), { max: 4 });
  admin = createPool(db.url("admin"));
});
afterAll(async () => {
  await Promise.all([worker.end(), admin.end()]);
  await db.drop();
});

// ---- fixtures: a tenant with settings (and tiers), and the producer events as the bus delivers them ----

interface Seed {
  earnMinorPerPoint?: number;
  tiers?: { name: string; rank: number; min: number; bps: number }[];
  enabled?: boolean;
}
async function tenant(seed: Seed = {}): Promise<string> {
  const t = uuidv7();
  await admin.query(
    `insert into loyalty.settings (tenant_id, enabled, currency, earn_minor_per_point, point_value_minor)
     values ($1, $2, 'LKR', $3, 1)`,
    [t, seed.enabled ?? true, seed.earnMinorPerPoint ?? 1],
  );
  for (const x of seed.tiers ?? [])
    await admin.query(
      `insert into loyalty.tiers (tenant_id, id, name, rank, min_lifetime_points, multiplier_bps)
       values ($1, $2, $3, $4, $5, $6)`,
      [t, uuidv7(), x.name, x.rank, x.min, x.bps],
    );
  return t;
}

const envelope = (tenantId: string, type: string, data: unknown) => ({
  id: uuidv7(),
  type,
  version: 1,
  tenantId,
  time: "2026-03-01T10:00:00.000Z",
  data,
});

interface SaleOpts {
  saleId?: string;
  customerId?: string | null;
  /** Gross line totals; each carries `tax` of tax. */
  lines?: number[];
  tax?: number;
  tenders?: { kind: string; amountMinor: number }[];
  currency?: string;
}
function sale(tenantId: string, o: SaleOpts = {}) {
  const saleId = o.saleId ?? uuidv7();
  return {
    saleId,
    event: envelope(tenantId, "sales.sale.completed", {
      saleId,
      customerId: o.customerId === undefined ? null : o.customerId,
      currency: o.currency ?? "LKR",
      completedAt: "2026-03-01T09:59:00.000Z",
      lines: (o.lines ?? [1000]).map((totalMinor, line) => ({
        line,
        totalMinor,
        taxMinor: o.tax ?? 0,
        discountMinor: 7, // already inside totalMinor: must not be subtracted again
      })),
      tenders: o.tenders ?? [{ kind: "cash", amountMinor: 1000 }],
    }),
  };
}
const voided = (tenantId: string, saleId: string, voidId = uuidv7()) =>
  envelope(tenantId, "sales.sale.voided", {
    saleId,
    voidId,
    occurredAt: "2026-03-01T11:00:00.000Z",
  });
const returned = (
  tenantId: string,
  saleId: string | null,
  lines: { saleLine: number | null; refundMinor: number; taxMinor?: number }[],
  returnId = uuidv7(),
) =>
  envelope(tenantId, "sales.return.completed", {
    returnId,
    saleId,
    occurredAt: "2026-03-01T12:00:00.000Z",
    lines: lines.map((l) => ({ taxMinor: 0, ...l })),
  });
const erased = (tenantId: string, customerId: string) =>
  envelope(tenantId, "customers.customer.erased", { customerId });

async function deliver(tenantId: string, e: ReturnType<typeof envelope>): Promise<void> {
  await withTenantTx(worker, { tenantId, requestId: "test" }, (tx) =>
    consumer.handle({ type: e.type, payload: e }, { client: tx as unknown as pg.PoolClient }),
  );
}

// ---- observation through test helper SELECTs (no read API yet) ----

interface Snap {
  balance: number;
  lifetime: number;
  status: string;
  ledger: number;
  sum: number;
  tier: string | null;
}
async function snap(tenantId: string, customerId: string): Promise<Snap | null> {
  const r = await admin.query<{
    balance: string;
    lifetime: string;
    status: string;
    ledger: string;
    sum: string;
    tier: string | null;
  }>(
    `select a.balance::text, a.lifetime_earned::text as lifetime, a.status, a.tier_id as tier,
       (select count(*) from loyalty.points_ledger l where l.tenant_id = a.tenant_id and l.customer_id = a.customer_id)::text as ledger,
       (select coalesce(sum(points), 0) from loyalty.points_ledger l where l.tenant_id = a.tenant_id and l.customer_id = a.customer_id)::text as sum
     from loyalty.accounts a where a.tenant_id = $1 and a.customer_id = $2`,
    [tenantId, customerId],
  );
  const x = r.rows[0];
  return x === undefined
    ? null
    : {
        balance: Number(x.balance),
        lifetime: Number(x.lifetime),
        status: x.status,
        ledger: Number(x.ledger),
        sum: Number(x.sum),
        tier: x.tier,
      };
}
async function outbox(tenantId: string) {
  const r = await admin.query<{ type: string; payload: { data: Record<string, unknown> } }>(
    "select type, payload from infra.outbox where tenant_id = $1 order by id",
    [tenantId],
  );
  return r.rows;
}
const postings = async (tenantId: string) =>
  Number(
    (
      await admin.query<{ n: string }>(
        "select count(*)::text n from loyalty.sale_postings where tenant_id = $1",
        [tenantId],
      )
    ).rows[0]?.n,
  );
const pending = async (tenantId: string) =>
  Number(
    (
      await admin.query<{ n: string }>(
        "select count(*)::text n from loyalty.pending_reversals where tenant_id = $1",
        [tenantId],
      )
    ).rows[0]?.n,
  );

describe("the loyalty consumer", () => {
  it("subscribes to the five events and ignores anything else", async () => {
    expect(consumer.name).toBe("loyalty.earn");
    expect(consumer.maxAttempts).toBe(8);
    expect(consumer.events).toEqual([
      "sales.sale.completed@v1",
      "sales.sale.voided@v1",
      "sales.return.completed@v1",
      "customers.customer.erased@v1",
      "customers.customer.merged@v1",
    ]);
    const t = await tenant();
    await deliver(t, envelope(t, "something.else", {}));
    expect(await outbox(t)).toEqual([]);
  });

  it("earns on net-of-tax spend and auto-enrols the customer", async () => {
    const t = await tenant({ earnMinorPerPoint: 100 });
    const c = uuidv7();
    // gross 1000 + 500, tax 100 each: base = 1300 -> 13 points. The discount field is not subtracted again.
    await deliver(t, sale(t, { customerId: c, lines: [1000, 500], tax: 100 }).event);
    expect(await snap(t, c)).toMatchObject({
      balance: 13,
      lifetime: 13,
      status: "active",
      ledger: 1,
    });
  });

  it("a sale without a customer, a disabled program or another currency earns nothing", async () => {
    const t = await tenant();
    const off = await tenant({ enabled: false });
    const c = uuidv7();
    await deliver(t, sale(t).event);
    await deliver(t, sale(t, { customerId: c, currency: "USD" }).event);
    await deliver(off, sale(off, { customerId: c }).event);
    expect(await snap(t, c)).toBeNull();
    expect(await snap(off, c)).toBeNull();
    expect(await postings(t)).toBe(2);
    expect(await outbox(t)).toEqual([]);
  });

  it("is exactly-once: the same sale twice moves the balance once and emits once", async () => {
    const t = await tenant();
    const c = uuidv7();
    const { event } = sale(t, { customerId: c, lines: [250] });
    await deliver(t, event);
    await deliver(t, event);
    await deliver(t, { ...event, id: uuidv7() });
    expect(await snap(t, c)).toMatchObject({ balance: 250, ledger: 1 });
    expect(await postings(t)).toBe(1);
    expect((await outbox(t)).filter((o) => o.type === "loyalty.points.earned")).toHaveLength(1);
  });

  it("records a loyalty tender on the posting; the earn is unchanged and the tender is settled as a debit", async () => {
    const t = await tenant();
    const c = uuidv7();
    const { saleId, event } = sale(t, {
      customerId: c,
      lines: [1000],
      tenders: [
        { kind: "loyalty", amountMinor: 300 },
        { kind: "cash", amountMinor: 700 },
      ],
    });
    await deliver(t, event);
    const r = await admin.query<{ redeem_points: string; redeem_value_minor: string }>(
      "select redeem_points::text, redeem_value_minor::text from loyalty.sale_postings where tenant_id = $1 and sale_id = $2",
      [t, saleId],
    );
    expect(r.rows[0]).toEqual({ redeem_points: "300", redeem_value_minor: "300" });
    expect(await snap(t, c)).toMatchObject({ balance: 700, lifetime: 1000 });
  });

  describe("void", () => {
    it("takes back the points not yet reversed, once", async () => {
      const t = await tenant();
      const c = uuidv7();
      const { saleId, event } = sale(t, { customerId: c, lines: [400] });
      await deliver(t, event);
      const v = voided(t, saleId);
      await deliver(t, v);
      await deliver(t, v);
      expect(await snap(t, c)).toMatchObject({ balance: 0, lifetime: 0, ledger: 2 });
      // A second void of the same sale has nothing left to take.
      await deliver(t, voided(t, saleId));
      expect(await snap(t, c)).toMatchObject({ balance: 0, ledger: 2 });
    });

    it("arriving before its sale is parked and applied when the sale lands", async () => {
      const t = await tenant();
      const c = uuidv7();
      const { saleId, event } = sale(t, { customerId: c, lines: [400] });
      await deliver(t, voided(t, saleId));
      expect(await pending(t)).toBe(1);
      expect(await snap(t, c)).toBeNull();
      await deliver(t, event);
      expect(await pending(t)).toBe(0);
      expect(await snap(t, c)).toMatchObject({ balance: 0, lifetime: 0, ledger: 2 });
    });

    it("of a sale without a customer writes no ledger row and leaves nothing pending", async () => {
      const t = await tenant();
      const { saleId, event } = sale(t);
      await deliver(t, voided(t, saleId));
      await deliver(t, event);
      expect(await pending(t)).toBe(0);
      expect(await outbox(t)).toEqual([]);
    });

    it("can take the balance into debt when the points were already spent", async () => {
      const t = await tenant();
      const c = uuidv7();
      const { saleId, event } = sale(t, { customerId: c, lines: [100] });
      await deliver(t, event);
      await admin.query(
        `with l as (insert into loyalty.points_ledger (tenant_id, id, customer_id, entry_kind, points, source_type, source_id, occurred_at)
           values ($1, $2, $3, 'redeem', -80, 'test', $4, now()) returning points)
         update loyalty.accounts set balance = balance + (select points from l) where tenant_id = $1 and customer_id = $3`,
        [t, uuidv7(), c, uuidv7()],
      );
      await deliver(t, voided(t, saleId));
      expect(await snap(t, c)).toMatchObject({ balance: -80, sum: -80 });
    });
  });

  describe("return", () => {
    it("two partial returns reverse exactly the earned points: no rounding drift", async () => {
      const t = await tenant({ earnMinorPerPoint: 3 });
      const c = uuidv7();
      const { saleId, event } = sale(t, { customerId: c, lines: [1000] }); // 333 points
      await deliver(t, event);
      expect(await snap(t, c)).toMatchObject({ balance: 333 });
      await deliver(t, returned(t, saleId, [{ saleLine: 0, refundMinor: 500 }]));
      expect((await snap(t, c))?.balance).toBe(333 - 166);
      await deliver(t, returned(t, saleId, [{ saleLine: 0, refundMinor: 500 }]));
      expect(await snap(t, c)).toMatchObject({ balance: 0, lifetime: 0, sum: 0 });
    });

    it("many 1-minor-unit refunds never exceed what was earned, in any count", async () => {
      const t = await tenant({ earnMinorPerPoint: 7 });
      const c = uuidv7();
      const { saleId, event } = sale(t, { customerId: c, lines: [100] }); // 14 points
      await deliver(t, event);
      for (let i = 0; i < 130; i++)
        await deliver(t, returned(t, saleId, [{ saleLine: 0, refundMinor: 1 }]));
      expect(await snap(t, c)).toMatchObject({ balance: 0, sum: 0 });
    });

    it("counts refund net of tax, only for lines tied to a sale line, and replays are no-ops", async () => {
      const t = await tenant();
      const c = uuidv7();
      const { saleId, event } = sale(t, { customerId: c, lines: [1100], tax: 100 }); // base 1000
      await deliver(t, event);
      const r = returned(t, saleId, [
        { saleLine: 0, refundMinor: 550, taxMinor: 50 },
        { saleLine: null, refundMinor: 9999, taxMinor: 0 },
      ]);
      await deliver(t, r);
      await deliver(t, r);
      expect(await snap(t, c)).toMatchObject({ balance: 500, ledger: 2 });
    });

    it("a return with no sale id changes nothing", async () => {
      const t = await tenant();
      await deliver(t, returned(t, null, [{ saleLine: null, refundMinor: 100 }]));
      expect(await pending(t)).toBe(0);
      expect(await outbox(t)).toEqual([]);
    });

    it("arriving before its sale is parked, and the final balance equals in-order delivery", async () => {
      const t = await tenant({ earnMinorPerPoint: 3 });
      const [a, b] = [uuidv7(), uuidv7()];
      const first = sale(t, { customerId: a, lines: [1000] });
      const second = sale(t, { customerId: b, lines: [1000] });
      const lines = [{ saleLine: 0, refundMinor: 400 }];
      const [r1, r2] = [returned(t, first.saleId, lines), returned(t, first.saleId, lines)];
      // a: return, return, then the sale. b: sale, return, return.
      await deliver(t, r1);
      await deliver(t, r2);
      expect(await pending(t)).toBe(2);
      await deliver(t, first.event);
      await deliver(t, second.event);
      await deliver(t, returned(t, second.saleId, lines));
      await deliver(t, returned(t, second.saleId, lines));
      expect(await pending(t)).toBe(0);
      const [sa, sb] = [await snap(t, a), await snap(t, b)];
      expect(sa?.balance).toBe(333 - 266); // floor(333*800/1000)
      expect(sa?.balance).toBe(sb?.balance);
      expect(sa?.sum).toBe(sa?.balance);
    });
  });

  describe("tiers", () => {
    const tiers = [
      { name: "Member", rank: 0, min: 0, bps: 10_000 },
      { name: "Gold", rank: 1, min: 100, bps: 20_000 },
    ];

    it("earns at the tier held BEFORE the sale, promotes, and demotes when a return drops lifetime", async () => {
      const t = await tenant({ tiers });
      const c = uuidv7();
      const first = sale(t, { customerId: c, lines: [150] });
      await deliver(t, first.event);
      // Member rate: 150, not 300. The sale lifts lifetime past Gold's threshold.
      expect(await snap(t, c)).toMatchObject({ balance: 150, lifetime: 150 });
      const second = sale(t, { customerId: c, lines: [100] });
      await deliver(t, second.event);
      expect((await snap(t, c))?.balance).toBe(350); // Gold rate: 200
      await deliver(t, voided(t, second.saleId));
      await deliver(t, voided(t, first.saleId));
      expect(await snap(t, c)).toMatchObject({ balance: 0, lifetime: 0 });

      const types = (await outbox(t)).map((o) => o.type);
      expect(types.filter((x) => x === "loyalty.points.reversed")).toHaveLength(2);
    });

    it("emits tier.changed from the old tier to the new one with ids only", async () => {
      const t = await tenant({ tiers });
      const c = uuidv7();
      const s = sale(t, { customerId: c, lines: [120] });
      await deliver(t, s.event);
      const ids = new Map(
        (
          await admin.query<{ id: string; name: string }>(
            "select id, name from loyalty.tiers where tenant_id = $1",
            [t],
          )
        ).rows.map((r) => [r.name, r.id]),
      );
      expect((await snap(t, c))?.tier).toBe(ids.get("Gold"));
      await deliver(t, voided(t, s.saleId));
      expect((await snap(t, c))?.tier).toBe(ids.get("Member"));
      const tc = (await outbox(t)).filter((o) => o.type === "loyalty.tier.changed");
      expect(tc.map((o) => [o.payload.data.fromTierId, o.payload.data.toTierId])).toEqual([
        [null, ids.get("Gold")],
        [ids.get("Gold"), ids.get("Member")],
      ]);
    });
  });

  describe("customer erasure", () => {
    it("zeroes the balance, closes the account, and later earns do nothing", async () => {
      const t = await tenant();
      const c = uuidv7();
      const s = sale(t, { customerId: c, lines: [500] });
      await deliver(t, s.event);
      const e = erased(t, c);
      await deliver(t, e);
      await deliver(t, e);
      expect(await snap(t, c)).toMatchObject({ balance: 0, status: "closed", sum: 0, ledger: 2 });
      await deliver(t, sale(t, { customerId: c, lines: [900] }).event);
      await deliver(t, voided(t, s.saleId));
      expect(await snap(t, c)).toMatchObject({ balance: 0, status: "closed", ledger: 2 });
    });

    it("of a customer who never earned still closes the account", async () => {
      const t = await tenant();
      const c = uuidv7();
      await deliver(t, erased(t, c));
      await deliver(t, sale(t, { customerId: c, lines: [900] }).event);
      expect(await snap(t, c)).toMatchObject({ balance: 0, status: "closed" });
    });
  });

  it("emits ids and integers only: no PII in any outbox payload", async () => {
    const t = await tenant({
      tiers: [
        { name: "Member Name", rank: 0, min: 0, bps: 10_000 },
        { name: "Gold Name", rank: 1, min: 10, bps: 20_000 },
      ],
    });
    const c = uuidv7();
    const s = sale(t, { customerId: c, lines: [300] });
    await deliver(t, s.event);
    await deliver(t, returned(t, s.saleId, [{ saleLine: 0, refundMinor: 100 }]));
    await deliver(t, voided(t, s.saleId));
    await deliver(t, erased(t, c));
    const rows = await outbox(t);
    expect(rows.length).toBeGreaterThanOrEqual(4);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const strings = ["sourceType", "kind", "mode"];
    for (const r of rows) {
      for (const [k, v] of Object.entries(r.payload.data)) {
        if (typeof v === "string") expect(uuid.test(v) || strings.includes(k)).toBe(true);
        else expect(v === null || Number.isInteger(v) || Array.isArray(v)).toBe(true);
      }
      expect(JSON.stringify(r.payload)).not.toMatch(/Name/);
    }
  });
});
