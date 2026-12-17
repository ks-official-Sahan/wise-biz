import { OpenAPIHono } from "@hono/zod-openapi";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { policyMiddleware, openEntitlements } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createStorefrontModule, verifyName } from "../src/index.ts";

import { BASE, clock, emptyPorts, ids, putSite, SHOPPER_SECRET, setup } from "./helpers.ts";

import type { Fixture } from "./helpers.ts";
import type { AppEnv } from "@wise-biz/module-kit";
import type pg from "pg";

const T1 = "0192f8c6-0000-7000-8000-0000000000a1";
const T2 = "0192f8c6-0000-7000-8000-0000000000a2";
const T3 = "0192f8c6-0000-7000-8000-0000000000a3";
const T4 = "0192f8c6-0000-7000-8000-0000000000a4";
const T5 = "0192f8c6-0000-7000-8000-0000000000a5";
const T6 = "0192f8c6-0000-7000-8000-0000000000a6";
const T7 = "0192f8c6-0000-7000-8000-0000000000a7";

/** Fake DNS: name -> chunked TXT records, or a thrown error for every lookup while `fail` is set. */
const dns = {
  records: new Map<string, string[][]>(),
  fail: undefined as Error | undefined,
  hang: false,
};
const resolveTxt = (name: string): Promise<string[][]> => {
  if (dns.hang) return new Promise(() => undefined);
  if (dns.fail !== undefined) return Promise.reject(dns.fail);
  const r = dns.records.get(name);
  if (r === undefined) {
    return Promise.reject(
      Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" }),
    );
  }
  return Promise.resolve(r);
};

/** Mounts the module like apps/api, with the fake resolver (copy of helpers.appFor plus resolveTxt). */
function appWithDns(pool: pg.Pool, opts: { tenantId: string; role: string }): OpenAPIHono<AppEnv> {
  const mod = createStorefrontModule(emptyPorts, {
    baseDomain: BASE,
    shopperSecret: SHOPPER_SECRET,
    resolveTxt,
  });
  const matrix = matrixFromRows(createCatalog(mod.permissions), [
    { role: "reader", permission: "storefront:read" },
    { role: "owner", permission: "storefront:read" },
    { role: "owner", permission: "storefront:write" },
  ]);
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (r) => {
      if (!r.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "req-12345678");
    c.set("auth", {
      kind: "user",
      userId: uuidv7(),
      sessionId: "01900000-0000-7000-8000-0000000000aa",
      tenantId: opts.tenantId,
      roles: [opts.role],
      branchScope: "all",
      permissionsVersion: 1,
    });
    await next();
  });
  app.use("*", policyMiddleware(matrix));
  app.onError((err, c) => {
    const p = toProblem(err, "r");
    return c.json(p, p.status as 404);
  });
  mod.routes(app, {
    pool,
    clock,
    ids,
    entitlements: { ...openEntitlements, isEnabled: () => Promise.resolve(true) },
  });
  return app;
}

const verify = (app: OpenAPIHono<AppEnv>) =>
  app.request("/v1/storefront/site/domain/verify", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": `k-${uuidv7()}` },
    body: "{}",
  });

/** Splits a token into two chunks, as DNS TXT strings are split at 255 bytes. */
const chunked = (token: string): string[][] => [[token.slice(0, 10), token.slice(10)]];

let fx: Fixture;

beforeAll(async () => {
  fx = await setup();
});
afterAll(async () => {
  await fx.drop();
});
beforeEach(() => {
  dns.records.clear();
  dns.fail = undefined;
  dns.hang = false;
});

const byHost = async (domain: string) =>
  (
    await fx.pool.query<{ t: string | null }>("select storefront.tenant_by_host(null, $1) as t", [
      domain,
    ])
  ).rows[0]?.t ?? null;

/** Sets a custom domain on a fresh tenant; returns its token. */
async function connect(tenantId: string, subdomain: string, domain: string): Promise<string> {
  const res = await putSite(appWithDns(fx.pool, { tenantId, role: "owner" }), {
    subdomain,
    enabled: true,
    customDomain: domain,
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { verifyToken: string }).verifyToken;
}

const auditCount = async (tenantId: string, action: string) =>
  (
    await fx.admin.query("select 1 from audit.audit_log where tenant_id = $1 and action = $2", [
      tenantId,
      action,
    ])
  ).rowCount;
const outboxCount = async (tenantId: string) =>
  (
    await fx.admin.query(
      "select 1 from infra.outbox where tenant_id = $1 and type = 'storefront.site.updated'",
      [tenantId],
    )
  ).rowCount;

describe("custom domain verification", () => {
  it("verifyName is _wisebiz.<domain>", () => {
    expect(verifyName("shop.acme.com")).toBe("_wisebiz.shop.acme.com");
  });

  it("a matching chunked TXT record verifies: version bumps, one audit row, one event, host resolves", async () => {
    const token = await connect(T1, "acme", "shop.acme.com");
    dns.records.set(verifyName("shop.acme.com"), chunked(token));
    expect(await byHost("shop.acme.com")).toBeNull();

    const res = await verify(appWithDns(fx.pool, { tenantId: T1, role: "owner" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      domainVerified: true,
      customDomain: "shop.acme.com",
      version: 2,
    });
    expect(await auditCount(T1, "storefront.site.domain_verified")).toBe(1);
    expect(await outboxCount(T1)).toBe(2); // put + verify
    expect(await byHost("shop.acme.com")).toBe(T1);
  });

  it("a wrong TXT value is 422 and leaves the domain unverified", async () => {
    const token = await connect(T2, "bolt", "shop.bolt.com");
    dns.records.set(verifyName("shop.bolt.com"), [[`x${token.slice(1)}`]]);
    const res = await verify(appWithDns(fx.pool, { tenantId: T2, role: "owner" }));
    expect(res.status).toBe(422);
    expect(JSON.stringify(await res.json())).not.toContain(token);
    expect(await byHost("shop.bolt.com")).toBeNull();
  });

  it("no TXT record (ENOTFOUND) is 422 with the propagation message", async () => {
    await connect(T3, "cafe", "shop.cafe.com");
    const res = await verify(appWithDns(fx.pool, { tenantId: T3, role: "owner" }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      detail: "TXT record not found yet. DNS changes can take up to an hour.",
    });
  });

  it("a DNS failure other than not-found is 422 with the retry message", async () => {
    await connect(T3, "cafe", "shop.cafe.com");
    dns.fail = Object.assign(new Error("SERVFAIL"), { code: "ESERVFAIL" });
    const res = await verify(appWithDns(fx.pool, { tenantId: T3, role: "owner" }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      detail: "Could not reach DNS. Try again in a minute.",
    });
  });

  it("a DNS lookup that hangs past 5 s is 422 with the retry message", async () => {
    await connect(T3, "cafe", "shop.cafe.com");
    dns.hang = true;
    const res = await verify(appWithDns(fx.pool, { tenantId: T3, role: "owner" }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      detail: "Could not reach DNS. Try again in a minute.",
    });
  }, 20_000);

  it("no custom domain is 404", async () => {
    await putSite(appWithDns(fx.pool, { tenantId: T4, role: "owner" }), {
      subdomain: "plain",
      enabled: true,
      customDomain: null,
    });
    const res = await verify(appWithDns(fx.pool, { tenantId: T4, role: "owner" }));
    expect(res.status).toBe(404);
  });

  it("verifying twice: the second call is 200 with no new audit or event", async () => {
    const token = await connect(T5, "delta", "shop.delta.com");
    dns.records.set(verifyName("shop.delta.com"), chunked(token));
    const app = appWithDns(fx.pool, { tenantId: T5, role: "owner" });
    expect((await verify(app)).status).toBe(200);
    const again = await verify(app);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ domainVerified: true, version: 2 });
    expect(await auditCount(T5, "storefront.site.domain_verified")).toBe(1);
    expect(await outboxCount(T5)).toBe(2);
  });

  it("changing the custom domain resets verification and changes the token", async () => {
    const token = await connect(T6, "echo", "shop.echo.com");
    dns.records.set(verifyName("shop.echo.com"), chunked(token));
    const app = appWithDns(fx.pool, { tenantId: T6, role: "owner" });
    expect((await verify(app)).status).toBe(200);

    const moved = (await (
      await putSite(app, { subdomain: "echo", enabled: true, customDomain: "www.echo.com" })
    ).json()) as { domainVerified: boolean; verifyToken: string };
    expect(moved.domainVerified).toBe(false);
    expect(moved.verifyToken).not.toBe(token);
    expect(await byHost("shop.echo.com")).toBeNull();
  });

  it("GET returns dnsRecords: CNAME to the platform host and the TXT proof record", async () => {
    const token = await connect(T1, "acme", "shop.acme.com");
    const got = (await (
      await appWithDns(fx.pool, { tenantId: T1, role: "owner" }).request("/v1/storefront/site")
    ).json()) as { dnsRecords: unknown; storeHost: unknown };
    expect(got.storeHost).toBe(`acme.${BASE}`);
    expect(got.dnsRecords).toEqual([
      { type: "CNAME", name: "shop.acme.com", value: `acme.${BASE}` },
      { type: "TXT", name: "_wisebiz.shop.acme.com", value: token },
    ]);
  });

  it("dnsRecords is empty without a custom domain", async () => {
    const got = (await (
      await appWithDns(fx.pool, { tenantId: T4, role: "owner" }).request("/v1/storefront/site")
    ).json()) as { dnsRecords: unknown };
    expect(got.dnsRecords).toEqual([]);
  });

  it("a reader cannot verify: 404, not 403", async () => {
    await connect(T7, "golf", "shop.golf.com");
    const res = await verify(appWithDns(fx.pool, { tenantId: T7, role: "reader" }));
    expect(res.status).toBe(404);
  });
});
