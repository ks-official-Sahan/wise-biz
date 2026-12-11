import { NextResponse } from "next/server";

import { buildCsp, generateNonce, parseMediaOrigin } from "./lib/csp.ts";

import type { NextRequest } from "next/server";

/**
 * Per-request CSP nonce (Next 16 `proxy`). The nonce reaches Server Components through the `x-nonce` request header;
 * Next applies it to its own scripts. Product images may load from the public media origin.
 */
export function proxy(request: NextRequest): NextResponse {
  const nonce = generateNonce();
  const dev = process.env.NODE_ENV !== "production";
  const mediaOrigin = parseMediaOrigin(process.env.STOREFRONT_MEDIA_BASE_URL, dev);
  const csp = buildCsp(nonce, { dev, ...(mediaOrigin === undefined ? {} : { mediaOrigin }) });
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", csp);
  return response;
}

export const config = {
  // Pages only; static assets, sitemap/robots and prefetches skip the nonce work.
  matcher: [
    {
      source: "/((?!_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
