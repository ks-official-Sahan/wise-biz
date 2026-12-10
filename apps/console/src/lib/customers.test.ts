import { describe, expect, it } from "vitest";

import {
  CONSENT_LABEL,
  addressText,
  buildAddress,
  buildAdjust,
  buildGroupName,
  buildProfilePatch,
  contactText,
  currentConsent,
  customerListQuery,
  eraseConfirmed,
  lookupBody,
  mergeRequest,
  profileForm,
  signedPoints,
  consentStateText,
  type CustomerProfile,
} from "./customers.ts";

const ID = "0190a000-0000-7000-8000-000000000011";
const OTHER = "0190a000-0000-7000-8000-000000000012";
const GROUP = "0190a000-0000-7000-8000-000000000013";

const profile: CustomerProfile = {
  id: ID,
  displayName: "Ada Lovelace",
  groupId: null,
  hasPhone: true,
  hasEmail: false,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-02T00:00:00.000Z",
  possibleDuplicateOf: null,
  mergedInto: null,
  phone: "+10000000000",
  email: null,
  note: null,
  addresses: [],
  consents: [],
};

describe("customer list query", () => {
  it("builds name, group and duplicate filters with a cursor, never phone or email", () => {
    expect(customerListQuery({ q: "  ada ", groupId: GROUP, duplicates: true }, "cur-1")).toBe(
      `limit=50&q=ada&groupId=${GROUP}&duplicates=true&after=cur-1`,
    );
  });

  it("omits empty filters", () => {
    expect(customerListQuery({ q: "   ", groupId: "", duplicates: false }, null)).toBe("limit=50");
  });
});

describe("lookup body", () => {
  it("sends a trimmed phone or email as the exact-match key", () => {
    expect(lookupBody("phone", " +10000000000 ")).toEqual({
      ok: true,
      body: { phone: "+10000000000" },
    });
    expect(lookupBody("email", "a@example.test")).toEqual({
      ok: true,
      body: { email: "a@example.test" },
    });
  });

  it("refuses an empty value before any request", () => {
    const r = lookupBody("phone", "  ");
    expect(r.ok).toBe(false);
  });
});

describe("contact and consent words", () => {
  it("says what contact details exist in words", () => {
    expect(contactText({ hasPhone: true, hasEmail: true })).toBe("Phone and email");
    expect(contactText({ hasPhone: true, hasEmail: false })).toBe("Phone only");
    expect(contactText({ hasPhone: false, hasEmail: true })).toBe("Email only");
    expect(contactText({ hasPhone: false, hasEmail: false })).toBe("No contact details");
  });

  it("names each consent purpose and its state without colour alone", () => {
    expect(CONSENT_LABEL.marketing_email).toBe("Marketing email");
    expect(consentStateText(true)).toBe("Granted");
    expect(consentStateText(false)).toBe("Not granted");
    expect(consentStateText(undefined)).toBe("No decision yet");
  });

  it("picks the current decision for a purpose", () => {
    const consents = [
      {
        id: "a",
        purpose: "loyalty" as const,
        granted: false,
        source: "pos",
        recordedAt: "2026-11-01T00:00:00.000Z",
      },
    ];
    expect(currentConsent(consents, "loyalty")?.granted).toBe(false);
    expect(currentConsent(consents, "marketing_sms")).toBeUndefined();
  });
});

describe("profile patch", () => {
  it("sends only the fields that changed, and an empty field as null", () => {
    const form = profileForm(profile);
    expect(buildProfilePatch(form, form)).toEqual({ ok: true, body: {} });
    const next = { ...form, phone: "", note: "VIP" };
    expect(buildProfilePatch(form, next)).toEqual({
      ok: true,
      body: { phone: null, note: "VIP" },
    });
  });

  it("requires a name and maps an empty group to null", () => {
    const form = profileForm(profile);
    const bad = buildProfilePatch(form, { ...form, displayName: "  " });
    expect(bad.ok).toBe(false);
    expect(buildProfilePatch(form, { ...form, groupId: GROUP })).toEqual({
      ok: true,
      body: { groupId: GROUP },
    });
    const cleared = buildProfilePatch({ ...form, groupId: GROUP }, { ...form, groupId: "" });
    expect(cleared).toEqual({ ok: true, body: { groupId: null } });
  });
});

describe("addresses, groups, adjustments", () => {
  it("writes an address on one line, skipping blank parts", () => {
    expect(
      addressText({
        id: ID,
        label: "Home",
        line1: "1 Main St",
        line2: "",
        city: "Colombo",
        postalCode: "00100",
        country: "LK",
        isDefault: true,
      }),
    ).toBe("1 Main St, Colombo, 00100, LK");
  });

  it("needs a line, a city and a two-letter country, and upper-cases the country", () => {
    const ok = buildAddress({
      label: "Home",
      line1: " 1 Main St ",
      line2: "",
      city: "Colombo",
      region: "",
      postalCode: "",
      country: "lk",
    });
    expect(ok).toEqual({
      ok: true,
      body: { label: "Home", line1: "1 Main St", city: "Colombo", country: "LK" },
    });
    const bad = buildAddress({
      label: "",
      line1: "",
      line2: "",
      city: "Colombo",
      region: "",
      postalCode: "",
      country: "LKA",
    });
    expect(bad.ok).toBe(false);
  });

  it("trims and bounds a group name", () => {
    expect(buildGroupName("  Staff ")).toEqual({ ok: true, body: { name: "Staff" } });
    expect(buildGroupName("   ").ok).toBe(false);
  });

  it("accepts a signed whole number of points, refuses zero and words", () => {
    expect(buildAdjust(ID, OTHER, { points: "+25", reason: " Goodwill " })).toEqual({
      ok: true,
      body: { id: OTHER, customerId: ID, points: 25, reason: "Goodwill" },
    });
    expect(buildAdjust(ID, OTHER, { points: "-7", reason: "Fix" }).ok).toBe(true);
    expect(buildAdjust(ID, OTHER, { points: "0", reason: "Fix" }).ok).toBe(false);
    expect(buildAdjust(ID, OTHER, { points: "ten", reason: "Fix" }).ok).toBe(false);
    expect(buildAdjust(ID, OTHER, { points: "5", reason: "  " }).ok).toBe(false);
  });

  it("formats a ledger amount with its sign", () => {
    expect(signedPoints(12)).toBe("+12");
    expect(signedPoints(-5)).toBe("-5");
  });
});

describe("merge and erase", () => {
  it("merges the other record into this one, or this one into the other", () => {
    expect(mergeRequest(ID, OTHER, "this")).toEqual({ sourceId: OTHER, intoId: ID });
    expect(mergeRequest(ID, OTHER, "other")).toEqual({ sourceId: ID, intoId: OTHER });
  });

  it("erase needs the word typed exactly, ignoring case and spaces", () => {
    expect(eraseConfirmed(" erase ")).toBe(true);
    expect(eraseConfirmed("yes")).toBe(false);
    expect(eraseConfirmed("")).toBe(false);
  });
});
