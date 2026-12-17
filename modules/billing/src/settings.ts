import type { Q } from "./usage.ts";
import type pg from "pg";

export const SYSTEM_ACTOR = "00000000-0000-7000-8000-000000000001";

/** Platform timings (billing.settings). Days. `invoiceDueDays` is read by invoicing (#31), kept here with the rest. */
export interface LifecycleSettings {
  readonly invoiceDueDays: number;
  readonly pastDueDays: number;
  readonly graceDays: number;
  readonly suspensionNoticeDays: number;
  /** Lead times of the two owner notices before a grant ends (first, then final). */
  readonly grantNoticeFirstDays: number;
  readonly grantNoticeFinalDays: number;
  /** Platform VAT in basis points (1800 = 18%); invoicing reads it from the same table. */
  readonly vatRateBps: number;
}

export const DEFAULT_SETTINGS: LifecycleSettings = {
  invoiceDueDays: 7,
  pastDueDays: 3,
  graceDays: 14,
  suspensionNoticeDays: 3,
  grantNoticeFirstDays: 14,
  grantNoticeFinalDays: 3,
  vatRateBps: 1800,
};

const KEYS: Record<string, keyof LifecycleSettings> = {
  invoice_due_days: "invoiceDueDays",
  past_due_days: "pastDueDays",
  grace_days: "graceDays",
  suspension_notice_days: "suspensionNoticeDays",
  grant_notice_first_days: "grantNoticeFirstDays",
  grant_notice_final_days: "grantNoticeFinalDays",
  vat_rate_bps: "vatRateBps",
};

export async function readSettings(q: Q): Promise<LifecycleSettings> {
  const r = await q.query("select key, value from billing.settings");
  const out: { -readonly [K in keyof LifecycleSettings]: number } = { ...DEFAULT_SETTINGS };
  for (const row of r.rows) {
    const k = KEYS[String(row.key)];
    if (k !== undefined) out[k] = Number(row.value);
  }
  return out;
}

export interface LifecycleDeps {
  /** wb_worker pool: finds work through `billing.due_subscriptions` (ids only), writes in tenant transactions. */
  readonly pool: pg.Pool;
  readonly ids: { uuidv7(): string };
  readonly now: () => Date;
  readonly logger?: { error(obj: object, msg?: string): void };
}

export const defaultLogger = {
  info: (obj: object, msg?: string) => {
    process.stderr.write(`${JSON.stringify({ level: "info", msg, ...obj })}\n`);
  },
  error: (obj: object, msg?: string) => {
    process.stderr.write(`${JSON.stringify({ level: "error", msg, ...obj })}\n`);
  },
};
