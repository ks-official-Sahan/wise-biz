/** The datasets a terminal pulls (offline-sync.md). Producers without a module yet are added as they ship. */
export const DATASETS = [
  "catalog",
  "prices",
  "tax",
  "promotions",
  "stock_branch",
  "loyalty",
  "theme",
  "receipt_template",
  "counts",
  "transfers",
  "entitlements",
] as const;
export type Dataset = (typeof DATASETS)[number];
export const isDataset = (s: string): s is Dataset => (DATASETS as readonly string[]).includes(s);
/** Datasets scoped by location (a terminal reads the locations of its branch), not tenant-wide or by branch. */
export const isLocationScoped = (d: Dataset): boolean =>
  d === "stock_branch" || d === "counts" || d === "transfers";
