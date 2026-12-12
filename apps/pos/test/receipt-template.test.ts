import { describe, expect, it } from "vitest";

import {
  pickReceiptLogo,
  pickReceiptTemplate,
} from "../src/features/tender/model/receipt-template.ts";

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

describe("receipt logo on the terminal", () => {
  const logo = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ width: 16, height: 2, bits: "/wAP8A==", ...over });

  it("prints the synced raster behind a GS v 0 header", () => {
    expect(Array.from(pickReceiptLogo(logo(), 58) ?? [])).toEqual([
      0x1d, 0x76, 0x30, 0, 2, 0, 2, 0, 0xff, 0x00, 0x0f, 0xf0,
    ]);
  });

  it("prints nothing when no logo has synced", () => {
    expect(pickReceiptLogo(undefined, 80)).toBeUndefined();
  });

  it("skips a logo wider than the paper rather than garbling the receipt", () => {
    const wide = logo({ width: 392, height: 1, bits: btoa("\0".repeat(49)) });
    expect(pickReceiptLogo(wide, 58)).toBeUndefined();
    expect(pickReceiptLogo(wide, 80)).toHaveLength(8 + 49);
  });

  it("skips malformed rows", () => {
    expect(pickReceiptLogo("not json", 80)).toBeUndefined();
    expect(pickReceiptLogo(logo({ width: 12 }), 80)).toBeUndefined();
    expect(pickReceiptLogo(logo({ height: 241 }), 80)).toBeUndefined();
    expect(pickReceiptLogo(logo({ height: 3 }), 80)).toBeUndefined();
    expect(pickReceiptLogo(logo({ bits: "%%%%" }), 80)).toBeUndefined();
  });
});
