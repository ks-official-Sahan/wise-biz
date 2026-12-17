import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { appFor, putSite, setup } from "./helpers.ts";

import type { Fixture } from "./helpers.ts";

const A = "0192f8c6-0000-7000-8000-0000000000a1";
const B = "0192f8c6-0000-7000-8000-0000000000b2";

let fx: Fixture;

beforeAll(async () => {
  fx = await setup();
});
afterAll(async () => {
  await fx.drop();
});

const byHost = async (sub: string | null, domain: string | null) =>
  (
    await fx.pool.query<{ t: string | null }>("select storefront.tenant_by_host($1, $2) as t", [
      sub,
      domain,
    ])
  ).rows[0]?.t ?? null;

describe("site settings", () => {
  it("GET before any PUT is 404; a reader cannot write (404, not 403)", async () => {
    expect(
      (await appFor(fx.pool, { tenantId: A, role: "owner" }).request("/v1/storefront/site")).status,
    ).toBe(404);
    const res = await putSite(appFor(fx.pool, { tenantId: A, role: "reader" }), {
      subdomain: "acme",
      enabled: true,
      customDomain: null,
    });
    expect(res.status).toBe(404);
  });

  it("PUT upserts under If-Match (missing 422, stale 412), writes audit + outbox in the same tx, bumps version", async () => {
    const app = appFor(fx.pool, { tenantId: A, role: "owner" });
    const first = await putSite(app, { subdomain: " Acme ", enabled: false, customDomain: null });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      subdomain: "acme",
      enabled: false,
      version: 1,
      verifyToken: null,
    });
    const open = { subdomain: "acme", enabled: true, customDomain: null };
    expect((await putSite(app, open, null)).status).toBe(422); // no If-Match
    expect((await putSite(app, open, 0)).status).toBe(412); // a second "first save" loses
    const second = await putSite(app, open, 1);
    expect(await second.json()).toMatchObject({ enabled: true, version: 2 });
    expect((await putSite(app, { ...open, enabled: false }, 1)).status).toBe(412); // stale tab
    expect((await (await app.request("/v1/storefront/site")).json()) as object).toMatchObject({
      enabled: true,
      version: 2,
    });
    const got = await app.request("/v1/storefront/site");
    expect(got.status).toBe(200);

    const outbox = await fx.admin.query<{ type: string; key: string; payload: unknown }>(
      "select type, key, payload from infra.outbox where tenant_id = $1 order by created_at, id",
      [A],
    );
    expect(outbox.rows).toHaveLength(2);
    expect(outbox.rows[1]).toMatchObject({ type: "storefront.site.updated", key: A });
    const audit = await fx.admin.query("select 1 from audit.audit_log where tenant_id = $1", [A]);
    expect(audit.rowCount).toBe(2);
  });

  it("a custom domain starts unverified with a token; the same domain keeps it, a new one resets it", async () => {
    const app = appFor(fx.pool, { tenantId: A, role: "owner" });
    const set = (await (
      await putSite(app, { subdomain: "acme", enabled: true, customDomain: "shop.acme.com" })
    ).json()) as {
      verifyToken: string;
      domainVerified: boolean;
    };
    expect(set.domainVerified).toBe(false);
    expect(set.verifyToken).toMatch(/^[0-9a-f]{32}$/);
    // Unverified domain does not route yet.
    expect(await byHost(null, "shop.acme.com")).toBeNull();

    await fx.admin.query(
      "update storefront.sites set domain_verified_at = now() where tenant_id = $1",
      [A],
    );
    expect(await byHost(null, "shop.acme.com")).toBe(A);

    const same = (await (
      await putSite(app, { subdomain: "acme", enabled: true, customDomain: "shop.acme.com" })
    ).json()) as {
      verifyToken: string;
      domainVerified: boolean;
    };
    expect(same).toMatchObject({ verifyToken: set.verifyToken, domainVerified: true });

    const moved = (await (
      await putSite(app, { subdomain: "acme", enabled: true, customDomain: "www.acme.com" })
    ).json()) as {
      verifyToken: string;
      domainVerified: boolean;
    };
    expect(moved.domainVerified).toBe(false);
    expect(moved.verifyToken).not.toBe(set.verifyToken);
  });

  it("a taken subdomain is 409; reserved and malformed names are 422", async () => {
    const b = appFor(fx.pool, { tenantId: B, role: "owner" });
    expect(
      (await putSite(b, { subdomain: "acme", enabled: true, customDomain: null })).status,
    ).toBe(409);
    expect(
      (await putSite(b, { subdomain: "admin", enabled: true, customDomain: null })).status,
    ).toBe(422);
    expect(
      (await putSite(b, { subdomain: "-bad-", enabled: true, customDomain: null })).status,
    ).toBe(422);
    expect(
      (await putSite(b, { subdomain: "bee", enabled: true, customDomain: null, extra: 1 })).status,
    ).toBe(422);
  });

  it("RLS: tenant B sees only its own row", async () => {
    const b = appFor(fx.pool, { tenantId: B, role: "owner" });
    expect(
      (await putSite(b, { subdomain: "bee", enabled: false, customDomain: null })).status,
    ).toBe(200);
    const got = (await (await b.request("/v1/storefront/site")).json()) as { subdomain: string };
    expect(got.subdomain).toBe("bee");
  });

  it("tenant_by_host: enabled subdomain resolves, disabled and unknown do not", async () => {
    expect(await byHost("acme", null)).toBe(A);
    expect(await byHost("bee", null)).toBeNull(); // disabled
    expect(await byHost("nobody", null)).toBeNull();
  });
});

describe("plan gate (storefront)", () => {
  it("site writes are 402 ENTITLEMENT_REQUIRED without the plan key; the GET stays open; on works", async () => {
    const off = appFor(fx.pool, {
      tenantId: A,
      role: "owner",
      plan: (key) => key !== "storefront",
    });
    const denied = await putSite(
      off,
      { subdomain: "acme", enabled: true, customDomain: null },
      null,
    );
    expect(denied.status).toBe(402);
    expect(((await denied.json()) as { code: string }).code).toBe("ENTITLEMENT_REQUIRED");
    const on = appFor(fx.pool, { tenantId: A, role: "owner" });
    expect(
      (await putSite(on, { subdomain: "acme", enabled: true, customDomain: null })).status,
    ).toBe(200);
    expect((await off.request("/v1/storefront/site")).status).toBe(200);
  });
});
