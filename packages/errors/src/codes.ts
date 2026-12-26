/**
 * Stable error code registry. Clients switch on `code`, never on text.
 *
 * There is deliberately no FORBIDDEN/403: unauthorized access to admin and
 * platform surfaces returns NOT_FOUND (404) so a surface never confirms it exists
 * (AGENTS.md non-negotiable 7).
 */
export const ERROR_CODES = Object.freeze({
  VALIDATION_FAILED: { status: 422, title: "Validation failed", slug: "validation/failed" },
  NOT_FOUND: { status: 404, title: "Not found", slug: "not-found" },
  UNAUTHENTICATED: { status: 401, title: "Authentication required", slug: "unauthenticated" },
  /** A platform admin's session has no recent passkey sign-in (ADR 0055). Anyone else on /v1/platform/* gets NOT_FOUND. */
  PASSKEY_REQUIRED: { status: 401, title: "Passkey sign-in required", slug: "passkey-required" },
  /** The terminal was revoked or blacklisted: it must wipe local data and enroll again. */
  DEVICE_REVOKED: { status: 401, title: "Device revoked", slug: "device/revoked" },
  /** The terminal is enrolled but may not sell now (suspended or pending). */
  DEVICE_INACTIVE: { status: 401, title: "Device inactive", slug: "device/inactive" },
  CONFLICT: { status: 409, title: "Conflict", slug: "conflict" },
  IDEMPOTENCY_MISMATCH: {
    status: 422,
    title: "Idempotency key reused with a different request",
    slug: "idempotency/mismatch",
  },
  IDEMPOTENCY_IN_PROGRESS: {
    status: 409,
    title: "Request with this idempotency key is in progress",
    slug: "idempotency/in-progress",
  },
  STOCK_INSUFFICIENT: { status: 409, title: "Insufficient stock", slug: "stock/insufficient" },
  /** An online loyalty redemption asks for more points than the customer can spend now (balance, debt or expired points). */
  INSUFFICIENT_POINTS: {
    status: 409,
    title: "Insufficient points",
    slug: "loyalty/insufficient-points",
  },
  /** A sync batch skips device sequence numbers: the device resends from `details.expectedSeq`. */
  SEQUENCE_GAP: { status: 409, title: "Sequence gap", slug: "sync/sequence-gap" },
  /** A command breaks the device's signed hash chain: the device is quarantined (tamper or corruption). */
  CHAIN_BROKEN: { status: 409, title: "Chain broken", slug: "sync/chain-broken" },
  /** A terminal's totals disagree with the server's for the same pricing inputs, beyond tolerance (ADR 0014). */
  PRICE_MISMATCH: { status: 409, title: "Price mismatch", slug: "pricing/mismatch" },
  ENTITLEMENT_REQUIRED: {
    status: 402,
    title: "Plan upgrade required",
    slug: "entitlement-required",
  },
  /** A countable limit (`terminals.max`, ...) is full: the problem carries `entitlement`: the feature key, the limit and the plans above it. */
  LIMIT_REACHED: { status: 402, title: "Plan limit reached", slug: "limit-reached" },
  PAYLOAD_TOO_LARGE: { status: 413, title: "Payload too large", slug: "payload-too-large" },
  RATE_LIMITED: { status: 429, title: "Too many requests", slug: "rate-limited" },
  RATE_LIMIT_UNAVAILABLE: {
    status: 503,
    title: "Rate limiter unavailable",
    slug: "rate-limit-unavailable",
  },
  /** The object store reached its monthly free-tier cap (ADR 0023): uploads and downloads pause until the period resets. */
  STORAGE_QUOTA_EXCEEDED: {
    status: 503,
    title: "Storage quota reached",
    slug: "storage/quota-exceeded",
  },
  // The only 403: a browser cookie request from an origin we do not trust (CSRF guard). It reveals nothing about
  // any resource, so it does not break "unauthorized = 404" for admin/platform surfaces.
  ORIGIN_REJECTED: { status: 403, title: "Origin rejected", slug: "origin-rejected" },
  CURRENCY_MISMATCH: { status: 422, title: "Currency mismatch", slug: "money/currency-mismatch" },
  PRECONDITION_FAILED: { status: 412, title: "Precondition failed", slug: "precondition-failed" },
  INTERNAL: { status: 500, title: "Internal error", slug: "internal" },
} as const);

export type ErrorCode = keyof typeof ERROR_CODES;

export const ERROR_TYPE_BASE = "https://errors.wise-biz.dev/";
