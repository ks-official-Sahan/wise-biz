"use client";

import { trackPageView } from "@sahan-sac/analytics-kit/client";
import { usePathname } from "next/navigation";
import { useEffect } from "react";

/** Sends one cookie-free view per pathname change. Renders nothing. */
export function PageViewBeacon() {
  const pathname = usePathname();
  useEffect(() => {
    trackPageView(pathname);
  }, [pathname]);
  return null;
}
