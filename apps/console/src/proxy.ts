import { NextResponse } from "next/server";

import { buildCsp, generateNonce, parseUploadOrigin } from "./lib/csp.ts";
import { sentryOrigin } from "./lib/sentry.ts";

import type { NextRequest } from "next/server";

/** An empty value counts as unset. Outside development there is no silent fallback to localhost. */
function upstream(configured: string | undefined, devDefault: string): string | undefined {
  if (configured !== undefined && configured !== "") return configured;
  return process.env.NODE_ENV === "production" ? undefined : devDefault;
}

/**
 * Per-request CSP nonce (Next 16 `proxy`, Node runtime). The nonce reaches Server Components through the `x-nonce`
 * request header; Next applies it to its own scripts. Invite links carry a token in the URL, so those pages send no
 * Referer at all.
 */
export function proxy(request: NextRequest): NextResponse {
  // The API and the Store MCP server share this origin, so cookies stay first-party and OAuth discovery (ADR 0049)
  // works. Origins are read per request (not baked in at build), so one console image serves every environment.
  const { pathname, search } = request.nextUrl;
  if (
    pathname.startsWith("/v1/") ||
    pathname.startsWith("/.well-known/oauth-authorization-server")
  ) {
    const origin = upstream(process.env.API_ORIGIN, "http://localhost:3001");
    if (origin === undefined) {
      return new NextResponse("API_ORIGIN is not set for the console.", { status: 502 });
    }
    return NextResponse.rewrite(new URL(`${pathname}${search}`, origin));
  }
  if (pathname === "/mcp" || pathname.startsWith("/.well-known/oauth-protected-resource")) {
    // The Store MCP server is optional: without an origin there is nothing here.
    const origin = upstream(process.env.MCP_ORIGIN, "http://localhost:3003");
    if (origin === undefined) return new NextResponse(null, { status: 404 });
    return NextResponse.rewrite(new URL(`${pathname}${search}`, origin));
  }
  const nonce = generateNonce();
  const dev = process.env.NODE_ENV !== "production";
  const uploadOrigin = parseUploadOrigin(process.env.CONSOLE_UPLOAD_ORIGIN, dev);
  const reportOrigin = sentryOrigin(process.env.NEXT_PUBLIC_SENTRY_DSN);
  const csp = buildCsp(nonce, {
    dev,
    ...(uploadOrigin === undefined ? {} : { uploadOrigin }),
    ...(reportOrigin === undefined ? {} : { reportOrigin }),
  });
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", csp);
  if (request.nextUrl.pathname.startsWith("/invite")) {
    response.headers.set("referrer-policy", "no-referrer");
  }
  return response;
}

export const config = {
  // The API and MCP proxy plus pages; static assets and prefetches skip the nonce work.
  matcher: [
    "/v1/:path*",
    "/mcp",
    "/.well-known/:path*",
    {
      source: "/((?!v1/|_next/static|_next/image|favicon.ico|fonts/).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
