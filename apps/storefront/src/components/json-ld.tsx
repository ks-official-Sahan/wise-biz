import { headers } from "next/headers";

import { jsonLdHtml } from "@sf/lib/seo.ts";

/** Structured data under the request's CSP nonce. */
export async function JsonLd({ data }: { readonly data: unknown }) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <script
      type="application/ld+json"
      nonce={nonce}
      dangerouslySetInnerHTML={{ __html: jsonLdHtml(data) }}
    />
  );
}
