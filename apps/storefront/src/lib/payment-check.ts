/** How long the order page keeps rechecking after the shopper comes back from the gateway, and how often. */
export const CHECK_FOR_MS = 30_000;
export const CHECK_EVERY_MS = 2_000;
/** A marker older than this is from an earlier visit, not a return from the gateway. */
const STALE_MS = 30 * 60_000;

export const paymentMarkerKey = (orderId: string): string => `wb-paying:${orderId}`;

/**
 * State of an unpaid order page, from when the shopper left for the gateway (`leftAt`, epoch ms, or null).
 * checking: recheck every CHECK_EVERY_MS. late: stop and say the payment has not arrived. idle: show nothing.
 */
export function paymentCheck(leftAt: number | null, now: number): "idle" | "checking" | "late" {
  if (leftAt === null || !Number.isFinite(leftAt) || now < leftAt || now - leftAt > STALE_MS)
    return "idle";
  return now - leftAt < CHECK_FOR_MS ? "checking" : "late";
}
