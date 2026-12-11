import { cookies } from "next/headers";
import { notFound } from "next/navigation";

import { CheckoutFlow } from "@sf/components/checkout-flow.tsx";
import { getStore } from "@sf/lib/api.ts";
import { SESSION_COOKIE } from "@sf/lib/shopper.ts";

import type { Metadata } from "next";

export const metadata: Metadata = { title: "Checkout", robots: { index: false, follow: false } };

export default async function CheckoutPage() {
  const [store, jar] = await Promise.all([getStore(), cookies()]);
  if (!store.checkout) notFound();
  return (
    <>
      <header className="page-head">
        <h1>Pickup order</h1>
        <p className="muted">Pay when you collect it in store. No card needed now.</p>
      </header>
      <CheckoutFlow currency={store.currency} signedIn={jar.has(SESSION_COOKIE)} />
    </>
  );
}
