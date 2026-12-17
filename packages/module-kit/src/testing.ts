import type { EntitlementPort } from "./types.ts";

/** Test double: every flag on, no limits, never suspended. Never wire into a real app. */
export const openEntitlements: EntitlementPort = {
  isEnabled: () => Promise.resolve(true),
  limit: () => Promise.resolve(null),
  plansWith: () => Promise.resolve([]),
  suspended: () => Promise.resolve(false),
};
