import { ERROR_CODES, ERROR_TYPE_BASE } from "./codes.ts";
import { isDomainError } from "./domain-error.ts";

import type { ErrorCode } from "./codes.ts";
import type { FieldError } from "./domain-error.ts";

/** RFC 9457 problem details. Mirrors `Problem` in @wise-biz/contracts. */
export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  code: ErrorCode;
  detail: string;
  requestId: string;
  errors?: readonly FieldError[] | undefined;
  /** Only on ENTITLEMENT_REQUIRED and LIMIT_REACHED: the feature key, the plan's limit and the plans that include it. */
  entitlement?: EntitlementInfo | undefined;
}

export interface EntitlementInfo {
  key: string;
  limit?: number | undefined;
  plans: string[];
}

/** Allowlist copy of `details.entitlement`, by shape; anything else is dropped. */
function entitlementOf(details: unknown): EntitlementInfo | undefined {
  const e = (details as { entitlement?: unknown } | null | undefined)?.entitlement as
    Partial<EntitlementInfo> | null | undefined;
  if (typeof e !== "object" || e === null) return undefined;
  const { key, limit, plans } = e;
  if (
    typeof key !== "string" ||
    !Array.isArray(plans) ||
    !plans.every((p) => typeof p === "string")
  ) {
    return undefined;
  }
  if (limit !== undefined && !Number.isFinite(limit)) return undefined;
  return limit === undefined ? { key, plans: [...plans] } : { key, limit, plans: [...plans] };
}

/**
 * Safe for the wire: non-domain errors collapse to INTERNAL with a generic detail,
 * and domain `details` are never copied, except the allowlisted `entitlement` of the two 402 codes.
 */
export function toProblem(err: unknown, requestId: string): ProblemDetails {
  if (!isDomainError(err)) return build("INTERNAL", "Internal error", requestId);
  const problem = build(err.code, err.message, requestId);
  if (err.fieldErrors && err.fieldErrors.length > 0) {
    problem.errors = err.fieldErrors.map(({ path, message }) => ({ path, message }));
  }
  if (err.code === "ENTITLEMENT_REQUIRED" || err.code === "LIMIT_REACHED") {
    const entitlement = entitlementOf(err.details);
    if (entitlement) problem.entitlement = entitlement;
  }
  return problem;
}

function build(code: ErrorCode, detail: string, requestId: string): ProblemDetails {
  const { status, title, slug } = ERROR_CODES[code];
  return { type: `${ERROR_TYPE_BASE}${slug}`, title, status, code, detail, requestId };
}
