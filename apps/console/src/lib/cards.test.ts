import { describe, expect, it } from "vitest";

import { CODE128_PATTERNS, DEFAULT_CARD, cardCode, cardProblems, code128Modules } from "./cards.ts";

const START_B = "11010010000";
const STOP = "1100011101011";

describe("code128Modules", () => {
  it("has 107 patterns of 11 modules (stop 13) and unique data symbols", () => {
    expect(CODE128_PATTERNS).toHaveLength(107);
    CODE128_PATTERNS.slice(0, 106).forEach((p) => {
      expect(p).toHaveLength(11);
    });
    expect(CODE128_PATTERNS[106]).toBe(STOP);
    expect(new Set(CODE128_PATTERNS.slice(0, 103)).size).toBe(103);
  });

  it("encodes 'A' as start B, A, checksum 34, stop", () => {
    // 'A' = value 33; checksum (104 + 33) mod 103 = 34 ('B').
    expect(code128Modules("A")).toBe(`${START_B}1010001100010001011000${STOP}`);
  });

  it("weights the checksum by position", () => {
    // "AB": (104 + 33*1 + 34*2) mod 103 = 205 mod 103 = 102 -> pattern 411131.
    expect(code128Modules("AB")).toBe(`${START_B}101000110001000101100011110101110${STOP}`);
  });

  it("refuses characters Code128B cannot carry", () => {
    expect(code128Modules("café")).toBeNull();
    expect(code128Modules("")).toBeNull();
  });
});

describe("cardCode", () => {
  it("mirrors the till's WBC1 prefix", () => {
    expect(cardCode("0190a8f0-0000-7000-8000-000000000001")).toBe(
      "WBC1:0190a8f0-0000-7000-8000-000000000001",
    );
  });
});

describe("cardProblems", () => {
  it("accepts the default card", () => {
    expect(cardProblems(DEFAULT_CARD)).toEqual([]);
  });

  it("needs the scannable code on one side", () => {
    expect(cardProblems({ ...DEFAULT_CARD, back: [{ type: "number" }] })).toContain(
      "A card needs the scannable code on one side.",
    );
  });

  it("caps blocks per side and text length", () => {
    const many = Array.from({ length: 9 }, () => ({ type: "text" as const, text: "x" }));
    expect(cardProblems({ ...DEFAULT_CARD, front: many })).toContain(
      "Each side can have at most 8 blocks.",
    );
    expect(
      cardProblems({ ...DEFAULT_CARD, front: [{ type: "text", text: "x".repeat(81) }] }),
    ).toContain("Free text is at most 80 characters.");
  });
});
