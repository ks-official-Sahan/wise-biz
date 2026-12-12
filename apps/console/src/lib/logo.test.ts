import { describe, expect, it } from "vitest";

import { fileProblem, packReceipt, receiptSize } from "./logo.ts";

const px = (...p: [number, number, number, number][]) => Uint8ClampedArray.from(p.flat());
const BLACK: [number, number, number, number] = [0, 0, 0, 255];
const WHITE: [number, number, number, number] = [255, 255, 255, 255];
const CLEAR: [number, number, number, number] = [0, 0, 0, 0];

describe("fileProblem", () => {
  it("accepts PNG, JPEG and WebP up to 2 MB", () => {
    expect(fileProblem({ type: "image/png", size: 2 * 1024 * 1024 })).toBeNull();
    expect(fileProblem({ type: "image/jpeg", size: 1 })).toBeNull();
    expect(fileProblem({ type: "image/webp", size: 1 })).toBeNull();
  });
  it("refuses other types, SVG included, and big files", () => {
    expect(fileProblem({ type: "image/svg+xml", size: 1 })).toBe("Use a PNG, JPEG or WebP image.");
    expect(fileProblem({ type: "image/png", size: 2 * 1024 * 1024 + 1 })).toBe(
      "Use an image under 2 MB.",
    );
  });
});

describe("receiptSize", () => {
  it("keeps a small image, rounding the width down to a whole byte", () => {
    expect(receiptSize(100, 50)).toEqual({ width: 96, height: 48 });
  });
  it("fits a wide image to 384 dots", () => {
    expect(receiptSize(1000, 100)).toEqual({ width: 384, height: 38 });
  });
  it("fits a tall image to 160 rows", () => {
    expect(receiptSize(400, 800)).toEqual({ width: 80, height: 160 });
  });
  it("never goes under one byte wide", () => {
    expect(receiptSize(3, 3)).toEqual({ width: 8, height: 8 });
  });
  it("caps the rows even for a sliver-thin image", () => {
    expect(receiptSize(1, 1000)).toEqual({ width: 8, height: 160 });
  });
});

describe("packReceipt", () => {
  it("packs black as dots, MSB first", () => {
    const r = packReceipt(px(BLACK, BLACK, BLACK, BLACK, WHITE, WHITE, WHITE, WHITE), 8, 1);
    expect(r).toEqual({ width: 8, height: 1, bits: "8A==" }); // 0xF0
  });
  it("treats transparent pixels as paper", () => {
    const r = packReceipt(px(CLEAR, CLEAR, CLEAR, CLEAR, CLEAR, CLEAR, CLEAR, BLACK), 8, 1);
    expect(r.bits).toBe("AQ=="); // 0x01
  });
  it("packs one byte per 8 dots per row", () => {
    const row = [BLACK, WHITE, BLACK, WHITE, BLACK, WHITE, BLACK, WHITE] as const;
    const r = packReceipt(px(...row, ...row), 8, 2);
    expect(r.bits).toBe("qqo="); // 0xAA 0xAA
  });
});
