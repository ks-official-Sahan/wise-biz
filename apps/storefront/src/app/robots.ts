import { storeHost } from "@sf/lib/api.ts";
import { siteOrigin } from "@sf/lib/url.ts";

import type { MetadataRoute } from "next";

export default async function robots(): Promise<MetadataRoute.Robots> {
  const origin = siteOrigin(await storeHost());
  return {
    // /search is noindex; crawlers must be allowed to fetch it to see that.
    rules: { userAgent: "*", allow: "/" },
    sitemap: `${origin}/sitemap.xml`,
  };
}
