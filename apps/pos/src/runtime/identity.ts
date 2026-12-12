import { reportError } from "./report.ts";

import type { DeviceIdentity } from "../platform/index.ts";

const isIdentity = (v: unknown): v is DeviceIdentity => {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.deviceId === "string" &&
    typeof o.tenantId === "string" &&
    typeof o.branchId === "string" &&
    (typeof o.secretKey === "string" || typeof o.keyId === "string")
  );
};

/**
 * The saved device identity, or undefined when there is none. A value that is there but unreadable also sends the till
 * back to enrolment, and is reported so a corrupt vault is visible rather than a silent re-enrolment.
 */
export function parseIdentity(raw: string | null | undefined): DeviceIdentity | undefined {
  if (raw === null || raw === undefined) return undefined;
  try {
    const v: unknown = JSON.parse(raw);
    if (isIdentity(v)) return v;
  } catch {
    // reported below
  }
  reportError(
    new Error("The saved terminal identity is unreadable; the terminal must enrol again."),
  );
  return undefined;
}
