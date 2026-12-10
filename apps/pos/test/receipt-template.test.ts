import { describe, expect, it } from "vitest";

import { pickReceiptTemplate } from "../src/features/tender/model/receipt-template.ts";

const row = (branchId: string | null, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    templateId: `t-${branchId ?? "default"}`,
    branchId,
    version: 1,
    paper: "58",
    invoicePrefix: "INV-",
    footerText: "Open daily\n\nSee you soon",
    blocks: [],
    ...over,
  });

describe("receipt template on the terminal", () => {
  it("prints with the branch override before the business default", () => {
    expect(
      pickReceiptTemplate([row(null), row("b1", { invoicePrefix: "B1-", paper: "80" })], "b1"),
    ).toEqual({ width: 80, invoicePrefix: "B1-", footer: ["Open daily", "See you soon"] });
  });

  it("falls back to the business default, ignoring other branches", () => {
    expect(pickReceiptTemplate([row("b2", { invoicePrefix: "B2-" }), row(null)], "b1")).toEqual({
      width: 58,
      invoicePrefix: "INV-",
      footer: ["Open daily", "See you soon"],
    });
  });

  it("prints the plain 80 mm receipt when nothing usable was synced", () => {
    const plain = { width: 80, invoicePrefix: "" };
    expect(pickReceiptTemplate([], "b1")).toEqual(plain);
    expect(pickReceiptTemplate(["not json", row(null, { paper: "A4" })], "b1")).toEqual(plain);
    expect(pickReceiptTemplate([row(null, { footerText: "  " })], "b1")).toEqual({
      width: 58,
      invoicePrefix: "INV-",
    });
  });

  it("prints the template's blocks in order, dropping ones this till does not know", () => {
    const blocks = [
      { type: "lines" },
      { type: "text", text: "Wifi: guest", align: "center" },
      { type: "hologram" },
      { type: "totals", align: "sideways" },
      "junk",
    ];
    expect(pickReceiptTemplate([row(null, { blocks })], "b1").blocks).toEqual([
      { type: "lines" },
      { type: "text", text: "Wifi: guest", align: "center" },
      { type: "totals" },
    ]);
  });
});
