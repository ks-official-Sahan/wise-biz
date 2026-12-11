import { ProductCard } from "./product-card.tsx";

import type { Product } from "@sf/lib/types.ts";

/** First row loads eagerly so the LCP image is not lazy. */
const EAGER = 4;

export function ProductGrid({
  products,
  currency,
}: {
  readonly products: readonly Product[];
  readonly currency: string;
}) {
  return (
    <ul className="grid">
      {products.map((p, i) => (
        <li key={p.id}>
          <ProductCard product={p} currency={currency} priority={i < EAGER} />
        </li>
      ))}
    </ul>
  );
}
