import { describe, expect, it } from "vitest";

import { composeMessage } from "../src/application/messages.ts";
import { formatMoney, renderQuotePdf, type QuotePdfInput } from "../src/pdf.ts";

const base: QuotePdfInput = {
  businessName: "Acme Shop",
  branchName: "Main Branch",
  quoteNo: 42,
  issuedOn: "2026-12-01",
  validUntil: "2026-12-31",
  currency: "USD",
  lines: [{ name: "Widget", qty: "2", unitPriceMinor: 1250, totalMinor: 2500 }],
  discountMinor: 0,
  taxMinor: 200,
  totalMinor: 2700,
  notes: "Thanks",
};

const latin1 = (b: Uint8Array): string => Buffer.from(b).toString("latin1");

describe("renderQuotePdf", () => {
  it("starts with the PDF 1.4 header and ends with %%EOF", () => {
    const s = latin1(renderQuotePdf(base));
    expect(s.startsWith("%PDF-1.4")).toBe(true);
    expect(s.endsWith("%%EOF\n")).toBe(true);
  });

  it("writes an xref whose offsets point at each object header", () => {
    const buf = Buffer.from(renderQuotePdf({ ...base, businessName: "Café ☕ Ltd" }));
    const s = buf.toString("latin1");
    const sx = /startxref\n(\d+)\n%%EOF\n$/.exec(s);
    if (!sx) throw new Error("no startxref");
    const xrefAt = Number(sx[1]);
    expect(s.slice(xrefAt, xrefAt + 4)).toBe("xref");
    const lines = s.slice(xrefAt).split("\n");
    const count = Number((lines[1] ?? "").split(" ")[1]);
    expect(lines[2]).toBe("0000000000 65535 f\r");
    for (let id = 1; id < count; id++) {
      const entry = (lines[2 + id] ?? "").replace(/\r$/, "");
      expect(entry).toMatch(/^\d{10} 00000 n$/);
      const off = Number(entry.slice(0, 10));
      expect(s.slice(off, off + `${String(id)} 0 obj`.length)).toBe(`${String(id)} 0 obj`);
    }
    expect(s).toContain(`/Size ${String(count)} /Root 1 0 R`);
  });

  it("escapes parentheses and backslashes in text", () => {
    const s = latin1(
      renderQuotePdf({
        ...base,
        lines: [{ name: "(a)\\b", qty: "1", unitPriceMinor: 1, totalMinor: 1 }],
      }),
    );
    expect(s).toContain("(\\(a\\)\\\\b)");
  });

  it("replaces non-Latin-1 and control characters with ?", () => {
    const s = latin1(
      renderQuotePdf({
        ...base,
        lines: [
          { name: "日本", qty: "1", unitPriceMinor: 1, totalMinor: 1 },
          { name: "a\tb", qty: "1", unitPriceMinor: 1, totalMinor: 1 },
        ],
      }),
    );
    expect(s).toContain("(??)");
    expect(s).toContain("(a?b)");
    expect(s).not.toContain("日");
  });

  it("truncates long item names with ...", () => {
    const s = latin1(
      renderQuotePdf({
        ...base,
        lines: [{ name: "W".repeat(300), qty: "1", unitPriceMinor: 1, totalMinor: 1 }],
      }),
    );
    expect(s).not.toContain("W".repeat(300));
    expect(s).toContain("...)");
  });

  it("shows Discount only when discountMinor > 0", () => {
    expect(latin1(renderQuotePdf(base))).not.toContain("(Discount)");
    expect(latin1(renderQuotePdf({ ...base, discountMinor: 500 }))).toContain("(Discount)");
  });

  it("paginates 120 lines, repeats the table header and prints page footers", () => {
    const lines = Array.from({ length: 120 }, (_, i) => ({
      name: `Item ${String(i + 1)}`,
      qty: "1",
      unitPriceMinor: 100,
      totalMinor: 100,
    }));
    const s = latin1(renderQuotePdf({ ...base, lines, totalMinor: 12000 }));
    const m = /\/Count (\d+)/.exec(s);
    const pages = Number(m?.[1]);
    expect(pages).toBeGreaterThan(1);
    expect(s).toContain(`Page 1 of ${String(pages)}`);
    expect(s.split("(Item) Tj").length - 1).toBe(pages);
  });
});

describe("formatMoney", () => {
  it.each([
    [12345, "USD", "USD 123.45"],
    [500, "JPY", "JPY 500"],
    [1234, "KWD", "KWD 1.234"],
    [-5, "USD", "-USD 0.05"],
    [0, "USD", "USD 0.00"],
  ])("formatMoney(%i, %s) -> %s", (minor, currency, expected) => {
    // Intl puts a no-break space between code and amount.
    expect(formatMoney(minor, currency).replace("\u00a0", " ")).toBe(expected);
  });

  it("rejects non-integer minor units", () => {
    expect(() => formatMoney(1.5, "USD")).toThrow(/integer/i);
  });
});

describe("composeMessage", () => {
  const head = { businessName: "Corner Shop", branchName: "Main St" };
  const order = {
    orderId: "o",
    customerId: "c",
    branchId: "b",
    no: 7,
    currency: "USD",
    totalMinor: 2200,
  } as const;

  it("names the quote, its total and how long prices hold", () => {
    const m = composeMessage(
      { ...order, kind: "quote_sent", quoteId: "q", validUntil: "2026-12-31" },
      head,
    );
    expect(m.subject).toBe("Your quote Q-000007 from Corner Shop");
    expect(m.body).toContain("22.00");
    expect(m.body).toContain("2026-12-31");
    expect(m.body.endsWith("Corner Shop, Main St")).toBe(true);
  });

  it("words ready by fulfilment and signs without a branch when there is none", () => {
    const pickup = composeMessage({ ...order, kind: "order_ready", fulfilment: "pickup" }, head);
    const delivery = composeMessage(
      { ...order, kind: "order_ready", fulfilment: "delivery" },
      head,
    );
    expect(pickup.body).not.toBe(delivery.body);
    expect(pickup.subject).toContain("O-000007");
    const bare = composeMessage(
      { ...order, kind: "order_cancelled" },
      { ...head, branchName: null },
    );
    expect(bare.body.endsWith("Corner Shop")).toBe(true);
  });
});
