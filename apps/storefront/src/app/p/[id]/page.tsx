import Link from "next/link";

import { AddToCart } from "@sf/components/add-to-cart.tsx";
import { AvailabilityTag } from "@sf/components/availability-tag.tsx";
import { JsonLd } from "@sf/components/json-ld.tsx";
import { Price } from "@sf/components/price.tsx";
import { ProductImage } from "@sf/components/product-image.tsx";
import { getCategories, getProduct, getStore, storeHost } from "@sf/lib/api.ts";
import { breadcrumbJsonLd, displayPrice, productJsonLd } from "@sf/lib/seo.ts";
import { siteOrigin } from "@sf/lib/url.ts";

import type { Metadata } from "next";

interface Props {
  readonly params: Promise<{ id: string }>;
}

const DESCRIPTION_MAX = 160;

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id } = await params;
  const [product, store] = await Promise.all([getProduct(id), getStore()]);
  const image = product.images[0];
  const price =
    product.fromPriceMinor === null
      ? undefined
      : displayPrice(product.fromPriceMinor, store.currency);
  const description =
    product.description?.slice(0, DESCRIPTION_MAX) ??
    `${product.name}${price === undefined ? "" : ` from ${price}`} at ${store.name}. Order online, pick up in store.`;
  return {
    title: product.name,
    description,
    alternates: { canonical: `/p/${product.id}` },
    openGraph: {
      type: "website",
      title: product.name,
      description,
      url: `/p/${product.id}`,
      ...(image === undefined
        ? {}
        : { images: [{ url: image.src[1024], width: 1024, height: 1024, alt: image.alt }] }),
    },
  };
}

export default async function ProductPage({ params }: Props) {
  const { id } = await params;
  const [product, store, categories, host] = await Promise.all([
    getProduct(id),
    getStore(),
    getCategories(),
    storeHost(),
  ]);
  const origin = siteOrigin(host);
  const url = `${origin}/p/${product.id}`;
  const category = categories.find((c) => c.id === product.categoryId);
  const crumbs = [
    { name: "Home", url: `${origin}/` },
    ...(category === undefined ? [] : [{ name: category.name, url: `${origin}/c/${category.id}` }]),
    { name: product.name, url },
  ];
  const image = product.images[0];
  const priced = new Set(product.variants.map((v) => v.priceMinor).filter((m) => m !== null));
  return (
    <>
      <JsonLd data={productJsonLd(product, store.currency, url)} />
      <JsonLd data={breadcrumbJsonLd(crumbs)} />
      <nav aria-label="Breadcrumb" className="crumbs">
        <ol>
          <li>
            <Link href="/">Home</Link>
          </li>
          {category !== undefined && (
            <li>
              <Link href={`/c/${category.id}`}>{category.name}</Link>
            </li>
          )}
          <li>
            <span aria-current="page">{product.name}</span>
          </li>
        </ol>
      </nav>
      <div className="pdp">
        {image !== undefined && (
          <div className="pdp-media">
            <ProductImage image={image} sizes="(min-width: 840px) 600px, 100vw" priority />
          </div>
        )}
        <div className="pdp-info">
          <h1>{product.name}</h1>
          <Price minor={product.fromPriceMinor} currency={store.currency} from={priced.size > 1} />
          {product.description !== null && <p>{product.description}</p>}
          {store.checkout ? (
            <AddToCart product={product} currency={store.currency} />
          ) : (
            <>
              {product.variants.length > 1 && (
                <section aria-labelledby="options">
                  <h2 id="options" className="sr-only">
                    Options
                  </h2>
                  <ul className="variants">
                    {product.variants.map((v) => (
                      <li key={v.id} className="variant">
                        <span className="variant-name">{v.name}</span>
                        <span className="variant-meta">
                          <AvailabilityTag value={v.availability} />
                          <Price minor={v.priceMinor} currency={store.currency} />
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {product.variants.length === 1 && (
                <AvailabilityTag value={product.variants[0]?.availability ?? null} />
              )}
            </>
          )}
          <p className="pickup">
            {store.checkout
              ? "Order now, pay when you pick up in store."
              : "Pay when you pick up in store. Online ordering opens soon."}
          </p>
        </div>
      </div>
    </>
  );
}
