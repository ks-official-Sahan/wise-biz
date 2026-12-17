/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- HTTP bodies are read as loose JSON; the expect() calls are the typed part. */
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate } from "@wise-biz/db";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { openEntitlements, policyMiddleware } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createCustomersModule, envKeyWrapper } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");
const T1 = uuidv7();
const T2 = uuidv7();
const USER = uuidv7();

const customers = createCustomersModule({
  keyWrapper: envKeyWrapper(randomBytes(32)),
  refs: { tenantCountry: () => Promise.resolve("LK") },
});
const catalog = createCatalog(customers.permissions);
const matrix = matrixFromRows(catalog, [
  ...(["read", "write", "export", "erase", "merge"] as const).map((p) => ({
    role: "admin",
    permission: `customers:${p}` as const,
  })),
  ...(["read", "write"] as const).map((p) => ({
    role: "cashier",
    permission: `customers:${p}` as const,
  })),
]);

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
});
afterAll(async () => {
  await pool.end();
  await admin.end();
  await db.drop();
});

function appFor(tenantId: string, role = "admin") {
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (res) => {
      if (!res.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "req-merge-test");
    c.set("auth", {
      kind: "user",
      userId: USER,
      sessionId: "01900000-0000-7000-8000-0000000000aa",
      tenantId,
      roles: [role],
      branchScope: "all",
      permissionsVersion: 1,
    });
    c.set("logger", { info: () => undefined } as never);
    await next();
  });
  app.use("*", policyMiddleware(matrix));
  customers.routes(app, {
    pool,
    clock: { now: () => Date.now() },
    ids: { uuidv7 },
    entitlements: openEntitlements,
  });
  app.onError((err, c) => {
    const problem = toProblem(err, "req-merge-test");
    return c.json(problem, problem.status as 404);
  });
  return app;
}
type App = ReturnType<typeof appFor>;

async function call(app: App, method: string, path: string, body?: unknown, key?: string) {
  const res = await app.request(`/v1/customers${path}`, {
    method,
    headers: { "content-type": "application/json", "idempotency-key": key ?? `k-${uuidv7()}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text), text };
}

const mk = async (app: App, b: Record<string, unknown>) => {
  const r = await call(app, "POST", "", b);
  expect(r.status).toBe(201);
  return r.body.id as string;
};
const merge = (app: App, id: string, intoId: string, key?: string) =>
  call(app, "POST", `/${id}/merge`, { intoId }, key);

describe("customer merge", () => {
  it("moves phone and addresses to the target; the source is hidden", async () => {
    const app = appFor(T1);
    const src = await mk(app, {
      displayName: "Merge Src",
      phone: "+94770001001",
      note: "src note",
    });
    const dst = await mk(app, { displayName: "Merge Dst", email: "dst@example.test" });
    await call(app, "POST", `/${src}/addresses`, {
      line1: "1 Test St",
      city: "Colombo",
      country: "LK",
    });
    const m = await merge(app, src, dst);
    expect(m.status).toBe(200);
    expect(m.body).toMatchObject({ customerId: src, intoId: dst, moved: ["phone", "note"] });
    expect(m.body.addressesMoved).toBe(1);

    const hit = await call(app, "POST", "/lookup", { phone: "+94770001001" });
    expect(hit.status).toBe(200);
    expect(hit.body.id).toBe(dst);
    const g = await call(app, "GET", `/${dst}`);
    expect(g.body).toMatchObject({
      phone: "+94770001001",
      email: "dst@example.test",
      note: "src note",
      mergedInto: null,
    });
    expect(g.body.addresses).toHaveLength(1);
    expect(g.body.addresses[0].isDefault).toBe(true);

    const s = await call(app, "GET", `/${src}`);
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ id: src, mergedInto: dst, phone: null, hasPhone: false });
    const l = await call(app, "GET", "?q=merge");
    expect((l.body.items as { id: string }[]).map((i) => i.id)).toEqual([dst]);
    // edits on a tombstone are 404
    expect((await call(app, "PATCH", `/${src}`, { displayName: "X" })).status).toBe(404);
  });

  it("target keeps its own phone; the source's is dropped", async () => {
    const app = appFor(T1);
    const src = await mk(app, { displayName: "Keep Src", phone: "+94770002001" });
    const dst = await mk(app, { displayName: "Keep Dst", phone: "+94770002002" });
    const m = await merge(app, src, dst);
    expect(m.body.moved).toEqual([]);
    expect((await call(app, "GET", `/${dst}`)).body.phone).toBe("+94770002002");
    expect((await call(app, "POST", "/lookup", { phone: "+94770002001" })).status).toBe(404);
  });

  it("self-merge is 422; unknown and cross-tenant ids are 404", async () => {
    const app = appFor(T1);
    const a = await mk(app, { displayName: "Solo" });
    expect((await merge(app, a, a)).status).toBe(422);
    expect((await merge(app, a, uuidv7())).status).toBe(404);
    const other = await mk(appFor(T2), { displayName: "Other Tenant" });
    expect((await merge(app, a, other)).status).toBe(404);
    expect((await merge(app, other, a)).status).toBe(404);
  });

  it("already merged or erased is 409", async () => {
    const app = appFor(T1);
    const a = await mk(app, { displayName: "Conf A1" });
    const b = await mk(app, { displayName: "Conf B1" });
    const c = await mk(app, { displayName: "Conf C1" });
    const d = await mk(app, { displayName: "Conf D1" });
    expect((await merge(app, a, b)).status).toBe(200);
    expect((await merge(app, a, c)).status).toBe(409);
    expect((await merge(app, c, b)).status).toBe(200);
    expect((await merge(app, d, a)).status).toBe(409);
    await call(app, "POST", `/${d}/erase`, {});
    expect((await merge(app, c, d)).status).toBe(409);
  });

  it("writes audit and outbox rows with the merge, none with PII", async () => {
    const app = appFor(T1);
    const src = await mk(app, { displayName: "Audit Src", phone: "+94770003001" });
    const dst = await mk(app, { displayName: "Audit Dst" });
    expect((await merge(app, src, dst)).status).toBe(200);
    const audit = await admin.query(
      "select * from audit.audit_log where tenant_id = $1 and action = 'customers.customer.merged' and entity_id = $2",
      [T1, src],
    );
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows[0])).not.toContain("770003001");
    const ob = await admin.query(
      "select payload from infra.outbox where tenant_id = $1 and type = 'customers.customer.merged' and payload->>'subject' = $2",
      [T1, `customer/${src}`],
    );
    expect(ob.rows).toHaveLength(1);
    expect(ob.rows[0].payload.data).toMatchObject({ customerId: src, intoId: dst });
    expect(typeof ob.rows[0].payload.data.mergedAt).toBe("string");
  });

  it("replays an idempotent merge without a second row", async () => {
    const app = appFor(T1);
    const src = await mk(app, { displayName: "Idem Src" });
    const dst = await mk(app, { displayName: "Idem Dst" });
    const key = `k-${uuidv7()}`;
    const first = await merge(app, src, dst, key);
    const again = await merge(app, src, dst, key);
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    const ob = await admin.query(
      "select 1 from infra.outbox where tenant_id = $1 and type = 'customers.customer.merged' and payload->>'subject' = $2",
      [T1, `customer/${src}`],
    );
    expect(ob.rows).toHaveLength(1);
  });
});

describe("merge hardening", () => {
  it("needs customers:merge; a writer without it gets 404 and nothing changes", async () => {
    const app = appFor(T1);
    const a = await mk(app, { displayName: "Perm A" });
    const b = await mk(app, { displayName: "Perm B" });
    const r = await merge(appFor(T1, "cashier"), a, b);
    expect(r.status).toBe(404);
    expect((await call(app, "GET", `/${a}`)).body.mergedInto).toBeNull();
    expect((await call(appFor(T1, "cashier"), "PATCH", `/${a}`, { note: "ok" })).status).toBe(200);
  });

  it("merge then erase the target leaves no name, group or consent on the tombstone", async () => {
    const app = appFor(T1);
    const src = await mk(app, { displayName: "Jane Roe", phone: "+10000000010" });
    const dst = await mk(app, { displayName: "Jane Doe" });
    await call(app, "POST", `/${src}/consents`, { purpose: "marketing_email", granted: true });
    expect((await merge(app, src, dst)).status).toBe(200);
    expect((await call(app, "POST", `/${dst}/erase`, {})).status).toBe(200);
    const rows = await admin.query(
      "select display_name, name_key, group_id, phone_enc from customers.customers where tenant_id = $1 and id in ($2, $3)",
      [T1, src, dst],
    );
    expect(rows.rows).toHaveLength(2);
    for (const r of rows.rows)
      expect(r).toEqual({ display_name: null, name_key: null, group_id: null, phone_enc: null });
    const c = await admin.query(
      "select customer_id from customers.consents where tenant_id = $1 and customer_id = $2",
      [T1, src],
    );
    expect(c.rows).toEqual([]);
  });

  it("an opt-out on the source binds the target", async () => {
    const app = appFor(T1);
    const src = await mk(app, { displayName: "Consent Src" });
    const dst = await mk(app, { displayName: "Consent Dst" });
    const consent = (id: string, granted: boolean) =>
      call(app, "POST", `/${id}/consents`, { purpose: "marketing_email", granted });
    expect((await consent(dst, true)).status).toBe(201);
    expect((await consent(src, false)).status).toBe(201);
    expect((await merge(app, src, dst)).status).toBe(200);
    const g = await call(app, "GET", `/${dst}`);
    expect(g.body.consents).toMatchObject([{ purpose: "marketing_email", granted: false }]);
    const x = await call(app, "POST", `/${dst}/export`, {});
    expect(x.body.consentHistory).toHaveLength(2);
  });
});

describe("possible duplicates", () => {
  const flag = (id: string, of: string) =>
    admin.query(
      "update customers.customers set possible_duplicate_of = $3 where tenant_id = $1 and id = $2",
      [T1, id, of],
    );

  it("filters the list, dismisses the flag, and merge clears a mutual flag", async () => {
    const app = appFor(T1);
    const a = await mk(app, { displayName: "Dup A" });
    const b = await mk(app, { displayName: "Dup B" });
    await mk(app, { displayName: "Dup Clean" });
    await flag(b, a);
    const l = await call(app, "GET", "?duplicates=true&q=dup");
    expect((l.body.items as { id: string }[]).map((i) => i.id)).toEqual([b]);
    expect(l.body.items[0]).toMatchObject({ possibleDuplicateOf: a, mergedInto: null });

    const d = await call(app, "POST", `/${b}/duplicate/dismiss`, {});
    expect(d.status).toBe(200);
    expect(d.body.possibleDuplicateOf).toBeNull();
    expect((await call(app, "GET", "?duplicates=true&q=dup")).body.items).toEqual([]);
    const ev = await admin.query(
      "select 1 from infra.outbox where tenant_id = $1 and type = 'customers.customer.updated' and payload->>'subject' = $2 and payload->'data'->'changed' ? 'possibleDuplicateOf'",
      [T1, `customer/${b}`],
    );
    expect(ev.rows).toHaveLength(1);

    await flag(b, a);
    await flag(a, b);
    await merge(app, b, a);
    const rows = await admin.query(
      "select id, possible_duplicate_of from customers.customers where tenant_id = $1 and id in ($2, $3)",
      [T1, a, b],
    );
    expect(rows.rows.every((r) => r.possible_duplicate_of === null)).toBe(true);
  });
});
