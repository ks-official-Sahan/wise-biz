import { notFound } from "next/navigation";

import { CartView } from "@sf/components/cart-view.tsx";
import { getStore } from "@sf/lib/api.ts";

import type { Metadata } from "next";

export const metadata: Metadata = { title: "Cart", robots: { index: false, follow: false } };

export default async function CartPage() {
  const store = await getStore();
  if (!store.checkout) notFound();
  return (
    <>
      <header className="page-head">
        <h1>Your cart</h1>
      </header>
      <CartView currency={store.currency} />
    </>
  );
}
