import { join } from "node:path";

import { generateKeyPair, sign } from "@wise-biz/crypto";
import { createPool, migrate } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { saleTenders } from "@wise-biz/module-payments";
import { applyBatch, commandHash } from "@wise-biz/module-sync";
import { seedDemoTenant } from "@wise-biz/module-tenancy";
import { createMemoryStore } from "@wise-biz/storage";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createSyncPorts } from "../src/sync-ports.ts";

import type { RawCommand } from "@wise-biz/module-sync";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

/** A terminal's signed commands through sync into the real sales, pricing, inventory and tenancy schemas. */
const modulesDir = join(import.meta.dirname, "..", "..", "..", "modules");
const T = uuidv7();
const OWNER = uuidv7();
const CASHIER = uuidv7();
const LIST = uuidv7();
const VARIANT = uuidv7();
const LOC = uuidv7();
const TODAY = new Date().toISOString().slice(0, 10);
const GENESIS = Buffer.alloc(32).toString("base64");

let db: TestDatabase;
let pool: pg.Pool;
let admin: pg.Pool;
let branchId = "";
const keys = generateKeyPair();
const deviceId = uuidv7();
let seq = 0;
let last = GENESIS;
let saleNo = 0;

beforeAll(async () => {
  db = await testDatabase();
  await migrate(
    db.url("migrator"),
    [
      "infra",
      "audit",
      "tenancy",
      "devices",
      "pricing",
      "inventory",
      "sales",
      "sync",
      "payments",
      "billing",
    ].map((module) => ({ module, dir: join(modulesDir, module, "migrations") })),
  );
  pool = createPool(db.url("app"));
  admin = createPool(db.url("admin"));
  await seedDemoTenant(pool, {
    tenantId: T,
    ownerUserId: OWNER,
    members: [{ userId: CASHIER, roles: ["cashier"], scope: "all" }],
    now: new Date(),
    ids: { uuidv7 },
    requestId: "req-12345678",
  });
  branchId =
    (
      await admin.query<{ id: string }>(
        "select id from tenancy.branches where tenant_id = $1 order by id limit 1",
        [T],
      )
    ).rows[0]?.id ?? "";
  const region = uuidv7();
  await admin.query(
    `insert into pricing.tax_regions (id, tenant_id, code, name, inclusive, strategy) values ($1, $2, 'lk', 'LK', false, 'per-line')`,
    [region, T],
  );
  await admin.query(
    `insert into pricing.tax_rules (tenant_id, region_id, name, rate_bps, categories, ord) values ($1, $2, 'VAT', 1000, '{standard}', 0)`,
    [T, region],
  );
  await admin.query(
    `insert into pricing.price_lists (id, tenant_id, name, currency, tax_region_id) values ($1, $2, 'Retail', 'LKR', $3)`,
    [LIST, T, region],
  );
  await admin.query(
    "insert into pricing.prices (tenant_id, price_list_id, variant_id, price_minor) values ($1, $2, $3, 500)",
    [T, LIST, VARIANT],
  );
  await admin.query(
    `insert into pricing.variant_facts (tenant_id, variant_id, tax_category, source_time) values ($1, $2, 'standard', now())`,
    [T, VARIANT],
  );
  await admin.query(
    `insert into devices.devices (id, tenant_id, branch_id, name, platform, app_version, status, public_key, enrolled_by)
     values ($1, $2, $3, 'Till 1', 'linux', '1.0.0', 'active', $4, $5)`,
    [deviceId, T, branchId, Buffer.from(keys.publicKey), OWNER],
  );
});
afterAll(async () => {
  await pool.end();
  await admin.end();
  await db.drop();
});

function signed(type: string, body: Record<string, unknown>): RawCommand {
  const hash = commandHash(type, seq, body, new Uint8Array(Buffer.from(last, "base64")));
  const meta = {
    deviceSeq: seq,
    prevHash: last,
    hash: Buffer.from(hash).toString("base64"),
    signature: Buffer.from(sign(hash, keys.secretKey)).toString("base64"),
  };
  seq += 1;
  last = meta.hash;
  return { type, body: { ...body, meta } };
}
const deps = () => ({
  ...createSyncPorts(
    createMemoryStore(),
    { createFromTerminal: () => Promise.reject(new Error("customers not wired")) },
    {
      advance: () => Promise.reject(new Error("orders not wired")),
      complete: () => Promise.reject(new Error("orders not wired")),
      redeemQuote: () => Promise.reject(new Error("orders not wired")),
    },
    undefined,
    saleTenders,
  ),
  pool,
  clock: { now: () => Date.now() },
  ids: { uuidv7 },
});
const ref = () => ({ tenantId: T, deviceId, branchId });
const now = () => new Date().toISOString();

describe("sync into sales", () => {
  it("a signed shift and sale are applied, priced against the server, and numbered", async () => {
    const shiftId = uuidv7();
    const open = signed("open_shift", {
      id: shiftId,
      operatorId: CASHIER,
      businessDate: TODAY,
      openedAt: now(),
      currency: "LKR",
      openingFloatMinor: 0,
    });
    const policyVersion = Number(
      (
        await admin.query<{ v: number }>(
          "select permissions_version v from tenancy.tenants where tenant_id = $1",
          [T],
        )
      ).rows[0]?.v,
    );
    const sale = (payableMinor: number) => {
      saleNo += 1;
      return signed("complete_sale", {
        id: uuidv7(),
        shiftId,
        operatorId: CASHIER,
        saleNo,
        currency: "LKR",
        businessDate: TODAY,
        completedAt: now(),
        priceListId: LIST,
        priceListVersion: 1,
        engineVersion: "1.0.0",
        policyVersion,
        promotionIds: [],
        lines: [
          {
            variantId: VARIANT,
            name: "Tea",
            sku: "TEA",
            locationId: LOC,
            qty: "2",
            unitPriceMinor: 500,
            priceSource: "list",
            discountMinor: 0,
            taxMinor: 100,
            totalMinor: payableMinor,
          },
        ],
        tenders: [{ id: uuidv7(), kind: "cash", amountMinor: payableMinor }],
        subtotalMinor: 1000,
        discountMinor: 0,
        feeMinor: 0,
        taxMinor: 100,
        totalMinor: payableMinor,
        cashRoundingMinor: 0,
        payableMinor,
      });
    };
    const good = sale(1100);
    const bad = sale(900);
    const close = signed("close_shift", {
      id: shiftId,
      operatorId: CASHIER,
      closedAt: now(),
      countedCashMinor: 1100,
      blindCount: false,
    });
    const r = await applyBatch(deps(), ref(), "req-12345678", [open, good, bad, close]);
    expect(r.stopped).toBeNull();
    expect(r.acks.map((a) => a.status)).toEqual(["applied", "applied", "rejected", "applied"]);
    expect(r.acks[1]?.result).toMatchObject({ invoiceNo: "INV-000001", status: "completed" });
    expect(r.acks[2]?.error?.code).toBe("PRICE_MISMATCH");
    const z = await admin.query<{ over_short_minor: string; expected_cash_minor: string }>(
      "select over_short_minor, expected_cash_minor from sales.shifts where id = $1",
      [shiftId],
    );
    expect(z.rows[0]).toEqual({ over_short_minor: "0", expected_cash_minor: "1100" });
    // The rejected sale left no rows; the resent batch replays every answer.
    expect(
      Number(
        (
          await admin.query<{ n: string }>(
            "select count(*) n from sales.sales where shift_id = $1",
            [shiftId],
          )
        ).rows[0]?.n,
      ),
    ).toBe(1);
    const again = await applyBatch(deps(), ref(), "req-12345678", [open, good, bad, close]);
    expect(again.acks.map((a) => a.status)).toEqual([
      "replayed",
      "replayed",
      "rejected",
      "replayed",
    ]);
  });
  it("a suspended branch cannot open a shift, its data stays readable, re-activation opens again", async () => {
    const setStatus = (status: string) =>
      admin.query("update tenancy.branches set status = $3 where tenant_id = $1 and id = $2", [
        T,
        branchId,
        status,
      ]);
    const open = (id: string) =>
      signed("open_shift", {
        id,
        operatorId: CASHIER,
        businessDate: TODAY,
        openedAt: now(),
        currency: "LKR",
        openingFloatMinor: 0,
      });
    await setStatus("suspended");
    try {
      const blocked = uuidv7();
      const r = await applyBatch(deps(), ref(), "req-12345678", [open(blocked)]);
      expect(r.acks[0]?.status).toBe("rejected");
      expect(r.acks[0]?.error?.code).toBe("PRECONDITION_FAILED");
      const rows = await admin.query("select 1 from sales.shifts where id = $1", [blocked]);
      expect(rows.rowCount).toBe(0);
      // Existing data still reads.
      const old = await admin.query("select 1 from sales.shifts where tenant_id = $1", [T]);
      expect(old.rowCount).toBeGreaterThan(0);
    } finally {
      await setStatus("active");
    }
    // One open shift per terminal: close it again so later tests can open theirs.
    const shiftId = uuidv7();
    const reopen = open(shiftId);
    const close = signed("close_shift", {
      id: shiftId,
      operatorId: CASHIER,
      closedAt: now(),
      countedCashMinor: 0,
      blindCount: false,
    });
    const ok = await applyBatch(deps(), ref(), "req-12345678", [reopen, close]);
    expect(ok.acks.map((a) => a.status)).toEqual(["applied", "applied"]);
  });
  it("a QR tender claims this terminal's capture, and a void queues its refund", async () => {
    const shiftId = uuidv7();
    const intentId = uuidv7();
    const at = new Date();
    await admin.query(
      `insert into payments.intents (tenant_id, id, amount_minor, currency, method, provider, provider_ref, state,
         captured_minor, captured_at, expires_at, created_by, created_at, updated_at, terminal_id)
       values ($1, $2, 1100, 'LKR', 'qr', 'sandbox', $3, 'succeeded', 1100, $4, $4, $5, $4, $4, $6)`,
      [T, intentId, `sb_${intentId}`, at, OWNER, deviceId],
    );
    const policyVersion = Number(
      (
        await admin.query<{ v: number }>(
          "select permissions_version v from tenancy.tenants where tenant_id = $1",
          [T],
        )
      ).rows[0]?.v,
    );
    const open = signed("open_shift", {
      id: shiftId,
      operatorId: CASHIER,
      businessDate: TODAY,
      openedAt: now(),
      currency: "LKR",
      openingFloatMinor: 0,
    });
    saleNo += 1;
    const saleId = uuidv7();
    const sale = signed("complete_sale", {
      id: saleId,
      shiftId,
      operatorId: CASHIER,
      saleNo,
      currency: "LKR",
      businessDate: TODAY,
      completedAt: now(),
      priceListId: LIST,
      priceListVersion: 1,
      engineVersion: "1.0.0",
      policyVersion,
      promotionIds: [],
      lines: [
        {
          variantId: VARIANT,
          name: "Tea",
          sku: "TEA",
          locationId: LOC,
          qty: "2",
          unitPriceMinor: 500,
          priceSource: "list",
          discountMinor: 0,
          taxMinor: 100,
          totalMinor: 1100,
        },
      ],
      tenders: [{ id: uuidv7(), kind: "bank_transfer", amountMinor: 1100, gateway: { intentId } }],
      subtotalMinor: 1000,
      discountMinor: 0,
      feeMinor: 0,
      taxMinor: 100,
      totalMinor: 1100,
      cashRoundingMinor: 0,
      payableMinor: 1100,
    });
    const voided = signed("void_sale", {
      id: uuidv7(),
      saleId,
      shiftId,
      operatorId: CASHIER,
      occurredAt: now(),
      reason: "Wrong item",
    });
    const close = signed("close_shift", {
      id: shiftId,
      operatorId: CASHIER,
      closedAt: now(),
      countedCashMinor: 0,
      blindCount: false,
    });
    const r = await applyBatch(deps(), ref(), "req-12345678", [open, sale, voided, close]);
    expect(r.stopped).toBeNull();
    expect(r.acks.map((a) => a.status)).toEqual(["applied", "applied", "applied", "applied"]);
    expect(r.acks[1]?.result).toMatchObject({ status: "completed", flags: [] });
    const intent = await admin.query<{ sale_id: string | null }>(
      "select sale_id from payments.intents where tenant_id = $1 and id = $2",
      [T, intentId],
    );
    expect(intent.rows[0]?.sale_id).toBe(saleId);
    const refunds = await admin.query<{ amount_minor: string; reason: string }>(
      "select amount_minor::text, reason from payments.refunds where tenant_id = $1 and intent_id = $2",
      [T, intentId],
    );
    expect(refunds.rows).toEqual([{ amount_minor: "1100", reason: "sale_voided" }]);
  });
  it("offline drill: a backlog from a day offline is applied once, in order; a clock running ahead is refused in words", async () => {
    const shiftId = uuidv7();
    let tick = 0;
    // a day offline: sales spread over the last 24 h, oldest first
    const past = (): string => new Date(Date.now() - 86_400_000 + (tick += 600_000)).toISOString();
    const skewed = (): string => new Date(Date.now() + 2 * 3_600_000).toISOString(); // clock +2 h
    const policyVersion = Number(
      (
        await admin.query<{ v: number }>(
          "select permissions_version v from tenancy.tenants where tenant_id = $1",
          [T],
        )
      ).rows[0]?.v,
    );
    const cmds: RawCommand[] = [
      signed("open_shift", {
        id: shiftId,
        operatorId: CASHIER,
        businessDate: TODAY,
        openedAt: past(),
        currency: "LKR",
        openingFloatMinor: 0,
      }),
    ];
    const COUNT = 120;
    for (let i = 0; i < COUNT; i++) {
      saleNo += 1;
      cmds.push(
        signed("complete_sale", {
          id: uuidv7(),
          shiftId,
          operatorId: CASHIER,
          saleNo,
          currency: "LKR",
          businessDate: TODAY,
          completedAt: past(),
          priceListId: LIST,
          priceListVersion: 1,
          engineVersion: "1.0.0",
          policyVersion,
          promotionIds: [],
          lines: [
            {
              variantId: VARIANT,
              name: "Tea",
              sku: "TEA",
              locationId: LOC,
              qty: "2",
              unitPriceMinor: 500,
              priceSource: "list",
              discountMinor: 0,
              taxMinor: 100,
              totalMinor: 1100,
            },
          ],
          tenders: [{ id: uuidv7(), kind: "cash", amountMinor: 1100 }],
          subtotalMinor: 1000,
          discountMinor: 0,
          feeMinor: 0,
          taxMinor: 100,
          totalMinor: 1100,
          cashRoundingMinor: 0,
          payableMinor: 1100,
        }),
      );
    }
    const count = async () =>
      Number(
        (
          await admin.query<{ n: string }>(
            "select count(*) n from sales.sales where shift_id = $1",
            [shiftId],
          )
        ).rows[0]?.n,
      );
    // delivered in uneven chunks, as a flaky link would
    const acks: string[] = [];
    for (const [from, to] of [
      [0, 7],
      [7, 50],
      [50, cmds.length],
    ] as const) {
      const r = await applyBatch(deps(), ref(), "req-12345678", cmds.slice(from, to));
      expect(r.stopped).toBeNull();
      acks.push(...r.acks.map((a) => a.status));
    }
    expect([...new Set(acks)]).toEqual(["applied"]);
    expect(await count()).toBe(COUNT);
    // the same sale from a clock two hours ahead is refused with a message the cashier can act on, and stores nothing
    saleNo += 1;
    const ahead = { ...cmds[1] } as RawCommand;
    const base = Object.fromEntries(
      Object.entries(ahead.body as Record<string, unknown>).filter(([k]) => k !== "meta"),
    );
    const bodyAhead = { ...base, id: uuidv7(), saleNo, completedAt: skewed() };
    const refused = await applyBatch(deps(), ref(), "req-12345678", [
      signed("complete_sale", bodyAhead),
    ]);
    expect(refused.acks[0]?.status).toBe("rejected");
    expect(refused.acks[0]?.error?.message).toMatch(/clock is ahead/);
    expect(await count()).toBe(COUNT);
    // a reconnect that resends everything changes nothing
    const again = await applyBatch(deps(), ref(), "req-12345678", cmds);
    expect(again.acks.every((a) => a.status === "replayed")).toBe(true);
    expect(await count()).toBe(COUNT);
    const numbers = await admin.query<{ invoice_no: string }>(
      "select invoice_no from sales.sales where shift_id = $1",
      [shiftId],
    );
    expect(new Set(numbers.rows.map((r) => r.invoice_no)).size).toBe(COUNT);
  });
});
