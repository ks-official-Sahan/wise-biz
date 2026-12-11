"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/** Ends the shopper session (the route handler clears the httpOnly cookie), then re-renders the page signed out. */
export function SignOut() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="link-button"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void fetch("/api/signout", { method: "POST" })
          .catch(() => undefined)
          .finally(() => {
            router.refresh();
          });
      }}
    >
      {busy ? "Signing out…" : "Sign out"}
    </button>
  );
}
