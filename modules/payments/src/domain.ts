import type { GatewayEventType } from "@wise-biz/payments-adapters/gateway";

export type IntentState = "created" | "pending" | "succeeded" | "failed" | "canceled";
export type Decision = "apply" | "late_capture" | "ignore";

const OPEN: ReadonlySet<IntentState> = new Set(["created", "pending"]);
export const isOpen = (s: IntentState): boolean => OPEN.has(s);

/**
 * What a verified gateway event does to an intent (ADR 0032 rule 4). Pure.
 * `apply`: the guarded UPDATE moves it on. `late_capture`: money arrived after cancel/fail: state stays, refund.
 * `ignore`: nothing to do (terminal state, repeat, or a refund event this module does not act on).
 */
export function transition(state: IntentState, type: GatewayEventType): Decision {
  switch (type) {
    case "payment.pending":
      return state === "created" ? "apply" : "ignore";
    case "payment.succeeded":
      if (isOpen(state)) return "apply";
      return state === "canceled" || state === "failed" ? "late_capture" : "ignore";
    case "payment.failed":
    case "payment.canceled":
      return isOpen(state) ? "apply" : "ignore";
    case "refund.succeeded":
    case "refund.failed":
      return "ignore";
  }
}
