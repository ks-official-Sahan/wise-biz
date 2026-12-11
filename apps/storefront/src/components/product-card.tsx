import Link from "next/link";

import { AvailabilityTag } from "./availability-tag.tsx";
import { Price } from "./price.tsx";
import { ProductImage } from "./product-image.tsx";

import type { Availability, Product } from "@sf/lib/types.ts";

/** Best availability across variants: one in-stock variant makes the product in stock. */
function productAvailability(p: Product): Availability | null {
  const all = p.variants.map((v) => v.availability).filter((a) => a !== null);
  if (all.length === 0) return null;
  if (all.includes("in")) return "in";
  return all.includes("low") ? "low" : "out";
}

export function ProductCard({
  product,
  currency,
  priority = false,
}: {
  readonly product: Product;
  readonly currency: string;
  readonly priority?: boolean;
}) {
  const image = product.images[0];
  const prices = new Set(product.variants.map((v) => v.priceMinor).filter((m) => m !== null));
  return (
    <article className="card">
      <div className="card-media">
        {image !== undefined && (
          <ProductImage image={image} sizes="(min-width: 720px) 240px, 50vw" priority={priority} />
        )}
      </div>
      <div className="card-label">
        <h2>
          <Link href={`/p/${product.id}`}>{product.name}</Link>
        </h2>
        <Price minor={product.fromPriceMinor} currency={currency} from={prices.size > 1} />
        <AvailabilityTag value={productAvailability(product)} />
      </div>
    </article>
  );
}
