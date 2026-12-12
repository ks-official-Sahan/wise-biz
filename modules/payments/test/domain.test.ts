import { describe, expect, it } from "vitest";

import { transition } from "../src/domain.ts";

import type { IntentState } from "../src/domain.ts";
import type { GatewayEventType } from "@wise-biz/payments-adapters/gateway";

const T: Record<IntentState, Record<GatewayEventType, string>> = {
  created: ev("apply", "apply", "apply", "apply"),
  pending: ev("ignore", "apply", "apply", "apply"),
  succeeded: ev("ignore", "ignore", "ignore", "ignore"),
  failed: ev("ignore", "late_capture", "ignore", "ignore"),
  canceled: ev("ignore", "late_capture", "ignore", "ignore"),
};
function ev(p: string, s: string, f: string, c: string): Record<GatewayEventType, string> {
  return {
    "payment.pending": p,
    "payment.succeeded": s,
    "payment.failed": f,
    "payment.canceled": c,
    "refund.succeeded": "ignore",
    "refund.failed": "ignore",
  };
}

describe("transition", () => {
  for (const [state, row] of Object.entries(T))
    for (const [type, want] of Object.entries(row))
      it(`${state} + ${type} = ${want}`, () => {
        expect(transition(state as IntentState, type as GatewayEventType)).toBe(want);
      });
});
