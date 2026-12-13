import { CreateCustomerCommandSchema } from "@wise-biz/contracts";
import { TransportError } from "@wise-biz/sync";

import { parseCardCode } from "../../loyalty/model/loyalty.ts";

import type { OutboxTx, Queryable } from "@wise-biz/sync";

/** What the till keeps about a customer on this device: id and display name, never phone or email (ADR 0027). */
export interface RecentCustomer {
  readonly id: string;
  readonly displayName: string;
}

/** Sends `POST /v1/customers/lookup` (signed). Throws `TransportError` on a failure. */
export type LookupPort = (body: { phone?: string; email?: string }) => Promise<{ body: unknown }>;

export type LookupResult =
  | { readonly ok: true; readonly customer: RecentCustomer }
  | { readonly ok: false; readonly reason: "offline" | "not_found" | "limited" | "error" };

/** The only online step of attaching a customer. Every failure is a reason, never a throw: the sale goes on. */
export async function lookupCustomer(
  port: LookupPort | undefined,
  q: { phone?: string; email?: string },
): Promise<LookupResult> {
  if (port === undefined) return { ok: false, reason: "offline" };
  if ((q.phone === undefined) === (q.email === undefined)) return { ok: false, reason: "error" };
  try {
    const { body } = await port(q);
    const c = (body ?? {}) as { id?: unknown; displayName?: unknown };
    if (typeof c.id !== "string" || typeof c.displayName !== "string")
      return { ok: false, reason: "error" };
    return { ok: true, customer: { id: c.id, displayName: c.displayName } };
  } catch (e) {
    if (e instanceof TransportError) {
      if (e.status === 0) return { ok: false, reason: "offline" };
      if (e.status === 404) return { ok: false, reason: "not_found" };
      if (e.status === 429) return { ok: false, reason: "limited" };
    }
    return { ok: false, reason: "error" };
  }
}

const RECENT_KEY = "pos.recent_customers";
const RECENT_MAX = 20;

export async function recentCustomers(db: Queryable): Promise<RecentCustomer[]> {
  const row = await db.get<{ value: string }>("SELECT value FROM kv WHERE key = ?", [RECENT_KEY]);
  if (row === undefined) return [];
  try {
    const list = JSON.parse(row.value) as unknown;
    if (!Array.isArray(list)) return [];
    return list
      .filter(
        (c): c is RecentCustomer =>
          typeof (c as Partial<RecentCustomer> | null)?.id === "string" &&
          typeof (c as Partial<RecentCustomer>).displayName === "string",
      )
      .map((c) => ({ id: c.id, displayName: c.displayName }));
  } catch {
    return [];
  }
}

/** Most recent first, one entry per customer, at most 20. */
export async function rememberCustomer(
  db: Queryable & { run: OutboxTx["run"] },
  c: RecentCustomer,
): Promise<void> {
  const next = [
    { id: c.id, displayName: c.displayName },
    ...(await recentCustomers(db)).filter((r) => r.id !== c.id),
  ].slice(0, RECENT_MAX);
  await db.run(
    "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    [RECENT_KEY, JSON.stringify(next)],
  );
}

export interface QuickCreateDeps {
  readonly transaction: <T>(fn: (tx: OutboxTx) => Promise<T>) => Promise<T>;
  readonly newId: () => string;
}

const NewCustomer = CreateCustomerCommandSchema.omit({ meta: true });

/**
 * Creates a customer on the till: queues `create_customer` and records the recent in ONE local transaction. The outbox
 * is ordered, so the command reaches the server before any sale that names this id. No network.
 */
export async function quickCreate(
  deps: QuickCreateDeps,
  input: { displayName: string; phone?: string; email?: string },
): Promise<RecentCustomer> {
  const body = NewCustomer.parse({ customerId: deps.newId(), ...input });
  await deps.transaction(async (tx) => {
    await tx.enqueue("create_customer", body);
    await rememberCustomer(tx, { id: body.customerId, displayName: body.displayName });
  });
  return { id: body.customerId, displayName: body.displayName };
}

/** The customer id in a scanned loyalty card code, or undefined for any other scan. */
export const attachFromScan = (text: string): string | undefined => parseCardCode(text);

/** What to show for a customer id: the recent's name, or "Card customer" plus a short id for an unknown card. */
export function customerLabel(id: string, recents: readonly RecentCustomer[]): string {
  return recents.find((r) => r.id === id)?.displayName ?? `Card customer ${id.slice(-6)}`;
}

/** The controller's customer methods, as the sheet uses them. */
export interface CustomerPort {
  readonly recent: () => Promise<RecentCustomer[]>;
  readonly lookup: (q: { phone?: string; email?: string }) => Promise<LookupResult>;
  readonly quickCreate: (input: {
    displayName: string;
    phone?: string;
    email?: string;
  }) => Promise<RecentCustomer>;
}

/**
 * The customer behind a mobile number, for keeping change as points (ADR 0037): found online, or joined as a new
 * loyalty member when not found or offline (queued; the server flags a phone that clashes instead of losing the sale).
 * Throws when the lookup is limited, fails or is slow: joining then could split an existing member's points.
 */
export async function joinByPhone(
  port: Pick<CustomerPort, "lookup" | "quickCreate">,
  phone: string,
  waitMs = 3000,
): Promise<RecentCustomer> {
  // A paid sale never waits long on the network: a slow lookup gives up.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<LookupResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, reason: "error" });
    }, waitMs);
  });
  const found = await Promise.race([port.lookup({ phone }), late]).finally(() => {
    clearTimeout(timer);
  });
  if (found.ok) return found.customer;
  if (found.reason !== "not_found" && found.reason !== "offline")
    throw new Error(`customer lookup: ${found.reason}`);
  return port.quickCreate({ displayName: "Loyalty member", phone });
}
