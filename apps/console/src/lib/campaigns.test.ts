import { describe, expect, it } from "vitest";

import {
  AUDIENCE_RULE,
  CAMPAIGN_FORM_EMPTY,
  audienceText,
  audiencePath,
  buildCampaign,
  campaignPath,
  countersText,
  formFromCampaign,
  isDirty,
  segmentText,
  sendPath,
  type Campaign,
  type CampaignForm,
} from "./campaigns.ts";
import { formatPrice } from "./pricing.ts";

const ID = "0190a000-0000-7000-8000-000000000021";
const GROUP = "0190a000-0000-7000-8000-000000000022";

const FILLED: CampaignForm = {
  name: "  Spring offer ",
  subject: "Spring is here",
  body: "Hello,\nCome in.",
  recencyDays: "30",
  minFrequency: "3",
  minSpend: "12.50",
  groupId: GROUP,
};

const campaign: Campaign = {
  id: ID,
  name: "Spring offer",
  subject: "Spring is here",
  body: "Hello,\nCome in.",
  segment: { recencyDays: 30, minFrequency: 3, minMonetaryMinor: 1250, groupId: GROUP },
  status: "draft",
  createdAt: "2026-12-01T00:00:00.000Z",
  queuedAt: null,
  sentAt: null,
  sentCount: 0,
  skippedCount: 0,
  failedCount: 0,
};

describe("campaign paths", () => {
  it("builds the collection, one campaign, its audience and its send path", () => {
    expect(campaignPath()).toBe("/v1/customers/campaigns");
    expect(campaignPath(ID)).toBe(`/v1/customers/campaigns/${ID}`);
    expect(audiencePath(ID)).toBe(`/v1/customers/campaigns/${ID}/audience`);
    expect(sendPath(ID)).toBe(`/v1/customers/campaigns/${ID}/send`);
  });

  it("URL-encodes ids so a stray character cannot change the route", () => {
    expect(campaignPath("a/b?c")).toBe("/v1/customers/campaigns/a%2Fb%3Fc");
  });
});

describe("buildCampaign", () => {
  it("shapes a valid form into the API body, converting spend to minor units", () => {
    const built = buildCampaign(FILLED, "LKR");
    expect(built).toEqual({
      ok: true,
      body: {
        name: "Spring offer",
        subject: "Spring is here",
        body: "Hello,\nCome in.",
        segment: { recencyDays: 30, minFrequency: 3, minMonetaryMinor: 1250, groupId: GROUP },
      },
    });
  });

  it("sends null for blank segment rules and no group", () => {
    const built = buildCampaign(
      { ...FILLED, recencyDays: " ", minFrequency: "", minSpend: "", groupId: "" },
      "LKR",
    );
    expect(built.ok && built.body.segment).toEqual({
      recencyDays: null,
      minFrequency: null,
      minMonetaryMinor: null,
      groupId: null,
    });
  });

  it("accepts a zero spend floor and rejects a negative or unreadable one", () => {
    expect(buildCampaign({ ...FILLED, minSpend: "0" }, "LKR")).toMatchObject({
      ok: true,
      body: { segment: { minMonetaryMinor: 0 } },
    });
    const bad = buildCampaign({ ...FILLED, minSpend: "-1" }, "LKR");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.has("minSpend")).toBe(true);
  });

  it("enforces the API bounds on every field", () => {
    const empty = buildCampaign(CAMPAIGN_FORM_EMPTY, "LKR");
    expect(!empty.ok && [...empty.errors.keys()].sort()).toEqual(["body", "name", "subject"]);

    const tooLong = buildCampaign(
      {
        ...FILLED,
        name: "x".repeat(101),
        subject: "y".repeat(151),
        body: "z".repeat(10_001),
        recencyDays: "3651",
        minFrequency: "0",
      },
      "LKR",
    );
    expect(!tooLong.ok && [...tooLong.errors.keys()].sort()).toEqual([
      "body",
      "minFrequency",
      "name",
      "recencyDays",
      "subject",
    ]);
  });

  it("refuses a subject with a line break, which would split an email header", () => {
    const built = buildCampaign({ ...FILLED, subject: "Hi\r\nBcc: x@example.test" }, "LKR");
    expect(!built.ok && built.errors.get("subject")).toBe(
      "Subject must be 1 to 150 characters on one line.",
    );
  });

  it("keeps line breaks in the body but rejects a whitespace-only body", () => {
    expect(buildCampaign({ ...FILLED, body: "   " }, "LKR").ok).toBe(false);
    expect(buildCampaign({ ...FILLED, body: "a\n\nb" }, "LKR")).toMatchObject({
      ok: true,
      body: { body: "a\n\nb" },
    });
  });
});

describe("formFromCampaign and isDirty", () => {
  it("loads a saved campaign back into the form in major units", () => {
    expect(formFromCampaign(campaign, "LKR")).toEqual({
      name: "Spring offer",
      subject: "Spring is here",
      body: "Hello,\nCome in.",
      recencyDays: "30",
      minFrequency: "3",
      minSpend: "12.50",
      groupId: GROUP,
    });
  });

  it("round-trips a saved campaign to the same body", () => {
    expect(isDirty(formFromCampaign(campaign, "LKR"), campaign, "LKR")).toBe(false);
  });

  it("is dirty after an edit, so Send is held until the change is saved", () => {
    expect(isDirty({ ...formFromCampaign(campaign, "LKR"), minSpend: "13" }, campaign, "LKR")).toBe(
      true,
    );
  });
});

describe("plain words", () => {
  it("describes the segment in words, and says so when there is no rule", () => {
    expect(segmentText(campaign.segment, "Staff", "LKR")).toBe(
      `Bought in the last 30 days, at least 3 visits, spent at least ${formatPrice(1250, "LKR")}, in group Staff`,
    );
    expect(
      segmentText(
        { recencyDays: 1, minFrequency: 1, minMonetaryMinor: null, groupId: null },
        undefined,
        "LKR",
      ),
    ).toBe("Bought in the last 1 day, at least 1 visit");
    expect(
      segmentText(
        { recencyDays: null, minFrequency: null, minMonetaryMinor: null, groupId: null },
        undefined,
        "LKR",
      ),
    ).toBe("All customers");
  });

  it("names an archived group that a campaign still points at", () => {
    expect(
      segmentText(
        { recencyDays: null, minFrequency: null, minMonetaryMinor: null, groupId: GROUP },
        undefined,
        "LKR",
      ),
    ).toBe("In group (archived)");
  });

  it("counts sent, skipped and failed in words", () => {
    expect(countersText({ ...campaign, sentCount: 4, skippedCount: 2, failedCount: 1 })).toBe(
      "Sent 4, skipped 2, failed 1",
    );
  });

  it("states the marketing and email rule and sizes the audience line", () => {
    expect(AUDIENCE_RULE).toBe(
      "Only customers who agreed to marketing and have an email address get it.",
    );
    expect(audienceText(0)).toBe("No customers match yet, so nothing would be sent.");
    expect(audienceText(1)).toBe("1 customer will get this.");
    expect(audienceText(12)).toBe("12 customers will get this.");
  });
});
