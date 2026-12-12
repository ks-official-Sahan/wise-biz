import { uuidv7 } from "@wise-biz/ids";
import { applySnapshot } from "@wise-biz/sync";
import { describe, expect, it } from "vitest";

import {
  ReceiveError,
  incomingTransfers,
  receiveTransfer,
  scanLine,
  undoLeak,
} from "../src/features/transfers/model/transfers.ts";

import { ids, setup } from "./support/pos-fixture.ts";

const tr = uuidv7();
const other = uuidv7();

async function withTransfers() {
  const f = await setup();
  const transfer = (id: string, no: number) => ({
    entity: "transfer",
    id,
    version: 0,
    payload: {
      transferId: id,
      transferNo: no,
      version: 2,
      fromLocationId: ids.loc2,
      toLocationId: ids.loc,
      lines: [
        { line: 1, variantId: ids.tea, dispatchedQty: "4" },
        { line: 2, variantId: ids.rice, dispatchedQty: "2.5" },
      ],
    },
  });
  await applySnapshot(
    f.db,
    "transfers",
    {
      cursor: "c",
      rows: [
        transfer(tr, 7),
        transfer(other, 8),
        { entity: "transfer", id: "junk", version: 0, payload: { transferId: "junk" } },
      ],
    },
    f.clock.t,
  );
  const deps = {
    transaction: f.outbox.transaction,
    now: () => f.clock.t,
    operatorId: ids.operator,
  };
  return { ...f, deps };
}

const commands = (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  db.all<{ seq: number; type: string; body: string }>(
    "SELECT seq, type, body FROM device_outbox ORDER BY seq",
  );
const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: unknown) => (e instanceof ReceiveError ? e.code : String(e)),
  );

describe("till transfer receiving", () => {
  it("lists incoming transfers with item names and skips a malformed row", async () => {
    const { db } = await withTransfers();
    const list = await incomingTransfers(db);
    expect(list.map((t) => t.transferNo)).toEqual([7, 8]);
    expect(list[0]).toMatchObject({
      transferId: tr,
      version: 2,
      receipt: undefined,
      lines: [
        { line: 1, variantId: ids.tea, name: "Green Tea", dispatchedQty: "4" },
        { line: 2, variantId: ids.rice, name: "Rice", dispatchedQty: "2.5" },
      ],
    });
  });

  it("queues one receive_transfer with every line and the transfer's version", async () => {
    const { db, deps } = await withTransfers();
    await receiveTransfer(deps, { transferId: tr, received: { 1: "4", 2: "2" } });
    const sent = await commands(db);
    expect(sent.map((c) => c.type)).toEqual(["receive_transfer"]);
    expect(JSON.parse(sent[0]!.body)).toMatchObject({
      transferId: tr,
      operatorId: ids.operator,
      version: 2,
      lines: [
        { line: 1, receivedQty: "4" },
        { line: 2, receivedQty: "2" },
      ],
    });
    const list = await incomingTransfers(db);
    expect(list.find((t) => t.transferId === tr)?.receipt).toEqual({ state: "pending" });
  });

  it("refuses a second receive while one waits, a gone transfer, and a bad quantity, queueing nothing", async () => {
    const { db, deps } = await withTransfers();
    expect(await code(receiveTransfer(deps, { transferId: uuidv7(), received: {} }))).toBe("gone");
    expect(
      await code(receiveTransfer(deps, { transferId: tr, received: { 1: "-1", 2: "0" } })),
    ).toBe("qty");
    expect(await code(receiveTransfer(deps, { transferId: tr, received: { 1: "4" } }))).toBe("qty");
    expect(await commands(db)).toEqual([]);
    expect(
      await code(receiveTransfer(deps, { transferId: tr, received: { 1: "0", 2: "0" } })),
    ).toBe("ok");
    expect(
      await code(receiveTransfer(deps, { transferId: tr, received: { 1: "4", 2: "2.5" } })),
    ).toBe("already");
    expect(await commands(db)).toHaveLength(1);
  });

  it("shows a refused receive with its reason and lets the operator try again; acked reads as sent", async () => {
    const { db, deps, outbox } = await withTransfers();
    await receiveTransfer(deps, { transferId: tr, received: { 1: "9", 2: "2.5" } });
    await receiveTransfer(deps, { transferId: other, received: { 1: "4", 2: "2.5" } });
    const [a, b] = await commands(db);
    await outbox.recordAcks([
      {
        seq: a!.seq,
        status: "rejected",
        error: { code: "validation_failed", message: "Line 1 is over the tolerance." },
      },
      { seq: b!.seq, status: "applied" },
    ]);
    const list = await incomingTransfers(db);
    expect(list.map((t) => t.receipt)).toEqual([
      { state: "refused", reason: "Line 1 is over the tolerance." },
      { state: "sent" },
    ]);
    expect(
      await code(receiveTransfer(deps, { transferId: tr, received: { 1: "4", 2: "2.5" } })),
    ).toBe("ok");
    expect((await incomingTransfers(db))[0]?.receipt).toEqual({ state: "pending" });
  });
});

describe("scanLine", () => {
  const lines = [
    { line: 1, variantId: "a", dispatchedQty: "2" },
    { line: 2, variantId: "b", dispatchedQty: "1" },
    { line: 3, variantId: "a", dispatchedQty: "1" },
  ];
  it("counts a scan on the first line of that item still short, then the first line", () => {
    expect(scanLine(lines, {}, "a")).toBe(1);
    expect(scanLine(lines, { 1: "2" }, "a")).toBe(3);
    expect(scanLine(lines, { 1: "2", 3: "1" }, "a")).toBe(1);
    expect(scanLine(lines, {}, "zzz")).toBeUndefined();
  });
});

describe("undoLeak", () => {
  it("takes back the burst's first key from the line field it landed in", () => {
    expect(undoLeak({ 1: "12", 2: "3" }, { line: 1, prev: "1", at: 100 }, 100)).toEqual({
      1: "1",
      2: "3",
    });
    expect(undoLeak({ 1: "4", 2: "3" }, { line: 1, prev: undefined, at: 105 }, 100)).toEqual({
      2: "3",
    });
  });
  it("keeps a typed value from before the burst, and everything when there was no burst", () => {
    const r = { 1: "12" };
    expect(undoLeak(r, { line: 1, prev: "1", at: 50 }, 100)).toBe(r);
    expect(undoLeak(r, { line: 1, prev: "1", at: 150 }, undefined)).toBe(r);
  });
});
