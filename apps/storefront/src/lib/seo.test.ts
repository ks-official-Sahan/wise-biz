import { describe, expect, it } from "vitest";

import {
  breadcrumbJsonLd,
  decimalPrice,
  displayPrice,
  jsonLdHtml,
  productJsonLd,
  storeJsonLd,
} from "./seo.ts";

import type { Product } from "./types.ts";

const product: Product = {
  id: "p1",
  name: "Tea </script>",
  description: "Leaf tea",
  categoryId: null,
  updatedAt: "2026-12-01T00:00:00Z",
  images: [{ variantId: null, alt: "Tea", src: { 128: "a128", 512: "a512", 1024: "a1024" } }],
  fromPriceMinor: 1250,
  variants: [
    {
      id: "v1",
      name: "100 g",
      sku: "T-100",
      attributes: {},
      priceMinor: 1250,
      availability: "low",
    },
    { id: "v2", name: "500 g", sku: "T-500", attributes: {}, priceMinor: null, availability: null },
  ],
};

describe("decimalPrice", () => {
  it("converts minor units exactly by currency exponent", () => {
    expect(decimalPrice(1250, "USD")).toBe("12.50");
    expect(decimalPrice(5, "USD")).toBe("0.05");
    expect(decimalPrice(1250, "JPY")).toBe("1250");
    expect(decimalPrice(1234, "KWD")).toBe("1.234");
    expect(decimalPrice(-5, "USD")).toBe("-0.05");
  });
  it("formats a display price", () => {
    expect(displayPrice(1250, "USD")).toBe("$12.50");
  });
});

describe("productJsonLd", () => {
  it("emits one offer per priced variant with schema.org availability", () => {
    const ld = productJsonLd(product, "USD", "https://s.example/p/p1");
    expect(ld).toMatchObject({
      "@type": "Product",
      name: "Tea </script>",
      description: "Leaf tea",
      image: ["a1024"],
      sku: "T-100",
      offers: [
        {
          "@type": "Offer",
          price: "12.50",
          priceCurrency: "USD",
          availability: "https://schema.org/LimitedAvailability",
        },
      ],
    });
  });
  it("omits empty fields", () => {
    const ld = productJsonLd(
      { ...product, description: null, images: [], variants: [] },
      "USD",
      "u",
    );
    expect(ld).not.toHaveProperty("offers");
    expect(ld).not.toHaveProperty("image");
    expect(ld).not.toHaveProperty("description");
    expect(ld).not.toHaveProperty("sku");
  });
});

it("numbers breadcrumbs from 1", () => {
  expect(
    breadcrumbJsonLd([
      { name: "Home", url: "u1" },
      { name: "Tea", url: "u2" },
    ]),
  ).toMatchObject({
    itemListElement: [
      { position: 1, item: "u1" },
      { position: 2, name: "Tea" },
    ],
  });
});

it("describes the store", () => {
  expect(storeJsonLd({ name: "Acme" }, "https://acme")).toMatchObject({
    "@type": "Store",
    name: "Acme",
  });
});

it("escapes < so JSON-LD cannot close its script tag", () => {
  const html = jsonLdHtml(productJsonLd(product, "USD", "u"));
  expect(html).not.toContain("</script>");
  expect(JSON.parse(html)).toMatchObject({ name: "Tea </script>" });
});
