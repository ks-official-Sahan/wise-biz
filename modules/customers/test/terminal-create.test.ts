/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/unbound-method -- admin pool rows are read as loose records; the expect() calls are the typed part. */
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { openEntitlements } from "@wise-biz/module-kit";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createCustomers, envKeyWrapper } from "../src/index.ts";

import type { TerminalCustomerContext } from "../src/index.ts";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");
const T1 = uuidv7();
const T2 = uuidv7();
const TERMINAL = uuidv7();
const meta = { deviceSeq: 0, prevHash: "AAAA", hash: "BBBB", signature: "CCCC" };

const {
  module: mod,
  createFromTerminal,
  findOrCreateByEmail,
} = createCustomers({
  keyWrapper: envKeyWrapper(randomBytes(32)),
  refs: { tenantCountry: () => Promise.resolve("LK") },
});

let db: TestDatabase;
let pool: pg.Pool;
let admin: pg.Pool;

beforeAll(async () => {
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: dir("infra") },
    { module: "audit", dir: dir("audit") },
    { module: "customers", dir: join(import.meta.dirname, "..", "migrations") },
  ]);
  pool = createPool(db.url("app"), { max: 10 });
  admin = createPool(db.url("admin"));
  // mount only to bind the shared crypto to the pool
  mod.routes({ openapi: () => undefined, use: () => undefined } as never, {
    pool,
    clock: { now: () => Date.now() },
    ids: { uuidv7 },
    entitlements: openEntitlements,
  });
});
afterAll(async () => {
  await pool.end();
  await admin.end();
  await db.drop();
});

const ctx = (tenantId: string): TerminalCustomerContext => ({
  tenantId,
  terminalId: TERMINAL,
  branchId: uuidv7(),
  requestId: "req-terminal",
  now: new Date(),
  ids: { uuidv7 },
});
const create = (tenantId: string, cmd: Record<string, unknown>) =>
  withTenantTx(pool, { tenantId, requestId: "req-terminal" }, (tx) =>
    createFromTerminal(tx, ctx(tenantId), {
      customerId: uuidv7(),
      displayName: "Term Fake",
      meta,
      ...cmd,
    }),
  );
const count = async (tenantId: string) =>
  Number(
    (await admin.query("select count(*) from customers.customers where tenant_id = $1", [tenantId]))
      .rows[0].count,
  );

describe("create_customer from a terminal", () => {
  it("creates one encrypted row, audited and evented without PII", async () => {
    const id = uuidv7();
    const r = await create(T1, { customerId: id, phone: "077 123 4567", email: "T@Example.test" });
    expect(r.replayed).toBe(false);
    expect(r.body).toMatchObject({ id, displayName: "Term Fake", hasPhone: true, hasEmail: true });
    const row = (await admin.query("select * from customers.customers where id = $1", [id]))
      .rows[0];
    expect(row.created_by).toBeNull();
    expect(row.created_by_terminal).toBe(TERMINAL);
    expect(row.phone_enc).not.toBeNull();
    const everywhere = JSON.stringify([
      row,
      (await admin.query("select * from audit.audit_log where tenant_id = $1", [T1])).rows,
      (await admin.query("select * from infra.outbox where tenant_id = $1", [T1])).rows,
      r.body,
    ]);
    for (const s of ["771234567", "077 123", "example.test"]) {
      expect(everywhere.toLowerCase()).not.toContain(s);
    }
    const audit = await admin.query(
      "select actor_type, actor_id from audit.audit_log where tenant_id = $1 and entity_id = $2",
      [T1, id],
    );
    expect(audit.rows).toEqual([{ actor_type: "device", actor_id: TERMINAL }]);
    const ev = await admin.query(
      "select type from infra.outbox where tenant_id = $1 and payload->'data'->>'customerId' = $2",
      [T1, id],
    );
    expect(ev.rows).toEqual([{ type: "customers.customer.created" }]);
  });

  it("replays the same id without writing", async () => {
    const id = uuidv7();
    await create(T1, { customerId: id, displayName: "Replay Fake" });
    const before = await count(T1);
    const r = await create(T1, { customerId: id, displayName: "Replay Fake" });
    expect(r.replayed).toBe(true);
    expect(await count(T1)).toBe(before);
  });

  it("creates a duplicate phone as its own customer, flagged, without the phone, in a usable tx", async () => {
    const first = await create(T1, { phone: "077 555 0001" });
    const firstId = (first.body as { id: string }).id;
    const id = uuidv7();
    const second = await withTenantTx(pool, { tenantId: T1, requestId: "r" }, async (tx) => {
      const r = await createFromTerminal(tx, ctx(T1), {
        customerId: id,
        displayName: "Other Fake",
        phone: "+94775550001",
        email: "dup-a@example.test",
        meta,
      });
      await tx.query("select 1"); // not aborted
      return r;
    });
    // the till's queued sales name this id, so it must exist; the answer never reveals the other customer
    expect(second.replayed).toBe(false);
    expect(second.body).toMatchObject({ id, hasPhone: false, hasEmail: true });
    expect(JSON.stringify(second.body)).not.toContain(firstId);
    const row = (
      await admin.query(
        "select phone_hash, email_hash, possible_duplicate_of from customers.customers where id = $1",
        [id],
      )
    ).rows[0];
    expect(row.phone_hash).toBeNull();
    expect(row.email_hash).not.toBeNull();
    expect(row.possible_duplicate_of).toBe(firstId);
    const ev = await admin.query(
      "select payload->'data'->'fields' as fields from infra.outbox where tenant_id = $1 and payload->'data'->>'customerId' = $2",
      [T1, id],
    );
    expect(ev.rows).toEqual([{ fields: ["displayName", "email"] }]);
  });

  it("drops both contact fields when both belong to other customers", async () => {
    const a = await create(T1, { phone: "077 555 0002" });
    await create(T1, { email: "dup-b@example.test" });
    const id = uuidv7();
    const r = await create(T1, {
      customerId: id,
      phone: "0775550002",
      email: "DUP-B@example.test",
    });
    expect(r.body).toMatchObject({ id, hasPhone: false, hasEmail: false });
    const row = (
      await admin.query("select possible_duplicate_of from customers.customers where id = $1", [id])
    ).rows[0];
    expect(row.possible_duplicate_of).toBe((a.body as { id: string }).id);
  });

  it("is invisible to another tenant", async () => {
    const r = await create(T1, { displayName: "Hidden Fake" });
    const seen = await withTenantTx(pool, { tenantId: T2, requestId: "r" }, (tx) =>
      tx.query("select 1 from customers.customers where id = $1", [(r.body as { id: string }).id]),
    );
    expect(seen.rows).toEqual([]);
  });
});

describe("findOrCreateByEmail (storefront sign-in)", () => {
  const shopper = (tenantId: string, email: string) =>
    withTenantTx(pool, { tenantId, requestId: "req-shop" }, (tx) =>
      findOrCreateByEmail(
        tx,
        { tenantId, requestId: "req-shop", now: new Date(), ids: { uuidv7 } },
        email,
      ),
    );

  it("creates once, then answers with the same customer for any casing", async () => {
    const a = await shopper(T2, "Shop.Fake@Example.test");
    const b = await shopper(T2, "shop.fake@example.test");
    expect(a.created).toBe(true);
    expect(b).toEqual({ customerId: a.customerId, created: false });
    const row = (
      await admin.query(
        "select display_name, email_enc is not null as enc from customers.customers where id = $1",
        [a.customerId],
      )
    ).rows[0];
    expect(row).toEqual({ display_name: "Online shopper", enc: true });
    const audit = (
      await admin.query(
        "select actor_type, after::text as after from audit.audit_log where entity_id = $1",
        [a.customerId],
      )
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_type).toBe("system");
    expect(audit[0].after).not.toContain("example.test");
  });

  it("concurrent first sign-ins converge on one customer", async () => {
    const rs = await Promise.all([1, 2, 3].map(() => shopper(T2, "race.fake@example.test")));
    expect(new Set(rs.map((r) => r.customerId)).size).toBe(1);
    expect(rs.filter((r) => r.created)).toHaveLength(1);
  });

  it("rejects an invalid email", async () => {
    await expect(shopper(T2, "not-an-email")).rejects.toThrow();
  });
});
