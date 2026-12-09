import { CampaignQueuedV1 } from "../events.ts";

import { conflict, customersEvent, invalid, notFound } from "./shared.ts";

import type { CampaignSegment, CreateCampaignSchema, PatchCampaignSchema } from "../schemas.ts";
import type { TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";
import type { z } from "zod";

export interface CampaignRow {
  id: string;
  name: string;
  subject: string;
  body: string;
  recency_days: number | null;
  min_frequency: number | null;
  min_monetary_minor: string | null;
  group_id: string | null;
  status: "draft" | "queued" | "sending" | "sent";
  sent_count: number;
  skipped_count: number;
  failed_count: number;
  created_at: Date;
  queued_at: Date | null;
  sent_at: Date | null;
}
export const COLS = `id, name, subject, body, recency_days, min_frequency, min_monetary_minor, group_id, status, sent_count,
  skipped_count, failed_count, created_at, queued_at, sent_at`;
export const toCampaign = (r: CampaignRow) => ({
  id: r.id,
  name: r.name,
  subject: r.subject,
  body: r.body,
  segment: {
    recencyDays: r.recency_days,
    minFrequency: r.min_frequency,
    minMonetaryMinor: r.min_monetary_minor === null ? null : Number(r.min_monetary_minor),
    groupId: r.group_id,
  },
  status: r.status,
  createdAt: r.created_at.toISOString(),
  queuedAt: r.queued_at?.toISOString() ?? null,
  sentAt: r.sent_at?.toISOString() ?? null,
  sentCount: r.sent_count,
  skippedCount: r.skipped_count,
  failedCount: r.failed_count,
});

/**
 * The audience predicate, shared by the count here and the send job: ONE statement, no per-customer query. Params:
 * $1 tenant, $2 recencyDays, $3 minFrequency, $4 minMonetaryMinor, $5 groupId, $6 now. A customer needs a live profile
 * with an email, and a latest marketing_email consent that is granted (index consents_customer_idx, one probe each).
 * No sales yet means no stats row: such a customer only matches a segment without recency, frequency or monetary limits.
 */
const SEGMENT = `and ($2::int is null or s.last_sale_at >= $6::timestamptz - $2::int * interval '1 day')
    and ($3::int is null or coalesce(s.sale_count, 0) >= $3::int)
    and ($4::bigint is null or coalesce(s.monetary_minor, 0) >= $4::bigint)
    and ($5::uuid is null or c.group_id = $5::uuid)`;
/**
 * A recency, frequency or (positive) monetary limit can only match a customer that has a stats row, so those segments
 * drive from customer_stats (index customer_stats_recency_idx) and join customers by PK; an unlimited segment keeps
 * the left join (customers without sales match it).
 */
const limited = (r: CampaignRow) =>
  r.recency_days !== null || r.min_frequency !== null || Number(r.min_monetary_minor ?? 0) > 0;
const customerStats = (r: CampaignRow) =>
  limited(r)
    ? `from customers.customer_stats s
  join customers.customers c on c.tenant_id = s.tenant_id and c.id = s.customer_id`
    : `from customers.customers c
  left join customers.customer_stats s on s.tenant_id = c.tenant_id and s.customer_id = c.id`;
export const audienceFrom = (r: CampaignRow) => `${customerStats(r)}
  join lateral (
    select k.granted from customers.consents k
     where k.tenant_id = c.tenant_id and k.customer_id = c.id and k.purpose = 'marketing_email'
     order by k.recorded_at desc, k.id desc limit 1) k on true
  where c.tenant_id = $1 and c.email_enc is not null and c.erased_at is null and c.merged_at is null and k.granted
    ${SEGMENT}`;
/** Everyone the segment matches, consent or not (the send job's skipped count is this minus deliveries). */
export const segmentFrom = (r: CampaignRow) => `${customerStats(r)}
  where c.tenant_id = $1 and c.merged_at is null
    ${SEGMENT}`;

export const segmentParams = (r: CampaignRow, now: Date) => [
  r.recency_days,
  r.min_frequency,
  r.min_monetary_minor,
  r.group_id,
  now,
];

/** Newest first; capped at 200. Index campaigns_created_idx. */
export async function listCampaigns(tx: TxHandle, tenantId: string) {
  const r = await tx.query<CampaignRow>(
    `select ${COLS} from customers.campaigns where tenant_id = $1 order by created_at desc, id desc limit 200`,
    [tenantId],
  );
  return { items: r.rows.map(toCampaign) };
}

async function load(
  tx: TxHandle,
  tenantId: string,
  id: string,
  lock = false,
): Promise<CampaignRow> {
  const r = await tx.query<CampaignRow>(
    `select ${COLS} from customers.campaigns where tenant_id = $1 and id = $2${lock ? " for update" : ""}`,
    [tenantId, id],
  );
  return r.rows[0] ?? notFound();
}

/** Eligible right now. Indexes: customers PK, customer_stats PK, consents_customer_idx. */
export async function campaignAudience(tx: TxHandle, tenantId: string, id: string) {
  const c = await load(tx, tenantId, id);
  const r = await tx.query<{ n: string }>(`select count(*) as n ${audienceFrom(c)}`, [
    tenantId,
    ...segmentParams(c, new Date()),
  ]);
  return { count: Number(r.rows[0]?.n ?? 0) };
}

async function checkGroup(tx: TxHandle, tenantId: string, groupId: string | null): Promise<void> {
  if (groupId === null) return;
  const g = await tx.query(
    "select 1 from customers.groups where tenant_id = $1 and id = $2 and archived_at is null",
    [tenantId, groupId],
  );
  if (g.rowCount === 0) invalid("segment.groupId", "unknown group");
}

const result = (
  c: CampaignRow,
  status: 200 | 201,
  action: string,
  events: CommandResult["events"] = [],
): CommandResult => ({
  status,
  body: toCampaign(c),
  audit: [{ action, entity: "customers.campaign", entityId: c.id, after: { status: c.status } }],
  ...(events.length === 0 ? { noEvents: true } : { events }),
});

export async function createCampaignCommand(
  tx: TxHandle,
  ctx: CommandContext,
  b: z.infer<typeof CreateCampaignSchema>,
): Promise<CommandResult> {
  const t = ctx.tenant.tenantId;
  await checkGroup(tx, t, b.segment.groupId);
  const r = await tx.query<CampaignRow>(
    `insert into customers.campaigns (tenant_id, id, name, subject, body, recency_days, min_frequency,
       min_monetary_minor, group_id, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10) returning ${COLS}`,
    [
      t,
      ctx.ids.uuidv7(),
      b.name,
      b.subject,
      b.body,
      b.segment.recencyDays,
      b.segment.minFrequency,
      b.segment.minMonetaryMinor,
      b.segment.groupId,
      ctx.now,
    ],
  );
  return result(r.rows[0] ?? notFound(), 201, "customers.campaign.created");
}

export async function patchCampaignCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  b: z.infer<typeof PatchCampaignSchema>,
): Promise<CommandResult> {
  const t = ctx.tenant.tenantId;
  const cur = await load(tx, t, id, true);
  if (cur.status !== "draft") throw conflict("Only a draft campaign can be edited");
  const seg: { [K in keyof CampaignSegment]?: CampaignSegment[K] | undefined } = b.segment ?? {};
  const groupId = seg.groupId === undefined ? cur.group_id : seg.groupId;
  if (seg.groupId !== undefined) await checkGroup(tx, t, groupId);
  // null is a value here (clears the column), so `??` would be wrong
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
  const pick = <T, U = T>(v: T | undefined, old: U) => (v === undefined ? old : v);
  const r = await tx.query<CampaignRow>(
    `update customers.campaigns set name = $3, subject = $4, body = $5, recency_days = $6, min_frequency = $7,
       min_monetary_minor = $8, group_id = $9, updated_at = $10
     where tenant_id = $1 and id = $2 and status = 'draft' returning ${COLS}`,
    [
      t,
      id,
      pick(b.name, cur.name),
      pick(b.subject, cur.subject),
      pick(b.body, cur.body),
      pick(seg.recencyDays, cur.recency_days),
      pick(seg.minFrequency, cur.min_frequency),
      pick(seg.minMonetaryMinor, cur.min_monetary_minor),
      groupId,
      ctx.now,
    ],
  );
  return result(r.rows[0] ?? notFound(), 200, "customers.campaign.updated");
}

export async function sendCampaignCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
): Promise<CommandResult> {
  const t = ctx.tenant.tenantId;
  const cur = await load(tx, t, id, true);
  if (cur.status !== "draft") throw conflict("Only a draft campaign can be sent");
  const r = await tx.query<CampaignRow>(
    `update customers.campaigns set status = 'queued', queued_at = $3, updated_at = $3
     where tenant_id = $1 and id = $2 and status = 'draft' returning ${COLS}`,
    [t, id, ctx.now],
  );
  const row = r.rows[0] ?? notFound();
  // shortcut: 200 not 202, module-kit's CommandResult only allows 200|201; widen it there to answer 202.
  return result(row, 200, "customers.campaign.queued", [
    customersEvent(CampaignQueuedV1, ctx, `campaign/${id}`, { campaignId: id }),
  ]);
}
