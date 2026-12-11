import { exponentOf, format, money } from "@wise-biz/money";

import type { Availability, Product, Store } from "./types.ts";

/** Exact decimal string from integer minor units (schema.org wants "12.50", never a float). */
export function decimalPrice(minor: number, currency: string): string {
  const exponent = exponentOf(currency);
  const digits = Math.abs(minor)
    .toString()
    .padStart(exponent + 1, "0");
  const cut = digits.length - exponent;
  const body = exponent === 0 ? digits : `${digits.slice(0, cut)}.${digits.slice(cut)}`;
  return minor < 0 ? `-${body}` : body;
}

/** Shopper-facing price; the store locale is not modelled yet, so en with the currency symbol. */
export function displayPrice(minor: number, currency: string): string {
  return format(money(minor, currency), "en");
}

const AVAILABILITY: Record<Availability, string> = {
  in: "https://schema.org/InStock",
  low: "https://schema.org/LimitedAvailability",
  out: "https://schema.org/OutOfStock",
};

/** Product + Offer JSON-LD. Variants without a price are not offers. */
export function productJsonLd(p: Product, currency: string, url: string): Record<string, unknown> {
  const offers = p.variants
    .filter((v) => v.priceMinor !== null)
    .map((v) => ({
      "@type": "Offer",
      sku: v.sku,
      name: v.name,
      price: decimalPrice(v.priceMinor ?? 0, currency),
      priceCurrency: currency,
      url,
      ...(v.availability === null ? {} : { availability: AVAILABILITY[v.availability] }),
    }));
  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: p.name,
    url,
    ...(p.description === null || p.description === "" ? {} : { description: p.description }),
    ...(p.images.length === 0 ? {} : { image: p.images.map((i) => i.src[1024]) }),
    ...(p.variants[0] === undefined ? {} : { sku: p.variants[0].sku }),
    ...(offers.length === 0 ? {} : { offers }),
  };
}

export function breadcrumbJsonLd(
  items: readonly { readonly name: string; readonly url: string }[],
): Record<string, unknown> {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((it, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: it.name,
      item: it.url,
    })),
  };
}

/** Store as LocalBusiness. shortcut: name + url only; address/hours need a store-profile API (follow-up). */
export function storeJsonLd(store: Pick<Store, "name">, url: string): Record<string, unknown> {
  return { "@context": "https://schema.org", "@type": "Store", name: store.name, url };
}

/** JSON for a <script type="application/ld+json">: `<` escaped so data can never close the tag. */
export function jsonLdHtml(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}
