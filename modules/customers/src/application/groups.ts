import { GroupUpsertedV1 } from "../events.ts";

import { conflict, customersEvent, notFound, uniqueViolation } from "./shared.ts";

import type { CreateGroupSchema, PatchGroupSchema } from "../schemas.ts";
import type { TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";
import type { z } from "zod";

interface GroupRow {
  id: string;
  name: string;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
const COLS = "id, name, archived_at, created_at, updated_at";
const toGroup = (r: GroupRow) => ({
  id: r.id,
  name: r.name,
  archivedAt: r.archived_at?.toISOString() ?? null,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});
const DUP = "A group with this name already exists";

/** PK (tenant_id, id) prefix; groups are few per tenant, capped at 500. */
export async function listGroups(tx: TxHandle, tenantId: string) {
  const r = await tx.query<GroupRow>(
    `select ${COLS} from customers.groups where tenant_id = $1 order by lower(name), id limit 500`,
    [tenantId],
  );
  return { items: r.rows.map(toGroup) };
}

const result = (
  ctx: CommandContext,
  g: GroupRow,
  status: 200 | 201,
  action: string,
): CommandResult => ({
  status,
  body: toGroup(g),
  audit: [
    {
      action,
      entity: "customers.group",
      entityId: g.id,
      after: { archived: g.archived_at !== null },
    },
  ],
  events: [
    customersEvent(GroupUpsertedV1, ctx, `group/${g.id}`, {
      groupId: g.id,
      archived: g.archived_at !== null,
    }),
  ],
});

export async function createGroupCommand(
  tx: TxHandle,
  ctx: CommandContext,
  b: z.infer<typeof CreateGroupSchema>,
): Promise<CommandResult> {
  try {
    const r = await tx.query<GroupRow>(
      `insert into customers.groups (tenant_id, id, name, created_at, updated_at) values ($1, $2, $3, $4, $4)
       returning ${COLS}`,
      [ctx.tenant.tenantId, ctx.ids.uuidv7(), b.name, ctx.now],
    );
    return result(ctx, r.rows[0] ?? notFound(), 201, "customers.group.created");
  } catch (e) {
    if (uniqueViolation(e) !== undefined) throw conflict(DUP);
    throw e;
  }
}

export async function patchGroupCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  b: z.infer<typeof PatchGroupSchema>,
): Promise<CommandResult> {
  try {
    const r = await tx.query<GroupRow>(
      `update customers.groups set name = coalesce($3, name),
         archived_at = case when $4::boolean is null then archived_at when $4::boolean then coalesce(archived_at, $5::timestamptz) end,
         updated_at = $5
       where tenant_id = $1 and id = $2 returning ${COLS}`,
      [ctx.tenant.tenantId, id, b.name ?? null, b.archived ?? null, ctx.now],
    );
    return result(ctx, r.rows[0] ?? notFound(), 200, "customers.group.updated");
  } catch (e) {
    if (uniqueViolation(e) !== undefined) throw conflict(DUP);
    throw e;
  }
}
