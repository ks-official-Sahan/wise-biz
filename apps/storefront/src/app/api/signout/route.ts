import { cookies } from "next/headers";

import { forward, refused, SESSION_COOKIE } from "@sf/lib/shopper.ts";

/** Ends the API session, then drops the cookie even if the API call failed. */
export async function POST(req: Request): Promise<Response> {
  const res = await forward(req, "signout");
  if (res === undefined) return refused();
  (await cookies()).delete(SESSION_COOKIE);
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
