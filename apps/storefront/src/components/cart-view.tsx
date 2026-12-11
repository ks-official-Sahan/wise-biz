"use client";

import Link from "next/link";

import { MAX_QTY, sameCurrency, setQty, subtotalMinor } from "@sf/lib/cart.ts";
import { displayPrice } from "@sf/lib/seo.ts";
import { useCart, useHydrated } from "@sf/lib/use-cart.ts";

/** After a line goes, focus the line now in its place (or the empty notice) so keyboard users are not dropped to body. */
function focusAfterRemove(index: number): void {
  requestAnimationFrame(() => {
    const names = document.querySelectorAll<HTMLElement>(".cart-lines .cart-name");
    (names[Math.min(index, names.length - 1)] ?? document.getElementById("cart-empty"))?.focus();
  });
}

/** Cart lines with a stepper. Prices are what the shelf showed; the order step confirms them. */
export function CartView({ currency }: { readonly currency: string }) {
  const [all, update] = useCart();
  const hydrated = useHydrated();
  const cart = sameCurrency(all, currency);

  if (!hydrated)
    return (
      <div className="skeleton cart-skeleton" aria-busy="true">
        <span className="sr-only">Loading cart</span>
      </div>
    );
  if (cart.length === 0)
    return (
      <div className="empty">
        <p id="cart-empty" tabIndex={-1}>
          Your cart is empty.
        </p>
        <Link href="/" className="btn">
          Browse products
        </Link>
      </div>
    );

  return (
    <div className="cart">
      <ul className="cart-lines">
        {cart.map((l, i) => (
          <li key={l.variantId} className="cart-line">
            <Link href={`/p/${l.productId}`} className="cart-name">
              {l.name}
            </Link>
            <span className="cart-unit muted">{displayPrice(l.priceMinor, l.currency)} each</span>
            <div className="stepper" role="group" aria-label={`Quantity of ${l.name}`}>
              <button
                type="button"
                className="btn btn-quiet"
                aria-label={l.qty === 1 ? `Remove ${l.name}` : `One less ${l.name}`}
                onClick={() => {
                  update((c) => setQty(c, l.variantId, l.qty - 1));
                  if (l.qty === 1) focusAfterRemove(i);
                }}
              >
                −
              </button>
              <output aria-live="polite">
                {l.qty}
                <span className="sr-only"> {l.name}</span>
              </output>
              <button
                type="button"
                className="btn btn-quiet"
                aria-label={`One more ${l.name}`}
                disabled={l.qty >= MAX_QTY}
                onClick={() => {
                  update((c) => setQty(c, l.variantId, l.qty + 1));
                }}
              >
                +
              </button>
            </div>
            <span className="cart-total">{displayPrice(l.priceMinor * l.qty, l.currency)}</span>
            <button
              type="button"
              className="link-button"
              onClick={() => {
                update((c) => setQty(c, l.variantId, 0));
                focusAfterRemove(i);
              }}
            >
              Remove<span className="sr-only"> {l.name}</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="cart-summary">
        <p className="cart-subtotal">
          <span>Subtotal</span>
          <span className="price">{displayPrice(subtotalMinor(cart, currency), currency)}</span>
        </p>
        <p className="muted">
          Pay when you pick up. Prices are confirmed when you place the order.
        </p>
        <Link href="/checkout" className="btn btn-block">
          Continue to checkout
        </Link>
      </div>
    </div>
  );
}
