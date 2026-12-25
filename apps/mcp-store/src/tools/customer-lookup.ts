import { DomainError } from "@wise-biz/errors";
import { defineTool } from "@wise-biz/mcp-core";
import { ContactLookupResult, LookupInput } from "@wise-biz/module-customers";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

const API_PATH = "/internal/mcp/customer-lookup";
const TIMEOUT_MS = 3000;

/**
 * Contact details are encrypted and only the API holds the key, so the API does the lookup with the caller's own
 * token and masks there. Anything but a well-formed 200 is a failed call, never "no customer".
 */
export const customerLookup = (apiUrl: string) =>
  defineTool({
    name: "customer_lookup",
    description:
      "Find one customer by exact phone number or email address (give exactly one). Phone and email come back " +
      "masked unless you hold customers:view_pii. customer is null when nobody matches.",
    permission: "customers:read",
    input: LookupInput,
    prepare: async (query, principal) => {
      const res = await fetch(new URL(API_PATH, apiUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${principal.bearerToken ?? ""}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(query),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 422) {
        throw new DomainError("VALIDATION_FAILED", "Invalid phone number or email address");
      }
      if (!res.ok) throw new Error(`customer lookup: the API answered ${String(res.status)}`);
      return ContactLookupResult.parse(await res.json());
    },
    // The call happened above, outside the transaction; this one only carries the audit row.
    run: (_query, { prepared }: ToolContext<TxHandle>) => Promise.resolve(prepared),
  });
