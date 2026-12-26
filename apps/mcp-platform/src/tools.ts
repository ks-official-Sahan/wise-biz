import { DomainError } from "@wise-biz/errors";
import { definePlatformTool } from "@wise-biz/mcp-core";
import { listTenantGrants, readTenantPlan } from "@wise-biz/module-billing";
import { readTenant } from "@wise-biz/module-tenancy";
import { z } from "zod";

import type { TxHandle } from "@wise-biz/db";

export const scopeTo = (tx: TxHandle, tenantId: string) =>
  tx.query("select set_config('app.tenant_id', $1, true)", [tenantId]);

const lookupTenant = definePlatformTool({
  name: "lookup_tenant",
  description:
    "Look up one business by its id: name, status, plan, subscription status, trial end and entitlement grants.",
  input: z.object({ tenantId: z.uuidv7() }),
  auditFields: ({ tenantId }) => ({ tenantId }),
  async run({ tenantId }, { tx }: { tx: TxHandle }) {
    // The role reads one business at a time: the one this transaction is scoped to.
    await scopeTo(tx, tenantId);
    const tenant = await readTenant(tx, tenantId);
    if (tenant === null) throw new DomainError("NOT_FOUND", "Not found");
    const plan = await readTenantPlan(tx, tenantId);
    const grants = await listTenantGrants(tx, tenantId);
    return { tenantId, name: tenant.name, tenantStatus: tenant.status, ...plan, grants };
  },
});

export const platformTools = [lookupTenant];
export const TOOL_RATE_LIMIT = { limit: 30, windowMs: 60_000 };
