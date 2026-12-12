import qrcode from "qrcode-generator";
import { describe, expect, it } from "vitest";

import { qrRuns } from "../src/features/tender/model/qr.ts";

describe("qr runs", () => {
  it("covers exactly the dark modules of the code, merged into horizontal runs", () => {
    const text = "upi://pay?tr=0193b1f0-7c2e-7a00-9c41-5d2b8e6f1a22&am=19.85";
    const { size, rows } = qrRuns(text);
    const qr = qrcode(0, "M");
    qr.addData(text, "Byte");
    qr.make();
    expect(size).toBe(qr.getModuleCount());
    for (let r = 0; r < size; r++) {
      const dark = new Set<number>();
      let prevEnd = -1;
      for (const [start, len] of rows[r] ?? []) {
        expect(start).toBeGreaterThan(prevEnd); // runs never touch: adjacent darks are one run
        for (let c = start; c < start + len; c++) dark.add(c);
        prevEnd = start + len;
      }
      for (let c = 0; c < size; c++) expect(dark.has(c)).toBe(qr.isDark(r, c));
    }
    // The finder pattern's top edge is one run of 7.
    expect(rows[0]?.[0]).toEqual([0, 7]);
  });

  it("encodes text as UTF-8 bytes, so non-Latin names scan", () => {
    const qr = qrcode(0, "M");
    qr.addData("\xE0\xB7\x81", "Byte"); // "ශ" (U+0DC1) in UTF-8
    qr.make();
    const { size, rows } = qrRuns("ශ");
    expect(size).toBe(qr.getModuleCount());
    for (let r = 0; r < size; r++)
      for (let c = 0; c < size; c++)
        expect((rows[r] ?? []).some(([s0, n]) => c >= s0 && c < s0 + n)).toBe(qr.isDark(r, c));
  });
});
