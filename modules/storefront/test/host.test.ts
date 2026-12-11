import { describe, expect, it } from "vitest";

import { parseHost } from "../src/index.ts";

describe("parseHost", () => {
  it("one label under the base domain is a subdomain", () => {
    expect(parseHost("acme.shop.test", "shop.test")).toEqual({ subdomain: "acme" });
    expect(parseHost("ACME.Shop.Test:443", "shop.test")).toEqual({ subdomain: "acme" });
  });

  it("the bare base domain and nested labels are not stores", () => {
    expect(parseHost("shop.test", "shop.test")).toBeUndefined();
    expect(parseHost("a.b.shop.test", "shop.test")).toBeUndefined();
  });

  it("any other valid hostname is a custom domain", () => {
    expect(parseHost("www.acme.com", "shop.test")).toEqual({ domain: "www.acme.com" });
    expect(parseHost("www.acme.com.", "shop.test")).toEqual({ domain: "www.acme.com" });
  });

  it("missing or junk hosts resolve to nothing", () => {
    expect(parseHost(undefined, "shop.test")).toBeUndefined();
    expect(parseHost("", "shop.test")).toBeUndefined();
    expect(parseHost("evil host/../x", "shop.test")).toBeUndefined();
    expect(parseHost("localhost", "shop.test")).toBeUndefined();
  });
});
