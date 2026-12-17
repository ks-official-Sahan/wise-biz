import { OpenAPIHono } from "@hono/zod-openapi";
import { DomainError, toProblem } from "@wise-biz/errors";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { openEntitlements, policyMiddleware, requestHash, runCommand } from "./index.ts";

import type { AppEnv, IdempotencyCache, ModuleDeps } from "./index.ts";

type Lock =
  | { state: "new" }
  | {
      state: "replay";
      response: { status: number; bodyText: string; headers: Record<string, string> };
    }
  | { state: "mismatch" };

const m = vi.hoisted(() => ({
  lock: vi.fn(),
  save: vi.fn(),
  audit: vi.fn(),
  outbox: vi.fn(),
  tx: vi.fn(),
}));

vi.mock("@wise-biz/db", () => ({
  withTenantTx: (
    _pool: unknown,
    _ctx: unknown,
    fn: (tx: unknown) => Promise<unknown>,
  ): Promise<unknown> => m.tx(fn) as Promise<unknown>,
  isUuidV7: (v: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v),
  lockIdempotencyKey: m.lock,
  saveIdempotencyResponse: m.save,
  appendAudit: m.audit,
  appendOutbox: m.outbox,
}));

const T = "01900000-0000-7000-8000-000000000001";
const U = "01900000-0000-7000-8000-000000000002";
const IDEM = "idem-12345678";
const matrix = matrixFromRows(createCatalog(["t:write"]), [
  { role: "w", permission: "t:write" },
  { role: "lim", permission: "t:write", conditions: { maxAmountMinor: 100 } },
]);
const Body = z.object({ name: z.string().min(1) });

let cache: Map<string, string>;
let cacheImpl: IdempotencyCache;
let deps: ModuleDeps;
let handler: ReturnType<typeof vi.fn>;

function build(
  roles: string[],
  over: {
    idempotency?: "required" | "optional" | "off";
    resource?: boolean;
    precheck?: boolean;
  } = {},
): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", "req-12345678");
    c.set("auth", {
      kind: "user",
      userId: U,
      sessionId: "01900000-0000-7000-8000-0000000000aa",
      tenantId: T,
      roles,
      branchScope: over.resource ? ["other"] : "all",
      permissionsVersion: 1,
    });
    await next();
  });
  app.use("*", policyMiddleware(matrix));
  app.post("/x", (c) =>
    runCommand(c, deps, {
      permission: "t:write",
      input: Body,
      ...(over.idempotency ? { idempotency: over.idempotency } : {}),
      ...(over.resource ? { resource: () => ({ branchId: "nope" }) } : {}),
      ...(over.precheck ? { precheckResource: { amountMinor: 0 } } : {}),
      handler: handler as never,
    }),
  );
  app.onError((err, c) => {
    const p = toProblem(err, "r");
    return c.json(p, p.status as 404);
  });
  return app;
}

const call = (app: OpenAPIHono<AppEnv>, body: string, key: string | null = IDEM) =>
  app.request("/x", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key !== null ? { "idempotency-key": key } : {}),
    },
    body,
  });

beforeEach(() => {
  vi.clearAllMocks();
  cache = new Map();
  cacheImpl = {
    get: (k) => Promise.resolve(cache.get(k) ?? null),
    set: (k, v) => {
      cache.set(k, v);
      return Promise.resolve();
    },
  };
  deps = {
    pool: {} as never,
    clock: { now: () => 0 },
    ids: { uuidv7: () => "x" },
    idempotencyCache: cacheImpl,
    entitlements: openEntitlements,
  };
  m.tx.mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn({}));
  m.lock.mockResolvedValue({ state: "new" } satisfies Lock);
  handler = vi
    .fn()
    .mockResolvedValue({ body: { ok: 1 }, audit: [{ action: "a", entity: "e" }], noEvents: true });
});

describe("runCommand", () => {
  it("authorizes before reading the body (404 not 422)", async () => {
    const res = await call(build([]), "{bad");
    expect(res.status).toBe(404);
    expect(m.tx).not.toHaveBeenCalled();
  });

  it("422 on invalid JSON, invalid body, missing or malformed key", async () => {
    const app = build(["w"]);
    expect((await call(app, "{bad")).status).toBe(422);
    expect((await call(app, "{}")).status).toBe(422);
    expect((await call(app, '{"name":"a"}', null)).status).toBe(422);
    expect((await call(app, '{"name":"a"}', "short")).status).toBe(422);
    expect(m.tx).not.toHaveBeenCalled();
  });

  it("a conditional grant passes the body-less check only with a precheck resource", async () => {
    expect((await call(build(["lim"]), '{"name":"a"}')).status).toBe(412);
    handler.mockResolvedValue({
      body: { ok: true },
      audit: [{ action: "t", entity: "t", entityId: "1" }],
      noEvents: true,
    });
    expect((await call(build(["lim"], { precheck: true }), '{"name":"a"}')).status).not.toBe(412);
  });

  it("resource check runs after validation", async () => {
    expect((await call(build(["w"], { resource: true }), '{"name":"a"}')).status).toBe(404);
  });

  it("commits handler, audit (actor filled), outbox, key and caches", async () => {
    const res = await call(build(["w"]), '{"name":"a"}');
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: 1 });
    expect(m.audit.mock.calls[0]?.[1]).toEqual([
      { action: "a", entity: "e", actorType: "user", actorId: U, requestId: "req-12345678" },
    ]);
    expect(m.save).toHaveBeenCalledTimes(1);
    expect(cache.has(`idem:${T}:${U}:${IDEM}`)).toBe(true);
  });

  it("empty audit is INTERNAL", async () => {
    handler.mockResolvedValue({ body: {}, audit: [], noEvents: true });
    expect((await call(build(["w"]), '{"name":"a"}')).status).toBe(500);
    expect(m.save).not.toHaveBeenCalled();
  });

  it("events must be non-empty unless noEvents is explicit", async () => {
    handler.mockResolvedValue({ body: {}, audit: [{ action: "a", entity: "e" }], events: [] });
    expect((await call(build(["w"]), '{"name":"a"}')).status).toBe(500);
    handler.mockResolvedValue({ body: {}, audit: [{ action: "a", entity: "e" }] });
    expect((await call(build(["w"]), '{"name":"a"}')).status).toBe(500);
    handler.mockResolvedValue({
      body: {},
      audit: [{ action: "a", entity: "e" }],
      events: [{ topic: "t" }],
      noEvents: true,
    });
    expect((await call(build(["w"]), '{"name":"a"}')).status).toBe(500);
    expect(m.save).not.toHaveBeenCalled();
    handler.mockResolvedValue({
      body: {},
      audit: [{ action: "a", entity: "e" }],
      events: [{ topic: "t" }],
    });
    expect((await call(build(["w"]), '{"name":"a"}')).status).toBe(201);
  });

  it("scopes the idempotency key to the actor", async () => {
    await call(build(["w"]), '{"name":"a"}');
    expect(m.lock.mock.calls[0]?.[1]).toMatchObject({ key: `${U}:${IDEM}` });
    expect([...cache.keys()]).toEqual([`idem:${T}:${U}:${IDEM}`]);
  });

  it("rejects a key whose actor-scoped form exceeds 255 chars", async () => {
    const res = await call(build(["w"]), '{"name":"a"}', "k".repeat(240));
    expect(res.status).toBe(422);
    expect(m.tx).not.toHaveBeenCalled();
  });

  it("request hash covers the query string", async () => {
    const app = build(["w"]);
    await app.request("/x?a=1", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": IDEM },
      body: '{"name":"a"}',
    });
    const res = await app.request("/x?a=2", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": IDEM },
      body: '{"name":"a"}',
    });
    expect(res.status).toBe(422);
    expect(requestHash("POST", "/x", { a: 1 }, "?a=1")).not.toBe(
      requestHash("POST", "/x", { a: 1 }, "?a=2"),
    );
  });

  it("ignores cached headers and rejects malformed cached shapes", async () => {
    const app = build(["w"]);
    const k = `idem:${T}:${U}:${IDEM}`;
    const hash = requestHash("POST", "/x", { name: "a" }, "");
    const entry = (response: unknown): string => JSON.stringify({ requestHash: hash, response });
    cache.set(
      k,
      entry({ status: 201, bodyText: '{"c":1}', headers: { "set-cookie": "evil=1", "x-a": "b" } }),
    );
    const hit = await call(app, '{"name":"a"}');
    expect(await hit.json()).toEqual({ c: 1 });
    expect(hit.headers.get("set-cookie")).toBeNull();
    expect(hit.headers.get("x-a")).toBeNull();
    expect(hit.headers.get("idempotency-replayed")).toBe("true");
    for (const bad of [
      { status: 302, bodyText: "{}" },
      { status: 201, bodyText: 5 },
      { status: 201, bodyText: "x".repeat(256 * 1024 + 1) },
    ]) {
      cache.set(k, entry(bad));
      handler.mockClear();
      const res = await call(app, '{"name":"a"}');
      expect(res.headers.get("idempotency-replayed")).toBeNull();
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });

  it("replays from Redis (same hash) and rejects a different hash", async () => {
    const app = build(["w"]);
    await call(app, '{"name":"a"}');
    m.tx.mockClear();
    const again = await call(app, '{ "name" : "a" }');
    expect(again.status).toBe(201);
    expect(again.headers.get("idempotency-replayed")).toBe("true");
    expect(m.tx).not.toHaveBeenCalled();
    const bad = await call(app, '{"name":"b"}');
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { code: string }).code).toBe("IDEMPOTENCY_MISMATCH");
  });

  it("replays and mismatches from Postgres when Redis misses", async () => {
    const app = build(["w"]);
    m.lock.mockResolvedValueOnce({
      state: "replay",
      response: { status: 201, bodyText: '{"ok":9}', headers: {} },
    } satisfies Lock);
    const r = await call(app, '{"name":"a"}');
    expect(await r.json()).toEqual({ ok: 9 });
    expect(r.headers.get("idempotency-replayed")).toBe("true");
    expect(handler).not.toHaveBeenCalled();
    m.lock.mockResolvedValueOnce({ state: "mismatch" } satisfies Lock);
    expect((await call(app, '{"name":"a"}')).status).toBe(422);
  });

  it("survives a broken or throwing cache", async () => {
    cache.set(`idem:${T}:${U}:${IDEM}`, "not json");
    expect((await call(build(["w"]), '{"name":"a"}')).status).toBe(201);
    deps.idempotencyCache = {
      get: () => Promise.reject(new Error("down")),
      set: () => Promise.reject(new Error("down")),
    };
    expect((await call(build(["w"]), '{"name":"a"}')).status).toBe(201);
  });

  it("optional / off modes skip the key", async () => {
    expect(
      (await call(build(["w"], { idempotency: "optional" }), '{"name":"a"}', null)).status,
    ).toBe(201);
    expect((await call(build(["w"], { idempotency: "off" }), '{"name":"a"}')).status).toBe(201);
    expect(m.lock).not.toHaveBeenCalled();
    expect(m.save).not.toHaveBeenCalled();
  });

  it("handler error propagates", async () => {
    handler.mockRejectedValue(new DomainError("CONFLICT", "dup"));
    expect((await call(build(["w"]), '{"name":"a"}')).status).toBe(409);
  });
});

describe("runCommand entitlement", () => {
  const build2 = (roles: string[], entitlement: string | undefined, bootstrap = false) => {
    const app = build(roles);
    app.post("/e", (c) =>
      runCommand(c, deps, {
        permission: "t:write",
        input: Body,
        ...(entitlement !== undefined ? { entitlement } : {}),
        ...(bootstrap ? { bootstrapTenantId: () => T } : {}),
        handler: handler as never,
      }),
    );
    return app;
  };
  const callE = (app: OpenAPIHono<AppEnv>) =>
    app.request("/e", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": IDEM },
      body: '{"name":"a"}',
    });

  it("402 when the flag is off, before the permission check (flag, then permission)", async () => {
    deps.entitlements = {
      ...openEntitlements,
      isEnabled: () => Promise.resolve(false),
      plansWith: () => Promise.resolve(["growth", "enterprise"]),
    };
    const res = await callE(build2([], "loyalty"));
    expect(res.status).toBe(402);
    const body = (await res.json()) as { code: string; entitlement: unknown };
    expect(body.code).toBe("ENTITLEMENT_REQUIRED");
    expect(body.entitlement).toEqual({ key: "loyalty", plans: ["growth", "enterprise"] });
    expect(m.tx).not.toHaveBeenCalled();
  });

  it("flag on: normal permission rules apply (404 without the permission, 201 with)", async () => {
    deps.entitlements = {
      ...openEntitlements,
      isEnabled: (_t, key) => Promise.resolve(key === "loyalty"),
    };
    expect((await callE(build2([], "loyalty"))).status).toBe(404);
    expect((await callE(build2(["w"], "loyalty"))).status).toBeLessThan(300);
  });

  it("asks the port for this tenant and key", async () => {
    const isEnabled = vi.fn().mockResolvedValue(true);
    deps.entitlements = { ...openEntitlements, isEnabled };
    await callE(build2(["w"], "loyalty"));
    expect(isEnabled).toHaveBeenCalledWith(T, "loyalty");
  });

  it("a declared entitlement with no port configured fails closed (500)", async () => {
    delete (deps as { entitlements?: unknown }).entitlements;
    expect((await callE(build2(["w"], "loyalty"))).status).toBe(500);
  });

  it("no entitlement declared: the port is never asked", async () => {
    const isEnabled = vi.fn();
    deps.entitlements = { ...openEntitlements, isEnabled };
    await callE(build2(["w"], undefined));
    expect(isEnabled).not.toHaveBeenCalled();
  });

  it("suspended tenant: every command is refused 402, unless it is a billing command", async () => {
    deps.entitlements = {
      ...openEntitlements,
      suspended: () => Promise.resolve(true),
    };
    const res = await callE(build2(["w"], undefined));
    expect(res.status).toBe(402);
    expect(((await res.json()) as { code: string }).code).toBe("ENTITLEMENT_REQUIRED");
    expect((await callE(build2([], undefined))).status).toBe(404); // unauthorized stays 404
    const app = build(["w"]);
    app.post("/e", (c) =>
      runCommand(c, deps, {
        permission: "t:write",
        input: Body,
        allowSuspended: true,
        handler: handler as never,
      }),
    );
    expect((await callE(app)).status).toBeLessThan(300);
  });

  it("a command with no entitlement port fails closed (500), never 'not suspended'", async () => {
    delete (deps as { entitlements?: unknown }).entitlements;
    const res = await callE(build2(["w"], undefined));
    expect(res.status).toBe(500);
  });

  it("entitlement with bootstrapTenantId is a programming error (500)", async () => {
    deps.entitlements = openEntitlements;
    expect((await callE(build2(["w"], "loyalty", true))).status).toBe(500);
  });
});

describe("runCommand bootstrap (no active tenant)", () => {
  const NEW_TENANT = "01900000-0000-7000-8000-0000000000c1";
  const BootBody = z.object({ tenantId: z.string() });
  function boot(auth: AppEnv["Variables"]["auth"]): OpenAPIHono<AppEnv> {
    const app = new OpenAPIHono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("requestId", "req-12345678");
      c.set("auth", auth);
      await next();
    });
    app.post("/x", (c) =>
      runCommand(c, deps, {
        input: BootBody,
        bootstrapTenantId: (i) => i.tenantId,
        handler: handler as never,
      }),
    );
    app.onError((err, c) => {
      const p = toProblem(err, "r");
      return c.json(p, p.status as 404);
    });
    return app;
  }
  const noTenantUser = {
    kind: "user",
    userId: U,
    sessionId: "s",
    tenantId: null,
    roles: [],
    branchScope: [],
    permissionsVersion: 0,
  } as const;

  it("uses the validated body tenant for a signed-in user without a tenant", async () => {
    const res = await call(boot(noTenantUser), JSON.stringify({ tenantId: NEW_TENANT }));
    expect(res.status).toBe(201);
    expect(m.lock).toHaveBeenCalled();
  });

  it("anonymous is 401 before anything runs; a non-UUIDv7 tenant is 422", async () => {
    expect((await call(boot({ kind: "anonymous" }), "{}")).status).toBe(401);
    const bad = await call(boot(noTenantUser), JSON.stringify({ tenantId: "nope" }));
    expect(bad.status).toBe(422);
    expect(m.tx).not.toHaveBeenCalled();
  });
});

describe("requestHash", () => {
  it("ignores key order, not content", () => {
    expect(requestHash("POST", "/x", { a: 1, b: [{ c: 1, d: 2 }] })).toBe(
      requestHash("POST", "/x", { b: [{ d: 2, c: 1 }], a: 1 }),
    );
    expect(requestHash("POST", "/x", { a: 1 })).not.toBe(requestHash("POST", "/y", { a: 1 }));
    expect(requestHash("POST", "/x", { a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
});
