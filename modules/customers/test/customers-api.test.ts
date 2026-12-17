/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/restrict-template-expressions -- HTTP bodies are read as loose JSON; the expect() calls are the typed part. */
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { DomainError, toProblem } from "@wise-biz/errors";
import { serializeHlc, uuidv7 } from "@wise-biz/ids";
import { openEntitlements, policyMiddleware } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildListQuery, lookupSql } from "../src/application/customers.ts";
import { createCustomersModule, envKeyWrapper } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");

const T1 = uuidv7();
const T2 = uuidv7();
const T3 = uuidv7();
const USER = uuidv7();

const customers = createCustomersModule({
  keyWrapper: envKeyWrapper(randomBytes(32)),
  refs: { tenantCountry: () => Promise.resolve("LK") },
});
const catalog = createCatalog(customers.permissions);
const matrix = matrixFromRows(catalog, [
  ...(["read", "write", "export", "erase"] as const).map((p) => ({
    role: "admin",
    permission: `customers:${p}` as const,
  })),
  { role: "reader", permission: "customers:read" as const },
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

function appFor(tenantId: string, role: string, mod = customers, p = pool) {
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (res) => {
      if (!res.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "req-customers-test");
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
  mod.routes(app, {
    pool: p,
    clock: { now: () => Date.now() },
    ids: { uuidv7 },
    entitlements: openEntitlements,
  });
  app.onError((err, c) => {
    const problem = toProblem(err, "req-customers-test");
    return c.json(problem, problem.status as 404);
  });
  return app;
}
type App = ReturnType<typeof appFor>;

async function call(app: App, method: string, path: string, body?: unknown) {
  const res = await app.request(`/v1/customers${path}`, {
    method,
    headers: { "content-type": "application/json", "idempotency-key": `k-${uuidv7()}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text), text };
}

const a1 = () => appFor(T1, "admin");

describe("customer flow", () => {
  it("create, list by prefix, get, patch, lookup in another phone format", async () => {
    const app = a1();
    const c = await call(app, "POST", "", {
      displayName: "Alice Fake",
      phone: "077 000 0001",
      email: "A@Example.test",
      note: "likes tea",
    });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ displayName: "Alice Fake", hasPhone: true, hasEmail: true });
    expect(c.text).not.toContain("0001");
    await call(app, "POST", "", { displayName: "Bob Fake" });
    await call(app, "POST", "", { displayName: "Alfred Fake" });

    const l = await call(app, "GET", "?q=al&limit=1");
    expect(l.status).toBe(200);
    expect(l.body.items.map((i: any) => i.displayName)).toEqual(["Alfred Fake"]);
    expect(l.body.nextCursor).not.toBeNull();
    expect(JSON.stringify(l.body)).not.toContain("0001");
    const l2 = await call(app, "GET", `?q=al&limit=1&after=${l.body.nextCursor}`);
    expect(l2.body.items.map((i: any) => i.displayName)).toEqual(["Alice Fake"]);
    expect(l2.body.nextCursor).toBeNull();
    expect((await call(app, "GET", "?q=%25")).body.items).toEqual([]);
    expect((await call(app, "GET", "?after=garbage")).status).toBe(422);

    const g = await call(app, "GET", `/${c.body.id}`);
    expect(g.body).toMatchObject({
      phone: "+94770000001",
      email: "a@example.test",
      note: "likes tea",
      addresses: [],
      consents: [],
    });

    const p = await call(app, "PATCH", `/${c.body.id}`, {
      displayName: "Alice Renamed",
      phone: "+94 77 000 0002",
      note: null,
    });
    expect(p.status).toBe(200);
    expect(p.body.ignored).toEqual([]);
    const g2 = await call(app, "GET", `/${c.body.id}`);
    expect(g2.body).toMatchObject({
      displayName: "Alice Renamed",
      phone: "+94770000002",
      note: null,
    });

    const byPhone = await call(app, "POST", "/lookup", { phone: "0094 77 000 0002" });
    expect(byPhone.body.id).toBe(c.body.id);
    expect((await call(app, "POST", "/lookup", { email: " a@EXAMPLE.test " })).body.id).toBe(
      c.body.id,
    );
    expect((await call(app, "POST", "/lookup", { phone: "077 000 0001" })).status).toBe(404);
    expect((await call(app, "POST", "/lookup", { phone: "1", email: "a@b.test" })).status).toBe(
      422,
    );
    expect((await call(app, "POST", "/lookup", { phone: "nope" })).status).toBe(422);
  });

  it("invalid phone or email is 422", async () => {
    expect((await call(a1(), "POST", "", { displayName: "X", phone: "12" })).status).toBe(422);
    expect((await call(a1(), "POST", "", { displayName: "X", email: "nope" })).status).toBe(422);
  });

  it("groups: create, duplicate 409, assign, archive", async () => {
    const app = a1();
    const g = await call(app, "POST", "/groups", { name: "VIP" });
    expect(g.status).toBe(201);
    expect((await call(app, "POST", "/groups", { name: "vip" })).status).toBe(409);
    const c = await call(app, "POST", "", { displayName: "Grouped Fake", groupId: g.body.id });
    expect(c.status).toBe(201);
    expect((await call(app, "GET", `?groupId=${g.body.id}`)).body.items).toHaveLength(1);
    expect((await call(app, "POST", "", { displayName: "Y", groupId: uuidv7() })).status).toBe(422);
    const arch = await call(app, "PATCH", `/groups/${g.body.id}`, { archived: true });
    expect(arch.body.archivedAt).not.toBeNull();
    expect((await call(app, "POST", "/groups", { name: "VIP" })).status).toBe(201);
    expect((await call(app, "GET", "/groups")).body.items.length).toBe(2);
    expect((await call(app, "PATCH", `/groups/${uuidv7()}`, { name: "Z" })).status).toBe(404);
  });

  it("duplicate phone or email is 409 with no PII in the message", async () => {
    const app = a1();
    await call(app, "POST", "", {
      displayName: "D1",
      phone: "+94 77 000 0010",
      email: "dup@example.test",
    });
    const p = await call(app, "POST", "", { displayName: "D2", phone: "0770000010" });
    const e = await call(app, "POST", "", { displayName: "D3", email: "DUP@example.test" });
    expect([p.status, e.status]).toEqual([409, 409]);
    expect(p.text + e.text).not.toMatch(/0010|dup@/);
    const ok = await call(app, "POST", "", { displayName: "D4", phone: "0770000011" });
    const patch = await call(app, "PATCH", `/${ok.body.id}`, { phone: "+94770000010" });
    expect(patch.status).toBe(409);
    expect(patch.text).not.toContain("0010");
  });

  it("stale HLC fields are ignored, newer win, drift is 422", async () => {
    const app = a1();
    const node = "dev-a";
    const t = Date.now();
    const c = await call(app, "POST", "", {
      displayName: "Hlc Fake",
      hlc: serializeHlc({ wallMs: t, counter: 0, node }),
    });
    const stale = await call(app, "PATCH", `/${c.body.id}`, {
      displayName: "Stale",
      email: "hlc@example.test",
      hlc: serializeHlc({ wallMs: t - 1000, counter: 0, node }),
    });
    expect(stale.body.ignored).toEqual(["displayName"]);
    expect(stale.body.displayName).toBe("Hlc Fake");
    expect((await call(app, "GET", `/${c.body.id}`)).body.email).toBe("hlc@example.test");
    const fresh = await call(app, "PATCH", `/${c.body.id}`, {
      displayName: "Fresh",
      hlc: serializeHlc({ wallMs: t + 1000, counter: 0, node }),
    });
    expect(fresh.body).toMatchObject({ displayName: "Fresh", ignored: [] });
    // a server-stamped edit still wins over a client stamp slightly in the future
    const server = await call(app, "PATCH", `/${c.body.id}`, { displayName: "Server" });
    expect(server.body.ignored).toEqual([]);
    const drift = await call(app, "PATCH", `/${c.body.id}`, {
      displayName: "Drift",
      hlc: serializeHlc({ wallMs: t + 3_600_000, counter: 0, node }),
    });
    expect(drift.status).toBe(422);
    expect(
      (await call(app, "PATCH", `/${c.body.id}`, { displayName: "Bad", hlc: "nope" })).status,
    ).toBe(422);
  });

  it("consents are append-only; detail shows the latest per purpose", async () => {
    const app = a1();
    const c = await call(app, "POST", "", { displayName: "Consent Fake" });
    await call(app, "POST", `/${c.body.id}/consents`, { purpose: "loyalty", granted: true });
    const r = await call(app, "POST", `/${c.body.id}/consents`, {
      purpose: "loyalty",
      granted: false,
      source: "pos",
    });
    expect(r.status).toBe(201);
    const g = await call(app, "GET", `/${c.body.id}`);
    expect(g.body.consents).toHaveLength(1);
    expect(g.body.consents[0]).toMatchObject({ purpose: "loyalty", granted: false });
    expect(
      (await call(app, "POST", `/${c.body.id}/consents`, { purpose: "x", granted: true })).status,
    ).toBe(422);
  });

  it("addresses: add, show, remove", async () => {
    const app = a1();
    const c = await call(app, "POST", "", { displayName: "Addr Fake" });
    const a = await call(app, "POST", `/${c.body.id}/addresses`, {
      label: "home",
      line1: "1 Fake Street",
      city: "Colombo",
      country: "lk",
    });
    expect(a.status).toBe(201);
    // the stored (replayable) response carries no address data, not even the label
    expect(a.body).toEqual({ id: expect.any(String), isDefault: true });
    const w = await call(app, "POST", `/${c.body.id}/addresses`, {
      label: "work",
      line1: "2 Fake Road",
      city: "Kandy",
      country: "LK",
    });
    expect(w.body.isDefault).toBe(false);
    const g = await call(app, "GET", `/${c.body.id}`);
    expect(g.body.addresses[0]).toMatchObject({
      label: "home",
      line1: "1 Fake Street",
      city: "Colombo",
      country: "LK",
      isDefault: true,
    });
    expect((await call(app, "DELETE", `/${c.body.id}/addresses/${a.body.id}`, {})).status).toBe(
      200,
    );
    expect((await call(app, "DELETE", `/${c.body.id}/addresses/${a.body.id}`, {})).status).toBe(
      404,
    );
    // removing the default promotes the oldest remaining address
    expect((await call(app, "GET", `/${c.body.id}`)).body.addresses).toEqual([
      expect.objectContaining({ id: w.body.id, label: "work", isDefault: true }),
    ]);
    expect((await call(app, "DELETE", `/${c.body.id}/addresses/${w.body.id}`, {})).status).toBe(
      200,
    );
    expect((await call(app, "GET", `/${c.body.id}`)).body.addresses).toEqual([]);
  });
});

describe("tenancy and authorization", () => {
  it("tenant B cannot see tenant A (404 and empty list)", async () => {
    const c = await call(a1(), "POST", "", { displayName: "Tenant A Only", phone: "0770000020" });
    const b = appFor(T2, "admin");
    expect((await call(b, "GET", `/${c.body.id}`)).status).toBe(404);
    expect((await call(b, "PATCH", `/${c.body.id}`, { displayName: "x" })).status).toBe(404);
    expect((await call(b, "POST", `/${c.body.id}/export`, {})).status).toBe(404);
    expect((await call(b, "POST", `/${c.body.id}/erase`, {})).status).toBe(404);
    expect((await call(b, "GET", "")).body.items).toEqual([]);
    expect((await call(b, "POST", "/lookup", { phone: "0770000020" })).status).toBe(404);
    expect((await call(b, "POST", "", { displayName: "B", phone: "0770000020" })).status).toBe(201);
  });

  it("no permission is 404", async () => {
    const none = appFor(T1, "nobody");
    const reader = appFor(T1, "reader");
    expect((await call(none, "GET", "")).status).toBe(404);
    expect((await call(none, "POST", "", { displayName: "x" })).status).toBe(404);
    expect((await call(reader, "GET", "")).status).toBe(200);
    expect((await call(reader, "POST", "", { displayName: "x" })).status).toBe(404);
    const id = uuidv7();
    expect((await call(reader, "POST", `/${id}/export`, {})).status).toBe(404);
    expect((await call(reader, "POST", `/${id}/erase`, {})).status).toBe(404);
    expect((await call(reader, "GET", "/groups")).status).toBe(200);
  });
});

describe("PII never leaves the encrypted columns", () => {
  it("outbox, audit and *_enc bytes hold no plaintext", async () => {
    const t = uuidv7();
    const app = appFor(t, "admin");
    const marks = [
      "+94770000099",
      "0770000099",
      "zed@example.test",
      "secret-note-xyz",
      "99 Hidden Lane",
      "Gran Fake Label",
    ];
    const c = await call(app, "POST", "", {
      displayName: "Pii Fake",
      phone: "0770000099",
      email: "Zed@Example.test",
      note: "secret-note-xyz",
    });
    await call(app, "PATCH", `/${c.body.id}`, { note: "secret-note-xyz", phone: "0770000099" });
    await call(app, "POST", `/${c.body.id}/addresses`, {
      label: "Gran Fake Label",
      line1: "99 Hidden Lane",
      city: "Colombo",
      country: "LK",
    });
    await call(app, "POST", `/${c.body.id}/consents`, { purpose: "marketing_sms", granted: true });
    await call(app, "POST", `/${c.body.id}/export`, {});

    const dump = async (sql: string) =>
      JSON.stringify((await admin.query(sql, [t])).rows, (_k, v) =>
        v !== null && typeof v === "object" && v.type === "Buffer"
          ? Buffer.from(v.data).toString("latin1")
          : v,
      );
    const raw = [
      await dump("select payload::text from infra.outbox where tenant_id = $1"),
      await dump("select * from audit.audit_log where tenant_id = $1"),
      await dump(
        "select phone_enc, email_enc, note_enc, phone_hash, email_hash from customers.customers where tenant_id = $1",
      ),
      await dump("select * from customers.addresses where tenant_id = $1"),
      await dump("select * from infra.idempotency_keys where tenant_id = $1"),
    ].join("\n");
    for (const m of marks) expect(raw).not.toContain(m);
    expect(raw).toContain("customers.customer.created"); // the scan really read the rows
    const exported = await admin.query(
      "select 1 from audit.audit_log where tenant_id = $1 and action = 'customers.customer.exported'",
      [t],
    );
    expect(exported.rowCount).toBe(1);
  });

  it("export returns the profile; its response is not stored for replay", async () => {
    const app = a1();
    const c = await call(app, "POST", "", { displayName: "Export Fake", phone: "0770000030" });
    await call(app, "POST", `/${c.body.id}/consents`, { purpose: "loyalty", granted: true });
    const x = await call(app, "POST", `/${c.body.id}/export`, {});
    expect(x.status).toBe(200);
    expect(x.body).toMatchObject({
      phone: "+94770000030",
      consentHistory: [{ purpose: "loyalty" }],
    });
    const stored = await admin.query(
      "select 1 from infra.idempotency_keys where response_body like '%770000030%'",
    );
    expect(stored.rowCount).toBe(0);
  });
});

describe("erase", () => {
  it("nulls PII, deletes addresses, keeps consents, second erase is 404", async () => {
    const app = a1();
    const grp = await call(app, "POST", "/groups", { name: "Erase Group" });
    const c = await call(app, "POST", "", {
      displayName: "Erase Fake",
      phone: "0770000040",
      email: "e@example.test",
      note: "n",
      groupId: grp.body.id,
    });
    await call(app, "POST", `/${c.body.id}/addresses`, {
      line1: "1 Gone St",
      city: "X",
      country: "LK",
    });
    await call(app, "POST", `/${c.body.id}/consents`, { purpose: "loyalty", granted: true });
    const e = await call(app, "POST", `/${c.body.id}/erase`, {});
    expect(e.status).toBe(200);
    const row = (
      await admin.query("select * from customers.customers where tenant_id = $1 and id = $2", [
        T1,
        c.body.id,
      ])
    ).rows[0];
    expect(row).toMatchObject({
      display_name: null,
      phone_hash: null,
      phone_enc: null,
      email_hash: null,
      email_enc: null,
      note_enc: null,
      group_id: null,
    });
    expect(row.erased_at).not.toBeNull();
    expect(
      (await admin.query("select 1 from customers.addresses where customer_id = $1", [c.body.id]))
        .rowCount,
    ).toBe(0);
    expect(
      (await admin.query("select 1 from customers.consents where customer_id = $1", [c.body.id]))
        .rowCount,
    ).toBe(1);
    expect((await call(app, "GET", `/${c.body.id}`)).status).toBe(404);
    expect((await call(app, "POST", `/${c.body.id}/erase`, {})).status).toBe(404);
    expect((await call(app, "POST", "/lookup", { phone: "0770000040" })).status).toBe(404);
    expect((await call(app, "GET", "?q=erase")).body.items).toEqual([]);
    // the freed phone can be used again
    expect(
      (await call(app, "POST", "", { displayName: "Reuse", phone: "0770000040" })).status,
    ).toBe(201);
  });
});

describe("tenant country", () => {
  const withCountry = (country: string | null) =>
    appFor(
      uuidv7(),
      "admin",
      createCustomersModule({
        keyWrapper: envKeyWrapper(randomBytes(32)),
        refs: { tenantCountry: () => Promise.resolve(country) },
      }),
    );

  it("a US tenant reads national numbers with +1", async () => {
    const app = withCountry("US");
    const c = await call(app, "POST", "", { displayName: "Usa Fake", phone: "(555) 000-0001" });
    expect(c.status).toBe(201);
    expect((await call(app, "GET", `/${c.body.id}`)).body.phone).toBe("+15550000001");
    expect((await call(app, "POST", "/lookup", { phone: "+1 555 000 0001" })).body.id).toBe(
      c.body.id,
    );
  });

  it("a tenant with no country accepts only international numbers", async () => {
    const app = withCountry(null);
    expect(
      (await call(app, "POST", "", { displayName: "Local Fake", phone: "0770000001" })).status,
    ).toBe(422);
    const c = await call(app, "POST", "", { displayName: "Intl Fake", phone: "+94 77 000 0001" });
    expect(c.status).toBe(201);
    expect((await call(app, "POST", "/lookup", { phone: "0094770000001" })).body.id).toBe(
      c.body.id,
    );
  });
});

describe("hostile input", () => {
  it("prefix search survives the top code point, and NUL bytes are a 422", async () => {
    const app = a1();
    await call(app, "POST", "", { displayName: "Zed\u{10FFFF}x Fake" });
    const top = await call(app, "GET", `?q=${encodeURIComponent("zed\u{10FFFF}")}`);
    expect(top.status).toBe(200);
    expect(top.body.items.map((i: any) => i.displayName)).toEqual(["Zed\u{10FFFF}x Fake"]);
    expect((await call(app, "GET", `?q=${encodeURIComponent("a\u0000")}`)).status).toBe(422);
    expect((await call(app, "POST", "", { displayName: "Nul\u0000Fake" })).status).toBe(422);
    expect((await call(app, "POST", "/groups", { name: "Nul\u0000Group" })).status).toBe(422);
    const nulCursor = Buffer.from(`a\u0000|${uuidv7()}`, "utf8").toString("base64url");
    expect((await call(app, "GET", `?after=${nulCursor}`)).status).toBe(422);
  });
});

describe("indexes and grants", () => {
  it("list and lookup use indexes", async () => {
    await call(a1(), "POST", "", { displayName: "Idx Fake", phone: "0770000050" });
    // Realistic statistics: enough rows that an index probe beats scanning the tenant's customers.
    await admin.query(
      `insert into customers.customers (tenant_id, id, display_name, phone_hash, phone_enc, email_hash, email_enc, created_by)
       select $1, uuidv7(), 'Bulk ' || i, decode(md5('p' || i), 'hex'), '\\x00', decode(md5('e' || i), 'hex'), '\\x00', $2
         from generate_series(1, 3000) i`,
      [T1, USER],
    );
    await admin.query("analyze customers.customers");
    const plan = async (text: string, params: unknown[]) =>
      withTenantTx(pool, { tenantId: T1, requestId: "explain" }, async (tx) => {
        await tx.query("set local enable_seqscan = off");
        const r = await tx.query<{ "QUERY PLAN": string }>(`explain ${text}`, params);
        return r.rows.map((x) => x["QUERY PLAN"]).join("\n");
      });
    const prefix = buildListQuery(T1, { q: "idx", limit: 10 });
    // One index serves the prefix range and the keyset order: both bounds are index conditions and nothing sorts.
    const prefixPlan = await plan(prefix.text, prefix.params);
    expect(prefixPlan).toMatch(/Index Cond: .*name_key >= .*name_key < /);
    expect(prefixPlan).toContain("customers_name_idx");
    expect(prefixPlan).not.toMatch(/\bSort\b/);
    const all = buildListQuery(T1, { limit: 10 });
    const allPlan = await plan(all.text, all.params);
    expect(allPlan).toContain("customers_name_idx");
    expect(allPlan).not.toMatch(/\bSort\b/);
    const hash = randomBytes(32);
    expect(await plan(lookupSql("phone"), [T1, hash])).toContain("customers_phone_uq");
    expect(await plan(lookupSql("email"), [T1, hash])).toContain("customers_email_uq");
  });

  it("the app role cannot update keys or consents, or delete customers", async () => {
    const app = createPool(db.url("app"));
    try {
      const run = (sql: string) =>
        withTenantTx(app, { tenantId: T1, requestId: "grants" }, (tx) => tx.query(sql));
      await expect(run("update customers.consents set granted = not granted")).rejects.toThrow(
        /permission denied/,
      );
      await expect(run("delete from customers.consents")).rejects.toThrow(/permission denied/);
      await expect(run("update customers.tenant_deks set version = version")).rejects.toThrow(
        /permission denied/,
      );
      await expect(run("delete from customers.customers")).rejects.toThrow(/permission denied/);
      await expect(run("update customers.customers set created_by = created_by")).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await app.end();
    }
  });
});

describe("keys", () => {
  it("two parallel creates in a fresh tenant both succeed and decrypt", async () => {
    const app = appFor(T3, "admin");
    const [x, y] = await Promise.all([
      call(app, "POST", "", { displayName: "Par A", phone: "0770000061", note: "a" }),
      call(app, "POST", "", { displayName: "Par B", phone: "0770000062", note: "b" }),
    ]);
    expect([x.status, y.status]).toEqual([201, 201]);
    expect((await call(app, "GET", `/${x.body.id}`)).body).toMatchObject({
      phone: "+94770000061",
      note: "a",
    });
    expect((await call(app, "GET", `/${y.body.id}`)).body).toMatchObject({
      phone: "+94770000062",
      note: "b",
    });
    expect(
      (await admin.query("select 1 from customers.tenant_deks where tenant_id = $1", [T3]))
        .rowCount,
    ).toBe(1);
  });

  it("cold key cache works on a one-connection pool (keys never need a second connection mid-request)", async () => {
    const one = createPool(db.url("app"), { max: 1, connectionTimeoutMs: 2000 });
    try {
      const t = uuidv7();
      // every appFor() mounts the routes again, so each app below starts with a cold key cache
      const c = await call(appFor(t, "admin", customers, one), "POST", "", {
        displayName: "One Conn",
        phone: "0770000070",
        note: "n",
      });
      expect(c.status).toBe(201);
      const g = await call(appFor(t, "admin", customers, one), "GET", `/${c.body.id}`);
      expect(g.body).toMatchObject({ phone: "+94770000070", note: "n" });
      const l = await call(appFor(t, "admin", customers, one), "POST", "/lookup", {
        phone: "0770000070",
      });
      expect(l.status).toBe(200);
    } finally {
      await one.end();
    }
  });

  it("a rolled-back create leaves keys usable", async () => {
    const t = uuidv7();
    const app = appFor(t, "admin");
    expect((await call(app, "POST", "", { displayName: "R", groupId: uuidv7() })).status).toBe(422);
    const ok = await call(app, "POST", "", { displayName: "R2", note: "kept" });
    expect((await call(app, "GET", `/${ok.body.id}`)).body.note).toBe("kept");
  });

  it("client-supplied id must be a UUIDv7 and is used as-is", async () => {
    const id = uuidv7();
    expect((await call(a1(), "POST", "", { id, displayName: "Own Id" })).body.id).toBe(id);
    expect(
      (
        await call(a1(), "POST", "", {
          id: "00000000-0000-4000-8000-000000000000",
          displayName: "x",
        })
      ).status,
    ).toBe(422);
    expect((await call(a1(), "POST", "", { id, displayName: "Again" })).status).toBe(409);
  });
});

/** A signed terminal request: no user session, the device carries the tenant (what deviceAuth sets). */
function deviceApp(
  tenantId: string,
  status: "active" | "suspended" | "pending" | "revoked" | null,
) {
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (res) => {
      if (!res.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "req-customers-device");
    c.set("auth", { kind: "anonymous" });
    c.set(
      "device",
      status === null ? undefined : { deviceId: uuidv7(), tenantId, branchId: uuidv7(), status },
    );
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
    const problem = toProblem(err, "req-customers-device");
    return c.json(problem, problem.status as 404);
  });
  return app;
}

describe("POST /v1/customers/lookup from a signed terminal", () => {
  const TD = uuidv7();
  let found: string;
  beforeAll(async () => {
    const made = await call(appFor(TD, "admin"), "POST", "", {
      displayName: "Device Found",
      phone: "0770000090",
      email: "device.found@example.test",
      note: "secret note",
    });
    found = made.body.id as string;
  });

  it("an active terminal finds a customer by phone; the body is a summary with no PII", async () => {
    const res = await call(deviceApp(TD, "active"), "POST", "/lookup", { phone: "0770000090" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: found, displayName: "Device Found" });
    expect(res.body).not.toHaveProperty("phone");
    expect(res.body).not.toHaveProperty("email");
    expect(res.text).not.toContain("0770000090");
    expect(res.text).not.toContain("+94770000090");
    expect(res.text).not.toContain("device.found@example.test");
    expect(res.text).not.toContain("secret note");
  });

  it("a terminal of another tenant gets 404 for the same phone", async () => {
    const res = await call(deviceApp(uuidv7(), "active"), "POST", "/lookup", {
      phone: "0770000090",
    });
    expect(res.status).toBe(404);
  });

  it("a suspended or pending terminal is refused as requireTerminal refuses it", async () => {
    const suspended = await call(deviceApp(TD, "suspended"), "POST", "/lookup", {
      phone: "0770000090",
    });
    expect(suspended.status).toBe(401);
    expect(suspended.text).toContain("device/inactive");
    const pending = await call(deviceApp(TD, "pending"), "POST", "/lookup", {
      phone: "0770000090",
    });
    expect(pending.status).toBe(401);
    expect(pending.text).toContain("device/inactive");
  });

  it("a revoked terminal is refused as device revoked", async () => {
    const res = await call(deviceApp(TD, "revoked"), "POST", "/lookup", { phone: "0770000090" });
    expect(res.status).toBe(401);
    expect(res.text).toContain("device/revoked");
  });

  it("an unsigned anonymous request is still refused with 401", async () => {
    const res = await call(deviceApp(TD, null), "POST", "/lookup", { phone: "0770000090" });
    expect(res.status).toBe(401);
    expect(res.body.status).toBe(401);
  });
});
