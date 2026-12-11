import { displayPrice } from "@sf/lib/seo.ts";

/** Heavy shelf numerals. `from` marks a product whose variants differ in price. */
export function Price({
  minor,
  currency,
  from = false,
}: {
  readonly minor: number | null;
  readonly currency: string;
  readonly from?: boolean;
}) {
  if (minor === null) return <p className="muted">Price in store</p>;
  return (
    <p className="price">
      {from && <span className="price-from">From</span>}
      {displayPrice(minor, currency)}
    </p>
  );
}
