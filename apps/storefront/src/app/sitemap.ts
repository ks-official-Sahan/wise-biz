import { getCategories, getProducts, storeHost } from "@sf/lib/api.ts";
import { siteOrigin } from "@sf/lib/url.ts";

import type { MetadataRoute } from "next";

/** shortcut: crawls at most MAX_PAGES product pages per request; split into a sitemap index past ~2k products. */
const MAX_PAGES = 40;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const origin = siteOrigin(await storeHost());
  const entries: MetadataRoute.Sitemap = [{ url: `${origin}/` }];
  for (const c of await getCategories()) entries.push({ url: `${origin}/c/${c.id}` });
  let after: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await getProducts(undefined, after);
    for (const p of page.items)
      entries.push({ url: `${origin}/p/${p.id}`, lastModified: p.updatedAt });
    if (page.next === null) break;
    after = page.next;
  }
  return entries;
}
