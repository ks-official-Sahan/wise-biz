import Link from "next/link";
import { notFound } from "next/navigation";

import { JsonLd } from "@sf/components/json-ld.tsx";
import { ProductGrid } from "@sf/components/product-grid.tsx";
import { getCategories, getProducts, getStore, storeHost } from "@sf/lib/api.ts";
import { breadcrumbJsonLd } from "@sf/lib/seo.ts";
import { siteOrigin } from "@sf/lib/url.ts";

import type { Category } from "@sf/lib/types.ts";
import type { Metadata } from "next";

interface Props {
  readonly params: Promise<{ id: string }>;
  readonly searchParams: Promise<{ after?: string | string[] }>;
}

const cursor = (v: string | string[] | undefined) =>
  typeof v === "string" && v !== "" ? v : undefined;

/** Root-first ancestry of a category; a cycle or missing parent stops the walk. */
function trail(categories: readonly Category[], id: string): Category[] {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const out: Category[] = [];
  for (
    let c = byId.get(id);
    c !== undefined && !out.includes(c);
    c = c.parentId === null ? undefined : byId.get(c.parentId)
  ) {
    out.unshift(c);
  }
  return out;
}

async function load(props: Props) {
  const [{ id }, sp] = await Promise.all([props.params, props.searchParams]);
  const path = trail(await getCategories(), id);
  const category = path.at(-1);
  if (category === undefined) notFound();
  return { id, after: cursor(sp.after), path, category };
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { id, after, category } = await load(props);
  const base = `/c/${id}`;
  return {
    title: category.name,
    alternates: {
      canonical: after === undefined ? base : `${base}?after=${encodeURIComponent(after)}`,
    },
  };
}

export default async function CategoryPage(props: Props) {
  const { id, after, path, category } = await load(props);
  const [store, page, host] = await Promise.all([getStore(), getProducts(id, after), storeHost()]);
  const origin = siteOrigin(host);
  const crumbs = [
    { name: "Home", url: `${origin}/` },
    ...path.map((c) => ({ name: c.name, url: `${origin}/c/${c.id}` })),
  ];
  return (
    <>
      <JsonLd data={breadcrumbJsonLd(crumbs)} />
      <nav aria-label="Breadcrumb" className="crumbs">
        <ol>
          <li>
            <Link href="/">Home</Link>
          </li>
          {path.map((c) => (
            <li key={c.id}>
              {c === category ? (
                <span aria-current="page">{c.name}</span>
              ) : (
                <Link href={`/c/${c.id}`}>{c.name}</Link>
              )}
            </li>
          ))}
        </ol>
      </nav>
      <div className="page-head">
        <h1>{category.name}</h1>
      </div>
      {page.items.length === 0 ? (
        <div className="empty">
          <h2>Nothing on this shelf yet</h2>
          <Link className="btn btn-quiet" href="/">
            Browse all products
          </Link>
        </div>
      ) : (
        <ProductGrid products={page.items} currency={store.currency} />
      )}
      {page.next !== null && (
        <nav className="pager" aria-label="Pagination">
          <Link className="btn btn-quiet" href={`/c/${id}?after=${encodeURIComponent(page.next)}`}>
            See more products
          </Link>
        </nav>
      )}
    </>
  );
}
