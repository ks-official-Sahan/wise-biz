"use client";

import { useEffect, useState } from "react";

import { paymentMarkerKey } from "@sf/lib/payment-check.ts";

const BUSY = "Too many tries. Wait a minute, then try again.";
const FALLBACK = "We couldn't open the payment page. Try again, or pay at pickup.";

/** Sends the shopper to the gateway's hosted page. The card is entered there, never on this site. */
export function PayOnline({ orderId }: { readonly orderId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Back from the gateway via bfcache: the page is restored as it left, still busy.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) setBusy(false);
    };
    window.addEventListener("pageshow", onShow);
    return () => {
      window.removeEventListener("pageshow", onShow);
    };
  }, []);
  const pay = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/pay`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const body = (await res.json().catch(() => ({}))) as {
        redirectUrl?: unknown;
        detail?: unknown;
      };
      if (res.ok && typeof body.redirectUrl === "string") {
        // Stay busy: the page is leaving. The marker lets the order page recheck while the webhook lands.
        try {
          window.sessionStorage.setItem(paymentMarkerKey(orderId), String(Date.now()));
        } catch {
          // Storage off (private mode): the page still shows the paid state on a manual refresh.
        }
        window.location.assign(body.redirectUrl);
        return;
      }
      setError(
        res.status === 429
          ? BUSY
          : typeof body.detail === "string" && res.status < 500
            ? body.detail
            : FALLBACK,
      );
    } catch {
      setError("We couldn't reach the store. Check your connection and try again.");
    }
    setBusy(false);
  };
  return (
    <div className="pay-online">
      <button
        type="button"
        className="btn"
        disabled={busy}
        aria-describedby={error === undefined ? undefined : "pay-error"}
        onClick={() => void pay()}
      >
        {busy ? "Opening payment…" : "Pay online"}
      </button>
      {error !== undefined && (
        <p id="pay-error" className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
