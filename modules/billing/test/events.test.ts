import { BILLING_TOPIC, EntitlementsChangedV1 } from "@wise-biz/contracts";
import { uuidv7 } from "@wise-biz/ids";
import { describe, expect, it } from "vitest";

import { entitlementsChanged } from "../src/events.ts";

describe("entitlementsChanged", () => {
  it("is a full envelope every producer shares (data carries tenantId + version)", () => {
    const tenantId = uuidv7();
    const ev = entitlementsChanged(
      {
        tenantId,
        now: new Date("2026-01-01T00:00:00Z"),
        ids: { uuidv7 },
        requestId: "r1",
        actor: { type: "user", id: uuidv7() },
      },
      7,
    );
    expect(ev.topic).toBe(BILLING_TOPIC);
    expect(ev.key).toBe(tenantId);
    const parsed = EntitlementsChangedV1.parse(ev.payload);
    expect(parsed.data).toEqual({ tenantId, version: 7 });
    expect(parsed.subject).toBe(tenantId);
    expect(parsed.id).toBe(ev.id);
  });
});
