"use client";

import Link from "next/link";

import { itemCount } from "@sf/lib/cart.ts";
import { useCart } from "@sf/lib/use-cart.ts";

/** Masthead cart button; the count is the item total so it matches what the shopper added. */
export function CartLink() {
  const [cart] = useCart();
  const n = itemCount(cart);
  return (
    <Link href="/cart" className="btn btn-quiet cart-link">
      Cart
      <span className="cart-count" aria-label={`${String(n)} ${n === 1 ? "item" : "items"}`}>
        {n}
      </span>
    </Link>
  );
}
