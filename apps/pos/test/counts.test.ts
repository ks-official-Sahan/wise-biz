import { uuidv7 } from "@wise-biz/ids";
import { applySnapshot } from "@wise-biz/sync";
import { describe, expect, it } from "vitest";

import {
  CountError,
  countTally,
  openCounts,
  qtyForScan,
  recordScan,
} from "../src/features/counts/model/counts.ts";

import { ids, setup } from "./support/pos-fixture.ts";

const full = uuidv7();
const cycle = uuidv7();
const batched = uuidv7();

async function withCounts() {
  const f = await setup();
  await applySnapshot(
    f.db,
    "counts",
    {
      cursor: "c",
      rows: [
        {
          entity: "count",
          id: full,
          version: 0,
          payload: {
            countId: full,
            locationId: ids.loc,
            kind: "full",
            blind: true,
            variantIds: null,
          },
        },
        {
          entity: "count",
          id: cycle,
          version: 0,
          payload: {
            countId: cycle,
            locationId: ids.loc,
            kind: "cycle",
            blind: false,
            variantIds: [ids.tea],
          },
        },
        { entity: "count", id: "junk", version: 0, payload: { countId: "junk" } },
      ],
    },
    f.clock.t,
  );
  await f.db.run(
    "INSERT INTO entities (dataset, entity, entity_id, payload, changed_at) VALUES ('catalog', 'variant', ?, ?, 'x')",
    [
      batched,
      JSON.stringify({
        variantId: batched,
        productName: "Milk",
        name: "Milk",
        tracksBatches: true,
      }),
    ],
  );
  const deps = {
    transaction: f.outbox.transaction,
    now: () => f.clock.t,
    newId: uuidv7,
    operatorId: ids.operator,
  };
  return { ...f, deps };
}

const commands = (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  db.all<{ seq: number; type: string; body: string }>(
    "SELECT seq, type, body FROM device_outbox ORDER BY seq",
  );

describe("till stock counts", () => {
  it("lists the open counts and skips a malformed row", async () => {
    const { db } = await withCounts();
    const counts = await openCounts(db);
    expect(counts.map((c) => c.countId).sort()).toEqual([full, cycle].sort());
  });

  it("queues each scan as its own count_scans command with the local row in the same transaction", async () => {
    const { db, deps } = await withCounts();
    await recordScan(deps, { countId: full, variantId: ids.tea, qty: "2" });
    await recordScan(deps, { countId: full, variantId: ids.tea, qty: "1.50" });
    await recordScan(deps, { countId: full, variantId: ids.rice, qty: "3" });
    const sent = await commands(db);
    expect(sent.map((c) => c.type)).toEqual(["count_scans", "count_scans", "count_scans"]);
    const body = JSON.parse(sent[1]!.body) as {
      countId: string;
      operatorId: string;
      scans: { variantId: string; batchId: null; qty: string }[];
    };
    expect(body).toMatchObject({ countId: full, operatorId: ids.operator });
    expect(body.scans).toEqual([
      expect.objectContaining({ variantId: ids.tea, batchId: null, qty: "1.5" }),
    ]);
    const tally = await countTally(db, full);
    expect(tally).toEqual([
      { variantId: ids.rice, name: "Rice", qty: "3", pending: 1, refused: 0 },
      { variantId: ids.tea, name: "Green Tea", qty: "3.5", pending: 2, refused: 0 },
    ]);
  });

  it("refuses at the shelf what the server would refuse, and queues nothing", async () => {
    const { db, deps } = await withCounts();
    const code = (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (e: unknown) => (e instanceof CountError ? e.code : String(e)),
      );
    expect(await code(recordScan(deps, { countId: full, variantId: ids.tea, qty: "0" }))).toBe(
      "qty",
    );
    expect(await code(recordScan(deps, { countId: full, variantId: ids.tea, qty: "-1" }))).toBe(
      "qty",
    );
    expect(await code(recordScan(deps, { countId: uuidv7(), variantId: ids.tea, qty: "1" }))).toBe(
      "closed",
    );
    expect(await code(recordScan(deps, { countId: full, variantId: uuidv7(), qty: "1" }))).toBe(
      "unknown_variant",
    );
    expect(await code(recordScan(deps, { countId: full, variantId: batched, qty: "1" }))).toBe(
      "batch",
    );
    expect(await code(recordScan(deps, { countId: cycle, variantId: ids.rice, qty: "1" }))).toBe(
      "out_of_scope",
    );
    expect(await commands(db)).toEqual([]);
    expect(await code(recordScan(deps, { countId: cycle, variantId: ids.tea, qty: "1" }))).toBe(
      "ok",
    );
  });

  it("drops refused scans from the total and shows why; acked rows read as sent", async () => {
    const { db, deps, outbox } = await withCounts();
    await recordScan(deps, { countId: full, variantId: ids.tea, qty: "2" });
    await recordScan(deps, { countId: full, variantId: ids.tea, qty: "5" });
    const [a, b] = await commands(db);
    await outbox.recordAcks([
      { seq: a!.seq, status: "applied" },
      {
        seq: b!.seq,
        status: "rejected",
        error: { code: "conflict", message: "Counting is not open." },
      },
    ]);
    expect(await countTally(db, full)).toEqual([
      {
        variantId: ids.tea,
        name: "Green Tea",
        qty: "2",
        pending: 0,
        refused: 1,
        reason: "Counting is not open.",
      },
    ]);
  });
});

describe("qtyForScan", () => {
  it("drops the burst's first key that leaked into the quantity field", () => {
    // Typed "12" at t=200; the scan "4790…" starts at t=1000 and its "4" lands in the field.
    expect(qtyForScan("124", { prev: "12", at: 1000 }, 1000)).toBe("12");
  });

  it("keeps what the operator typed before the burst", () => {
    expect(qtyForScan("12", { prev: "1", at: 200 }, 1000)).toBe("12");
  });

  it("keeps the field as is for a typed barcode (no burst)", () => {
    expect(qtyForScan("124", { prev: "12", at: 1000 }, undefined)).toBe("124");
  });
});
