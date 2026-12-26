import Link from "next/link";
import { notFound } from "next/navigation";

import { platformSession } from "@/lib/platform-api.ts";
import { PLATFORM_NAV, platformGate } from "@/lib/platform.ts";

import type { ReactNode } from "react";

/**
 * Platform staff frame. Server-rendered so a non-staff caller gets a real 404 (notFound) before any client code ships.
 * The API decides who is staff; this layout only asks it, forwarding the caller's cookie.
 */
export default async function PlatformLayout({ children }: { readonly children: ReactNode }) {
  const { status } = await platformSession();
  const gate = platformGate(status);
  if (gate === "error") throw new Error(`Platform session check failed: HTTP ${String(status)}`);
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
