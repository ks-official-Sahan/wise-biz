"use client";

import { ignorePageView } from "@sahan-sac/analytics-kit/client";
import { usePathname } from "next/navigation";
import { useEffect } from "react";

/** Marks the current path as a 404 so it stays out of the top pages. Renders nothing. */
export function IgnoreView() {
  const pathname = usePathname();
  useEffect(() => {
    ignorePageView(pathname);
  }, [pathname]);
  return null;
}
