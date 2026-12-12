import { appendAudit, appendOutbox } from "@wise-biz/db";

import { notFound } from "./shared.ts";
import { receiveTransferCommand } from "./transfers.ts";

import type { ProcurementDeps } from "../port.ts";
import type { ReceiveTransferCommand } from "@wise-biz/contracts";
import type { TxHandle } from "@wise-biz/db";

/** What a till command needs from sync's verified terminal (structural, so modules never import each other). */
export interface TerminalReceiveContext {
  readonly tenantId: string;
  readonly terminalId: string;
  readonly branchId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
}

/** Tenancy owns operators and locations; the composition root answers in the caller's tenant transaction. */
export interface TerminalReceivePorts extends ProcurementDeps {
  readonly operators: {
    /** False for an unknown or inactive membership; conditional grants never count (they cannot be checked offline). */
    can(tx: TxHandle, tenantId: string, userId: string, permission: string): Promise<boolean>;
  };
  /** The branch a location belongs to, or null when there is none. */
  locationBranch(tx: TxHandle, tenantId: string, locationId: string): Promise<string | null>;
}

/**
 * A dispatched transfer received at the till. The operator needs procurement:receive and the transfer must be bound
 * for a location of the terminal's branch; anything else is 404 (AGENTS.md rule 7). The device is the audit actor.
 * A re-sent command is answered by sync's own replay; a second receive is a version conflict.
 */
export async function receiveTransferFromTerminal(
  tx: TxHandle,
  ports: TerminalReceivePorts,
  t: TerminalReceiveContext,
  cmd: ReceiveTransferCommand,
): Promise<{ body: unknown; replayed: boolean }> {
  if (!(await ports.operators.can(tx, t.tenantId, cmd.operatorId, "procurement:receive")))
    notFound();
  const r0 = await tx.query<{ to_location_id: string }>(
    "select to_location_id from procurement.transfers where tenant_id = $1 and id = $2",
    [t.tenantId, cmd.transferId],
  );
  const to = r0.rows[0]?.to_location_id;
  if (to === undefined) return notFound();
  if ((await ports.locationBranch(tx, t.tenantId, to)) !== t.branchId) notFound();

  const r = await receiveTransferCommand(
    tx,
    {
      tenant: { tenantId: t.tenantId, userId: t.terminalId, requestId: t.requestId },
      userId: t.terminalId,
      requestId: t.requestId,
      now: t.now,
      ids: t.ids,
    },
    cmd.transferId,
    { version: cmd.version, lines: cmd.lines },
    ports,
  );
  await appendAudit(
    tx,
    r.audit.map((a) => ({
      ...a,
      // The device is the actor; the person who counted the goods in is kept with the change.
      after: { ...(a.after as object | undefined), operatorId: cmd.operatorId },
      actorType: "device",
      actorId: t.terminalId,
      deviceId: t.terminalId,
      requestId: t.requestId,
    })),
  );
  // Events built for a user carry the terminal as a user; the till is the device actor, as in sales and orders.
  const actor = { type: "device", id: t.terminalId };
  await appendOutbox(
    tx,
    (r.events ?? []).map((e) => ({ ...e, payload: { ...(e.payload as object), actor } })),
  );
  return { body: r.body, replayed: false };
}
