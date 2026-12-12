import { nameOf, reasonOf } from "../../counts/model/counts.ts";
import { fromQty4, toQty4 } from "../../sell/model/qty.ts";

import type { OutboxTx, Queryable } from "@wise-biz/sync";

export const RECEIVE_PERMISSION = "procurement:receive";

export interface TransferLine {
  readonly line: number;
  readonly variantId: string;
  readonly dispatchedQty: string;
}

/** What this till did about a transfer: waiting to send, sent, or refused with the server's reason. */
export type Receipt =
  { readonly state: "pending" | "sent" } | { readonly state: "refused"; readonly reason?: string };

/** A transfer dispatched to one of this branch's locations, from the `transfers` dataset. */
export interface IncomingTransfer {
  readonly transferId: string;
  readonly transferNo: number;
  /** The version the receive is checked against. */
  readonly version: number;
  readonly fromLocationId: string;
  readonly toLocationId: string;
  readonly lines: readonly (TransferLine & { readonly name: string })[];
  readonly receipt: Receipt | undefined;
}

export interface ReceiveDeps {
  readonly transaction: <T>(fn: (tx: OutboxTx) => Promise<T>) => Promise<T>;
  readonly now: () => number;
  readonly operatorId: string;
}

export class ReceiveError extends Error {
  override readonly name = "ReceiveError";
  readonly code: "gone" | "already" | "qty";
  constructor(code: ReceiveError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

type Payload = Omit<IncomingTransfer, "lines" | "receipt"> & { lines: readonly TransferLine[] };

const isPayload = (x: unknown): x is Payload => {
  if (typeof x !== "object" || x === null) return false;
  const t = x as Record<string, unknown>;
  return (
    typeof t.transferId === "string" &&
    typeof t.transferNo === "number" &&
    typeof t.version === "number" &&
    typeof t.fromLocationId === "string" &&
    typeof t.toLocationId === "string" &&
    Array.isArray(t.lines) &&
    t.lines.every((l: unknown) => {
      const r = l as Record<string, unknown> | null;
      return (
        r !== null &&
        typeof r.line === "number" &&
        typeof r.variantId === "string" &&
        typeof r.dispatchedQty === "string"
      );
    })
  );
};

const parse = (payload: string): Payload | undefined => {
  const x: unknown = JSON.parse(payload);
  return isPayload(x) ? x : undefined;
};

const receiptOf = (status: string | null, ack: string | null): Receipt | undefined => {
  if (status === null) return undefined;
  if (status === "rejected") {
    const reason = reasonOf(ack);
    return reason === undefined ? { state: "refused" } : { state: "refused", reason };
  }
  return { state: status === "pending" ? "pending" : "sent" };
};

/**
 * Transfers on their way to this branch, oldest number first, with item names and what this till did about each. Two
 * queries whatever the count. A malformed row is skipped, not fatal. Acked outbox rows are pruned later, so a receipt
 * row without its outbox row reads as sent.
 */
export async function incomingTransfers(db: Queryable): Promise<IncomingTransfer[]> {
  const rows = await db.all<{
    payload: string;
    seq: number | null;
    status: string | null;
    ack: string | null;
  }>(
    `SELECT e.payload, r.seq, o.status, o.ack
       FROM entities e
       LEFT JOIN local_transfer_receipts r ON r.transfer_id = e.entity_id
       LEFT JOIN device_outbox o ON o.seq = r.seq
      WHERE e.dataset = 'transfers' AND e.entity = 'transfer'`,
  );
  const parsed = rows.flatMap((r) => {
    const t = parse(r.payload);
    if (t === undefined) return [];
    const receipt =
      r.seq === null ? undefined : (receiptOf(r.status, r.ack) ?? { state: "sent" as const });
    return [{ t, receipt }];
  });
  const variantIds = [...new Set(parsed.flatMap((p) => p.t.lines.map((l) => l.variantId)))];
  const names = new Map<string, string>();
  if (variantIds.length > 0) {
    const vs = await db.all<{ entity_id: string; payload: string }>(
      `SELECT entity_id, payload FROM entities
        WHERE dataset = 'catalog' AND entity = 'variant' AND entity_id IN (${variantIds.map(() => "?").join(",")})`,
      variantIds,
    );
    for (const v of vs) names.set(v.entity_id, nameOf(v.payload, "Unknown item"));
  }
  return parsed
    .map(({ t, receipt }) => ({
      ...t,
      lines: t.lines.map((l) => ({ ...l, name: names.get(l.variantId) ?? "Unknown item" })),
      receipt,
    }))
    .sort((a, b) => a.transferNo - b.transferNo);
}

/**
 * Queues the receipt of a whole transfer as one `receive_transfer` command, and marks it here in the same local
 * transaction so it cannot be received twice while offline. A refused receipt may be sent again. Tolerance for an
 * over-receipt is the server's to judge; its refusal shows with the reason.
 */
export async function receiveTransfer(
  deps: ReceiveDeps,
  o: { transferId: string; received: Readonly<Record<number, string>> },
): Promise<void> {
  await deps.transaction(async (tx) => {
    const e = await tx.get<{ payload: string }>(
      "SELECT payload FROM entities WHERE dataset = 'transfers' AND entity = 'transfer' AND entity_id = ?",
      [o.transferId],
    );
    const t = e === undefined ? undefined : parse(e.payload);
    if (t === undefined) throw new ReceiveError("gone", "This transfer is no longer waiting here.");
    const prior = await tx.get<{ status: string | null }>(
      `SELECT o.status FROM local_transfer_receipts r LEFT JOIN device_outbox o ON o.seq = r.seq
        WHERE r.transfer_id = ?`,
      [o.transferId],
    );
    if (prior !== undefined && prior.status !== "rejected") {
      throw new ReceiveError("already", "This transfer is already received on this till.");
    }
    const lines = t.lines.map((l) => {
      const q4 = toQty4((o.received[l.line] ?? "").trim());
      if (q4 === undefined) {
        throw new ReceiveError("qty", `Enter the quantity received for line ${String(l.line)}.`);
      }
      return { line: l.line, receivedQty: fromQty4(q4) };
    });
    const { seq } = await tx.enqueue("receive_transfer", {
      transferId: t.transferId,
      operatorId: deps.operatorId,
      version: t.version,
      lines,
    });
    await tx.run(
      "INSERT OR REPLACE INTO local_transfer_receipts (transfer_id, seq, created_at) VALUES (?, ?, ?)",
      [t.transferId, seq, deps.now()],
    );
  });
}

/** The line a scan of this item counts on: the first of its lines still short, else its first line. */
export function scanLine(
  lines: readonly TransferLine[],
  received: Readonly<Record<number, string>>,
  variantId: string,
): number | undefined {
  const mine = lines.filter((l) => l.variantId === variantId);
  const short = mine.find(
    (l) => (toQty4(received[l.line] ?? "0") ?? 0) < (toQty4(l.dispatchedQty) ?? 0),
  );
  return (short ?? mine[0])?.line;
}

/** Received quantity text per transfer line number. */
export type Received = Readonly<Record<number, string>>;

/** The last edit of a line field: its value before the edit and when the edit happened. */
export interface LineEdit {
  readonly line: number;
  readonly prev: string | undefined;
  readonly at: number;
}

/**
 * The quantities a wedge scan should start from. The burst's first key lands in a focused line field before the scan is
 * recognised; an edit at or after `burstAt` is that key, so that line goes back to its earlier value.
 */
export function undoLeak(
  received: Received,
  edit: LineEdit,
  burstAt: number | undefined,
): Received {
  if (burstAt === undefined || edit.at < burstAt) return received;
  const rest = Object.fromEntries(
    Object.entries(received).filter(([k]) => Number(k) !== edit.line),
  );
  return edit.prev === undefined ? rest : { ...rest, [edit.line]: edit.prev };
}
