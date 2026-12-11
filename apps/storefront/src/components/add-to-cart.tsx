"use client";

import Link from "next/link";
import { useId, useState } from "react";

import { AvailabilityTag } from "@sf/components/availability-tag.tsx";
import { addLine } from "@sf/lib/cart.ts";
import { displayPrice } from "@sf/lib/seo.ts";
import { useCart } from "@sf/lib/use-cart.ts";

import type { Product } from "@sf/lib/types.ts";

const buyable = (v: Product["variants"][number]): boolean =>
  v.priceMinor !== null && v.availability !== "out";

/**
 * Option chooser (more than one variant) and the add button. The first buyable option is preselected so one tap adds
 * the common case (Hick); out-of-stock options stay visible but disabled, never hidden.
 */
export function AddToCart({
  product,
  currency,
}: {
  readonly product: Product;
  readonly currency: string;
}) {
  const [cart, update] = useCart();
  const [choice, setChoice] = useState(() => product.variants.find(buyable)?.id);
  const [status, setStatus] = useState<"idle" | "added" | "full">("idle");
  const group = useId();
  const variant = product.variants.find((v) => v.id === choice);
  const many = product.variants.length > 1;
  const inCart = cart.find((l) => l.variantId === choice)?.qty ?? 0;

  function add(): void {
    if (variant === undefined || variant.priceMinor === null || !buyable(variant)) return;
    const name = many ? `${product.name} · ${variant.name}` : product.name;
    const line = {
      variantId: variant.id,
      productId: product.id,
      name,
      priceMinor: variant.priceMinor,
      currency,
    };
    // addLine returns the same cart when it is full: say so instead of claiming the add.
    if (addLine(cart, line) === cart) {
      setStatus("full");
      return;
    }
    update((c) => addLine(c, line));
    setStatus("added");
  }

  return (
    <div className="buy">
      {many && (
        <fieldset className="variants">
          <legend className="sr-only">Choose an option</legend>
          {product.variants.map((v) => (
            <label key={v.id} className="variant variant-pick">
              <input
                type="radio"
                name={group}
                value={v.id}
                checked={choice === v.id}
                disabled={!buyable(v)}
                onChange={() => {
                  setChoice(v.id);
                  setStatus("idle");
                }}
              />
              <span className="variant-name">{v.name}</span>
              <span className="variant-meta">
                <AvailabilityTag value={v.availability} />
                <span className="variant-price">
                  {v.priceMinor === null ? "Price in store" : displayPrice(v.priceMinor, currency)}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {!many && <AvailabilityTag value={product.variants[0]?.availability ?? null} />}
      <button
        type="button"
        className="btn btn-block"
        onClick={add}
        disabled={variant === undefined}
      >
        {variant === undefined ? "Not available online" : "Add to cart"}
      </button>
      <p className="buy-status" role="status" aria-live="polite">
        {status === "full" && "Your cart is full. Remove an item to add this one."}
        {status === "added" && (
          <>
            {/* The count changes on every add, so a repeat add is announced again. */}
            Added to cart · {inCart} in cart · <Link href="/cart">View cart</Link>
          </>
        )}
      </p>
    </div>
  );
}
