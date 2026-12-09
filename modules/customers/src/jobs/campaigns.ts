import { appendOutbox, withTenantTx } from "@wise-biz/db";

import { audienceFrom, COLS, segmentFrom, segmentParams } from "../application/campaigns.ts";
import { buildEvent } from "../application/shared.ts";
import { CampaignSentV1 } from "../events.ts";

import type { CampaignRow } from "../application/campaigns.ts";
import type { FieldCrypto } from "../crypto/index.ts";
import type { TxHandle } from "@wise-biz/db";
import type pg from "pg";

export interface CampaignMailer {
  send(msg: { to: string; subject: string; text: string }): Promise<void>;
}
export interface CampaignJobLogger {
  info(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}
export interface CampaignJobDeps {
  /** wb_worker pool. */
  readonly pool: pg.Pool;
  readonly crypto: FieldCrypto;
  readonly mailer: CampaignMailer;
  readonly ids: { uuidv7(): string };
  readonly now: () => Date;
  /** Customers per page (default 200). */
  readonly batch?: number;
  /** Ids and counts only. Defaults to one JSON line on stderr for errors, nothing for info. */
  readonly logger?: CampaignJobLogger;
}

const BATCH = 200;
const MAX_CAMPAIGNS = 100;
const STALE_PENDING_MS = 10 * 60_000;
const FOOTER = "\n\n--\nTo stop receiving these emails, contact the store and ask to opt out.";
const defaultLogger: CampaignJobLogger = {
  info: () => undefined,
  error: (obj, msg) => process.stderr.write(`${JSON.stringify({ level: "error", msg, ...obj })}\n`),
};

/**
 * Sends queued campaigns (ADR 0029 item 5). The caller wraps it in a session advisory lock (one replica at a time); a
 * crash is safe: 'pending' rows are committed BEFORE the send and never resent, so delivery is at most once per
 * customer. Addresses are decrypted in process, used for the send and dropped: never stored, logged or put in an event.
 * Returns how many emails were handed to the mailer.
 */
export async function runCampaignSends(deps: CampaignJobDeps): Promise<number> {
  const log = deps.logger ?? defaultLogger;
  // Index campaigns_open_idx (partial on open status). Cross-tenant read is allowed by the worker_jobs_read policy.
  const open = await deps.pool.query<{ tenant_id: string; id: string }>(
    `select tenant_id, id from customers.campaigns where status in ('queued', 'sending')
      order by created_at, id limit ${String(MAX_CAMPAIGNS)}`,
  );
  let sent = 0;
  for (const c of open.rows) {
    try {
      sent += await sendCampaign(deps, c.tenant_id, c.id);
    } catch (err) {
      log.error(
        { job: "campaigns", tenant_id: c.tenant_id, campaign_id: c.id, error: errName(err) },
        "campaign send failed; retried next run",
      );
    }
  }
  return sent;
}

// Class name only: a provider's message can echo the recipient address.
const errName = (e: unknown) => (e instanceof Error ? e.name : "Error");

async function sendCampaign(deps: CampaignJobDeps, tenantId: string, id: string): Promise<number> {
  const tctx = { tenantId, requestId: "job-campaigns" };
  const batch = deps.batch ?? BATCH;
  const now = deps.now();
  const campaign = await withTenantTx(deps.pool, tctx, async (tx) => {
    const r = await tx.query<CampaignRow>(
      `update customers.campaigns set status = 'sending', updated_at = $3
        where tenant_id = $1 and id = $2 and status in ('queued', 'sending') returning ${COLS}`,
      [tenantId, id, now],
    );
    const row = r.rows[0];
    if (row === undefined) return null;
    // A pending row older than 10 minutes means a crash between commit and send: failed, never resent.
    const stale = await tx.query(
      `update customers.campaign_deliveries set status = 'failed'
        where tenant_id = $1 and campaign_id = $2 and status = 'pending' and created_at < $3`,
      [tenantId, id, new Date(now.getTime() - STALE_PENDING_MS)],
    );
    if ((stale.rowCount ?? 0) > 0)
      await tx.query(
        "update customers.campaigns set failed_count = failed_count + $3 where tenant_id = $1 and id = $2",
        [tenantId, id, stale.rowCount],
      );
    return row;
  });
  if (campaign === null) return 0;
  const params = [tenantId, ...segmentParams(campaign, now)];
  let sent = 0;
  let last = "00000000-0000-0000-0000-000000000000";
  let halted = false;
  while (!halted) {
    // Page + claim in one transaction: the pending rows commit before any mail leaves. Keyset on c.id ($8): a page costs
    // O(batch), not O(rows already sent); the not-exists stays for crash and replay safety.
    const { page, claimed } = await withTenantTx(deps.pool, tctx, async (tx) => {
      const pg = await tx.query<{ id: string; email_enc: Buffer }>(
        `select c.id, c.email_enc ${audienceFrom(campaign)}
           and c.id > $8::uuid
           and not exists (select 1 from customers.campaign_deliveries d
                            where d.tenant_id = c.tenant_id and d.campaign_id = $7 and d.customer_id = c.id)
         order by c.id limit ${String(batch)}`,
        [...params, id, last],
      );
      if (pg.rows.length === 0) return { page: pg.rows, claimed: [] };
      const ins = await tx.query<{ customer_id: string }>(
        `insert into customers.campaign_deliveries (tenant_id, id, campaign_id, customer_id, status, created_at)
         select $1, t.did, $2, t.cid, 'pending', $5 from unnest($3::uuid[], $4::uuid[]) as t(cid, did)
         on conflict do nothing returning customer_id`,
        [tenantId, id, pg.rows.map((r) => r.id), pg.rows.map(() => deps.ids.uuidv7()), deps.now()],
      );
      const won = new Set(ins.rows.map((r) => r.customer_id));
      return { page: pg.rows, claimed: pg.rows.filter((r) => won.has(r.id)) };
    });
    const tail = page.at(-1);
    if (tail === undefined) break;
    last = tail.id;
    const okIds: string[] = [];
    const failIds: string[] = [];
    const dropIds: string[] = [];
    for (const [i, row] of claimed.entries()) {
      try {
        // Consent or erasure can change while earlier mails are in flight: re-check just before this one leaves.
        if (!(await withTenantTx(deps.pool, tctx, (tx) => stillEligible(tx, tenantId, row.id)))) {
          dropIds.push(row.id);
          continue;
        }
        const to = await deps.crypto.decrypt(tenantId, row.id, "email", row.email_enc);
        await deps.mailer.send({ to, subject: campaign.subject, text: campaign.body + FOOTER });
        okIds.push(row.id);
      } catch (err) {
        deps.logger?.error(
          {
            job: "campaigns",
            tenant_id: tenantId,
            campaign_id: id,
            customer_id: row.id,
            error: errName(err),
          },
          "campaign delivery failed",
        );
        if ((err as { retryable?: unknown }).retryable === true) {
          // Provider outage or rate limit: this and every unattempted claim stay retryable; the run stops here.
          dropIds.push(...claimed.slice(i).map((r) => r.id));
          halted = true;
          break;
        }
        failIds.push(row.id);
      }
    }
    sent += okIds.length;
    await withTenantTx(deps.pool, tctx, async (tx) => {
      await tx.query(
        `update customers.campaign_deliveries d set status = u.st, sent_at = case when u.st = 'sent' then $3::timestamptz end
           from (select unnest($4::uuid[]) as cid, 'sent' as st union all select unnest($5::uuid[]), 'failed') u
          where d.tenant_id = $1 and d.campaign_id = $2 and d.customer_id = u.cid and d.status = 'pending'`,
        [tenantId, id, deps.now(), okIds, failIds],
      );
      if (dropIds.length > 0)
        await tx.query(
          `delete from customers.campaign_deliveries
            where tenant_id = $1 and campaign_id = $2 and customer_id = any($3::uuid[]) and status = 'pending'`,
          [tenantId, id, dropIds],
        );
      await tx.query(
        `update customers.campaigns set sent_count = sent_count + $3, failed_count = failed_count + $4, updated_at = $5
          where tenant_id = $1 and id = $2`,
        [tenantId, id, okIds.length, failIds.length, deps.now()],
      );
    });
  }
  if (!halted) await finish(deps, tenantId, id, params, campaign);
  return sent;
}

/** Latest marketing_email consent still granted and the customer live. Indexes: customers PK, consents_customer_idx. */
async function stillEligible(tx: TxHandle, tenantId: string, customerId: string) {
  const r = await tx.query(
    `select 1 from customers.customers c
       join lateral (select k.granted from customers.consents k
                      where k.tenant_id = c.tenant_id and k.customer_id = c.id and k.purpose = 'marketing_email'
                      order by k.recorded_at desc, k.id desc limit 1) k on true
      where c.tenant_id = $1 and c.id = $2 and c.erased_at is null and c.merged_at is null and k.granted`,
    [tenantId, customerId],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Done when nothing eligible is left and no delivery is still pending (a pending one is resolved by a later run). */
async function finish(
  deps: CampaignJobDeps,
  tenantId: string,
  id: string,
  params: unknown[],
  campaign: CampaignRow,
): Promise<void> {
  const now = deps.now();
  await withTenantTx(deps.pool, { tenantId, requestId: "job-campaigns" }, async (tx) => {
    const pending = await tx.query(
      "select 1 from customers.campaign_deliveries where tenant_id = $1 and campaign_id = $2 and status = 'pending' limit 1",
      [tenantId, id],
    );
    if ((pending.rowCount ?? 0) > 0) return;
    const seg = await tx.query<{ n: string }>(
      `select count(*) as n ${segmentFrom(campaign)}`,
      params,
    );
    const dels = await tx.query<{ n: string }>(
      "select count(*) as n from customers.campaign_deliveries where tenant_id = $1 and campaign_id = $2",
      [tenantId, id],
    );
    const skipped = Math.max(0, Number(seg.rows[0]?.n ?? 0) - Number(dels.rows[0]?.n ?? 0));
    const done = await tx.query<{
      sent_count: number;
      skipped_count: number;
      failed_count: number;
    }>(
      `update customers.campaigns set status = 'sent', sent_at = $3, updated_at = $3, skipped_count = $4
        where tenant_id = $1 and id = $2 and status = 'sending'
        returning sent_count, skipped_count, failed_count`,
      [tenantId, id, now, skipped],
    );
    const c = done.rows[0];
    if (c === undefined) return;
    await appendOutbox(tx, [
      buildEvent(
        CampaignSentV1,
        {
          tenantId,
          now,
          requestId: "job-campaigns",
          ids: deps.ids,
          actor: { type: "system", id: "customers.campaigns" },
          source: "workers/customers",
        },
        `campaign/${id}`,
        {
          campaignId: id,
          sentCount: c.sent_count,
          skippedCount: c.skipped_count,
          failedCount: c.failed_count,
        },
      ),
    ]);
  });
}
