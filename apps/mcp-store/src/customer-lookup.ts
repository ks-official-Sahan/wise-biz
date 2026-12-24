import { defineTool } from "@wise-biz/mcp-core";
import { LookupInput } from "@wise-biz/module-customers";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";
import type { createCustomerContactLookup } from "@wise-biz/module-customers";

export type CustomerContactLookup = ReturnType<typeof createCustomerContactLookup>;

export const customerLookup = (lookup: CustomerContactLookup) =>
  defineTool({
    name: "customer_lookup",
    description:
      "Find one customer by exact phone number or email address (give exactly one). Phone and email come back " +
      "masked unless you hold customers:view_pii. customer is null when nobody matches.",
    permission: "customers:read",
    input: LookupInput,
    run: async (query, { principal, tx, can }: ToolContext<TxHandle>) => {
      // Customers belong to the whole business: a branch-limited member needs the permission in one of their branches.
      const reveal =
        principal.branchScope === "all"
          ? can("customers:view_pii", {})
          : principal.branchScope.some((branchId) => can("customers:view_pii", { branchId }));
      return { customer: await lookup(tx, principal.tenantId, query, reveal) };
    },
  });
