import { CompleteSaleSchema } from "@wise-biz/contracts";
import { uuidv7 } from "@wise-biz/ids";
import { describe, expect, it } from "vitest";

import { zReport } from "../src/features/shift/model/shift.ts";
import { commitSale } from "../src/features/tender/model/commit.ts";
import { loadFxRates, pickFxRates } from "../src/features/tender/model/fx.ts";
import { buildReceiptDoc } from "../src/features/tender/model/receipt-doc.ts";
import { createTenderSession } from "../src/features/tender/model/session.ts";
import { foreignCash } from "../src/features/tender/model/tender.ts";
import { voidSale } from "../src/features/void/model/void.ts";

import { ids, linesOf, setup } from "./support/pos-fixture.ts";

import type { TenderEntry } from "../src/features/tender/model/tender.ts";

const DAY = 86_400_000;
const now = Date.parse("2026-12-12T10:00:00Z");
const row = (base: string, quote: string, rate: string, validFrom: string) => ({
  fxRateId: uuidv7(),
  base,
  quote,
  rate,
  validFrom,
});

describe("foreign cash arithmetic", () => {
  it("converts at the rate, rounding down, then pays what is owed and gives change in the sale currency", () => {
    // EUR 20.00 at 1.1 is USD 22.00 against 19.85 owed.
    expect(
      foreignCash(1985, "USD", { currency: "EUR", receivedMinor: 2000, fxRate: "1.1" }),
    ).toEqual({
      amountMinor: 1985,
      changeMinor: 215,
      foreign: { currency: "EUR", amountMinor: 2000, fxRate: "1.1" },
    });
    // Part payment: EUR 10.00 is USD 11.00, nothing back.
    expect(
      foreignCash(1985, "USD", { currency: "EUR", receivedMinor: 1000, fxRate: "1.1" }),
    ).toMatchObject({
      amountMinor: 1100,
      changeMinor: 0,
    });
    // JPY 1,000 at 0.00671 is USD 6.71; 0.006719 still rounds down to 6.71.
    expect(
      foreignCash(9999, "USD", { currency: "JPY", receivedMinor: 1000, fxRate: "0.006719" }),
    ).toMatchObject({
      amountMinor: 671,
    });
  });

  it("refuses the sale's own currency, a bad rate and an unknown currency", () => {
    expect(
      foreignCash(1985, "USD", { currency: "USD", receivedMinor: 2000, fxRate: "1" }),
    ).toBeUndefined();
    expect(
      foreignCash(1985, "USD", { currency: "EUR", receivedMinor: 2000, fxRate: "0" }),
    ).toBeUndefined();
    expect(
      foreignCash(1985, "USD", { currency: "XYZ", receivedMinor: 2000, fxRate: "1.1" }),
    ).toBeUndefined();
    expect(
      foreignCash(1985, "USD", { currency: "EUR", receivedMinor: 0, fxRate: "1.1" }),
    ).toBeUndefined();
  });
});

describe("picking synced rates", () => {
  it("takes the latest rate in force per currency into the sale currency and drops week-old ones", () => {
    const rows = [
      row("EUR", "USD", "1.08", "2026-12-01T00:00:00Z"),
      row("EUR", "USD", "1.1", "2026-12-10T00:00:00Z"),
      row("EUR", "USD", "1.2", "2026-12-20T00:00:00Z"), // not in force yet
      row("GBP", "USD", "1.3", new Date(now - 8 * DAY).toISOString()), // too old to trust
      row("JPY", "USD", "0.0067", new Date(now - 6 * DAY).toISOString()),
      row("USD", "LKR", "300", "2026-12-10T00:00:00Z"), // another quote
    ];
    expect(pickFxRates(rows, "USD", now)).toEqual([
      { currency: "EUR", rate: "1.1" },
      { currency: "JPY", rate: "0.0067" },
    ]);
  });

  it("reads the rates the change feed stored on this terminal", async () => {
    const fx = await setup();
    const r = row("EUR", "USD", "1.1", "2026-12-10T00:00:00Z");
    await fx.db.run(
      "INSERT INTO entities (dataset, entity, entity_id, payload, changed_at) VALUES ('prices', 'fx_rate', ?, ?, ?)",
      [r.fxRateId, JSON.stringify(r), new Date(now).toISOString()],
    );
    expect(await loadFxRates(fx.db, "USD", now)).toEqual([{ currency: "EUR", rate: "1.1" }]);
  });
});

describe("a foreign cash sale", () => {
  it("adds a cash tender that carries the foreign amount and finishes the sale", async () => {
    const committed: TenderEntry[][] = [];
    const session = createTenderSession({
      payableMinor: 1985,
      currency: "USD",
      saleRef: "s",
      adapter: undefined,
      online: () => true,
      newId: () => "t1",
      commit: (t) => {
        committed.push([...t]);
        return Promise.resolve({ saleId: "s", saleNo: 1, completedAt: 0, shiftId: "sh" });
      },
      print: undefined,
      onChange: () => undefined,
    });
    await session.addForeignCash({ currency: "USD", receivedMinor: 2000, fxRate: "1" });
    expect(session.state().tenders).toEqual([]);
    await session.addForeignCash({ currency: "EUR", receivedMinor: 2000, fxRate: "1.1" });
    expect(session.state()).toMatchObject({ phase: "done", changeMinor: 215 });
    expect(committed[0]).toEqual([
      {
        id: "t1",
        kind: "cash",
        amountMinor: 1985,
        changeMinor: 215,
        foreign: { currency: "EUR", amountMinor: 2000, fxRate: "1.1" },
      },
    ]);
  });

  it("signs the foreign amount into the command, prints both currencies, and counts the drawer apart", async () => {
    const fx = await setup();
    await fx.model.addVariant(ids.tea, "2");
    await fx.model.addVariant(ids.rice, "1");
    const pricing = fx.model.pricing()!;
    const cart = linesOf(fx.store);
    const tenders: TenderEntry[] = [
      {
        id: uuidv7(),
        kind: "cash",
        ...foreignCash(1985, "USD", { currency: "EUR", receivedMinor: 2000, fxRate: "1.1" })!,
      },
    ];
    const sale = await commitSale(fx.deps, {
      pricing,
      cart,
      tenders,
      customerId: null,
      approvals: [],
    });
    await fx.model.finish();
    const body = (await fx.outbox.allPending()).find((p) => p.command.type === "complete_sale")
      ?.command.body;
    const parsed = CompleteSaleSchema.safeParse(body);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data?.tenders[0]).toMatchObject({
      kind: "cash",
      amountMinor: 1985,
      changeMinor: 215,
      foreign: { currency: "EUR", amountMinor: 2000, fxRate: "1.1" },
    });

    const doc = buildReceiptDoc({
      sale,
      pricing,
      cart,
      tenders,
      store: { name: "Shop" },
      locale: "en-US",
    });
    expect(doc.tenders).toEqual([{ label: "Cash EUR 20.00 @ 1.1", amountMinor: 2200 }]);
    expect(doc.changeMinor).toBe(215);

    // The euros go in the drawer apart; the base drawer only paid out the change.
    const z = await zReport(fx.db, sale.shiftId);
    expect(z).toMatchObject({ cashSalesMinor: -215, byTender: { cash: 1985 } });
    expect(z.foreignCash).toEqual([{ currency: "EUR", salesMinor: 2000, voidedMinor: 0 }]);
    expect(z.expectedCashMinor).toBe(z.shift.openingFloatMinor - 215);

    await voidSale(
      {
        transaction: fx.deps.transaction,
        now: fx.deps.now,
        newId: uuidv7,
        operatorId: ids.operator,
        has: () => true,
      },
      { saleId: sale.saleId, reason: "left" },
    );
    const after = await zReport(fx.db, sale.shiftId);
    expect(after.cashSalesMinor).toBe(0);
    expect(after.foreignCash).toEqual([{ currency: "EUR", salesMinor: 2000, voidedMinor: 2000 }]);
  });
});
