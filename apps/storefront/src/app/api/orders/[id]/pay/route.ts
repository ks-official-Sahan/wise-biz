import { forward, refused } from "@sf/lib/shopper.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Opens the gateway's hosted page for the shopper's own order; the API answers with the page to go to. */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  if (!UUID.test(id)) return refused();
  return (await forward(req, `orders/${id}/pay`)) ?? refused();
}
