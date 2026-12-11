import { after } from "next/server";

import { collectRequest, readCapped } from "@sf/lib/collect.ts";
import { apiOrigin } from "@sf/lib/url.ts";

const NO_CONTENT = { status: 204, headers: { "cache-control": "no-store" } } as const;

/**
 * Cookie-free page-view beacon. Always 204: analytics must never break a page or tell a client why a view was dropped.
 * The API call runs after the response, so the shopper never waits on it.
 */
export async function POST(req: Request): Promise<Response> {
  const origin = apiOrigin(process.env.API_ORIGIN, process.env.NODE_ENV === "production");
  const body = await readCapped(req).catch(() => undefined);
  if (body === undefined) return new Response(null, NO_CONTENT);
  const plan = collectRequest(req.headers, body, origin);
  if (plan !== undefined) {
    after(() =>
      fetch(plan.url, {
        method: "POST",
        headers: plan.headers,
        body: plan.body,
        cache: "no-store",
      }).catch(() => undefined),
    );
  }
  return new Response(null, NO_CONTENT);
}
