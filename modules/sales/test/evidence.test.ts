import { join } from "node:path";

import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  priceOverrideEvidence,
  returnWithoutReceiptEvidence,
  shiftEvidence,
  voidEvidence,
} from "../src/index.ts";

import type { TxHandle } from "@wise-biz/db";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");
const T = uuidv7();
const OTHER_TENANT = uuidv7();
const BRANCH = uuidv7();
const OTHER_BRANCH = uuidv7();
const TERMINAL = uuidv7();
const OPERATOR = uuidv7();
const APPROVER = uuidv7();
const LOC = uuidv7();
const OTHER_LOC = uuidv7();
const V = uuidv7();
const OTHER_V = uuidv7();
const LIST = uuidv7();

const at = (d: string) => new Date(`2026-01-${d}T10:00:00Z`);
const FROM = at("10");
const TO = at("20");
const Q = { locationId: LOC, variantIds: [V], from: FROM, to: TO };

// Ids shared by both tenants' seeds: a query missing its tenant filter would return each item twice.
const OPEN_SHIFT = uuidv7();
const OLD_SHIFT = uuidv7();
const FAR_SHIFT = uuidv7();
const VOIDED = uuidv7();
const VOID = uuidv7();
const ELSEWHERE = uuidv7();
const LATE = uuidv7();
const LISTED = uuidv7();
const NO_RECEIPT = uuidv7();
const LATE_RETURN = uuidv7();

let pool: pg.Pool;
let admin: pg.Pool;
let drop: () => Promise<void>;

async function seed(tenant: string): Promise<void> {
  const shift = (id: string, branch: string, opened: Date, closed: Date | null) =>
    admin.query(
      `insert into sales.shifts (id, tenant_id, branch_id, terminal_id, opened_by, business_date, currency,
         opening_float_minor, opened_at, status, closed_by, closed_at, expected_cash_minor, counted_cash_minor,
         over_short_minor, blind_count, z_report)
       values ($1, $2, $3, $4, $5, $6::timestamptz::date, 'LKR', 0, $6, $7, $8, $9, $10, $10, $10, $11, $12)`,
      closed === null
        ? [id, tenant, branch, uuidv7(), OPERATOR, opened, "open", null, null, null, null, null]
        : [
            id,
            tenant,
            branch,
            uuidv7(),
            OPERATOR,
            opened,
            "closed",
            OPERATOR,
            closed,
            0,
            false,
            "{}",
          ],
    );
  await shift(OPEN_SHIFT, BRANCH, at("08"), null);
  await shift(OLD_SHIFT, BRANCH, at("01"), at("05"));
  await shift(FAR_SHIFT, OTHER_BRANCH, at("12"), null);

  let saleNo = 0;
  const sale = async (id: string, done: Date, loc: string, source: string) => {
    saleNo += 1;
    await admin.query(
      `insert into sales.sales (id, tenant_id, branch_id, terminal_id, shift_id, operator_id, sale_no, currency,
         subtotal_minor, discount_minor, fee_minor, tax_minor, total_minor, cash_rounding_minor, payable_minor,
         business_date, price_list_id, price_list_version, engine_version, policy_version, completed_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'LKR', 500, 0, 0, 0, 500, 0, 500, $8::timestamptz::date, $9, 1,
         '1.0.0', 1, $8)`,
      [id, tenant, BRANCH, TERMINAL, OPEN_SHIFT, OPERATOR, saleNo, done, LIST],
    );
    await admin.query(
      `insert into sales.sale_lines (tenant_id, sale_id, line, variant_id, name, sku, location_id, qty,
         unit_price_minor, price_source, discount_minor, tax_minor, total_minor)
       values ($1, $2, 0, $3, 'Tea', 'TEA', $4, 2, 250, $5, 0, 0, 500),
              ($1, $2, 1, $6, 'Rice', 'RICE', $4, 1, 0, 'list', 0, 0, 0)`,
      [tenant, id, V, loc, source, OTHER_V],
    );
  };
  await sale(VOIDED, at("12"), LOC, "override");
  await sale(ELSEWHERE, at("12"), OTHER_LOC, "override");
  await sale(LATE, at("25"), LOC, "override");
  await sale(LISTED, at("14"), LOC, "list");
  await admin.query(
    `insert into sales.voids (id, tenant_id, sale_id, shift_id, terminal_id, operator_id, reason, occurred_at)
     values ($1, $2, $3, $4, $5, $6, 'customer changed mind', $7)`,
    [VOID, tenant, VOIDED, OPEN_SHIFT, TERMINAL, OPERATOR, at("13")],
  );

  let returnNo = 0;
  const noReceipt = async (id: string, occurred: Date) => {
    returnNo += 1;
    const override = uuidv7();
    await admin.query(
      `insert into sales.overrides (id, tenant_id, terminal_id, requester_id, approver_id, permission, reason,
         occurred_at)
       values ($1, $2, $3, $4, $5, 'sales:return_no_receipt', 'lost receipt', $6)`,
      [override, tenant, TERMINAL, OPERATOR, APPROVER, occurred],
    );
    await admin.query(
      `insert into sales.returns (id, tenant_id, branch_id, terminal_id, shift_id, operator_id, return_no, currency,
         total_minor, business_date, reason, override_id, occurred_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'LKR', 250, $8::timestamptz::date, 'lost receipt', $9, $8)`,
      [id, tenant, BRANCH, TERMINAL, OPEN_SHIFT, OPERATOR, returnNo, occurred, override],
    );
    await admin.query(
      `insert into sales.return_lines (tenant_id, return_id, line, variant_id, name, sku, location_id, qty,
         refund_minor, tax_minor, disposition)
       values ($1, $2, 0, $3, 'Tea', 'TEA', $4, 1, 250, 0, 'restock')`,
      [tenant, id, V, LOC],
    );
  };
  await noReceipt(NO_RECEIPT, at("15"));
  await noReceipt(LATE_RETURN, at("30"));
}

beforeAll(async () => {
  const db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: dir("infra") },
    { module: "audit", dir: dir("audit") },
    { module: "inventory", dir: dir("inventory") },
    { module: "sales", dir: join(import.meta.dirname, "..", "migrations") },
  ]);
  pool = createPool(db.url("app"), { max: 4 });
  admin = createPool(db.url("admin"));
  drop = async () => {
    await pool.end();
    await admin.end();
    await db.drop();
  };
  await seed(T);
  await seed(OTHER_TENANT);
});
afterAll(async () => {
  await drop();
});

const tx = <R>(fn: (tx: TxHandle) => Promise<R>) =>
  withTenantTx(pool, { tenantId: T, requestId: "req-12345678" }, fn);

describe("gap-case evidence from sales", () => {
  it("lists the void of a sale that had the variant at the location, inside the window", async () => {
    const got = await tx((t) => voidEvidence(t, T, Q));
    expect(got).toEqual([
      {
        kind: "void",
        locationId: LOC,
        variantId: V,
        occurredAt: at("13"),
        qty: "2.0000",
        actorId: OPERATOR,
        ref: `void/${VOID}`,
      },
    ]);
  });

  it("lists returns without a receipt inside the window, not later ones", async () => {
    const got = await tx((t) => returnWithoutReceiptEvidence(t, T, Q));
    expect(got.map((e) => [e.kind, e.ref, e.qty, e.occurredAt])).toEqual([
      ["return_without_receipt", `return/${NO_RECEIPT}`, "1.0000", at("15")],
    ]);
  });

  it("lists override-priced lines at the location inside the window, not list-priced or other-location lines", async () => {
    const got = await tx((t) => priceOverrideEvidence(t, T, Q));
    expect(got.map((e) => [e.kind, e.ref, e.variantId, e.qty])).toEqual([
      ["price_override", `sale/${VOIDED}`, V, "2.0000"],
    ]);
  });

  it("lists shifts at the branch that overlap the window, dated no earlier than its start", async () => {
    const got = await tx((t) =>
      shiftEvidence(t, T, { branchId: BRANCH, locationId: LOC, from: FROM, to: TO }),
    );
    expect(got).toEqual([
      {
        kind: "shift",
        locationId: LOC,
        variantId: null,
        occurredAt: FROM,
        qty: null,
        actorId: OPERATOR,
        ref: `shift/${OPEN_SHIFT}`,
      },
    ]);
  });

  it("finds nothing for a variant the window never touched", async () => {
    const q = { ...Q, variantIds: [uuidv7()] };
    const got = await tx(async (t) => [
      ...(await voidEvidence(t, T, q)),
      ...(await returnWithoutReceiptEvidence(t, T, q)),
      ...(await priceOverrideEvidence(t, T, q)),
    ]);
    expect(got).toEqual([]);
  });
});
