import { appendAudit } from "@wise-biz/db";

import { scanCountCommand } from "./counts.ts";
import { notFound } from "./shared.ts";

import type { CountScansCommand } from "@wise-biz/contracts";
import type { TxHandle } from "@wise-biz/db";

/** What a till command needs from sync's verified terminal (structural, so modules never import each other). */
export interface TerminalCountContext {
  readonly tenantId: string;
  readonly terminalId: string;
  readonly branchId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
}

/** Tenancy owns operators and locations; the composition root answers in the caller's tenant transaction. */
export interface TerminalCountPorts {
  readonly operators: {
    /** False for an unknown or inactive membership; conditional grants never count (they cannot be checked offline). */
    can(tx: TxHandle, tenantId: string, userId: string, permission: string): Promise<boolean>;
  };
  /** The branch a location belongs to, or null when there is none. */
  locationBranch(tx: TxHandle, tenantId: string, locationId: string): Promise<string | null>;
}

/**
 * Scans counted at the till. The operator needs counts:write and the count must sit at a location of the terminal's
 * branch; anything else is 404 (AGENTS.md rule 7). The device id is the verified terminal, never the body's.
 * Replayed means nothing new was written: every scan id was already stored for this count.
 */
export async function scanCountFromTerminal(
  tx: TxHandle,
  ports: TerminalCountPorts,
  t: TerminalCountContext,
  cmd: CountScansCommand,
): Promise<{ body: { accepted: number; duplicates: number }; replayed: boolean }> {
  if (!(await ports.operators.can(tx, t.tenantId, cmd.operatorId, "counts:write"))) notFound();
  const loc = await tx.query<{ location_id: string }>(
    "select location_id from inventory.stock_counts where tenant_id = $1 and id = $2",
    [t.tenantId, cmd.countId],
  );
  const locationId = loc.rows[0]?.location_id;
  if (locationId === undefined) return notFound();
  if ((await ports.locationBranch(tx, t.tenantId, locationId)) !== t.branchId) notFound();

  const r = await scanCountCommand(
    tx,
    {
      tenant: { tenantId: t.tenantId, userId: t.terminalId, requestId: t.requestId },
      userId: t.terminalId,
      requestId: t.requestId,
      now: t.now,
      ids: t.ids,
    },
    cmd.countId,
    { deviceId: t.terminalId, scans: cmd.scans },
  );
  const body = r.body as { accepted: number; duplicates: number };
  if (body.accepted === 0) return { body, replayed: true };
  await appendAudit(
    tx,
    r.audit.map((a) => ({
      ...a,
      actorType: "device",
      actorId: t.terminalId,
      deviceId: t.terminalId,
      requestId: t.requestId,
    })),
  );
  return { body, replayed: false };
}
