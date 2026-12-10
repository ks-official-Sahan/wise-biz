/** Navigation and command registry: one list feeds the sidebar, bottom nav and the command palette. */
export interface NavItem {
  readonly href:
    | "/"
    | "/catalog"
    | "/pricing"
    | "/branding"
    | "/sales"
    | "/reports"
    | "/shifts"
    | "/approvals"
    | "/devices"
    | "/stock"
    | "/purchasing"
    | "/orders"
    | "/transfers"
    | "/support"
    | "/counts"
    | "/gaps"
    | "/expiry"
    | "/people"
    | "/customers"
    | "/loyalty"
    | "/roles"
    | "/audit"
    | "/settings";
  readonly label: string;
  /** Extra words the command palette matches on. */
  readonly keywords: readonly string[];
  /** Sidebar section. */
  readonly group: NavGroup;
  /** Shown in the phone bottom bar (max 3; Search and More fill the rest). */
  readonly primary: boolean;
}

export type NavGroup = "home" | "sell" | "stock" | "people" | "business";

/** Section headings, in rail order. Home has no heading. */
export const NAV_GROUPS: readonly { readonly id: NavGroup; readonly label: string | null }[] = [
  { id: "home", label: null },
  { id: "sell", label: "Sell" },
  { id: "stock", label: "Stock" },
  { id: "people", label: "People" },
  { id: "business", label: "Business" },
];

export const NAV: readonly NavItem[] = [
  { href: "/", label: "Home", group: "home", keywords: ["dashboard", "overview"], primary: true },
  {
    href: "/catalog",
    label: "Products",
    group: "stock",
    keywords: ["catalog", "items", "sku", "barcode", "import", "inventory"],
    primary: true,
  },
  {
    href: "/sales",
    label: "Sales",
    group: "sell",
    keywords: ["receipts", "orders", "transactions", "voids", "returns", "refunds"],
    primary: true,
  },
  {
    href: "/reports",
    label: "Reports",
    group: "business",
    keywords: ["analytics", "revenue", "best sellers", "tax", "payments", "csv", "profit"],
    primary: false,
  },
  {
    href: "/shifts",
    label: "Shifts",
    group: "business",
    keywords: ["z-report", "cash", "drawer", "till", "over short", "close"],
    primary: false,
  },
  {
    href: "/devices",
    label: "Terminals",
    group: "business",
    keywords: ["devices", "pos", "enroll", "revoke", "suspend", "register"],
    primary: false,
  },
  {
    href: "/branding",
    label: "Branding",
    group: "business",
    keywords: ["theme", "colors", "logo", "receipt", "fonts", "look", "invoice"],
    primary: false,
  },
  {
    href: "/stock",
    label: "Stock",
    group: "stock",
    keywords: ["inventory", "receive", "adjust", "low stock", "expiry", "labels", "barcode"],
    primary: false,
  },
  {
    href: "/purchasing",
    label: "Purchasing",
    group: "stock",
    keywords: ["purchase orders", "po", "suppliers", "buy", "order", "supplier", "goods in"],
    primary: false,
  },
  {
    href: "/orders",
    label: "Orders",
    group: "sell",
    keywords: ["orders", "quotes", "layaway", "deposits", "pickup", "delivery"],
    primary: false,
  },
  {
    href: "/support",
    label: "Support",
    group: "business",
    keywords: ["tickets", "help", "issue", "contact"],
    primary: false,
  },
  {
    href: "/transfers",
    label: "Transfers",
    group: "stock",
    keywords: ["move stock", "between locations", "in transit", "dispatch", "stock transfer"],
    primary: false,
  },
  {
    href: "/counts",
    label: "Stock counts",
    group: "stock",
    keywords: ["count", "stocktake", "variance", "blind count", "cycle count", "recount", "shrink"],
    primary: false,
  },
  {
    href: "/gaps",
    label: "Stock gaps",
    group: "stock",
    keywords: ["shortage", "missing stock", "theft", "investigate", "variance cases", "resolve"],
    primary: false,
  },
  {
    href: "/expiry",
    label: "Expiry",
    group: "stock",
    keywords: [
      "expiring",
      "expired",
      "near expiry",
      "write off",
      "markdown",
      "fefo",
      "best before",
      "waste",
    ],
    primary: false,
  },
  {
    href: "/pricing",
    label: "Pricing",
    group: "sell",
    keywords: ["prices", "price list", "tax", "promotions", "discounts", "coupons", "fees"],
    primary: false,
  },
  {
    href: "/customers",
    label: "Customers",
    group: "sell",
    keywords: ["crm", "loyalty card", "members", "clients", "phone", "duplicates", "merge"],
    primary: false,
  },
  {
    href: "/loyalty",
    label: "Loyalty",
    group: "sell",
    keywords: ["points", "rewards", "tiers", "redemptions", "flagged"],
    primary: false,
  },
  {
    href: "/people",
    label: "People",
    group: "people",
    keywords: ["members", "staff", "invite", "team"],
    primary: false,
  },
  {
    href: "/roles",
    label: "Roles",
    group: "people",
    keywords: ["permissions", "access"],
    primary: false,
  },
  {
    href: "/approvals",
    label: "Approvals",
    group: "people",
    keywords: ["review", "inbox", "pending", "flagged", "override", "terminals", "waiting"],
    primary: false,
  },
  {
    href: "/audit",
    label: "Audit log",
    group: "business",
    keywords: ["history", "activity", "changes"],
    primary: false,
  },
  {
    href: "/settings",
    label: "Settings",
    group: "business",
    keywords: ["business", "branches", "locations", "profile"],
    primary: false,
  },
];

export interface Command {
  readonly id: string;
  readonly label: string;
  readonly keywords: readonly string[];
  readonly href: string;
}

export const COMMANDS: readonly Command[] = [
  ...NAV.map((n) => ({
    id: `nav:${n.href}`,
    label: `Go to ${n.label}`,
    keywords: n.keywords,
    href: n.href,
  })),
  {
    id: "act:invite",
    label: "Invite a person",
    keywords: ["add", "member", "staff"],
    href: "/people?invite=1",
  },
  {
    id: "act:branch",
    label: "Add a branch",
    keywords: ["store", "shop", "warehouse"],
    href: "/settings?tab=branches&new=1",
  },
  {
    id: "act:product",
    label: "Add a product",
    keywords: ["new", "item", "sku"],
    href: "/catalog/new",
  },
  {
    id: "act:import",
    label: "Import products from a CSV",
    keywords: ["upload", "spreadsheet", "excel"],
    href: "/catalog/import",
  },
  {
    id: "act:receive",
    label: "Receive stock",
    keywords: ["delivery", "supplier", "goods in"],
    href: "/stock",
  },
  {
    id: "act:labels",
    label: "Print labels",
    keywords: ["barcode", "shelf", "zpl", "sticker"],
    href: "/stock/labels",
  },
  { id: "act:role", label: "Create a role", keywords: ["permission"], href: "/roles?new=1" },
  {
    id: "act:export",
    label: "Export the audit log",
    keywords: ["csv", "download"],
    href: "/audit?export=1",
  },
];

/** Case-insensitive match on label and keywords; every word of the query must hit. Pure, so it is unit-tested. */
export function filterCommands(query: string, commands: readonly Command[] = COMMANDS): Command[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...commands];
  return commands.filter((c) => {
    const hay = `${c.label} ${c.keywords.join(" ")}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** Splits a label into runs, marking the parts that match a query word, for highlighting. Pure. */
export function highlightMatches(
  label: string,
  query: string,
): { readonly text: string; readonly hit: boolean }[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const lower = label.toLowerCase();
  const hit: boolean[] = Array.from({ length: label.length }, () => false);
  for (const w of words) {
    for (let i = lower.indexOf(w); i !== -1; i = lower.indexOf(w, i + 1)) {
      for (let j = i; j < i + w.length; j++) hit[j] = true;
    }
  }
  const runs: { text: string; hit: boolean }[] = [];
  hit.forEach((isHit, i) => {
    const ch = label.charAt(i);
    const last = runs.at(-1);
    if (last?.hit === isHit) last.text += ch;
    else runs.push({ text: ch, hit: isHit });
  });
  return runs;
}
