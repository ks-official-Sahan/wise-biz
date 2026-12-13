import { createMockAdapter } from "@wise-biz/payments-adapters";
import { TransportError } from "@wise-biz/sync";
import { describe, expect, it, vi } from "vitest";

import { createTenderSession } from "../src/features/tender/model/session.ts";

import type { CommittedSale } from "../src/features/tender/model/commit.ts";
import type { QrIntent, QrPort, TenderState } from "../src/features/tender/model/session.ts";
import type { TenderEntry } from "../src/features/tender/model/tender.ts";
import type { MockScenario } from "@wise-biz/payments-adapters";

const sale: CommittedSale = { saleId: "s1", saleNo: 1, completedAt: 0, shiftId: "sh" };

function setup(
  scenario: MockScenario | undefined,
  over: {
    online?: boolean;
    payable?: number;
    commitFails?: boolean;
    printFails?: boolean;
    noPrinter?: boolean;
    qr?: QrPort;
    keepOffer?: boolean;
  } = {},
) {
  let t = 1_000;
  const committed: TenderEntry[][] = [];
  const joined: (string | undefined)[] = [];
  const printed: number[] = [];
  const states: TenderState[] = [];
  let n = 0;
  const clock = {
    now: () => t,
    sleep: (ms: number) => {
      t += ms;
      return Promise.resolve();
    },
  };
  const session = createTenderSession({
    payableMinor: over.payable ?? 1985,
    currency: "USD",
    saleRef: "sale-1",
    adapter: scenario === undefined ? undefined : createMockAdapter({ scenario, now: clock.now }),
    online: () => over.online ?? true,
    newId: () => `t${String(++n)}`,
    commit: (tenders, _id, customerId) => {
      if (over.commitFails === true)
        return Promise.reject(new Error("The sale could not be saved."));
      committed.push([...tenders]);
      joined.push(customerId);
      return Promise.resolve(sale);
    },
    print:
      over.noPrinter === true
        ? undefined
        : (_s, ts) => {
            if (over.printFails === true) return Promise.reject(new Error("printer off"));
            printed.push(ts.length);
            return Promise.resolve();
          },
    onChange: (s) => states.push(s),
    ...(over.qr === undefined ? {} : { qr: over.qr }),
    ...(over.keepOffer === undefined ? {} : { keepOffer: over.keepOffer }),
    ...clock,
  });
  return { session, committed, printed, states, joined };
}

describe("cash", () => {
  it("finishes with change and prints", async () => {
    const { session, committed, printed } = setup(undefined);
    await session.addCash(2000);
    const s = session.state();
    expect(s).toMatchObject({
      phase: "done",
      changeMinor: 15,
      remainingMinor: 0,
      printed: "ok",
      sale,
    });
    expect(committed[0]).toEqual([
      { id: "t1", kind: "cash", amountMinor: 1985, receivedMinor: 2000, changeMinor: 15 },
    ]);
    expect(printed).toEqual([1]);
  });

  it("takes partial cash, shows what is left, and can take it back", async () => {
    const { session } = setup(undefined);
    await session.addCash(1000);
    expect(session.state()).toMatchObject({
      phase: "tendering",
      remainingMinor: 985,
      changeMinor: 0,
    });
    session.removeTender("t1");
    expect(session.state().remainingMinor).toBe(1985);
    await session.addCash(0);
    expect(session.state().tenders).toHaveLength(0);
  });

  it("does nothing after the sale is done", async () => {
    const { session, committed } = setup(undefined);
    await session.addCash(1985);
    await session.addCash(5000);
    session.removeTender("t1");
    expect(committed).toHaveLength(1);
    expect(session.state().tenders).toHaveLength(1);
  });
});

describe("card and split", () => {
  it("pays part by card and the rest in cash; the card tender carries only brand, last4 and auth", async () => {
    const { session, committed } = setup({ kind: "approve", afterMs: 500 });
    await session.takeCard(1000);
    expect(session.state()).toMatchObject({ phase: "tendering", remainingMinor: 985 });
    await session.addCash(1000);
    const [tenders] = committed;
    expect(tenders?.map((t) => t.kind)).toEqual(["card", "cash"]);
    expect(tenders?.[0]?.card).toMatchObject({ provider: "terminal", last4: "4242" });
    expect(JSON.stringify(tenders)).not.toMatch(/\d{13,19}/);
    expect(session.state().changeMinor).toBe(15);
  });

  it("pays everything by card when no amount is given", async () => {
    const { session, committed } = setup({ kind: "approve" });
    await session.takeCard();
    expect(session.state().phase).toBe("done");
    expect(committed[0]?.[0]?.amountMinor).toBe(1985);
  });

  it("a decline returns to the sheet with the cart and earlier tenders intact", async () => {
    const { session, committed } = setup({ kind: "decline" });
    await session.addCash(500);
    await session.takeCard();
    expect(session.state()).toMatchObject({
      phase: "tendering",
      remainingMinor: 1485,
      message: { text: "Card declined." },
    });
    expect(session.state().tenders).toHaveLength(1);
    expect(committed).toHaveLength(0);
  });

  it("an uncertain card result is shown as an error and nothing is added", async () => {
    const { session } = setup({ kind: "cancel_fails" });
    session.cancelCard();
    await session.takeCard();
    expect(session.state()).toMatchObject({ phase: "tendering", message: { tone: "danger" } });
    expect(session.state().tenders).toHaveLength(0);
  });

  it("cannot take a card without an adapter, offline without store-and-forward, or for nothing", async () => {
    const none = setup(undefined);
    await none.session.takeCard();
    expect(none.session.state().phase).toBe("tendering");
    const off = setup({ kind: "approve" }, { online: false });
    await off.session.takeCard();
    expect(off.session.state().message?.text).toMatch(/connection/);
    const zero = setup({ kind: "approve" });
    await zero.session.addCash(1985);
    await zero.session.takeCard();
    expect(zero.session.state().phase).toBe("done");
  });

  it("does not let a card tender be removed", async () => {
    const { session } = setup({ kind: "approve" });
    await session.takeCard(500);
    session.removeTender("t1");
    expect(session.state().tenders).toHaveLength(1);
  });
});

describe("saving and printing", () => {
  it("a failed save leaves the tenders so the cashier can retry", async () => {
    const { session } = setup(undefined, { commitFails: true });
    await session.addCash(2000);
    expect(session.state()).toMatchObject({
      phase: "tendering",
      message: { text: "The sale could not be saved." },
    });
    expect(session.state().tenders).toHaveLength(1);
  });

  it("a failed print keeps the sale and allows a reprint", async () => {
    const failing = setup(undefined, { printFails: true });
    await failing.session.addCash(2000);
    expect(failing.session.state()).toMatchObject({ phase: "done", printed: "failed", sale });
    await failing.session.reprint();
    expect(failing.session.state().printed).toBe("failed");
    const ok = setup(undefined);
    await ok.session.reprint();
    await ok.session.addCash(2000);
    await ok.session.reprint();
    expect(ok.printed).toEqual([1, 1]);
  });

  it("says no printer when none is set up", async () => {
    const { session } = setup(undefined, { noPrinter: true });
    await session.addCash(2000);
    expect(session.state()).toMatchObject({ phase: "done", printed: "none" });
    await session.reprint();
    expect(session.paid()).toBe(1985);
  });
});

describe("review fixes", () => {
  it("a failed save after full payment can be retried with the same sale id", async () => {
    const ids: string[] = [];
    let fail = true;
    const session = createTenderSession({
      payableMinor: 500,
      currency: "USD",
      saleRef: "sale-xyz",
      adapter: createMockAdapter({ scenario: { kind: "approve" } }),
      online: () => true,
      newId: () => "t",
      commit: (_t, id) => {
        ids.push(id);
        return fail ? Promise.reject(new Error("disk full")) : Promise.resolve(sale);
      },
      print: undefined,
      onChange: () => undefined,
      sleep: () => Promise.resolve(),
    });
    await session.takeCard();
    expect(session.state()).toMatchObject({
      phase: "tendering",
      needsSave: true,
      remainingMinor: 0,
    });
    await session.addCash(100);
    expect(session.state().tenders).toHaveLength(1);
    fail = false;
    await session.retrySave();
    expect(session.state()).toMatchObject({ phase: "done", sale });
    expect(ids).toEqual(["sale-xyz", "sale-xyz"]);
    await session.retrySave();
    expect(ids).toHaveLength(2);
  });

  it("blocks another card attempt after an uncertain result until the cashier confirms", async () => {
    const { session } = setup({ kind: "cancel_fails" });
    await session.takeCard();
    expect(session.state().cardBlocked).toBe(true);
    await session.takeCard();
    expect(session.state().phase).toBe("tendering");
    session.clearCardBlock();
    expect(session.state().cardBlocked).toBeUndefined();
  });

  it("maps a throwing terminal runner to an uncertain, blocked state", async () => {
    const adapter = createMockAdapter({ scenario: { kind: "approve" } });
    const boom = { ...adapter, capabilities: undefined as never };
    const session = createTenderSession({
      payableMinor: 500,
      currency: "USD",
      saleRef: "s",
      adapter: boom,
      online: () => true,
      newId: () => "t",
      commit: () => Promise.resolve(sale),
      print: undefined,
      onChange: () => undefined,
    });
    await session.takeCard();
    expect(session.state()).toMatchObject({
      phase: "tendering",
      cardBlocked: true,
      message: { tone: "danger" },
    });
  });
});

describe("loyalty", () => {
  it("takes a loyalty tender like cash and finishes when fully paid", async () => {
    const { session, committed } = setup(undefined);
    await session.addLoyalty(1000);
    expect(session.state()).toMatchObject({ phase: "tendering", remainingMinor: 985 });
    await session.addCash(985);
    expect(session.state().phase).toBe("done");
    expect(committed[0]).toEqual([
      { id: "t1", kind: "loyalty", amountMinor: 1000 },
      { id: "t2", kind: "cash", amountMinor: 985, receivedMinor: 985 },
    ]);
  });
});

/** A gateway QR intent as the server answers it. The clock starts at 1_000 ms, so it expires 120 s in. */
const intent = (over: Partial<QrIntent> = {}): QrIntent => ({
  id: "t1",
  state: "pending",
  amountMinor: 1985,
  capturedMinor: 0,
  qrPayload: "upi://pay?tr=t1",
  createdAt: new Date(0).toISOString(),
  expiresAt: new Date(121_000).toISOString(),
  ...over,
});

const netDown = () => new TransportError("offline", { status: 0 });

/** Answers come from queues; each answer is a value, an error to throw, or a function run at call time. */
type Answer = QrIntent | Error | (() => QrIntent | Error);
function fakeQr(a: { open?: Answer[]; get?: Answer[]; cancel?: Answer[] }) {
  const calls = { open: [] as unknown[], get: [] as string[], cancel: [] as string[] };
  const next = (q: Answer[] | undefined, fallback: Answer): Promise<QrIntent> => {
    const raw = (q !== undefined && q.length > 1 ? q.shift() : q?.[0]) ?? fallback;
    const v = typeof raw === "function" ? raw() : raw;
    return v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
  };
  const port: QrPort = {
    open: (b) => {
      calls.open.push(b);
      return next(a.open, intent());
    },
    get: (id) => {
      calls.get.push(id);
      return next(a.get, intent());
    },
    cancel: (id) => {
      calls.cancel.push(id);
      return next(a.cancel, intent({ state: "canceled" }));
    },
  };
  return { port, calls };
}

describe("qr", () => {
  it("adds a bank transfer tender tied to the intent once the capture matches, then finishes", async () => {
    const { port, calls } = fakeQr({
      get: [intent(), intent({ state: "succeeded", capturedMinor: 1985 })],
    });
    const { session, committed, states } = setup(undefined, { qr: port });
    await session.takeQr();
    expect(calls.open).toEqual([{ id: "t1", amountMinor: 1985, currency: "USD" }]);
    expect(states.some((s) => s.phase === "qr" && s.qr?.payload === "upi://pay?tr=t1")).toBe(true);
    expect(session.state().phase).toBe("done");
    expect(committed[0]).toEqual([
      { id: "t2", kind: "bank_transfer", amountMinor: 1985, gateway: { intentId: "t1" } },
    ]);
  });

  it("retries opening with the same intent id when the network drops, so the server replays it", async () => {
    const { port, calls } = fakeQr({
      open: [netDown(), intent()],
      get: [intent({ state: "succeeded", capturedMinor: 1985 })],
    });
    const { session } = setup(undefined, { qr: port });
    await session.takeQr();
    expect(calls.open.map((b) => (b as { id: string }).id)).toEqual(["t1", "t1"]);
    expect(session.state().phase).toBe("done");
  });

  it("gives up without a tender when the server refuses the intent", async () => {
    const { port, calls } = fakeQr({
      open: [new TransportError("payments are not configured", { status: 409 })],
    });
    const { session } = setup(undefined, { qr: port });
    await session.takeQr();
    expect(calls.open).toHaveLength(1);
    expect(session.state()).toMatchObject({ phase: "tendering", tenders: [] });
    expect(session.state().message?.text).toMatch(/not configured/);
  });

  it("keeps polling through a failed poll: a lost answer is not a failed payment", async () => {
    const { port } = fakeQr({
      get: [netDown(), intent({ state: "succeeded", capturedMinor: 1985 })],
    });
    const { session } = setup(undefined, { qr: port });
    await session.takeQr();
    expect(session.state().phase).toBe("done");
  });

  it("goes back to tendering with nothing added when the payment fails", async () => {
    const { port } = fakeQr({ get: [intent({ state: "failed" })] });
    const { session, committed } = setup(undefined, { qr: port });
    await session.takeQr();
    expect(session.state()).toMatchObject({ phase: "tendering", tenders: [] });
    expect(session.state().message?.tone).toBe("info");
    expect(committed).toEqual([]);
  });

  it("takes the cancel answer as the truth: a capture that won the race is kept", async () => {
    const holder: { cancel?: () => void } = {};
    const { port, calls } = fakeQr({
      get: [
        () => {
          holder.cancel?.();
          return intent();
        },
      ],
      cancel: [intent({ state: "succeeded", capturedMinor: 1985 })],
    });
    const { session } = setup(undefined, { qr: port });
    holder.cancel = () => {
      session.cancelQr();
    };
    await session.takeQr();
    expect(calls.cancel).toEqual(["t1"]);
    expect(session.state().phase).toBe("done");
  });

  it("blocks new QR attempts when the cancel cannot be confirmed, until the cashier checks", async () => {
    const holder: { cancel?: () => void } = {};
    const { port, calls } = fakeQr({
      get: [
        () => {
          holder.cancel?.();
          return intent();
        },
      ],
      cancel: [netDown()],
    });
    const { session } = setup(undefined, { qr: port });
    holder.cancel = () => {
      session.cancelQr();
    };
    await session.takeQr();
    expect(session.state()).toMatchObject({ phase: "tendering", tenders: [], qrBlocked: true });
    expect(session.state().message?.tone).toBe("danger");
    await session.takeQr();
    expect(calls.open).toHaveLength(1);
    session.clearQrBlock();
    expect(session.state().qrBlocked).toBeUndefined();
  });

  it("refuses a capture that does not match the amount asked", async () => {
    const { port } = fakeQr({ get: [intent({ state: "succeeded", capturedMinor: 1000 })] });
    const { session, committed } = setup(undefined, { qr: port });
    await session.takeQr();
    expect(session.state()).toMatchObject({ phase: "tendering", tenders: [] });
    expect(session.state().message?.tone).toBe("danger");
    expect(committed).toEqual([]);
  });

  it("cancels the intent when it expires unpaid", async () => {
    const { port, calls } = fakeQr({});
    const { session } = setup(undefined, { qr: port });
    await session.takeQr();
    expect(calls.cancel).toEqual(["t1"]);
    expect(session.state()).toMatchObject({ phase: "tendering", tenders: [] });
    expect(session.state().message?.text).toMatch(/expired/);
  });

  it("times the code from its own lifetime, so a till clock ahead of the server does not expire it", async () => {
    const { port } = fakeQr({
      open: [
        intent({
          createdAt: new Date(-1e9).toISOString(),
          expiresAt: new Date(-1e9 + 121_000).toISOString(),
        }),
      ],
      get: [intent({ state: "succeeded", capturedMinor: 1985 })],
    });
    const { session } = setup(undefined, { qr: port });
    await session.takeQr();
    expect(session.state().phase).toBe("done");
  });

  it("treats a call that never answers as no answer, so the cashier is not stuck", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const hang = () => new Promise<QrIntent>(() => undefined);
      const port: QrPort = { open: hang, get: hang, cancel: hang };
      const { session } = setup(undefined, { qr: port });
      const run = session.takeQr();
      for (let k = 0; k < 3; k++) await vi.advanceTimersByTimeAsync(10_000);
      await run;
      expect(session.state()).toMatchObject({ phase: "tendering", tenders: [] });
      expect(session.state().message?.text).toMatch(/No connection/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels at once when the server has no QR code to show", async () => {
    const { port, calls } = fakeQr({ open: [intent({ qrPayload: null })] });
    const { session } = setup(undefined, { qr: port });
    await session.takeQr();
    expect(calls.get).toEqual([]);
    expect(calls.cancel).toEqual(["t1"]);
    expect(session.state()).toMatchObject({ phase: "tendering", tenders: [] });
  });

  it("does not let a QR tender be removed, and does nothing offline or without a port", async () => {
    const { port } = fakeQr({ get: [intent({ state: "succeeded", capturedMinor: 500 })] });
    const { session } = setup(undefined, { qr: port });
    await session.takeQr(500);
    expect(session.state().tenders).toHaveLength(1);
    session.removeTender("t2");
    expect(session.state().tenders).toHaveLength(1);
    const off = setup(undefined, { qr: fakeQr({}).port, online: false });
    await off.session.takeQr();
    expect(off.session.state().message?.text).toMatch(/connection/);
    const none = setup(undefined);
    await none.session.takeQr();
    expect(none.session.state().phase).toBe("tendering");
  });
});

describe("change to points (ADR 0037)", () => {
  it("offers the cash change before saving and takes the kept part off the change", async () => {
    const { session, committed, joined } = setup(undefined, { keepOffer: true });
    await session.addCash(2000);
    expect(session.state()).toMatchObject({ phase: "keep", keepableMinor: 15, changeMinor: 15 });
    expect(committed).toHaveLength(0);
    await session.keep(10, "c1");
    expect(session.state()).toMatchObject({ phase: "done", changeMinor: 5, keptMinor: 10 });
    expect(committed[0]).toEqual([
      { id: "t1", kind: "cash", amountMinor: 1985, receivedMinor: 2000, changeMinor: 5 },
    ]);
    expect(joined).toEqual(["c1"]);
  });

  it("keeps all of the change: no change left on the tender, the cash handed over stays", async () => {
    const { session, committed } = setup(undefined, { keepOffer: true });
    await session.addCash(2000);
    await session.keep(15, "c1");
    expect(committed[0]).toEqual([
      { id: "t1", kind: "cash", amountMinor: 1985, receivedMinor: 2000 },
    ]);
  });

  it("ignores amounts over the change or not above zero, and no thanks saves as it was", async () => {
    const { session, committed, joined } = setup(undefined, { keepOffer: true });
    await session.addCash(2000);
    expect(await session.keep(16, "c1")).toBe(false);
    expect(await session.keep(0, "c1")).toBe(false);
    expect(await session.keep(5, "")).toBe(false);
    expect(session.state().phase).toBe("keep");
    await session.skipKeep();
    expect(session.state()).toMatchObject({ phase: "done", changeMinor: 15 });
    expect(session.state().keptMinor).toBeUndefined();
    expect(committed[0]?.[0]?.changeMinor).toBe(15);
    expect(joined).toEqual([undefined]);
  });

  it("makes no offer without change, without loyalty, or outside the keep phase", async () => {
    const exact = setup(undefined, { keepOffer: true });
    await exact.session.addCash(1985);
    expect(exact.session.state().phase).toBe("done");
    const off = setup(undefined);
    await off.session.addCash(2000);
    expect(off.session.state().phase).toBe("done");
    await off.session.keep(5, "c1");
    expect(off.committed).toHaveLength(1);
  });

  it("hands the kept change back when a failed save is undone", async () => {
    const { session } = setup(undefined, { keepOffer: true, commitFails: true });
    await session.addCash(1000);
    await session.addCash(1000);
    expect(session.state()).toMatchObject({ phase: "keep", keepableMinor: 15 });
    await session.keep(10, "c1");
    expect(session.state()).toMatchObject({ phase: "tendering", keptMinor: 10, changeMinor: 5 });
    const [first, second] = session.state().tenders;
    session.removeTender(first!.id);
    const s = session.state();
    expect(s.keptMinor).toBeUndefined();
    expect(s.tenders).toEqual([{ ...second, changeMinor: 15 }]);
  });
});
