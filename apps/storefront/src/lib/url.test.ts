import { describe, expect, it } from "vitest";

import { apiOrigin, normalizeHost, publicApiUrl, sameOrigin, siteOrigin } from "./url.ts";

describe("normalizeHost", () => {
  it("lowercases and drops a trailing dot", () => {
    expect(normalizeHost(" Acme.Shop.Example.COM. ")).toBe("acme.shop.example.com");
    expect(normalizeHost("acme.shop.localhost:3003")).toBe("acme.shop.localhost:3003");
  });
  it("rejects anything that is not a host", () => {
    for (const bad of [null, undefined, "", "a b", "evil.com/x", "u@evil.com", ".lead"])
      expect(normalizeHost(bad)).toBeUndefined();
  });
});

describe("siteOrigin", () => {
  it("uses https except on local dev hosts", () => {
    expect(siteOrigin("shop.example.com")).toBe("https://shop.example.com");
    expect(siteOrigin("acme.shop.localhost:3003")).toBe("http://acme.shop.localhost:3003");
    expect(siteOrigin("localhost:3003")).toBe("http://localhost:3003");
  });
});

describe("apiOrigin", () => {
  it("uses API_ORIGIN, falls back only outside production", () => {
    expect(apiOrigin("https://api.example.com/", true)).toBe("https://api.example.com");
    expect(apiOrigin(undefined, false)).toBe("http://localhost:3001");
    expect(apiOrigin("", true)).toBeUndefined();
  });
});

describe("publicApiUrl", () => {
  it("keys every request by host and skips empty params", () => {
    const url = new URL(
      publicApiUrl("http://localhost:3001", "products", "acme.shop.localhost", {
        category: "c1",
        after: undefined,
        limit: "",
      }),
    );
    expect(url.pathname).toBe("/v1/storefront/public/products");
    expect(url.searchParams.get("category")).toBe("c1");
    expect(url.searchParams.get("host")).toBe("acme.shop.localhost");
    expect(url.searchParams.has("after")).toBe(false);
    expect(url.searchParams.has("limit")).toBe(false);
  });
  it("cannot be redirected off the API origin by the path", () => {
    expect(publicApiUrl("http://localhost:3001", "products/x%2F..", "h")).toMatch(
      /^http:\/\/localhost:3001\/v1\/storefront\/public\//,
    );
  });
});

describe("sameOrigin", () => {
  it("accepts the store's own origin, any case", () => {
    expect(sameOrigin("https://Shop.Example.com", "shop.example.com")).toBe(true);
    expect(sameOrigin("http://localhost:3003", "localhost:3003")).toBe(true);
  });
  it("refuses other sites, missing, opaque or malformed origins", () => {
    expect(sameOrigin("https://evil.example", "shop.example.com")).toBe(false);
    expect(sameOrigin("https://shop.example.com.evil.example", "shop.example.com")).toBe(false);
    expect(sameOrigin(null, "shop.example.com")).toBe(false);
    expect(sameOrigin("null", "shop.example.com")).toBe(false);
  });
});
