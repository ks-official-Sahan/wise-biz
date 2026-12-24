import type { IconName } from "@/components/icons.tsx";

/** Navigation and command registry: one list feeds the sidebar, bottom nav and the command palette. */
export interface NavItem {
  readonly href:
    | "/"
    | "/catalog"
    | "/pricing"
    | "/reconciliation"
    | "/storefront"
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
    | "/billing"
    | "/settings";
  readonly label: string;
  /** Glyph shown before the label in the rail, bottom bar and palette. */
  readonly icon: IconName;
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
  {
    href: "/",
    icon: "home",
    label: "Home",
    group: "home",
    keywords: ["dashboard", "overview"],
    primary: true,
  },
  {
    href: "/catalog",
    icon: "tag",
    label: "Products",
    group: "stock",
    keywords: ["catalog", "items", "sku", "barcode", "import", "inventory"],
    primary: true,
  },
  {
    href: "/sales",
    icon: "receipt",
    label: "Sales",
    group: "sell",
    keywords: ["receipts", "orders", "transactions", "voids", "returns", "refunds"],
    primary: true,
  },
  {
    href: "/reports",
    icon: "chart",
    label: "Reports",
    group: "business",
    keywords: ["analytics", "revenue", "best sellers", "tax", "payments", "csv", "profit"],
    primary: false,
  },
  {
    href: "/shifts",
    icon: "clock",
    label: "Shifts",
    group: "business",
    keywords: ["z-report", "cash", "drawer", "till", "over short", "close"],
    primary: false,
  },
  {
    href: "/devices",
    icon: "monitor",
    label: "Terminals",
    group: "business",
    keywords: ["devices", "pos", "enroll", "revoke", "suspend", "register"],
    primary: false,
  },
  {
    href: "/branding",
    icon: "palette",
    label: "Branding",
    group: "business",
    keywords: ["theme", "colors", "logo", "receipt", "fonts", "look", "invoice"],
    primary: false,
  },
  {
    href: "/stock",
    icon: "boxes",
    label: "Stock",
    group: "stock",
    keywords: ["inventory", "receive", "adjust", "low stock", "expiry", "labels", "barcode"],
    primary: false,
  },
  {
    href: "/purchasing",
    icon: "truck",
    label: "Purchasing",
    group: "stock",
    keywords: ["purchase orders", "po", "suppliers", "buy", "order", "supplier", "goods in"],
    primary: false,
  },
  {
    href: "/orders",
    icon: "clipboard",
    label: "Orders",
    group: "sell",
    keywords: ["orders", "quotes", "layaway", "deposits", "pickup", "delivery"],
    primary: false,
  },
  {
    href: "/support",
    icon: "lifebuoy",
    label: "Support",
    group: "business",
    keywords: ["tickets", "help", "issue", "contact"],
    primary: false,
  },
  {
    href: "/transfers",
    icon: "transfer",
    label: "Transfers",
    group: "stock",
    keywords: ["move stock", "between locations", "in transit", "dispatch", "stock transfer"],
    primary: false,
  },
  {
    href: "/counts",
    icon: "checklist",
    label: "Stock counts",
    group: "stock",
    keywords: ["count", "stocktake", "variance", "blind count", "cycle count", "recount", "shrink"],
    primary: false,
  },
  {
    href: "/gaps",
    icon: "alert",
    label: "Stock gaps",
    group: "stock",
    keywords: ["shortage", "missing stock", "theft", "investigate", "variance cases", "resolve"],
    primary: false,
  },
  {
    href: "/expiry",
    icon: "hourglass",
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
    icon: "percent",
    label: "Pricing",
    group: "sell",
    keywords: ["prices", "price list", "tax", "promotions", "discounts", "coupons", "fees"],
    primary: false,
  },
  {
    href: "/reconciliation",
    icon: "transfer",
    label: "Reconciliation",
    group: "sell",
    keywords: ["settlement", "payout", "gateway", "mismatch", "payments", "captures", "refunds"],
    primary: false,
  },
  {
    href: "/storefront",
    icon: "store",
    label: "Online store",
    group: "sell",
    keywords: ["storefront", "website", "shop", "domain", "dns", "traffic", "visitors"],
    primary: false,
  },
  {
    href: "/customers",
    icon: "users",
    label: "Customers",
    group: "sell",
    keywords: ["crm", "loyalty card", "members", "clients", "phone", "duplicates", "merge"],
    primary: false,
  },
  {
    href: "/loyalty",
    icon: "star",
    label: "Loyalty",
    group: "sell",
    keywords: ["points", "rewards", "tiers", "redemptions", "flagged"],
    primary: false,
  },
  {
    href: "/people",
    icon: "user",
    label: "People",
    group: "people",
    keywords: ["members", "staff", "invite", "team"],
    primary: false,
  },
  {
    href: "/roles",
    icon: "shield",
    label: "Roles",
    group: "people",
    keywords: ["permissions", "access"],
    primary: false,
  },
  {
    href: "/approvals",
    icon: "approve",
    label: "Approvals",
    group: "people",
    keywords: ["review", "inbox", "pending", "flagged", "override", "terminals", "waiting"],
    primary: false,
  },
  {
    href: "/audit",
    icon: "scroll",
    label: "Audit log",
    group: "business",
    keywords: ["history", "activity", "changes"],
    primary: false,
  },
  {
    href: "/billing",
    icon: "scroll",
    label: "Billing",
    group: "business",
    keywords: ["plan", "subscription", "trial", "invoice", "upgrade"],
    primary: false,
  },
  {
    href: "/settings",
    icon: "gear",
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
  readonly icon: IconName;
}

export const COMMANDS: readonly Command[] = [
  ...NAV.map((n) => ({
    id: `nav:${n.href}`,
    label: `Go to ${n.label}`,
    keywords: n.keywords,
    href: n.href,
    icon: n.icon,
  })),
  {
    id: "act:invite",
    label: "Invite a person",
    keywords: ["add", "member", "staff"],
    href: "/people?invite=1",
    icon: "userPlus",
  },
  {
    id: "act:branch",
    label: "Add a branch",
    keywords: ["store", "shop", "warehouse"],
    href: "/settings?tab=branches&new=1",
    icon: "store",
  },
  {
    id: "act:product",
    label: "Add a product",
    keywords: ["new", "item", "sku"],
    href: "/catalog/new",
    icon: "plus",
  },
  {
    id: "act:import",
    label: "Import products from a CSV",
    keywords: ["upload", "spreadsheet", "excel"],
    href: "/catalog/import",
    icon: "upload",
  },
  {
    id: "act:receive",
    label: "Receive stock",
    keywords: ["delivery", "supplier", "goods in"],
    href: "/stock",
    icon: "inbox",
  },
  {
    id: "act:labels",
    label: "Print labels",
    keywords: ["barcode", "shelf", "zpl", "sticker"],
    href: "/stock/labels",
    icon: "printer",
  },
  {
    id: "act:role",
    label: "Create a role",
    keywords: ["permission"],
    href: "/roles?new=1",
    icon: "shield",
  },
  {
    id: "act:mcp",
    label: "Connect an AI assistant",
    keywords: ["mcp", "claude", "cursor", "vs code", "revoke"],
    href: "/settings/mcp",
    icon: "shield",
  },
  {
    id: "act:export",
    label: "Export the audit log",
    keywords: ["csv", "download"],
    href: "/audit?export=1",
    icon: "download",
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
