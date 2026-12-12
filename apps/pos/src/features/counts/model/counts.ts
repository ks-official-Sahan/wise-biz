import { fromQty4, toQty4 } from "../../sell/model/qty.ts";

import type { OutboxTx, Queryable } from "@wise-biz/sync";

export const COUNT_PERMISSION = "counts:write";

/** An open stock count at one of this branch's locations, from the `counts` dataset. */
export interface OpenCount {
  readonly countId: string;
  readonly locationId: string;
  readonly kind: "full" | "cycle";
  /** Blind counts never show the expected quantity; the till never has it anyway. */
  readonly blind: boolean;
  /** Cycle scope; null for a full count. */
  readonly variantIds: readonly string[] | null;
}

export interface CountDeps {
  readonly transaction: <T>(fn: (tx: OutboxTx) => Promise<T>) => Promise<T>;
  readonly now: () => number;
  readonly newId: () => string;
  readonly operatorId: string;
}

export class CountError extends Error {
  override readonly name = "CountError";
  readonly code: "closed" | "qty" | "unknown_variant" | "batch" | "out_of_scope";
  constructor(code: CountError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

const isOpenCount = (x: unknown): x is OpenCount => {
  if (typeof x !== "object" || x === null) return false;
  const c = x as Record<string, unknown>;
  return (
    typeof c.countId === "string" &&
    typeof c.locationId === "string" &&
    (c.kind === "full" || c.kind === "cycle") &&
    typeof c.blind === "boolean" &&
    (c.variantIds === null ||
      (Array.isArray(c.variantIds) && c.variantIds.every((v) => typeof v === "string")))
  );
};

const parseCount = (payload: string): OpenCount | undefined => {
  const x: unknown = JSON.parse(payload);
  return isOpenCount(x) ? x : undefined;
};

/** Open counts this till can scan into; a malformed row is skipped, not fatal. */
export async function openCounts(db: Queryable): Promise<OpenCount[]> {
  const rows = await db.all<{ payload: string }>(
    "SELECT payload FROM entities WHERE dataset = 'counts' AND entity = 'count' ORDER BY entity_id",
  );
  return rows.flatMap((r) => parseCount(r.payload) ?? []);
}

/**
 * Records one scan and queues it as its own `count_scans` command, in one local transaction. One scan per command: the
 * server refuses a whole command when any scan in it is invalid, so a single bad scan never takes good ones with it.
 * Checks the server would refuse anyway run here first, so the operator hears at the shelf, not after sync.
 */
export async function recordScan(
  deps: CountDeps,
  o: { countId: string; variantId: string; qty: string },
): Promise<{ scanId: string }> {
  const q4 = toQty4(o.qty.trim());
  if (q4 === undefined || q4 === 0) throw new CountError("qty", "Enter a quantity above zero.");
  return deps.transaction(async (tx) => {
    const c = await tx.get<{ payload: string }>(
      "SELECT payload FROM entities WHERE dataset = 'counts' AND entity = 'count' AND entity_id = ?",
      [o.countId],
    );
    const count = c === undefined ? undefined : parseCount(c.payload);
    if (count === undefined) throw new CountError("closed", "This count is no longer open.");
    const v = await tx.get<{ payload: string }>(
      "SELECT payload FROM entities WHERE dataset = 'catalog' AND entity = 'variant' AND entity_id = ?",
      [o.variantId],
    );
    if (v === undefined) throw new CountError("unknown_variant", "That item is not on this till.");
    // shortcut: the till has no batch list, so batch-tracked items are counted in the console; add a batch picker when
    // batches sync to tills.
    if ((JSON.parse(v.payload) as { tracksBatches?: boolean }).tracksBatches === true) {
      throw new CountError("batch", "This item is tracked by batch. Count it in the console.");
    }
    if (count.variantIds !== null && !count.variantIds.includes(o.variantId)) {
      throw new CountError("out_of_scope", "This item is not in this cycle count.");
    }
    const at = deps.now();
    const scanId = deps.newId();
    const qty = fromQty4(q4);
    const { seq } = await tx.enqueue("count_scans", {
      countId: o.countId,
      operatorId: deps.operatorId,
      scans: [
        {
          id: scanId,
          variantId: o.variantId,
          batchId: null,
          qty,
          scannedAt: new Date(at).toISOString(),
        },
      ],
    });
    // shortcut: rows stay after the count closes (a few KB per count), prune them when a till keeps months of counts.
    await tx.run(
      "INSERT INTO local_count_scans (id, count_id, variant_id, qty, seq, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      [scanId, o.countId, o.variantId, qty, seq, at],
    );
    return { scanId };
  });
}

export interface TallyLine {
  readonly variantId: string;
  readonly name: string;
  /** Sum of the scans not refused, as quantity text. */
  readonly qty: string;
  /** Scans still waiting to reach the server. */
  readonly pending: number;
  /** Scans the server refused, and the last reason it gave. */
  readonly refused: number;
  readonly reason?: string;
}

interface ScanRow {
  readonly variant_id: string;
  readonly qty: string;
  readonly status: string | null;
  readonly ack: string | null;
  readonly payload: string | null;
}

export const nameOf = (payload: string | null, fallback: string): string => {
  if (payload === null) return fallback;
  const v = JSON.parse(payload) as { productName?: string; name?: string };
  return v.name === undefined || v.name === v.productName
    ? (v.productName ?? fallback)
    : `${v.productName ?? ""} ${v.name}`.trim();
};

export const reasonOf = (ack: string | null): string | undefined => {
  if (ack === null) return undefined;
  return (JSON.parse(ack) as { error?: { message?: string } }).error?.message;
};

/** What this till has counted so far, newest item first. Acked outbox rows are pruned later, so a missing row = sent. */
export async function countTally(db: Queryable, countId: string): Promise<TallyLine[]> {
  const rows = await db.all<ScanRow>(
    `SELECT s.variant_id, s.qty, o.status, o.ack, e.payload
       FROM local_count_scans s
       LEFT JOIN device_outbox o ON o.seq = s.seq
       LEFT JOIN entities e ON e.dataset = 'catalog' AND e.entity = 'variant' AND e.entity_id = s.variant_id
      WHERE s.count_id = ?
      ORDER BY s.created_at DESC`,
    [countId],
  );
  const lines = new Map<
    string,
    { name: string; q4: number; pending: number; refused: number; reason?: string | undefined }
  >();
  for (const r of rows) {
    const l = lines.get(r.variant_id) ?? {
      name: nameOf(r.payload, "Unknown item"),
      q4: 0,
      pending: 0,
      refused: 0,
    };
    if (r.status === "rejected") {
      l.refused++;
      l.reason ??= reasonOf(r.ack);
    } else {
      l.q4 += toQty4(r.qty) ?? 0;
      if (r.status === "pending") l.pending++;
    }
    lines.set(r.variant_id, l);
  }
  return [...lines].map(([variantId, l]) => ({
    variantId,
    name: l.name,
    qty: fromQty4(l.q4),
    pending: l.pending,
    refused: l.refused,
    ...(l.reason === undefined ? {} : { reason: l.reason }),
  }));
}

/** The quantity field as last edited: the value before the edit and when the edit happened. */
export interface QtyEdit {
  readonly prev: string;
  readonly at: number;
}

/**
 * The quantity a wedge scan should record. The burst's first key lands in the focused quantity field before the scan is
 * recognised (typed 12, scanned 4790… gives 124); an edit at or after `burstAt` is that key, so the earlier value wins.
 */
export const qtyForScan = (qty: string, edit: QtyEdit, burstAt: number | undefined): string =>
  burstAt !== undefined && edit.at >= burstAt ? edit.prev : qty;
