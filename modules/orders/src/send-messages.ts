import { withTenantTx } from "@wise-biz/db";

import { SYSTEM_ACTOR } from "./jobs.ts";

import type pg from "pg";

export interface MessagesDeps {
  /** wb_worker pool: finds tenants via orders.tenants_with_open_messages (0005), writes in tenant-scoped transactions. */
  readonly pool: pg.Pool;
  /** The customer's current email, or null when they have none, were erased or merged away. */
  readonly contacts: { email(tenantId: string, customerId: string): Promise<string | null> };
  /** Transactional mailer. An error with `retryable: true` (outage, rate limit) stops the run. */
  readonly mailer: { send(msg: { to: string; subject: string; text: string }): Promise<void> };
  readonly now: () => Date;
  /** Rows claimed per tenant per run. */
  readonly batch?: number;
  /** Failure log. Gets ids and the error class only: never an address or message text. */
  readonly logger?: { error(obj: object, msg?: string): void };
}

/** A claim older than this was cut short (worker crash): it is failed, never re-sent, so a send happens at most once. */
const STALE_MS = 10 * 60_000;
/** Retryable failures put a row back to pending; after this many claims it fails for good. */
const MAX_ATTEMPTS = 5;

interface Claimed {
  id: string;
  customer_id: string;
  subject: string;
  body: string;
  attempts: number;
}

const defaultLogger = {
  error: (obj: object, msg?: string) =>
    process.stderr.write(`${JSON.stringify({ level: "error", msg, ...obj })}\n`),
};

/**
 * Sends queued customer status emails (quote sent, order confirmed/ready/completed/cancelled). At most once per
 * row: a row is claimed (`sending`) and committed before the mailer runs. Returns how many were sent.
 */
export async function runCustomerMessages(deps: MessagesDeps): Promise<number> {
  const log = deps.logger ?? defaultLogger;
  const batch = deps.batch ?? 100;
  const now = deps.now();
  // Tenant ids only, through a SECURITY DEFINER function (0005): wb_worker has no cross-tenant row read.
  const tenants = await deps.pool.query<{ tenant_id: string }>(
    "select t as tenant_id from orders.tenants_with_open_messages() t",
  );
  let sent = 0;
  for (const { tenant_id: tenantId } of tenants.rows) {
    const tenant = { tenantId, userId: SYSTEM_ACTOR, requestId: "job-orders-messages" };
    const claimed = await withTenantTx(deps.pool, tenant, async (tx) => {
      await tx.query(
        `update orders.customer_messages set status = 'failed'
          where tenant_id = $1 and status = 'sending' and claimed_at < $2`,
        [tenantId, new Date(now.getTime() - STALE_MS)],
      );
      const r = await tx.query<Claimed>(
        `update orders.customer_messages m set status = 'sending', claimed_at = $2, attempts = m.attempts + 1
          where m.tenant_id = $1 and m.id in (
            select id from orders.customer_messages
             where tenant_id = $1 and status = 'pending'
             order by created_at limit $3 for update skip locked)
         returning m.id, m.customer_id, m.subject, m.body, m.attempts`,
        [tenantId, now, batch],
      );
      return r.rows;
    });

    const settle = (id: string, status: "pending" | "sent" | "failed" | "skipped") =>
      withTenantTx(deps.pool, tenant, (tx) =>
        tx.query(
          `update orders.customer_messages set status = $3, sent_at = $4
            where tenant_id = $1 and id = $2 and status = 'sending'`,
          [tenantId, id, status, status === "sent" ? deps.now() : null],
        ),
      );

    for (let i = 0; i < claimed.length; i++) {
      const m = claimed[i];
      if (!m) continue;
      try {
        const to = await deps.contacts.email(tenantId, m.customer_id);
        if (!to) {
          await settle(m.id, "skipped");
          continue;
        }
        await deps.mailer.send({ to, subject: m.subject, text: m.body });
        await settle(m.id, "sent");
        sent++;
      } catch (err) {
        const retryable = (err as { retryable?: unknown }).retryable === true;
        log.error(
          {
            job: "orders-messages",
            tenant_id: tenantId,
            message_id: m.id,
            error: err instanceof Error ? err.constructor.name : "unknown",
            retryable,
          },
          "orders messages: send failed",
        );
        if (!retryable) {
          await settle(m.id, "failed");
          continue;
        }
        // Outage or rate limit: this and the rest of the claim go back to pending; the run stops here.
        for (const rest of claimed.slice(i)) {
          await settle(rest.id, rest.attempts >= MAX_ATTEMPTS ? "failed" : "pending");
        }
        return sent;
      }
    }
  }
  return sent;
}
