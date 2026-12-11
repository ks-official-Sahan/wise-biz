import { forward, refused } from "@sf/lib/shopper.ts";

/** Places a pickup order. The browser's idempotency key passes through so a retried tap never orders twice. */
export async function POST(req: Request): Promise<Response> {
  const key = req.headers.get("idempotency-key") ?? undefined;
  return (await forward(req, "orders", { "idempotency-key": key })) ?? refused();
}
