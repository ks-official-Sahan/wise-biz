import { serializeHlc } from "@wise-biz/ids";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { currentConsents } from "../src/domain/consent.ts";
import { normalizeEmail } from "../src/domain/email.ts";
import { mergeFields } from "../src/domain/merge.ts";
import { callingCodeFor, normalizePhone } from "../src/domain/phone.ts";

describe("normalizePhone", () => {
  it.each([
    ["+94 77 000 0001", "94", "+94770000001"],
    ["077-000-0001", "94", "+94770000001"],
    ["0094 77 000 0001", "94", "+94770000001"],
    ["(77) 000.0001", "94", "+94770000001"],
    ["+1 (555) 000-0001", "94", "+15550000001"],
    // trunk zero written after the country code: "(0)" anywhere, or a bare 0 in the tenant's own country code
    ["+94 (0)77 000 0001", "94", "+94770000001"],
    ["+94 077 000 0001", "94", "+94770000001"],
    ["+44 (0)20 0000 0001", "94", "+442000000001"],
    // country code typed without the + : the digits are too long for a national number but fit with the code
    ["94 77 000 0001", "94", "+94770000001"],
    ["1 555 000 0001", "1", "+15550000001"],
    // a national number that merely starts with the code digits stays national
    ["91 2345 6789", "91", "+919123456789"],
  ])("%s -> %s", (raw, code, out) => {
    expect(normalizePhone(raw, code)).toBe(out);
  });
  it.each([
    ["", "94"],
    ["+123", "94"],
    ["+1234567890123456", "94"],
    ["abc", "94"],
    ["+94 77 000x0001", "94"],
    ["770000001", null],
    ["0770000001", null],
  ])("rejects %s (%s)", (raw, code) => {
    expect(normalizePhone(raw, code)).toBeNull();
  });
  it("accepts + numbers without a country code", () => {
    expect(normalizePhone("+94770000001", null)).toBe("+94770000001");
  });
  it("strips the trunk 0 only once, so normalizing again is a no-op", () => {
    for (const raw of ["+9400000000", "+94000000000", "+940770000001"]) {
      const n = normalizePhone(raw, "94");
      expect(n).not.toBeNull();
      expect(normalizePhone(n ?? "", "94")).toBe(n);
    }
  });
  it("is idempotent and format-insensitive", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[0-9]{9,12}$/), (d) => {
        const n = normalizePhone(`+${d}`, "94");
        if (n === null) return true;
        expect(normalizePhone(n, "94")).toBe(n);
        expect(normalizePhone(`+${d.replace(/(\d{3})/g, "$1 ")}`, "94")).toBe(n);
        return true;
      }),
    );
  });
});

describe("callingCodeFor", () => {
  it("maps known countries and nulls the rest", () => {
    expect(callingCodeFor("LK")).toBe("94");
    expect(callingCodeFor("US")).toBe("1");
    expect(callingCodeFor("NZ")).toBe("64");
    expect(callingCodeFor("ZZ")).toBeNull();
  });
});

describe("normalizeEmail", () => {
  it("trims and lowercases", () => {
    expect(normalizeEmail("  A@Example.TEST ")).toBe("a@example.test");
  });
  it.each(["", "a", "a@", "@b.test", "a b@c.test", "a@b", `${"a".repeat(250)}@b.test`])(
    "rejects %s",
    (e) => {
      expect(normalizeEmail(e)).toBeNull();
    },
  );
});

const ts = (wallMs: number, counter = 0, node = "n") => serializeHlc({ wallMs, counter, node });
const stamp = (wallMs: number, counter = 0, node = "n") => ({ wallMs, counter, node });

describe("mergeFields", () => {
  const current = { displayName: ts(1000), phone: ts(2000) };
  it("applies newer and unseen fields, ignores equal and older", () => {
    const r = mergeFields(current, ["displayName", "phone", "email", "note"], stamp(2000));
    expect(r.apply).toEqual(["displayName", "email", "note"]);
    expect(r.ignored).toEqual(["phone"]);
  });
  it("breaks ties by counter then node", () => {
    expect(mergeFields(current, ["phone"], stamp(2000, 1)).apply).toEqual(["phone"]);
    expect(mergeFields(current, ["phone"], stamp(2000, 0, "z")).apply).toEqual(["phone"]);
    expect(mergeFields(current, ["phone"], stamp(2000, 0, "a")).ignored).toEqual(["phone"]);
  });
  it("partitions the fields", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 3000 }), (w) => {
        const r = mergeFields(current, ["displayName", "phone", "groupId"], stamp(w));
        expect([...r.apply, ...r.ignored].sort()).toEqual(["displayName", "groupId", "phone"]);
      }),
    );
  });
});

describe("currentConsents", () => {
  it("keeps the latest record per purpose", () => {
    const rec = (
      purpose: "loyalty" | "marketing_sms",
      granted: boolean,
      at: number,
      id: string,
    ) => ({
      id,
      purpose,
      granted,
      recordedAt: new Date(at),
    });
    const r = currentConsents([
      rec("loyalty", true, 1, "a"),
      rec("loyalty", false, 3, "c"),
      rec("loyalty", true, 2, "b"),
      rec("marketing_sms", true, 1, "d"),
    ]);
    expect(r.map((c) => [c.purpose, c.granted])).toEqual([
      ["loyalty", false],
      ["marketing_sms", true],
    ]);
  });
});
