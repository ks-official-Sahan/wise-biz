/** Every feature key a plan or grant may carry. Flags and limits share one namespace (docs/features/subscriptions.md). */
export const FEATURE_KEYS = [
  "branches.max",
  "terminals.max",
  "users.max",
  "inventory.batches",
  "inventory.transfers",
  "loyalty",
  "storefront",
  "analytics.advanced",
  "insights.ai",
  "mcp.store",
  "integrations.accounting",
  "api.public",
  "sso",
  "exports.max_rows",
  "branding.custom_fonts",
] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];

/** A limit is a count or the distinct value "unlimited" (never a big number). */
export type Limit = number | "unlimited";

export type SubscriptionStatus =
  "trialing" | "active" | "past_due" | "grace" | "suspended" | "canceled";

export interface PlanFeature {
  key: string;
  enabled: boolean;
  limit?: Limit | undefined;
}

export interface Grant extends PlanFeature {
  /** Epoch ms, inclusive. */
  startsAt: number;
  /** Epoch ms, exclusive. null = never expires. */
  endsAt: number | null;
}

export interface Entitlement {
  enabled: boolean;
  limit?: Limit;
}

/** none: no subscription; growth_frozen: grace; suspended: suspended or canceled. */
export type EntitlementState = "normal" | "growth_frozen" | "suspended" | "none";

export interface ResolvedEntitlements {
  state: EntitlementState;
  features: ReadonlyMap<string, Entitlement>;
}

export interface ResolveInput {
  planFeatures: readonly PlanFeature[];
  grants: readonly Grant[];
  /** null = the tenant has no subscription. */
  status: SubscriptionStatus | null;
  now: number;
}

/** Stays on while suspended: the Store MCP server still reads (its writes are refused like the console's). */
const READABLE_WHEN_SUSPENDED = "mcp.store";

const entry = (f: PlanFeature, enabled = f.enabled): Entitlement =>
  f.limit === undefined ? { enabled } : { enabled, limit: f.limit };

/**
 * Plan features overlaid by grants active at `now` (grants win per key; when several are active the latest start
 * wins), then narrowed by subscription status. Pure: no clock, no IO.
 */
export function resolveEntitlements(input: ResolveInput): ResolvedEntitlements {
  const { now } = input;
  const merged = new Map<string, Entitlement>();
  for (const f of input.planFeatures) merged.set(f.key, entry(f));

  const active = input.grants
    .filter((g) => g.startsAt <= now && (g.endsAt === null || now < g.endsAt))
    .sort((a, b) => a.startsAt - b.startsAt);
  for (const g of active) merged.set(g.key, entry(g));

  switch (input.status) {
    case null:
    case "suspended":
    case "canceled": {
      const off = new Map<string, Entitlement>();
      for (const [k, v] of merged) {
        const kept = input.status === "suspended" && k === READABLE_WHEN_SUSPENDED;
        off.set(k, kept ? v : { ...v, enabled: false });
      }
      return { state: input.status === null ? "none" : "suspended", features: off };
    }
    case "grace":
      return { state: "growth_frozen", features: merged };
    default:
      return { state: "normal", features: merged };
  }
}
