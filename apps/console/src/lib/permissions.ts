import { useQuery } from "@tanstack/react-query";

import { api } from "./api.ts";
import { STALE } from "./queries.ts";

/**
 * Permission matrix copy for the roles editor, grouped by module, with what each grant allows in plain words. New
 * modules add their rows here when they ship permissions (the API catalog is the authority; unknown grants still
 * display, with their raw name).
 */
export interface PermissionInfo {
  readonly permission: string;
  readonly label: string;
  readonly allows: string;
}

export const PERMISSION_GROUPS: readonly { module: string; items: readonly PermissionInfo[] }[] = [
  {
    module: "Business and people",
    items: [
      {
        permission: "tenancy:read",
        label: "View business",
        allows: "See branches, locations, people and roles.",
      },
      {
        permission: "tenancy:manage",
        label: "Manage business",
        allows:
          "Invite people, change their roles and edit branches, locations and the business profile.",
      },
    ],
  },
  {
    module: "Products",
    items: [
      {
        permission: "catalog:read",
        label: "View products",
        allows: "See products, variants, barcodes, categories and tags.",
      },
      {
        permission: "catalog:write",
        label: "Edit products",
        allows: "Create and change products, import spreadsheets, archive and restore.",
      },
    ],
  },
  {
    module: "Sales",
    items: [
      { permission: "sales:read", label: "View sales", allows: "See sales, shifts and Z-reports." },
      {
        permission: "sales:return",
        label: "Take returns",
        allows: "Refund sold items at the till.",
      },
      { permission: "sales:void", label: "Void sales", allows: "Void a recent sale at the till." },
    ],
  },
  {
    module: "Reports",
    items: [
      {
        permission: "reporting:read",
        label: "View reports",
        allows: "See sales, product, payment and tax reports and download them.",
      },
      {
        permission: "reporting:manage",
        label: "Rebuild reports",
        allows: "Recompute report totals for a period from the stored records.",
      },
    ],
  },
  {
    module: "Terminals",
    items: [
      {
        permission: "devices:read",
        label: "View terminals",
        allows: "See terminals and when they were last online.",
      },
      {
        permission: "devices:manage",
        label: "Manage terminals",
        allows: "Add, rename, move, suspend, revoke or blacklist terminals.",
      },
    ],
  },
  {
    module: "Branding",
    items: [
      {
        permission: "theming:read",
        label: "View branding",
        allows: "See the theme and receipt layout.",
      },
      {
        permission: "theming:write",
        label: "Edit branding",
        allows: "Change colours, fonts and the receipt, and publish them to every terminal.",
      },
    ],
  },
  {
    module: "Stock",
    items: [
      {
        permission: "inventory:read",
        label: "View stock",
        allows: "See stock on hand, batches, low stock and expiry.",
      },
      {
        permission: "inventory:receive",
        label: "Receive stock",
        allows: "Record deliveries with cost, lot and expiry.",
      },
      {
        permission: "inventory:adjust",
        label: "Adjust stock",
        allows: "Correct stock for damage, loss or counts. Large adjustments may need approval.",
      },
      {
        permission: "inventory:write",
        label: "Edit stock settings",
        allows: "Set low-stock minimums and batch sale prices.",
      },
    ],
  },
  {
    module: "Purchasing",
    items: [
      {
        permission: "procurement:read",
        label: "View purchasing",
        allows: "See suppliers, purchase orders and stock transfers.",
      },
      {
        permission: "procurement:write",
        label: "Edit purchasing",
        allows:
          "Manage suppliers, create and send purchase orders, request and dispatch transfers, cancel and close them.",
      },
      {
        permission: "procurement:receive",
        label: "Receive goods",
        allows: "Record goods received against purchase orders and transfers.",
      },
    ],
  },
  {
    module: "Orders",
    items: [
      {
        permission: "orders:read",
        label: "View orders",
        allows: "See quotes, customer orders, layaways and their payments.",
      },
      {
        permission: "orders:write",
        label: "Edit orders",
        allows:
          "Create and send quotes, create orders, confirm them, take deposits and change order settings.",
      },
      {
        permission: "orders:fulfil",
        label: "Fulfil orders",
        allows: "Move orders through picking, packing and ready, and complete them.",
      },
      {
        permission: "orders:refund",
        label: "Refund orders",
        allows: "Cancel orders that return money to the customer.",
      },
    ],
  },
  {
    module: "Support",
    items: [
      {
        permission: "support:read",
        label: "View support",
        allows: "See your support tickets and replies.",
      },
      {
        permission: "support:create",
        label: "Ask for support",
        allows: "Open tickets, reply, and mark them solved or reopen them.",
      },
    ],
  },
  {
    module: "Stock counts",
    items: [
      {
        permission: "counts:read",
        label: "View stock counts",
        allows: "See counts, scan totals, expected quantities (unless blind) and variances.",
      },
      {
        permission: "counts:write",
        label: "Run stock counts",
        allows:
          "Start, count, request recounts, close and cancel counts. Nothing is posted to stock.",
      },
      {
        permission: "counts:approve",
        label: "Approve count variances",
        allows:
          "Approve a reviewed count. Its variances post to stock and reveal blind expected quantities.",
      },
    ],
  },
  {
    module: "Stock gaps",
    items: [
      {
        permission: "gaps:read",
        label: "View stock gaps",
        allows: "See gap cases, their tasks and the evidence around them.",
      },
      {
        permission: "gaps:write",
        label: "Work stock gaps",
        allows:
          "Create cases from a count, move them to investigating, assign people and manage tasks.",
      },
      {
        permission: "gaps:resolve",
        label: "Resolve stock gaps",
        allows:
          "Close a case with a resolution. Finding misplaced stock adds it to the stock ledger.",
      },
    ],
  },
  {
    module: "Expiry",
    items: [
      {
        permission: "expiry:read",
        label: "View expiry",
        allows: "See batches that expire soon, their value and the FEFO compliance report.",
      },
      {
        permission: "expiry:writeoff",
        label: "Write off and markdown",
        allows: "Write off stock expiring within a week and record markdown drafts.",
      },
    ],
  },
  {
    module: "Pricing",
    items: [
      {
        permission: "pricing:read",
        label: "View pricing",
        allows: "See price lists, tax regions, fees and promotions.",
      },
      {
        permission: "pricing:write",
        label: "Edit pricing",
        allows: "Change prices, tax, fees and promotions, and publish promotions.",
      },
    ],
  },
  {
    module: "Customers",
    items: [
      {
        permission: "customers:read",
        label: "View customers",
        allows: "Find customers and see their profile.",
      },
      {
        permission: "customers:view_pii",
        label: "See contact details in AI tools",
        allows:
          "Show full phone numbers and emails to connected AI assistants; others see them masked.",
      },
      {
        permission: "customers:write",
        label: "Edit customers",
        allows: "Create customers, change their details, groups and consent.",
      },
      {
        permission: "customers:export",
        label: "Export customer data",
        allows: "Download a customer's data on request. Each export is recorded.",
      },
      {
        permission: "customers:merge",
        label: "Merge customers",
        allows: "Join two customer records into one, with their points.",
      },
      {
        permission: "customers:erase",
        label: "Erase customers",
        allows: "Permanently remove a customer's personal data on request.",
      },
    ],
  },
  {
    module: "Loyalty",
    items: [
      {
        permission: "loyalty:read",
        label: "View loyalty",
        allows: "See points, tiers, rules and flagged redemptions.",
      },
      {
        permission: "loyalty:write",
        label: "Set up loyalty",
        allows: "Change the loyalty settings, tiers and earn rules.",
      },
      {
        permission: "loyalty:redeem",
        label: "Redeem points",
        allows: "Pay with a customer's points at the till.",
      },
      {
        permission: "loyalty:adjust",
        label: "Correct points",
        allows: "Add or remove points by hand and resolve flagged redemptions.",
      },
    ],
  },
  {
    module: "Billing",
    items: [
      {
        permission: "billing:view",
        label: "View plan",
        allows: "See the current plan and subscription status.",
      },
      {
        permission: "billing:manage",
        label: "Manage plan",
        allows: "Change the plan and payment details.",
      },
    ],
  },
  {
    module: "Audit log",
    items: [
      {
        permission: "audit:read",
        label: "View audit log",
        allows: "See who changed what, with before and after.",
      },
      {
        permission: "audit:export",
        label: "Export audit log",
        allows: "Download the audit log as CSV. Each export is itself recorded.",
      },
    ],
  },
];

export const KNOWN_PERMISSIONS = new Set(
  PERMISSION_GROUPS.flatMap((g) => g.items.map((i) => i.permission)),
);

/** Grants added and removed between two sets, for the "review before save" summary. Pure. */
export function diffGrants(
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
): { added: string[]; removed: string[] } {
  return {
    added: [...after].filter((p) => !before.has(p)).sort(),
    removed: [...before].filter((p) => !after.has(p)).sort(),
  };
}

export const permissionKeys = {
  mine: (t: string) => [t, "permissions", "me"] as const,
};

/**
 * Permissions the caller holds in this tenant, as a hint for hiding controls. One request per tenant, cached for the
 * page's life. The server authorizes every route itself, so this never grants anything.
 */
export function useHeldPermissions(t: string) {
  return useQuery(heldPermissionsQuery(t));
}

/** Query options behind {@link useHeldPermissions}; plain data so it is testable without React. */
export function heldPermissionsQuery(t: string) {
  return {
    queryKey: permissionKeys.mine(t),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<{ permissions: string[] }>("GET", "/v1/tenancy/me/permissions", { signal }),
    staleTime: STALE.reference,
    select: (d: { permissions: string[] }): ReadonlySet<string> => new Set(d.permissions),
  };
}

/**
 * Whether a control gated by `permission` should show. While the permissions are unknown (loading or the fetch failed)
 * it shows: the server answers 404 to a caller without the grant, and the page keeps its inline message.
 */
export function mayShow(held: ReadonlySet<string> | undefined, permission: string): boolean {
  return held === undefined || held.has(permission);
}
