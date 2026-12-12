import { uuidv7 } from "@wise-biz/ids";
import { describe, expect, it } from "vitest";

import { countTally } from "../src/features/counts/model/counts.ts";
import { housekeep, OUTBOX_KEEP_MS } from "../src/runtime/housekeeping.ts";

import { ids, setup } from "./support/pos-fixture.ts";

const DAY = 24 * 60 * 60 * 1000;

async function withRows() {
  const f = await setup();
  const enqueue = (at: number) => {
    f.clock.t = at;
    return f.outbox.transaction((tx) => tx.enqueue("noop", {}));
  };
  const mark = (seq: number, status: "acked" | "rejected") =>
    f.db.run("UPDATE device_outbox SET status = ? WHERE seq = ?", [status, seq]);
  const seqs = async () =>
    (await f.db.all<{ seq: number }>("SELECT seq FROM device_outbox ORDER BY seq")).map(
      (r) => r.seq,
    );
  const ids_ = async (table: string) =>
    (await f.db.all<{ id: string }>(`SELECT id FROM ${table} ORDER BY id`)).map((r) => r.id);
  return { ...f, enqueue, mark, seqs, ids: ids_ };
}

describe("till housekeeping", () => {
  it("keeps acknowledged commands past the longest loyalty hold, then drops them", async () => {
    const f = await withRows();
    const now = f.clock.t + 60 * DAY;
    // Loyalty counts an acked sale's points until pendingTtlMinutes (max 30 days) passes.
    expect(OUTBOX_KEEP_MS).toBeGreaterThan(43_200 * 60_000);
    const old = await f.enqueue(now - OUTBOX_KEEP_MS - DAY);
    const recent = await f.enqueue(now - 30 * DAY);
    const oldPending = await f.enqueue(now - 50 * DAY);
    const oldRejected = await f.enqueue(now - 50 * DAY);
    await f.mark(old.seq, "acked");
    await f.mark(recent.seq, "acked");
    await f.mark(oldRejected.seq, "rejected");

    await housekeep(f, now);

    expect(await f.seqs()).toEqual([recent.seq, oldPending.seq, oldRejected.seq]);
  });

  it("drops count scans and transfer receipts once the server is done with them", async () => {
    const f = await withRows();
    const openCount = uuidv7();
    const closedCount = uuidv7();
    const goneTransfer = uuidv7();
    const waitingTransfer = uuidv7();
    await f.db.run(
      "INSERT INTO entities (dataset, entity, entity_id, payload, changed_at) VALUES ('counts', 'count', ?, '{}', 'x'), ('transfers', 'transfer', ?, '{}', 'x')",
      [openCount, waitingTransfer],
    );
    const sent = await f.enqueue(f.clock.t);
    const pending = await f.enqueue(f.clock.t);
    const refused = await f.enqueue(f.clock.t);
    await f.mark(sent.seq, "acked");
    await f.mark(refused.seq, "rejected");
    const scan = (id: string, countId: string, seq: number) =>
      f.db.run(
        "INSERT INTO local_count_scans (id, count_id, variant_id, qty, seq, created_at) VALUES (?, ?, ?, '1', ?, 0)",
        [id, countId, ids.tea, seq],
      );
    await scan("a-open-sent", openCount, sent.seq);
    await scan("b-closed-sent", closedCount, sent.seq);
    await scan("c-closed-pending", closedCount, pending.seq);
    await scan("d-closed-refused", closedCount, refused.seq);
    await scan("e-closed-pruned", closedCount, 999_999);
    const receipt = (transferId: string, seq: number) =>
      f.db.run(
        "INSERT INTO local_transfer_receipts (transfer_id, seq, created_at) VALUES (?, ?, 0)",
        [transferId, seq],
      );
    await receipt(goneTransfer, sent.seq);
    await receipt(waitingTransfer, sent.seq);
    const pendingGone = uuidv7();
    await receipt(pendingGone, pending.seq);

    await housekeep(f, f.clock.t);

    expect(await f.ids("local_count_scans")).toEqual(["a-open-sent", "c-closed-pending"]);
    expect(await countTally(f.db, openCount)).toHaveLength(1);
    const receipts = await f.db.all<{ transfer_id: string }>(
      "SELECT transfer_id FROM local_transfer_receipts",
    );
    expect(receipts.map((r) => r.transfer_id).sort()).toEqual(
      [waitingTransfer, pendingGone].sort(),
    );
  });

  it("drops sales, returns and cash moves of closed shifts past the return window", async () => {
    const f = await withRows();
    const now = f.clock.t + 90 * DAY;
    const shift = (id: string, openedAt: number, closedAt: number | null) =>
      f.db.run(
        "INSERT INTO local_shifts (id, opened_at, business_date, currency, opening_float_minor, closed_at) VALUES (?, ?, 'd', 'LKR', 0, ?)",
        [id, openedAt, closedAt],
      );
    await shift("s-old", now - 70 * DAY, now - 69 * DAY);
    await shift("s-recent", now - 10 * DAY, now - 9 * DAY);
    // A till left open for weeks keeps everything its Z report needs.
    await shift("s-open", now - 40 * DAY, null);
    const sale = (id: string, shiftId: string, at: number, voidedShift: string | null = null) =>
      f.db.run(
        "INSERT INTO local_sales (id, shift_id, sale_no, completed_at, body, voided_shift_id) VALUES (?, ?, 1, ?, '{}', ?)",
        [id, shiftId, at, voidedShift],
      );
    await sale("old", "s-old", now - 70 * DAY);
    await sale("recent", "s-recent", now - 10 * DAY);
    await sale("open-old", "s-open", now - 40 * DAY);
    // Sold long ago, voided in the open shift: its Z report reads the void.
    await sale("voided-in-open", "s-old", now - 69 * DAY, "s-open");
    await f.db.run(
      "INSERT INTO local_returns (id, sale_id, shift_id, return_no, occurred_at, body) VALUES ('r-old', 'old', 's-old', 1, ?, '{}'), ('r-open', 'old', 's-open', 2, ?, '{}')",
      [now - 69 * DAY, now - 39 * DAY],
    );
    await f.db.run(
      "INSERT INTO local_cash_movements (id, shift_id, kind, amount_minor, reason, at) VALUES ('m-old', 's-old', 'in', 1, 'x', ?), ('m-open', 's-open', 'in', 1, 'x', ?)",
      [now - 69 * DAY, now - 39 * DAY],
    );

    await housekeep(f, now);

    expect(await f.ids("local_sales")).toEqual(["open-old", "recent", "voided-in-open"]);
    expect(await f.ids("local_returns")).toEqual(["r-open"]);
    expect(await f.ids("local_cash_movements")).toEqual(["m-open"]);
    expect(await f.ids("local_shifts")).toEqual(["s-open", "s-recent"]);
  });
});
