import Link from "next/link";

import { JsonLd } from "@sf/components/json-ld.tsx";
import { ProductGrid } from "@sf/components/product-grid.tsx";
import { getProducts, getStore, storeHost } from "@sf/lib/api.ts";
import { storeJsonLd } from "@sf/lib/seo.ts";
import { siteOrigin } from "@sf/lib/url.ts";

import type { Metadata } from "next";

interface Props {
  readonly searchParams: Promise<{ after?: string | string[] }>;
}

const cursor = (v: string | string[] | undefined) =>
  typeof v === "string" && v !== "" ? v : undefined;

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const after = cursor((await searchParams).after);
  // Each page of the listing is its own canonical page.
  return {
    alternates: { canonical: after === undefined ? "/" : `/?after=${encodeURIComponent(after)}` },
  };
}

export default async function HomePage({ searchParams }: Props) {
  const after = cursor((await searchParams).after);
  const [store, page, host] = await Promise.all([
    getStore(),
    getProducts(undefined, after),
    storeHost(),
  ]);
  return (
    <>
      <JsonLd data={storeJsonLd(store, `${siteOrigin(host)}/`)} />
      <div className="page-head">
        <h1>{store.name}</h1>
        <p className="muted">Order online. Pay when you pick up in store.</p>
      </div>
      {page.items.length === 0 ? (
        <div className="empty">
          <h2>No products yet</h2>
          <p className="muted">This shop has not listed anything online. Check back soon.</p>
        </div>
      ) : (
        <ProductGrid products={page.items} currency={store.currency} />
      )}
      {page.next !== null && (
        <nav className="pager" aria-label="Pagination">
          <Link className="btn btn-quiet" href={`/?after=${encodeURIComponent(page.next)}`}>
            See more products
          </Link>
        </nav>
      )}
    </>
  );
}
