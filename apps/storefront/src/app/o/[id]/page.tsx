import Link from "next/link";
import { notFound } from "next/navigation";

import { PayOnline } from "@sf/components/pay-online.tsx";
import { PaymentCheck } from "@sf/components/payment-check.tsx";
import { SignOut } from "@sf/components/sign-out.tsx";
import { displayPrice } from "@sf/lib/seo.ts";
import { getOrder } from "@sf/lib/shopper.ts";

import type { Metadata } from "next";

export const metadata: Metadata = { title: "Your order", robots: { index: false, follow: false } };

/** Shopper words for the order flow; the stages collapse picking and packing into one "Preparing". */
const STAGES = ["Received", "Preparing", "Ready for pickup", "Collected"] as const;
const STAGE: Readonly<Record<string, number>> = {
  pending: 0,
  confirmed: 0,
  picking: 1,
  packed: 1,
  ready: 2,
  completed: 3,
};
const NEXT: Readonly<Record<number, string>> = {
  0: "The store has your order. We email you when it is ready.",
  1: "The store is getting your items together.",
  2: "Your order is ready. Bring the order number and pay at the counter.",
  3: "Collected. Thanks for shopping with us.",
};

export default async function OrderPage({ params }: { readonly params: Promise<{ id: string }> }) {
  const { id } = await params;
  const order = await getOrder(id);
  if (order === null) notFound();
  if (order === undefined)
    return (
      <div className="empty">
        <h1>Sign in to see this order</h1>
        <p className="muted">Use the email you ordered with. We send you a 6-digit code.</p>
        <Link href="/checkout" className="btn">
          Sign in
        </Link>
      </div>
    );

  const cancelled = order.status === "cancelled";
  const stage = STAGE[order.status] ?? 0;
  const dueMinor = Math.max(0, order.totalMinor - order.paidMinor);
  const paid = dueMinor === 0;
  const status = cancelled
    ? order.paidMinor > 0
      ? "This order was cancelled. Contact the store about your refund."
      : "This order was cancelled. You have not been charged."
    : stage === 2 && paid
      ? "Your order is ready. Bring the order number."
      : NEXT[stage];
  return (
    <article className="order">
      <header className="page-head">
        <p className="muted">Order number</p>
        <h1 className="num order-ref">{order.orderRef}</h1>
        <p role="status">{status}</p>
      </header>

      {!cancelled && (
        <ol className="order-track" aria-label="Order progress">
          {STAGES.map((s, i) => (
            <li
              key={s}
              data-done={i <= stage ? "" : undefined}
              aria-current={i === stage ? "step" : undefined}
            >
              {s}
              {i < stage && <span className="sr-only"> (done)</span>}
            </li>
          ))}
        </ol>
      )}

      <section className="order-lines" aria-labelledby="items">
        <h2 id="items">Items</h2>
        <ul className="review-lines">
          {order.lines.map((l) => (
            <li key={l.variantId}>
              <span>
                {l.qty} × {l.name}
              </span>
              <span className="cart-total">{displayPrice(l.totalMinor, order.currency)}</span>
            </li>
          ))}
        </ul>
        <dl className="order-sums">
          {/* Line totals are final: discount and tax are already inside them, so these rows only explain. */}
          {order.discountMinor > 0 && (
            <>
              <dt>You saved</dt>
              <dd>{displayPrice(order.discountMinor, order.currency)}</dd>
            </>
          )}
          {order.taxMinor > 0 && (
            <>
              <dt>Tax included</dt>
              <dd>{displayPrice(order.taxMinor, order.currency)}</dd>
            </>
          )}
          {order.paidMinor > 0 && !paid && (
            <>
              <dt>Paid online</dt>
              <dd>{displayPrice(order.paidMinor, order.currency)}</dd>
            </>
          )}
          <dt className="order-due">{paid ? "Paid" : "Pay at pickup"}</dt>
          <dd className="order-due price">
            {displayPrice(paid ? order.paidMinor : dueMinor, order.currency)}
          </dd>
        </dl>
        {!cancelled && !paid && <PaymentCheck orderId={order.id} />}
        {order.payOnline && <PayOnline orderId={order.id} />}
      </section>

      <div className="form-alt">
        <Link href="/">Keep shopping</Link>
        <SignOut />
      </div>
    </article>
  );
}
