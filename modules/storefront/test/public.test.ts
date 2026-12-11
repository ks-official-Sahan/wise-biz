import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { BASE, appFor, emptyPorts, putSite, setup } from "./helpers.ts";

import type { Fixture } from "./helpers.ts";
import type { SfProduct, StorefrontPorts } from "../src/index.ts";

const A = "0192f8c6-0000-7000-8000-0000000000a1";
const P1 = "0192f8c6-0000-7000-8000-00000000c001";
const V = (n: number) => `0192f8c6-0000-7000-8000-00000000d00${String(n)}`;

const product = (id: string, variantIds: string[]): SfProduct => ({
  id,
  name: "Tea",
  description: null,
  categoryId: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
  variants: variantIds.map((v) => ({ id: v, name: v, sku: v, attributes: {} })),
  images: [],
});

let fx: Fixture;

beforeAll(async () => {
  fx = await setup();
  const owner = appFor(fx.pool, { tenantId: A, role: "owner" });
  expect(
    (await putSite(owner, { subdomain: "acme", enabled: true, customDomain: null })).status,
  ).toBe(200);
});
afterAll(async () => {
  await fx.drop();
});

const get = (ports: StorefrontPorts, path: string, host: string) =>
  appFor(fx.pool, { ports }).request(`/v1/storefront/public${path}`, {
    headers: { "x-storefront-host": host },
  });

describe("public storefront reads", () => {
  it("unknown, disabled and malformed hosts get one identical 404", async () => {
    const bodies = await Promise.all(
      [`nobody.${BASE}`, BASE, "evil host", `a.b.${BASE}`].map(async (h) => {
        const res = await get(emptyPorts, "/store", h);
        expect(res.status).toBe(404);
        return res.text();
      }),
    );
    expect(new Set(bodies).size).toBe(1);
  });

  it("store answers with edge cache headers tagged by tenant", async () => {
    const res = await get(emptyPorts, "/store", `acme.${BASE}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: "Shop",
      currency: "USD",
      theme: null,
      subdomain: "acme",
      checkout: false,
    });
    expect(res.headers.get("cache-control")).toBe(
      "public, max-age=0, s-maxage=5, stale-while-revalidate=30",
    );
    expect(res.headers.get("cache-tag")).toBe(`sf:${A}`);
    expect(res.headers.get("vary")).toContain("x-storefront-host");
  });

  it("products are priced and stocked with one batched call each", async () => {
    const prices = vi.fn<StorefrontPorts["prices"]>(() =>
      Promise.resolve(
        new Map([
          [V(1), 500],
          [V(2), 350],
        ]),
      ),
    );
    const stock = vi.fn<StorefrontPorts["stock"]>(() =>
      Promise.resolve(
        new Map([
          [V(1), 0],
          [V(2), 3],
          [V(3), 40],
        ]),
      ),
    );
    const ports: StorefrontPorts = {
      ...emptyPorts,
      products: () =>
        Promise.resolve({
          products: [product(P1, [V(1), V(2), V(3)]), product(V(9), [V(4)])],
          next: "c1",
        }),
      prices,
      stock,
    };
    const res = await get(ports, "/products?limit=2", `acme.${BASE}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      next: string;
      items: {
        fromPriceMinor: number | null;
        variants: { priceMinor: number | null; availability: string | null }[];
      }[];
    };
    expect(body.next).toBe("c1");
    expect(prices).toHaveBeenCalledTimes(1);
    expect(stock).toHaveBeenCalledTimes(1);
    expect(body.items[0]?.fromPriceMinor).toBe(350);
    expect(body.items[0]?.variants.map((v) => [v.priceMinor, v.availability])).toEqual([
      [500, "out"],
      [350, "low"],
      [null, "in"],
    ]);
    expect(body.items[1]).toMatchObject({
      fromPriceMinor: null,
      variants: [{ priceMinor: null, availability: null }],
    });
  });

  it("an empty page skips the price and stock queries", async () => {
    const prices = vi.fn<StorefrontPorts["prices"]>(() => Promise.resolve(new Map()));
    const res = await get({ ...emptyPorts, prices }, "/products", `acme.${BASE}`);
    expect(await res.json()).toEqual({ items: [], next: null });
    expect(prices).not.toHaveBeenCalled();
  });

  it("bad query, non-uuid id and missing product are 404", async () => {
    expect((await get(emptyPorts, "/products?limit=999", `acme.${BASE}`)).status).toBe(404);
    expect((await get(emptyPorts, "/products?category=x", `acme.${BASE}`)).status).toBe(404);
    expect((await get(emptyPorts, "/products?after=zz", `acme.${BASE}`)).status).toBe(404);
    expect((await get(emptyPorts, "/products/not-a-uuid", `acme.${BASE}`)).status).toBe(404);
    expect((await get(emptyPorts, `/products/${P1}`, `acme.${BASE}`)).status).toBe(404);
    const one = await get(
      { ...emptyPorts, product: () => Promise.resolve(product(P1, [V(1)])) },
      `/products/${P1}`,
      `acme.${BASE}`,
    );
    expect(one.status).toBe(200);
  });

  it("search passes the trimmed query, enriches hits and rejects empty or long queries", async () => {
    const search = vi.fn<StorefrontPorts["search"]>(() => Promise.resolve([product(P1, [V(1)])]));
    const prices = vi.fn<StorefrontPorts["prices"]>(() => Promise.resolve(new Map([[V(1), 250]])));
    const res = await get({ ...emptyPorts, search, prices }, "/search?q=%20tea%20", `acme.${BASE}`);
    expect(res.status).toBe(200);
    expect(search).toHaveBeenCalledWith(expect.anything(), A, "tea", 24);
    const body = (await res.json()) as { items: { id: string; fromPriceMinor: number | null }[] };
    expect(body.items.map((i) => [i.id, i.fromPriceMinor])).toEqual([[P1, 250]]);
    expect((await get(emptyPorts, "/search?q=", `acme.${BASE}`)).status).toBe(404);
    expect((await get(emptyPorts, `/search?q=${"x".repeat(101)}`, `acme.${BASE}`)).status).toBe(
      404,
    );
  });
});
