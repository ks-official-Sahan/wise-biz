import { cookies } from "next/headers";

import { forward, refused, SESSION_COOKIE } from "@sf/lib/shopper.ts";

/** Checks the code; on success the token goes into an httpOnly cookie and never reaches page scripts. */
export async function POST(req: Request): Promise<Response> {
  const res = await forward(req, "otp/verify");
  if (res === undefined) return refused();
  if (res.status !== 200) return res;
  const { token, expiresAt } = (await res.json()) as { token: string; expiresAt: string };
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires: new Date(expiresAt),
  });
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
