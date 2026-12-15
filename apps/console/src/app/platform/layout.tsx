import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";

import { PLATFORM_NAV, platformApiOrigin, platformGate } from "@/lib/platform.ts";

import type { ReactNode } from "react";

/**
 * Platform staff frame. Server-rendered so a non-staff caller gets a real 404 (notFound) before any client code ships.
 * The API decides who is staff; this layout only asks it, forwarding the caller's cookie.
 */
export default async function PlatformLayout({ children }: { readonly children: ReactNode }) {
  const origin = platformApiOrigin(process.env);
  if (origin === undefined) throw new Error("API_ORIGIN is not set for the console.");
  const cookie = (await headers()).get("cookie") ?? "";
  const res = await fetch(new URL("/v1/platform/session", origin), {
    headers: { accept: "application/json", cookie },
    cache: "no-store",
  });
  const gate = platformGate(res.status);
  if (gate === "error")
    throw new Error(`Platform session check failed: HTTP ${String(res.status)}`);
  if (gate === "hide") notFound();
  return (
    <div>
      <header>
        <p>Platform console</p>
        <nav aria-label="Platform">
          <ul>
            {PLATFORM_NAV.map((item) => (
              <li key={item.href}>
                <Link href={item.href}>{item.label}</Link>
              </li>
            ))}
          </ul>
        </nav>
      </header>
      <main>{children}</main>
    </div>
  );
}
