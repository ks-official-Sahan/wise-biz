import { storeHost } from "@sf/lib/api.ts";
import { siteOrigin } from "@sf/lib/url.ts";

import type { MetadataRoute } from "next";

export default async function robots(): Promise<MetadataRoute.Robots> {
  const origin = siteOrigin(await storeHost());
  return {
    rules: { userAgent: "*", allow: "/", disallow: "/search" },
    sitemap: `${origin}/sitemap.xml`,
  };
}
