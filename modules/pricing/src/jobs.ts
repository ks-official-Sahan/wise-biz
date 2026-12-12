import { appendAudit, appendOutbox, withTenantTx } from "@wise-biz/db";

import { toFx } from "./application/setup.ts";
import { pricingEvent } from "./application/shared.ts";
import { FxRateRecordedV1 } from "./events.ts";
import { CreateFxRateSchema } from "./schemas.ts";

import type { FxRow } from "./application/setup.ts";
import type pg from "pg";

/** The actor on rates the worker records. A fixed UUIDv7 so tenants can recognise "the system". */
export const FX_SYSTEM_ACTOR = "00000000-0000-7000-8000-000000000003";
/** Tills ignore a rate older than this (apps/pos tender/model/fx.ts MAX_AGE_MS); a younger manual rate wins. */
const MANUAL_WINS_MS = 7 * 86_400_000;
const JOB = "pricing-fx-refresh";

export interface FxPair {
  readonly base: string;
  readonly quote: string;
}
/** Port: a rate source. Answers only the pairs it supports. `rate` is a decimal string: 1 base = rate quote. */
export interface FxRateProvider {
  rates(pairs: readonly FxPair[]): Promise<readonly (FxPair & { rate: string; asOf: Date })[]>;
}

export interface FxJobDeps {
  /** wb_worker pool: pair discovery via pricing.fx_pairs(); writes run tenant-scoped. */
  readonly pool: pg.Pool;
  readonly provider: FxRateProvider;
  readonly ids: { uuidv7(): string };
  readonly now: () => Date;
  /** Failure log by ids and currency codes only. Defaults to one JSON line on stderr. */
  readonly logger?: { error(obj: object, msg?: string): void };
}

const defaultLogger = {
  error: (obj: object, msg?: string) =>
    process.stderr.write(`${JSON.stringify({ level: "error", msg, ...obj })}\n`),
};
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const pairKey = (p: FxPair) => `${p.base}/${p.quote}`;

/** Exported so a plan test can check the real text. */
export const FX_PAIRS_SQL = "select tenant_id, base, quote from pricing.fx_pairs()";

/**
 * Records the provider's rate for every pair a tenant uses, unless the tenant's own rate for it is younger than
 * 7 days or already as new. One provider call per run; one transaction per tenant. Returns how many it recorded.
 */
export async function runFxRefresh(deps: FxJobDeps): Promise<number> {
  const log = deps.logger ?? defaultLogger;
  const now = deps.now();
  const used = (await deps.pool.query<FxPair & { tenant_id: string }>(FX_PAIRS_SQL)).rows;
  if (used.length === 0) return 0;

  let quoted: Awaited<ReturnType<FxRateProvider["rates"]>>;
  try {
    quoted = await deps.provider.rates([
      ...new Map(used.map((p) => [pairKey(p), { base: p.base, quote: p.quote }])).values(),
    ]);
  } catch (err) {
    log.error({ job: JOB, error: msg(err) }, "pricing fx refresh: provider failed");
    return 0;
  }
  const fresh = new Map<string, { rate: string; asOf: Date }>();
  for (const q of quoted) {
    // Trust boundary: the same rule as a rate typed in the console, and never an as-of time in the future.
    const valid =
      CreateFxRateSchema.safeParse({ base: q.base, quote: q.quote, rate: q.rate }).success &&
      q.asOf instanceof Date &&
      q.asOf.getTime() <= now.getTime();
    if (valid) fresh.set(pairKey(q), q);
    else log.error({ job: JOB, base: q.base, quote: q.quote }, "pricing fx refresh: rejected rate");
  }

  const byTenant = new Map<string, FxPair[]>();
  for (const p of used) {
    if (!fresh.has(pairKey(p))) continue;
    const list = byTenant.get(p.tenant_id) ?? [];
    list.push(p);
    byTenant.set(p.tenant_id, list);
  }

  let done = 0;
  for (const [tenantId, pairs] of byTenant) {
    try {
      done += await withTenantTx(deps.pool, { tenantId, requestId: `job-${JOB}` }, async (tx) => {
        const latest = await tx.query<FxPair & { source: string; valid_from: Date }>(
          `select distinct on (base, quote) base, quote, source, valid_from from pricing.fx_rates
            where tenant_id = $1 and valid_from <= $2 order by base, quote, valid_from desc, id desc`,
          [tenantId, now],
        );
        const prev = new Map(latest.rows.map((r) => [pairKey(r), r]));
        const due = pairs.flatMap((p) => {
          const q = fresh.get(pairKey(p));
          const last = prev.get(pairKey(p));
          if (q === undefined) return [];
          if (last !== undefined) {
            const at = last.valid_from.getTime();
            if (at >= q.asOf.getTime()) return [];
            if (last.source === "manual" && now.getTime() - at < MANUAL_WINS_MS) return [];
          }
          return [{ id: deps.ids.uuidv7(), ...p, ...q }];
        });
        if (due.length === 0) return 0;
        const ins = await tx.query<FxRow>(
          `insert into pricing.fx_rates (tenant_id, id, base, quote, rate, valid_from, source, created_at)
           select $1, x.id, x.base, x.quote, x.rate, x.valid_from, 'provider', $7
             from unnest($2::uuid[], $3::text[], $4::text[], $5::numeric[], $6::timestamptz[])
               as x(id, base, quote, rate, valid_from)
           on conflict (tenant_id, base, quote, valid_from) where source = 'provider' do nothing
           returning id, base, quote, rate::text, valid_from, source`,
          [
            tenantId,
            due.map((d) => d.id),
            due.map((d) => d.base),
            due.map((d) => d.quote),
            due.map((d) => d.rate),
            due.map((d) => d.asOf),
            now,
          ],
        );
        if (ins.rows.length === 0) return 0;
        const requestId = `job-${JOB}`;
        const ctx = {
          tenant: { tenantId, requestId },
          userId: FX_SYSTEM_ACTOR,
          requestId,
          now,
          ids: deps.ids,
        };
        const fxs = ins.rows.map(toFx);
        await appendAudit(
          tx,
          fxs.map((fx) => ({
            actorType: "system" as const,
            actorId: FX_SYSTEM_ACTOR,
            action: "pricing.fx_rate.recorded",
            entity: "pricing.fx_rate",
            entityId: fx.id,
            after: fx,
            requestId,
          })),
        );
        await appendOutbox(
          tx,
          fxs.map((fx) =>
            pricingEvent(
              FxRateRecordedV1,
              ctx,
              `fx_rate/${fx.id}`,
              {
                fxRateId: fx.id,
                base: fx.base,
                quote: fx.quote,
                rate: fx.rate,
                validFrom: fx.validFrom,
              },
              { type: "system", id: FX_SYSTEM_ACTOR },
            ),
          ),
        );
        return fxs.length;
      });
    } catch (err) {
      log.error({ job: JOB, tenant_id: tenantId, error: msg(err) }, "pricing fx refresh: failed");
    }
  }
  return done;
}
