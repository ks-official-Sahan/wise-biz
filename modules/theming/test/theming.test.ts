import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { policyMiddleware, openEntitlements } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { createMemoryStore } from "@wise-biz/storage";
import { testDatabase } from "@wise-biz/testing/containers";
import { PLATFORM_THEME } from "@wise-biz/theme";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createThemingModule } from "../src/index.ts";

import type { AppEnv, IdempotencyCache, ModuleDeps } from "@wise-biz/module-kit";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const migrationsDir = join(import.meta.dirname, "..", "migrations");
const infraDir = join(import.meta.dirname, "..", "..", "infra", "migrations");
const auditDir = join(import.meta.dirname, "..", "..", "audit", "migrations");

const store = createMemoryStore();
const themingModule = createThemingModule({ store });
const catalog = createCatalog(themingModule.permissions);
const matrix = matrixFromRows(catalog, [
  { role: "writer", permission: "theming:write" },
  { role: "writer", permission: "theming:read" },
  { role: "reader", permission: "theming:read" },
]);

let db: TestDatabase;
let pool: pg.Pool;
let admin: pg.Pool;
const cache = new Map<string, string>();
const idempotencyCache: IdempotencyCache = {
  get: (k) => Promise.resolve(cache.get(k) ?? null),
  set: (k, v) => {
    cache.set(k, v);
    return Promise.resolve();
  },
};
const ACTOR = uuidv7();
const T1 = uuidv7();
const T2 = uuidv7();

beforeAll(async () => {
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: infraDir },
    { module: "audit", dir: auditDir },
    { module: "theming", dir: migrationsDir },
  ]);
  pool = createPool(db.url("app"), { max: 10 });
  admin = createPool(db.url("migrator"));
});
afterAll(async () => {
  await pool.end();
  await admin.end();
  await db.drop();
});

let planOn = true; // the plan gate: every key answers this flag
const deps = (): ModuleDeps => ({
  pool,
  clock: { now: () => Date.UTC(2026, 10, 3) },
  ids: { uuidv7 },
  idempotencyCache,
  entitlements: { ...openEntitlements, isEnabled: () => Promise.resolve(planOn) },
});

/**
 * A signed till of `tenantId` instead of a user, when `device` is given; `sessionTenant` also sends a user session of
 * that business alongside the signature.
 */
function appFor(
  tenantId: string,
  role: string,
  device?: "active" | "suspended",
  sessionTenant?: string,
) {
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (r) => {
      if (!r.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "req-12345678");
    c.set(
      "auth",
      device === undefined || sessionTenant !== undefined
        ? {
            kind: "user",
            userId: ACTOR,
            sessionId: "01900000-0000-7000-8000-0000000000aa",
            tenantId: sessionTenant ?? tenantId,
            roles: [role],
            branchScope: "all",
            permissionsVersion: 1,
          }
        : { kind: "anonymous" },
    );
    if (device !== undefined) {
      c.set("device", { deviceId: uuidv7(), tenantId, branchId: uuidv7(), status: device });
    }
    await next();
  });
  app.use("*", policyMiddleware(matrix));
  themingModule.routes(app, deps());
  app.onError((err, c) => {
    const problem = toProblem(err, "req-12345678");
    return c.json(problem, problem.status as 404);
  });
  return app;
}

const send = (app: ReturnType<typeof appFor>, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json", "idempotency-key": `k-${uuidv7()}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const theme = (name: string, over: Record<string, unknown> = {}) => ({
  input: { ...PLATFORM_THEME, name, ...over },
});
/** Rows of one query, read as a member of the business (RLS applies to every role, the owner included). */
const inTenant = (tenantId: string, sql: string) =>
  withTenantTx(
    pool,
    { tenantId, userId: ACTOR, requestId: "test" },
    async (tx) => (await tx.query<Record<string, never>>(sql)).rows,
  );
/** The outbox is not readable by the app role: read it as the owner, inside the business (RLS is forced on owners too). */
const asOwner = async (tenantId: string, sql: string) => {
  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    const r = await client.query<{ v: string }>(sql);
    await client.query("commit");
    return r.rows;
  } finally {
    client.release();
  }
};
const body = async <T>(res: Response) => (await res.json()) as T;

interface Version {
  id: string;
  version: number | null;
  status: string;
  name: string;
}
interface State {
  published: Version | null;
  draft: Version | null;
}

describe("theme draft, publish and history", () => {
  it("keeps one draft that later saves replace", async () => {
    const app = appFor(T1, "writer");
    expect((await send(app, "PUT", "/v1/theming/theme/draft", theme("First"))).status).toBe(200);
    expect((await send(app, "PUT", "/v1/theming/theme/draft", theme("Second"))).status).toBe(200);
    const state = await body<State>(await app.request("/v1/theming/theme"));
    expect(state.published).toBeNull();
    expect(state.draft).toMatchObject({ name: "Second", status: "draft", version: null });
    const rows = await inTenant(T1, "select count(*)::int as n from theming.themes");
    expect(rows[0]?.n).toBe(1);
  });

  it("publishes as version 1, then archives it when version 2 goes out", async () => {
    const app = appFor(T1, "writer");
    const v1 = await send(app, "POST", "/v1/theming/theme/publish", {});
    expect(v1.status).toBe(200);
    expect(await body<Version>(v1)).toMatchObject({
      version: 1,
      status: "published",
      name: "Second",
    });

    await send(app, "PUT", "/v1/theming/theme/draft", theme("Third"));
    const v2 = await send(app, "POST", "/v1/theming/theme/publish", {});
    expect(await body<Version>(v2)).toMatchObject({ version: 2, status: "published" });

    const versions = await body<{ versions: Version[] }>(
      await app.request("/v1/theming/theme/versions"),
    );
    expect(versions.versions.map((v) => [v.version, v.status])).toEqual([
      [2, "published"],
      [1, "archived"],
    ]);
    const state = await body<State>(await app.request("/v1/theming/theme"));
    expect(state.draft).toBeNull();
  });

  it("emits one published event per publish, in the same transaction", async () => {
    const rows = await asOwner(
      T1,
      "select payload->'data'->>'version' as v from infra.outbox where type = 'theming.theme.published' order by created_at",
    );
    expect(rows.map((x) => x.v)).toEqual(["1", "2", "3"].slice(0, rows.length));
    expect(rows.length).toBeGreaterThanOrEqual(2);
  });

  it("restores an older version into the draft, to publish as a rollback", async () => {
    const app = appFor(T1, "writer");
    const res = await send(app, "POST", "/v1/theming/theme/restore", { version: 1 });
    expect(res.status).toBe(200);
    expect(await body<Version>(res)).toMatchObject({ status: "draft", name: "Second" });
    const pub = await send(app, "POST", "/v1/theming/theme/publish", {});
    expect(await body<Version>(pub)).toMatchObject({ version: 3, name: "Second" });
    expect((await send(app, "POST", "/v1/theming/theme/restore", { version: 99 })).status).toBe(
      404,
    );
  });

  it("blocks a publish while a colour pair fails contrast, and names the pair", async () => {
    const app = appFor(T2, "writer");
    const bad = theme("Pale", { overrides: { light: { accent: "#FFFF99" } } });
    // Saving a draft is fine: the person is still working on it.
    expect((await send(app, "PUT", "/v1/theming/theme/draft", bad)).status).toBe(200);
    const res = await send(app, "POST", "/v1/theming/theme/publish", {});
    expect(res.status).toBe(422);
    const problem = await body<{ errors: { path: string; message: string }[] }>(res);
    expect(problem.errors[0]?.path).toBe("light.textOnAccent");
    expect(problem.errors[0]?.message).toMatch(/needs/);
    const state = await body<State>(await app.request("/v1/theming/theme"));
    expect(state.published).toBeNull();
  });

  it("publishing without a draft is a 404, and a reader cannot change anything", async () => {
    expect(
      (await send(appFor(uuidv7(), "writer"), "POST", "/v1/theming/theme/publish", {})).status,
    ).toBe(404);
    const reader = appFor(T1, "reader");
    expect((await send(reader, "PUT", "/v1/theming/theme/draft", theme("No"))).status).toBe(404);
    expect((await send(reader, "POST", "/v1/theming/theme/publish", {})).status).toBe(404);
    expect((await reader.request("/v1/theming/theme")).status).toBe(200);
  });

  it("rejects a theme the schema does not accept", async () => {
    const app = appFor(T1, "writer");
    const res = await send(app, "PUT", "/v1/theming/theme/draft", {
      input: { ...PLATFORM_THEME, brand: { seed: "not a colour" } },
    });
    expect(res.status).toBe(422);
  });

  it("never shows one business the themes of another", async () => {
    const other = appFor(uuidv7(), "writer");
    const state = await body<State>(await other.request("/v1/theming/theme"));
    expect(state).toEqual({ published: null, draft: null });
    expect(
      (await body<{ versions: unknown[] }>(await other.request("/v1/theming/theme/versions")))
        .versions,
    ).toEqual([]);
  });
});

describe("receipt templates", () => {
  const blocks = [
    { type: "logo", align: "center" },
    { type: "business" },
    { type: "lines" },
    { type: "totals" },
    { type: "payments" },
    { type: "text", text: "Thank you" },
  ];
  const tpl = (over: Record<string, unknown> = {}) => ({
    paper: "80",
    invoicePrefix: "INV-",
    footerText: "Open daily",
    blocks,
    ...over,
  });

  it("creates the business template, then bumps its version on each save", async () => {
    const app = appFor(T1, "writer");
    const a = await send(app, "PUT", "/v1/theming/receipt-templates", tpl());
    expect(await body<{ version: number }>(a)).toMatchObject({ version: 1 });
    const b = await send(
      app,
      "PUT",
      "/v1/theming/receipt-templates",
      tpl({ version: 1, paper: "58" }),
    );
    expect(await body<{ version: number; paper: string }>(b)).toMatchObject({
      version: 2,
      paper: "58",
    });
  });

  it("refuses to replace a template without the version it was loaded at", async () => {
    const app = appFor(T1, "writer");
    expect((await send(app, "PUT", "/v1/theming/receipt-templates", tpl())).status).toBe(409);
  });

  it("refuses a save made from an old version", async () => {
    const app = appFor(T1, "writer");
    expect(
      (await send(app, "PUT", "/v1/theming/receipt-templates", tpl({ version: 1 }))).status,
    ).toBe(409);
  });

  it("keeps a separate override per branch and lists both", async () => {
    const app = appFor(T1, "writer");
    const branch = uuidv7();
    await send(
      app,
      "PUT",
      "/v1/theming/receipt-templates",
      tpl({ branchId: branch, invoicePrefix: "B1-" }),
    );
    const list = await body<{ templates: { branchId: string | null; invoicePrefix: string }[] }>(
      await app.request(`/v1/theming/receipt-templates?branchId=${branch}`),
    );
    expect(list.templates.map((t) => [t.branchId, t.invoicePrefix])).toEqual([
      [null, "INV-"],
      [branch, "B1-"],
    ]);
    // Without a branch only the business default comes back (other branches stay out of the answer).
    const base = await body<{ templates: unknown[] }>(
      await app.request("/v1/theming/receipt-templates"),
    );
    expect(base.templates).toHaveLength(1);
  });

  it("carries the saved template in its changed event, so terminals can print with it", async () => {
    const rows = await asOwner(
      T1,
      `select (payload->'data'->'template')::text as v from infra.outbox
        where type = 'theming.receipt_template.changed'
          and payload->'data'->>'branchId' is null
        order by created_at desc limit 1`,
    );
    expect(JSON.parse(rows[0]?.v ?? "null")).toEqual({
      paper: "58",
      invoicePrefix: "INV-",
      footerText: "Open daily",
      blocks,
    });
  });

  it("insists on the items and totals blocks and a clean invoice prefix", async () => {
    const app = appFor(T1, "writer");
    expect(
      (await send(app, "PUT", "/v1/theming/receipt-templates", tpl({ blocks: [{ type: "logo" }] })))
        .status,
    ).toBe(422);
    expect(
      (await send(app, "PUT", "/v1/theming/receipt-templates", tpl({ invoicePrefix: "inv 1" })))
        .status,
    ).toBe(422);
    expect(
      (
        await send(
          app,
          "PUT",
          "/v1/theming/receipt-templates",
          tpl({ blocks: [...blocks, { type: "script" }] }),
        )
      ).status,
    ).toBe(422);
  });

  it("is invisible to another business", async () => {
    const other = appFor(uuidv7(), "writer");
    expect(
      (await body<{ templates: unknown[] }>(await other.request("/v1/theming/receipt-templates")))
        .templates,
    ).toEqual([]);
  });
});

describe("loyalty card template", () => {
  const card = (over: Record<string, unknown> = {}) => ({
    code: "qr",
    front: [{ type: "logo" }, { type: "name" }, { type: "tier", align: "right" }],
    back: [{ type: "code" }, { type: "number" }, { type: "text", text: "Show at the till" }],
    ...over,
  });
  interface Card {
    id: string;
    version: number;
    code: string;
    front: { type: string }[];
    back: { type: string; text?: string }[];
  }

  it("has no template until the first save, then bumps its version on each save", async () => {
    const app = appFor(T1, "writer");
    expect(
      (await body<{ template: Card | null }>(await app.request("/v1/theming/card-template")))
        .template,
    ).toBeNull();
    const first = await body<Card>(await send(app, "PUT", "/v1/theming/card-template", card()));
    expect(first).toMatchObject({ version: 1, code: "qr" });
    const second = await body<Card>(
      await send(app, "PUT", "/v1/theming/card-template", card({ version: 1, code: "code128" })),
    );
    expect(second).toMatchObject({ id: first.id, version: 2, code: "code128" });
    const read = await body<{ template: Card }>(await app.request("/v1/theming/card-template"));
    expect(read.template.back[2]?.text).toBe("Show at the till");
    const audit = await inTenant(
      T1,
      "select count(*)::int as n from audit.audit_log where action = 'theming.card_template.saved'",
    );
    expect(audit).toEqual([{ n: 2 }]);
    const events = await asOwner(
      T1,
      "select count(*)::int as v from infra.outbox where type = 'theming.card_template.changed'",
    );
    expect(events).toEqual([{ v: 2 }]);
  });

  it("refuses a save without the loaded version or from an old one", async () => {
    const app = appFor(T1, "writer");
    expect((await send(app, "PUT", "/v1/theming/card-template", card())).status).toBe(409);
    expect((await send(app, "PUT", "/v1/theming/card-template", card({ version: 1 }))).status).toBe(
      409,
    );
  });

  it("needs the card code on one side and only known blocks", async () => {
    const app = appFor(T1, "writer");
    const noCode = card({ version: 2, back: [{ type: "number" }] });
    expect((await send(app, "PUT", "/v1/theming/card-template", noCode)).status).toBe(422);
    const unknown = card({ version: 2, front: [{ type: "script" }] });
    expect((await send(app, "PUT", "/v1/theming/card-template", unknown)).status).toBe(422);
    const long = card({
      version: 2,
      back: [{ type: "code" }, { type: "text", text: "x".repeat(81) }],
    });
    expect((await send(app, "PUT", "/v1/theming/card-template", long)).status).toBe(422);
  });

  it("hides from a reader's writes and from another business", async () => {
    const reader = appFor(T1, "reader");
    expect(
      (await send(reader, "PUT", "/v1/theming/card-template", card({ version: 2 }))).status,
    ).toBe(404);
    const other = appFor(uuidv7(), "writer");
    expect(
      (await body<{ template: unknown }>(await other.request("/v1/theming/card-template")))
        .template,
    ).toBeNull();
  });
});

describe("logos", () => {
  interface Upload {
    key: string;
    url: string;
    headers: Record<string, string>;
  }
  interface Logo {
    id: string;
    version: number;
    light: string | null;
    dark: string | null;
    receipt: { width: number; height: number; bits: string } | null;
  }
  /** A 16 x 2 dot raster: 2 bytes per row. */
  const receipt = {
    width: 16,
    height: 2,
    bits: Buffer.from([0xff, 0x00, 0x0f, 0xf0]).toString("base64"),
  };
  const upload = async (app: ReturnType<typeof appFor>, variant: string) => {
    const res = await send(app, "POST", "/v1/theming/logo/uploads", {
      variant,
      contentType: "image/png",
      bytes: 3,
    });
    expect(res.status).toBe(201);
    const u = await body<Upload>(res);
    store.objects.set(u.key, new Uint8Array([1, 2, 3]));
    return u;
  };

  it("signs an upload under the business folder, then saves the light, dark and receipt logos", async () => {
    const app = appFor(T1, "writer");
    expect(
      (await body<{ logo: Logo | null }>(await app.request("/v1/theming/logo"))).logo,
    ).toBeNull();
    const light = await upload(app, "light");
    expect(light.key).toMatch(new RegExp(`^tenants/${T1}/logo/[0-9a-f-]{36}\\.png$`));
    expect(light.headers).toEqual({ "content-type": "image/png", "content-length": "3" });
    const dark = await upload(app, "dark");
    const saved = await body<Logo>(
      await send(app, "PUT", "/v1/theming/logo", { light: light.key, dark: dark.key, receipt }),
    );
    expect(saved).toMatchObject({ version: 1, light: light.key, dark: dark.key, receipt });
    const again = await body<Logo>(
      await send(app, "PUT", "/v1/theming/logo", {
        version: 1,
        light: light.key,
        dark: null,
        receipt: null,
      }),
    );
    expect(again).toMatchObject({ id: saved.id, version: 2, dark: null, receipt: null });
    const read = await body<{ logo: Logo }>(await app.request("/v1/theming/logo"));
    expect(read.logo.version).toBe(2);
    const img = await app.request("/v1/theming/logo/light");
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect((await app.request("/v1/theming/logo/dark")).status).toBe(404);
    const audit = await inTenant(
      T1,
      "select count(*)::int as n from audit.audit_log where action = 'theming.logo.saved'",
    );
    expect(audit).toEqual([{ n: 2 }]);
  });

  it("carries the receipt raster in its changed event, so terminals print it offline", async () => {
    const app = appFor(T2, "writer");
    await send(app, "PUT", "/v1/theming/logo", { light: null, dark: null, receipt });
    const events = await asOwner(
      T2,
      "select payload->'data'->'receipt' as v from infra.outbox where type = 'theming.logo.changed'",
    );
    expect(events).toEqual([{ v: receipt }]);
  });

  it("refuses a stale version, a key outside the business, a missing upload and a malformed raster", async () => {
    const app = appFor(T1, "writer");
    const put = (b: Record<string, unknown>) =>
      send(app, "PUT", "/v1/theming/logo", { light: null, dark: null, receipt: null, ...b });
    expect((await put({ version: 1 })).status).toBe(409);
    expect((await put({ version: 2, light: `tenants/${T2}/logo/${uuidv7()}.png` })).status).toBe(
      422,
    );
    expect((await put({ version: 2, light: `tenants/${T1}/logo/${uuidv7()}.png` })).status).toBe(
      422,
    );
    const short = { ...receipt, bits: Buffer.from([0xff]).toString("base64") };
    expect((await put({ version: 2, receipt: short })).status).toBe(422);
    expect((await put({ version: 2, receipt: { ...receipt, width: 12 } })).status).toBe(422);
    const svg = await send(app, "POST", "/v1/theming/logo/uploads", {
      variant: "light",
      contentType: "image/svg+xml",
      bytes: 3,
    });
    expect(svg.status).toBe(422);
  });

  it("hides from a reader's writes and from another business", async () => {
    const reader = appFor(T1, "reader");
    expect(
      (
        await send(reader, "PUT", "/v1/theming/logo", {
          version: 2,
          light: null,
          dark: null,
          receipt: null,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await send(reader, "POST", "/v1/theming/logo/uploads", {
          variant: "light",
          contentType: "image/png",
          bytes: 3,
        })
      ).status,
    ).toBe(404);
    const other = appFor(uuidv7(), "writer");
    expect(
      (await body<{ logo: unknown }>(await other.request("/v1/theming/logo"))).logo,
    ).toBeNull();
    expect((await other.request("/v1/theming/logo/light")).status).toBe(404);
  });
});

describe("fonts", () => {
  interface Font {
    id: string;
    version: number;
    key: string | null;
    name: string | null;
    licenceConfirmedAt: string | null;
  }
  /** The WOFF2 signature, then filler: the server reads only the first four bytes. */
  const WOFF2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4]);
  const upload = async (app: ReturnType<typeof appFor>, bytes = WOFF2, format?: string) => {
    const res = await send(app, "POST", "/v1/theming/font/uploads", {
      bytes: bytes.length,
      ...(format === undefined ? {} : { format }),
    });
    expect(res.status).toBe(201);
    const u = await body<{ key: string; headers: Record<string, string> }>(res);
    store.objects.set(u.key, bytes);
    return u;
  };

  it("signs a WOFF2 upload, saves it once the owner confirms the licence, and serves it", async () => {
    const app = appFor(T1, "writer");
    expect(
      (await body<{ font: Font | null }>(await app.request("/v1/theming/font"))).font,
    ).toBeNull();
    const u = await upload(app);
    expect(u.key).toMatch(new RegExp(`^tenants/${T1}/font/[0-9a-f-]{36}\\.woff2$`));
    expect(u.headers).toEqual({ "content-type": "font/woff2", "content-length": "8" });
    const saved = await body<Font>(
      await send(app, "PUT", "/v1/theming/font", {
        key: u.key,
        name: "Brand Sans",
        licenceConfirmed: true,
      }),
    );
    expect(saved).toMatchObject({ version: 1, key: u.key, name: "Brand Sans" });
    expect(saved.licenceConfirmedAt).not.toBeNull();
    const file = await app.request("/v1/theming/font/file");
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("font/woff2");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(WOFF2);
    // The upload URL outlives the save: bytes put over the key afterwards are not served unless still WOFF2.
    store.objects.set(u.key, new TextEncoder().encode("<html>"));
    expect((await app.request("/v1/theming/font/file")).status).toBe(404);
    store.objects.set(u.key, WOFF2);
    const cleared = await body<Font>(
      await send(app, "PUT", "/v1/theming/font", { version: 1, key: null, name: null }),
    );
    expect(cleared).toMatchObject({
      id: saved.id,
      version: 2,
      key: null,
      licenceConfirmedAt: null,
    });
    expect((await app.request("/v1/theming/font/file")).status).toBe(404);
    const audit = await inTenant(
      T1,
      "select count(*)::int as n from audit.audit_log where action = 'theming.font.saved'",
    );
    expect(audit).toEqual([{ n: 2 }]);
    const events = await asOwner(
      T1,
      "select payload->'data'->>'key' as k from infra.outbox where type = 'theming.font.changed' order by created_at, id",
    );
    expect(events).toEqual([{ k: u.key }, { k: null }]);
  });

  it("takes a TTF or OTF upload for the native tills and serves it as its own type", async () => {
    const app = appFor(T1, "writer");
    const TTF = new Uint8Array([0, 1, 0, 0, 5, 6]);
    const cur = (await body<{ font: Font | null }>(await app.request("/v1/theming/font"))).font;
    const u = await upload(app, TTF, "ttf");
    expect(u.key).toMatch(new RegExp(`^tenants/${T1}/font/[0-9a-f-]{36}\\.ttf$`));
    expect(u.headers).toEqual({ "content-type": "font/ttf", "content-length": "6" });
    const saved = await send(app, "PUT", "/v1/theming/font", {
      version: cur?.version,
      key: u.key,
      name: "Brand Sans",
      licenceConfirmed: true,
    });
    expect(saved.status).toBe(200);
    const file = await app.request("/v1/theming/font/file");
    expect(file.headers.get("content-type")).toBe("font/ttf");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(TTF);
    // The till fetches it with its device signature; a suspended till, or a till of another business, does not.
    const till = await appFor(T1, "none", "active").request("/v1/theming/font/file");
    expect(till.status).toBe(200);
    expect(new Uint8Array(await till.arrayBuffer())).toEqual(TTF);
    expect((await appFor(T1, "none", "suspended").request("/v1/theming/font/file")).status).toBe(
      401,
    );
    expect((await appFor(T2, "none", "active").request("/v1/theming/font/file")).status).toBe(404);
    // With a signature, the till's business decides the scope: an owner session of another business does not widen it.
    const mixed = appFor(T2, "owner", "active", T1);
    expect((await mixed.request("/v1/theming/font/file")).status).toBe(404);
    // The signature must match the key: WOFF2 bytes under an .otf key, or a renamed image, never save.
    const otf = await upload(app, WOFF2, "otf");
    const { version } = await body<Font>(saved);
    const put = (key: string) =>
      send(app, "PUT", "/v1/theming/font", { version, key, name: "B", licenceConfirmed: true });
    expect((await put(otf.key)).status).toBe(422);
    store.objects.set(otf.key, new TextEncoder().encode("OTTO...."));
    expect((await put(otf.key)).status).toBe(200);
    expect(
      (await send(app, "POST", "/v1/theming/font/uploads", { bytes: 8, format: "svg" })).status,
    ).toBe(422);
  });

  it("refuses no licence, a stale version, a foreign key, a missing upload and a file that is not WOFF2", async () => {
    const app = appFor(T1, "writer");
    const put = (b: Record<string, unknown>) =>
      send(app, "PUT", "/v1/theming/font", { version: 2, name: "Brand Sans", ...b });
    const good = await upload(app);
    expect((await put({ key: good.key })).status).toBe(422);
    expect((await put({ key: good.key, licenceConfirmed: false })).status).toBe(422);
    expect((await put({ key: good.key, licenceConfirmed: true, name: "" })).status).toBe(422);
    expect((await put({ version: 1, key: good.key, licenceConfirmed: true })).status).toBe(409);
    for (const key of [
      `tenants/${T2}/font/${uuidv7()}.woff2`,
      `tenants/${T1}/font/${uuidv7()}.woff2`,
      `tenants/${T1}/font/${uuidv7()}.ttf`,
    ])
      expect((await put({ key, licenceConfirmed: true })).status).toBe(422);
    const ttf = await upload(app, new Uint8Array([0, 1, 0, 0, 9, 9]));
    expect((await put({ key: ttf.key, licenceConfirmed: true })).status).toBe(422);
    expect(
      (await send(app, "POST", "/v1/theming/font/uploads", { bytes: 3 * 1024 * 1024 })).status,
    ).toBe(422);
  });

  it("hides from a reader's writes and from another business", async () => {
    const reader = appFor(T1, "reader");
    expect(
      (await send(reader, "PUT", "/v1/theming/font", { version: 2, key: null, name: null })).status,
    ).toBe(404);
    expect((await send(reader, "POST", "/v1/theming/font/uploads", { bytes: 8 })).status).toBe(404);
    const other = appFor(uuidv7(), "writer");
    expect(
      (await body<{ font: unknown }>(await other.request("/v1/theming/font"))).font,
    ).toBeNull();
    expect((await other.request("/v1/theming/font/file")).status).toBe(404);
  });
});

describe("plan gate (branding.custom_fonts)", () => {
  it("font writes are 402 ENTITLEMENT_REQUIRED without the plan key; reads stay open; on works", async () => {
    const app = appFor(T1, "owner");
    planOn = false;
    try {
      const up = await send(app, "POST", "/v1/theming/font/uploads", { bytes: 8 });
      expect(up.status).toBe(402);
      expect(((await up.json()) as { code: string }).code).toBe("ENTITLEMENT_REQUIRED");
      const put = await send(app, "PUT", "/v1/theming/font", { version: 0, key: null, name: null });
      expect(put.status).toBe(402);
      expect((await app.request("/v1/theming/font")).status).toBe(200);
    } finally {
      planOn = true;
    }
    expect((await send(app, "POST", "/v1/theming/font/uploads", { bytes: 8 })).status).toBe(201);
  });
});
