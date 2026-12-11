import { headers } from "next/headers";
import Link from "next/link";

import { CartLink } from "@sf/components/cart-link.tsx";
import { PageViewBeacon } from "@sf/components/page-view-beacon.tsx";
import { getCategories, getStore, storeHost } from "@sf/lib/api.ts";
import { storeThemeCss } from "@sf/lib/theme.ts";
import { siteOrigin } from "@sf/lib/url.ts";

import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  const [store, host] = await Promise.all([getStore(), storeHost()]);
  return {
    metadataBase: new URL(siteOrigin(host)),
    title: { default: store.name, template: `%s · ${store.name}` },
    description: `Shop ${store.name} online and pick up in store.`,
    openGraph: { siteName: store.name, type: "website" },
    alternates: { canonical: "/" },
  };
}

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default async function RootLayout({ children }: { readonly children: ReactNode }) {
  // Reading the nonce makes every page dynamic, which a per-request CSP requires.
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const [store, categories] = await Promise.all([getStore(), getCategories()]);
  const top = categories.filter((c) => c.parentId === null);
  return (
    <html lang="en">
      <head>
        <style nonce={nonce} dangerouslySetInnerHTML={{ __html: storeThemeCss(store.theme) }} />
      </head>
      <body>
        <a className="skip" href="#main">
          Skip to products
        </a>
        <header className="masthead">
          <div className="masthead-inner">
            <Link href="/" className="brand">
              {store.name}
            </Link>
            <form action="/search" method="get" role="search" className="search">
              <label htmlFor="q" className="sr-only">
                Search products
              </label>
              <input
                id="q"
                name="q"
                type="search"
                placeholder="Search products"
                maxLength={100}
                required
              />
              <button type="submit" className="btn">
                Search
              </button>
            </form>
            {store.checkout && <CartLink />}
          </div>
          {top.length > 0 && (
            <nav aria-label="Categories" className="aisles">
              <ul>
                {top.map((c) => (
                  <li key={c.id}>
                    <Link href={`/c/${c.id}`}>{c.name}</Link>
                  </li>
                ))}
              </ul>
            </nav>
          )}
        </header>
        <main id="main" className="page">
          {children}
        </main>
        <PageViewBeacon />
        <footer className="footer">
          <p>{store.name} · Order online, pay when you pick up.</p>
        </footer>
      </body>
    </html>
  );
}
