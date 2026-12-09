import { uuidv7 } from "@wise-biz/ids";
import { openLocalDb } from "@wise-biz/sync";
import { describe, expect, it } from "vitest";

import {
  cardCode,
  parseCardCode,
  planRedemption,
  readLoyalty,
} from "../src/features/loyalty/model/loyalty.ts";

import { betterSqliteAdapter } from "./support/better-sqlite.ts";

import type { LoyaltyView } from "../src/features/loyalty/model/loyalty.ts";

const cust = "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b";
const other = "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c";
const NOW = 10_000_000;
const MIN = 60_000;

describe("card code", () => {
  it("round-trips and tolerates scanner whitespace", () => {
    expect(cardCode(cust)).toBe(`WBC1:${cust}`);
    expect(parseCardCode(`WBC1:${cust}`)).toBe(cust);
    expect(parseCardCode(`  WBC1:${cust}\r\n`)).toBe(cust);
  });
  it("rejects anything else", () => {
    expect(parseCardCode(cust)).toBeUndefined();
    expect(parseCardCode(`WBC2:${cust}`)).toBeUndefined();
    expect(parseCardCode(`wbc1:${cust}`)).toBeUndefined();
    expect(parseCardCode(`WBC1:${cust}x`)).toBeUndefined();
    expect(parseCardCode("WBC1:123e4567-e89b-42d3-a456-426614174000")).toBeUndefined();
    expect(parseCardCode("")).toBeUndefined();
  });
});

async function seed(
  opts: {
    settings?: Partial<{
      enabled: boolean;
      offlineCapBps: number;
      offlineCapMaxMinor: number | null;
    }>;
    balance?: number | null;
  } = {},
) {
  const db = await openLocalDb(betterSqliteAdapter());
  if (opts.settings !== undefined || opts.balance !== undefined) {
    if (opts.settings !== undefined) {
      await db.run(
        "INSERT INTO entities (dataset, entity, entity_id, version, payload, changed_at) VALUES ('loyalty','settings','settings',1,?,'t')",
        [
          JSON.stringify({
            enabled: true,
            currency: "USD",
            pointValueMinor: 5,
            offlineCapBps: 5000,
            offlineCapMaxMinor: null,
            pendingTtlMinutes: 60,
            version: 1,
            ...opts.settings,
          }),
        ],
      );
    }
    if (opts.balance != null) {
      await db.run(
        "INSERT INTO entities (dataset, entity, entity_id, version, payload, changed_at) VALUES ('loyalty','account',?,1,?,'t')",
        [cust, JSON.stringify({ customerId: cust, balance: opts.balance, accountVersion: 3 })],
      );
    }
  }
  return db;
}

let seq = 0;
async function sale(
  db: Awaited<ReturnType<typeof seed>>,
  o: {
    customerId: string | null;
    amountMinor: number;
    status: string;
    at: number;
    kind?: string;
    type?: string;
  },
) {
  const body = {
    customerId: o.customerId,
    tenders: [
      { kind: "cash", amountMinor: 100 },
      { kind: o.kind ?? "loyalty", amountMinor: o.amountMinor },
    ],
  };
  seq += 1;
  await db.run(
    `INSERT INTO device_outbox (seq, id, type, body, hash, prev_hash, hlc, created_at, status) VALUES (?,?,?,?,?,?,?,?,?)`,
    [
      seq,
      uuidv7(),
      o.type ?? "complete_sale",
      JSON.stringify(body),
      "h",
      "p",
      "hlc",
      o.at,
      o.status,
    ],
  );
}

describe("readLoyalty", () => {
  it("is undefined without a settings row", async () => {
    expect(await readLoyalty(await seed(), cust, NOW)).toBeUndefined();
  });

  it("reads balance, zero balance without account, and the cap", async () => {
    const db = await seed({ settings: {}, balance: 1000 });
    expect(await readLoyalty(db, cust, NOW)).toEqual({
      enabled: true,
      currency: "USD",
      pointValueMinor: 5,
      balance: 1000,
      pendingPoints: 0,
      capPoints: 500,
    });
    const v = await readLoyalty(db, other, NOW);
    expect(v).toMatchObject({ balance: 0, capPoints: 0 });
  });

  it("counts pending and recent acked loyalty tenders of this customer only", async () => {
    const db = await seed({ settings: {}, balance: 1000 });
    await sale(db, { customerId: cust, amountMinor: 50, status: "pending", at: NOW - 999 * MIN }); // 10 pts
    await sale(db, { customerId: cust, amountMinor: 23, status: "acked", at: NOW - 30 * MIN }); // ceil(23/5)=5
    await sale(db, { customerId: cust, amountMinor: 500, status: "acked", at: NOW - 61 * MIN }); // too old
    await sale(db, { customerId: cust, amountMinor: 500, status: "rejected", at: NOW - 1 * MIN });
    await sale(db, { customerId: other, amountMinor: 500, status: "pending", at: NOW });
    await sale(db, {
      customerId: cust,
      amountMinor: 500,
      status: "pending",
      at: NOW,
      kind: "cash",
    });
    await sale(db, {
      customerId: cust,
      amountMinor: 500,
      status: "pending",
      at: NOW,
      type: "open_shift",
    });
    expect(await readLoyalty(db, cust, NOW)).toMatchObject({ pendingPoints: 15, capPoints: 485 });
  });
});

const view: LoyaltyView = {
  enabled: true,
  currency: "USD",
  pointValueMinor: 5,
  balance: 1000,
  pendingPoints: 0,
  capPoints: 100,
};
const plan = (v: LoyaltyView | undefined, o: Partial<Parameters<typeof planRedemption>[1]> = {}) =>
  planRedemption(v, {
    customerId: cust,
    currency: "USD",
    remainingMinor: 1000,
    requestedPoints: 40,
    ...o,
  });

describe("planRedemption", () => {
  it("plans points and amount", () => {
    expect(plan(view)).toEqual({ ok: true, points: 40, amountMinor: 200 });
  });
  it("clamps to what is owed", () => {
    expect(plan(view, { remainingMinor: 53 })).toEqual({ ok: true, points: 10, amountMinor: 50 });
    expect(plan(view, { remainingMinor: 4 })).toEqual({ ok: false, reason: "nothing" });
  });
  it("refuses", () => {
    expect(plan(view, { customerId: null })).toEqual({ ok: false, reason: "no_customer" });
    expect(plan(undefined)).toEqual({ ok: false, reason: "disabled" });
    expect(plan({ ...view, enabled: false })).toEqual({ ok: false, reason: "disabled" });
    expect(plan(view, { currency: "EUR" })).toEqual({ ok: false, reason: "currency" });
    expect(plan(view, { requestedPoints: 101 })).toEqual({ ok: false, reason: "over_cap" });
    expect(plan(view, { requestedPoints: 0 })).toEqual({ ok: false, reason: "nothing" });
    expect(plan(view, { requestedPoints: 1.5 })).toEqual({ ok: false, reason: "nothing" });
    expect(plan(view, { requestedPoints: -3 })).toEqual({ ok: false, reason: "nothing" });
  });
});
