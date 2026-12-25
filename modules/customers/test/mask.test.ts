import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { maskEmail, maskPhone } from "../src/domain/mask.ts";

describe("masking", () => {
  it("keeps only a hint of each value", () => {
    expect(maskPhone("+94771234567")).toBe("*********567");
    expect(maskEmail("jane.doe@example.test")).toBe("j***@example.test");
    expect(maskEmail("a@x.io")).toBe("***@x.io");
    expect(maskPhone("12345")).toBe("*****");
  });

  it("never returns a value whole, and shows at most 3 digits or 1 local character", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^\+?[0-9]{1,15}$/), (p) => {
        expect(maskPhone(p)).not.toBe(p);
        expect(maskPhone(p).replaceAll("*", "").length).toBeLessThanOrEqual(3);
      }),
    );
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9.]{1,20}$/), (local) => {
        const masked = maskEmail(`${local}@x.io`);
        expect(masked).not.toBe(`${local}@x.io`);
        expect(masked.split("***")[0]?.length).toBeLessThanOrEqual(1);
      }),
    );
  });
});
