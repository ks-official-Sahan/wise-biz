import { forward, refused } from "@sf/lib/shopper.ts";

/** Sends a sign-in code. Always 202 from the API, so it never reveals whether an email is known. */
export async function POST(req: Request): Promise<Response> {
  return (await forward(req, "otp")) ?? refused();
}
