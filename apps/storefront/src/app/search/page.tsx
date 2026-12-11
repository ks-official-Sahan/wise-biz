import { ProductGrid } from "@sf/components/product-grid.tsx";
import { getStore, searchProducts } from "@sf/lib/api.ts";

import type { Metadata } from "next";

interface Props {
  readonly searchParams: Promise<{ q?: string | string[] }>;
}

const MAX_Q = 100;

const query = (v: string | string[] | undefined) =>
  typeof v === "string" ? v.trim().slice(0, MAX_Q) : "";

// Result pages are thin and endless; keep them out of the index.
export const metadata: Metadata = { title: "Search", robots: { index: false, follow: true } };

export default async function SearchPage({ searchParams }: Props) {
  const q = query((await searchParams).q);
  if (q === "") {
    return (
      <div className="page-head">
        <h1>Search</h1>
        <p className="muted">Type a product name or barcode in the search box above.</p>
      </div>
    );
  }
  const [store, items] = await Promise.all([getStore(), searchProducts(q)]);
  return (
    <>
      <div className="page-head">
        <h1>Results for “{q}”</h1>
        <p className="muted" role="status">
          {items.length === 0
            ? "No products match. Try a shorter word."
            : `${String(items.length)} product${items.length === 1 ? "" : "s"}`}
        </p>
      </div>
      {items.length > 0 && <ProductGrid products={items} currency={store.currency} />}
    </>
  );
}
