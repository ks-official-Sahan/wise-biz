"use client";

import Link from "next/link";

import { itemCount } from "@sf/lib/cart.ts";
import { useCart } from "@sf/lib/use-cart.ts";

/** Masthead cart button; the count is the item total so it matches what the shopper added. */
export function CartLink() {
  const [cart] = useCart();
  const n = itemCount(cart);
  // aria-label on a plain span is ignored by most readers; name the link itself.
  return (
    <Link
      href="/cart"
      className="btn btn-quiet cart-link"
      aria-label={`Cart, ${String(n)} ${n === 1 ? "item" : "items"}`}
    >
      Cart
      <span className="cart-count" aria-hidden="true">
        {n}
      </span>
    </Link>
  );
}
