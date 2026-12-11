import { cookies, headers } from "next/headers";

import { readCapped } from "./collect.ts";
import { apiOrigin, normalizeHost, publicApiUrl, sameOrigin } from "./url.ts";

import type { Order } from "./types.ts";

/** httpOnly session cookie holding the API's shopper token; scripts never see it. */
export const SESSION_COOKIE = "sf_session";

const NO_STORE = { "cache-control": "no-store" } as const;

function origin(): string {
  const o = apiOrigin(process.env.API_ORIGIN, process.env.NODE_ENV === "production");
  if (o === undefined) throw new Error("API_ORIGIN is not set");
  return o;
}

async function host(): Promise<string | undefined> {
  const h = await headers();
  return normalizeHost(h.get("x-forwarded-host") ?? h.get("host"));
}

export const shopperToken = async (): Promise<string | undefined> =>
  (await cookies()).get(SESSION_COOKIE)?.value;

/** Plain 404 for anything not from this store's own pages (CSRF) or without a host. */
export const refused = (): Response => new Response(null, { status: 404, headers: NO_STORE });

/**
 * Forwards a same-origin shopper POST to the API. Returns undefined when the request is not from this store's pages.
 * Never cached; the shopper token comes from the cookie, never the browser body.
 */
export async function forward(
  req: Request,
  path: string,
  extra: Readonly<Record<string, string | undefined>> = {},
): Promise<Response | undefined> {
  const h = await host();
  if (h === undefined || !sameOrigin(req.headers.get("origin"), h)) return undefined;
  // 100 cart lines and a 500-char note fit well inside 64 KiB; stop reading anything bigger.
  const body = await readCapped(req, 64 * 1024);
  if (body === undefined) return new Response(null, { status: 413, headers: NO_STORE });
  const token = await shopperToken();
  const send: Record<string, string> = {
    "x-storefront-host": h,
    accept: "application/json",
    "content-type": "application/json",
  };
  if (token !== undefined) send["x-shopper-token"] = token;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) send[k] = v;
  const res = await fetch(publicApiUrl(origin(), path, h), {
    method: "POST",
    headers: send,
    body,
    cache: "no-store",
  });
  return new Response(res.status === 204 ? null : await res.text(), {
    status: res.status,
    headers: { ...NO_STORE, "content-type": res.headers.get("content-type") ?? "application/json" },
  });
}

/** The signed-in shopper's order, server-side. undefined = no session or session expired; null = no such order. */
export async function getOrder(id: string): Promise<Order | null | undefined> {
  const [h, token] = await Promise.all([host(), shopperToken()]);
  if (h === undefined || token === undefined) return undefined;
  const res = await fetch(publicApiUrl(origin(), `orders/${encodeURIComponent(id)}`, h), {
    headers: { "x-storefront-host": h, "x-shopper-token": token, accept: "application/json" },
    cache: "no-store",
  });
  if (res.status === 401) return undefined;
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`storefront api order: ${String(res.status)}`);
  return (await res.json()) as Order;
}
