"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { CHECK_EVERY_MS, paymentCheck, paymentMarkerKey } from "@sf/lib/payment-check.ts";

function leftAt(orderId: string): number | null {
  try {
    const v = window.sessionStorage.getItem(paymentMarkerKey(orderId));
    return v === null ? null : Number(v);
  } catch {
    return null;
  }
}

/**
 * Back from the gateway on an unpaid order: its webhook can land a moment later. Rechecks the order every 2 s for
 * 30 s (server re-render), then says the payment has not arrived. Renders nothing on a plain visit.
 */
export function PaymentCheck({ orderId }: { readonly orderId: string }) {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "checking" | "late">("idle");
  useEffect(() => {
    const tick = () => {
      const s = paymentCheck(leftAt(orderId), Date.now());
      setState(s);
      if (s === "checking") router.refresh();
      return s;
    };
    if (tick() !== "checking") return;
    const id = window.setInterval(() => {
      if (tick() !== "checking") window.clearInterval(id);
    }, CHECK_EVERY_MS);
    return () => {
      window.clearInterval(id);
    };
  }, [orderId, router]);
  if (state === "idle") return null;
  return (
    <p className="muted" role="status">
      {state === "checking"
        ? "Payment processing. This page updates by itself."
        : "Your payment has not reached us yet. If you paid, it shows here within a few minutes. Refresh to check."}
    </p>
  );
}
