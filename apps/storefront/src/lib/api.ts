import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { cache } from "react";

import { apiOrigin, normalizeHost, publicApiUrl } from "./url.ts";

import type { Category, Product, ProductPage, Store } from "./types.ts";

/** Fetch cache window. With the API's s-maxage=5 a price change shows within 10 s (step acceptance). */
const REVALIDATE_S = 5;

/** The store host this request is for. No usable host means no store. */
export const storeHost = cache(async (): Promise<string> => {
  const h = await headers();
  const host = normalizeHost(h.get("x-forwarded-host") ?? h.get("host"));
  if (host === undefined) notFound();
  return host;
});

async function get<T>(path: string, params?: Record<string, string | undefined>): Promise<T> {
  const host = await storeHost();
  const origin = apiOrigin(process.env.API_ORIGIN, process.env.NODE_ENV === "production");
  if (origin === undefined) throw new Error("API_ORIGIN is not set");
  const res = await fetch(publicApiUrl(origin, path, host, params), {
    headers: { "x-storefront-host": host, accept: "application/json" },
    next: { revalidate: REVALIDATE_S, tags: [`sf:${host}`] },
  });
  // The API answers every miss (unknown host, product, bad query) with one generic 404.
  if (res.status === 404) notFound();
  if (!res.ok) throw new Error(`storefront api ${path}: ${String(res.status)}`);
  return (await res.json()) as T;
}

export const getStore = cache(() => get<Store>("store"));
export const getCategories = cache(
  async () => (await get<{ items: Category[] }>("categories")).items,
);
export const getProducts = cache((category?: string, after?: string) =>
  get<ProductPage>("products", { category, after }),
);
export const getProduct = cache((id: string) => get<Product>(`products/${encodeURIComponent(id)}`));
export const searchProducts = cache(
  async (q: string) => (await get<{ items: Product[] }>("search", { q })).items,
);
