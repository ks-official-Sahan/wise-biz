import { normalizeHost, publicApiUrl, sameOrigin } from "./url.ts";

/** A page-view body is a small JSON object; anything bigger is not a view. */
export const MAX_COLLECT_BYTES = 1024;

/** Request headers the collect endpoint may see beyond the body. Cookies and auth never pass. */
const PASS_THROUGH = ["cf-ipcountry", "dnt", "sec-gpc"] as const;

export interface CollectPlan {
  readonly url: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * Request body as text, or undefined once it passes `max` bytes. Stops reading at the cap, so a chunked body with no
 * content-length cannot make the route buffer it whole.
 */
export async function readCapped(
  req: Request,
  max = MAX_COLLECT_BYTES,
): Promise<string | undefined> {
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** Client IP from the proxy chain: x-real-ip first, else the first x-forwarded-for hop. */
function clientIp(h: Headers): string | undefined {
  const real = h.get("x-real-ip")?.trim();
  if (real) return real;
  const first = h.get("x-forwarded-for")?.split(",")[0]?.trim();
  return first === undefined || first === "" ? undefined : first;
}

/**
 * The API request for one page view, or undefined when the view must be dropped (no API origin, not from this store,
 * no host, or over the size cap). Pure: the route decides when to send it. Only named headers are copied, so no
 * cookie or shopper token can reach the collect endpoint.
 */
export function collectRequest(
  h: Headers,
  body: string,
  apiOrigin: string | undefined,
): CollectPlan | undefined {
  if (apiOrigin === undefined) return undefined;
  const host = normalizeHost(h.get("x-forwarded-host") ?? h.get("host"));
  if (host === undefined || !sameOrigin(h.get("origin"), host)) return undefined;
  const declared = h.get("content-length");
  if (declared !== null && Number(declared) > MAX_COLLECT_BYTES) return undefined;
  if (new TextEncoder().encode(body).byteLength > MAX_COLLECT_BYTES) return undefined;

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-storefront-host": host,
  };
  const ua = h.get("user-agent");
  if (ua !== null) headers["user-agent"] = ua;
  const ip = clientIp(h);
  if (ip !== undefined) headers["x-storefront-client-ip"] = ip;
  for (const name of PASS_THROUGH) {
    const v = h.get(name);
    if (v !== null) headers[name] = v;
  }
  return { url: publicApiUrl(apiOrigin, "collect", host), body, headers };
}
