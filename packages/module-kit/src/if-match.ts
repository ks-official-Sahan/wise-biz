import { DomainError } from "@wise-biz/errors";

/** If-Match carries the row version (an ETag may quote it or mark it weak). Missing or malformed is a 422. */
export function parseIfMatch(header: string | undefined): number {
  const m = /^(?:W\/)?"?(\d{1,9})"?$/.exec(header?.trim() ?? "");
  if (m?.[1] === undefined) {
    throw new DomainError(
      "VALIDATION_FAILED",
      "If-Match header with the current version is required",
    );
  }
  return Number(m[1]);
}

/** The row moved on since the client read it: 412. */
export const stale = (): DomainError =>
  new DomainError("PRECONDITION_FAILED", "Version is out of date; reload and retry");
