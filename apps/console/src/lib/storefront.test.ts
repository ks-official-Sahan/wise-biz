import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "./api.ts";
import {
  changeVsPrevious,
  domainStatus,
  fieldErrors,
  formatConversion,
  formFromSite,
  isDnsPending,
  problemDetail,
  saveSite,
  storeStatus,
  storeUrl,
  toPutSite,
} from "./storefront.ts";

import type { SiteDto } from "./storefront.ts";

const site: SiteDto = {
  subdomain: "sample-cafe",
  customDomain: "shop.example.com",
  domainVerified: false,
  verifyToken: "tok",
  enabled: true,
  version: 3,
  updatedAt: "2026-12-01T10:00:00Z",
  pickupBranchId: "0196a000-0000-7000-8000-000000000001",
  pickupLocationId: "0196a000-0000-7000-8000-000000000002",
  storeHost: "sample-cafe.shop.example",
  dnsRecords: [{ type: "CNAME", name: "shop.example.com", value: "sample-cafe.shop.example" }],
};

describe("storefront numbers", () => {
  it("shows conversion as a percentage with one decimal, or a dash when there is no rate", () => {
    expect(formatConversion(0.0345)).toBe("3.5%");
    expect(formatConversion(1)).toBe("100.0%");
    expect(formatConversion(0)).toBe("0.0%");
    expect(formatConversion(null)).toBe("—");
  });

  it("describes change against the previous period", () => {
    expect(changeVsPrevious(120, 100)).toBe("+20% vs previous period");
    expect(changeVsPrevious(80, 100)).toBe("-20% vs previous period");
    expect(changeVsPrevious(100, 100)).toBe("Same as previous period");
    expect(changeVsPrevious(5, 0)).toBe("New, nothing to compare with");
    expect(changeVsPrevious(0, 0)).toBe("Same as previous period");
  });
});

describe("store url and status", () => {
  it("links the platform address until the custom domain is verified", () => {
    expect(storeUrl({ ...site, domainVerified: false })).toBe("https://sample-cafe.shop.example");
    expect(storeUrl({ ...site, customDomain: null, domainVerified: false })).toBe(
      "https://sample-cafe.shop.example",
    );
  });

  it("links the custom domain once it is verified", () => {
    expect(storeUrl({ ...site, domainVerified: true })).toBe("https://shop.example.com");
  });

  it("reads Live or Off from the switch, and Off when there is no store yet", () => {
    expect(storeStatus(site)).toBe("Live");
    expect(storeStatus({ ...site, enabled: false })).toBe("Off");
    expect(storeStatus(null)).toBe("Off");
  });

  it("reports the custom domain state, and nothing without a domain", () => {
    expect(domainStatus(site)).toBe("Waiting for DNS");
    expect(domainStatus({ ...site, domainVerified: true })).toBe("Verified");
    expect(domainStatus({ ...site, customDomain: null })).toBeNull();
  });
});

describe("form to request", () => {
  it("starts blank for a shop with no store yet", () => {
    expect(formFromSite(null)).toEqual({
      subdomain: "",
      enabled: false,
      customDomain: "",
      branchId: "",
      locationId: "",
    });
  });

  it("starts from the stored site", () => {
    expect(formFromSite(site)).toMatchObject({
      subdomain: "sample-cafe",
      enabled: true,
      customDomain: "shop.example.com",
      branchId: site.pickupBranchId,
    });
  });

  it("sends a clean body: lower-case subdomain, null for blanks", () => {
    const body = toPutSite({
      subdomain: "  Sample-Cafe ",
      enabled: true,
      customDomain: "  ",
      branchId: "",
      locationId: "",
    });
    expect(body).toEqual({
      subdomain: "sample-cafe",
      enabled: true,
      customDomain: null,
      pickupBranchId: null,
      pickupLocationId: null,
    });
  });

  it("sends the pickup pair together and the domain lower-cased", () => {
    const body = toPutSite({
      subdomain: "cafe",
      enabled: false,
      customDomain: "Shop.Example.COM",
      branchId: site.pickupBranchId ?? "",
      locationId: site.pickupLocationId ?? "",
    });
    expect(body.customDomain).toBe("shop.example.com");
    expect(body.pickupBranchId).toBe(site.pickupBranchId);
    expect(body.pickupLocationId).toBe(site.pickupLocationId);
  });
});

describe("problem details", () => {
  const refused = new ApiError({
    type: "about:blank",
    title: "Unprocessable",
    status: 422,
    detail: "TXT record not found yet. Publish it and check again.",
  });

  it("takes the RFC 7807 detail, then the title, then the fallback", () => {
    expect(problemDetail(refused, "Could not check.")).toBe(
      "TXT record not found yet. Publish it and check again.",
    );
    expect(problemDetail(new ApiError({ status: 409, title: "Conflict" }), "x")).toBe("Conflict");
    expect(problemDetail(new Error("boom"), "Could not save.")).toBe("Could not save.");
  });

  it("treats only a 422 from verify as DNS not ready yet, not a crash", () => {
    expect(isDnsPending(refused)).toBe(true);
    expect(isDnsPending(new ApiError({ status: 500, title: "x" }))).toBe(false);
    expect(isDnsPending(new Error("network"))).toBe(false);
  });

  it("maps field errors by path for the inline messages", () => {
    const err = new ApiError({
      status: 422,
      title: "Validation failed",
      errors: [{ path: "subdomain", message: "reserved name" }],
    });
    expect(fieldErrors(err).get("subdomain")).toBe("reserved name");
    expect(fieldErrors(new Error("x")).size).toBe(0);
  });
});

describe("saveSite", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends the loaded version as If-Match and a 412 throws a stale ApiError", async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ code: "PRECONDITION_FAILED" }), {
          status: 412,
          headers: { "content-type": "application/problem+json" },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const err: unknown = await saveSite(toPutSite(formFromSite(site)), 3, "key-1").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(412);
    const init = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.headers).toMatchObject({ "if-match": '"3"', "idempotency-key": "key-1" });
  });
});
