import { once } from "node:events";
import { createGzip } from "node:zlib";

import { withTenantTx } from "@wise-biz/db";
import { tenantKey } from "@wise-biz/storage";

import { REPORTING_TOPIC, ExportReadyV1 } from "./events.ts";
import { csvCell } from "./queries.ts";
import { createXlsxWriter } from "./xlsx.ts";

import type { ObjectStore } from "@wise-biz/storage";
import type pg from "pg";

/**
 * Builds requested export files (ADR 0013 job pattern, same as inventory and devices): the scan reads across businesses
 * with the wb_worker pool, every write is a tenant-scoped transaction, and the claim is one atomic UPDATE so two
 * replicas never build the same file.
 */
export interface ExportJobDeps {
  /** wb_worker pool. */
  readonly pool: pg.Pool;
  readonly store: ObjectStore;
  readonly ids: { uuidv7(): string };
  readonly now: () => Date;
}

/** Hard ceiling: past this the request fails and asks for a shorter period (the file is compressed in memory). */
export const MAX_EXPORT_ROWS = 1_000_000;
const PAGE = 2000;
const STALE_MS = 15 * 60_000;
const MAX_ATTEMPTS = 3;
const SCAN = 20;

const HEADER = [
  "business date",
  "sale",
  "status",
  "branch",
  "terminal",
  "operator",
  "sku",
  "qty",
  "discount",
  "tax",
  "total",
  "payments",
] as const;

interface Params {
  /** Absent on exports queued before formats existed: CSV. */
  format?: "csv" | "xlsx";
  from: string;
  to: string;
  branchIds: string[] | null;
}

/** Rows in, one compressed file out. Both formats deflate as rows arrive, so only compressed bytes stay in memory. */
interface Sink {
  row(cells: readonly (string | number)[]): void;
  /** Waits for the compressor to catch up; awaited after every page so a fast database cannot outrun it. */
  drain(): Promise<void>;
  /** The file's parts in order; the store sends them without joining, so the file is held once. */
  end(): Promise<Uint8Array[]>;
}

const FILES = {
  csv: { ext: "csv.gz", type: "application/gzip" },
  xlsx: { ext: "xlsx", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
} as const;

function csvSink(): Sink {
  const gzip = createGzip();
  const chunks: Buffer[] = [];
  gzip.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((resolve, reject) => {
    gzip.on("end", resolve);
    gzip.on("error", reject);
  });
  return {
    row: (cells) => gzip.write(`${cells.map(csvCell).join(",")}\n`),
    async drain() {
      if (gzip.writableNeedDrain) await once(gzip, "drain");
    },
    async end() {
      gzip.end();
      await done;
      return chunks;
    },
  };
}

class TooLarge extends Error {}

interface SaleRow {
  sale_id: string;
  business_date: string;
  status: string;
  branch_id: string;
  terminal_id: string;
  operator_id: string | null;
  lines: {
    sku: string;
    qty: string;
    discountMinor: number;
    taxMinor: number;
    totalMinor: number;
  }[];
  tenders: { kind: string; amountMinor: number }[];
}

/** Runs every open export once, then removes expired files. Returns how many files were built. */
export async function runExports(deps: ExportJobDeps): Promise<number> {
  const built = await buildOpen(deps);
  await expireOld(deps);
  return built;
}

/**
 * Deletes the stored file of every export past its expiry, then marks the row expired. The object goes first: a crash
 * between the two leaves a ready row whose file is gone, which the next sweep finishes (deleting is idempotent).
 */
export async function expireOld(deps: ExportJobDeps): Promise<number> {
  const old = await deps.pool.query<{ tenant_id: string; id: string; object_key: string }>(
    `select tenant_id, id, object_key from reporting.exports
      where status = 'ready' and expires_at <= $1 order by expires_at limit $2`,
    [deps.now(), SCAN],
  );
  let expired = 0;
  for (const e of old.rows) {
    try {
      await deps.store.delete(e.object_key);
    } catch {
      continue; // the row stays ready and the next sweep retries it; one bad object must not stop the rest
    }
    expired += 1;
    await withTenantTx(
      deps.pool,
      { tenantId: e.tenant_id, requestId: "job-reporting-export" },
      (tx) =>
        tx.query(
          `update reporting.exports set status = 'expired', object_key = null
          where tenant_id = $1 and id = $2 and status = 'ready'`,
          [e.tenant_id, e.id],
        ),
    );
  }
  return expired;
}

async function buildOpen(deps: ExportJobDeps): Promise<number> {
  const cutoff = new Date(deps.now().getTime() - STALE_MS);
  const open = await deps.pool.query<{ tenant_id: string; id: string }>(
    `select tenant_id, id from reporting.exports
      where status = 'queued' or (status = 'running' and started_at < $1)
      order by created_at limit $2`,
    [cutoff, SCAN],
  );
  let built = 0;
  for (const j of open.rows) if (await build(deps, j.tenant_id, j.id, cutoff)) built += 1;
  return built;
}

async function build(
  deps: ExportJobDeps,
  tenantId: string,
  id: string,
  cutoff: Date,
): Promise<boolean> {
  const ctx = { tenantId, requestId: "job-reporting-export" };
  const claimed = await withTenantTx(deps.pool, ctx, async (tx) => {
    const r = await tx.query<{ params: Params; attempts: number }>(
      `update reporting.exports set status = 'running', started_at = $3, attempts = attempts + 1
        where tenant_id = $1 and id = $2
          and (status = 'queued' or (status = 'running' and started_at < $4))
        returning params, attempts`,
      [tenantId, id, deps.now(), cutoff],
    );
    return r.rows[0];
  });
  if (claimed === undefined) return false; // another replica took it
  if (claimed.attempts > MAX_ATTEMPTS) {
    await fail(
      deps,
      tenantId,
      id,
      "The file could not be built after several tries. Request it again.",
    );
    return false;
  }
  try {
    const file = FILES[claimed.params.format ?? "csv"];
    const { bytes, rows } = await render(deps, tenantId, claimed.params);
    const key = tenantKey(tenantId, "exports", `${id}.${file.ext}`);
    await deps.store.put(key, bytes, file.type);
    await withTenantTx(deps.pool, ctx, async (tx) => {
      const r = await tx.query<{ requested_by: string; kind: string }>(
        `update reporting.exports set status = 'ready', row_count = $3, object_key = $4, finished_at = $5
          where tenant_id = $1 and id = $2 and status = 'running' returning requested_by, kind`,
        [tenantId, id, rows, key, deps.now()],
      );
      const row = r.rows[0];
      if (row === undefined) return; // lost the job to a newer attempt: the file holds the same bytes
      const e = ExportReadyV1.parse({
        id: deps.ids.uuidv7(),
        type: ExportReadyV1.type,
        version: ExportReadyV1.version,
        source: "workers/reporting",
        tenantId,
        subject: `export/${id}`,
        time: deps.now().toISOString(),
        correlationId: "job-reporting.export.ready",
        actor: { type: "system", id: "reporting-jobs" },
        data: { exportId: id, requestedBy: row.requested_by, kind: row.kind, rowCount: rows },
      });
      await tx.query(
        `insert into infra.outbox (tenant_id, id, topic, key, type, version, payload)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [
          tenantId,
          e.id,
          REPORTING_TOPIC,
          `${tenantId}:${id}`,
          e.type,
          e.version,
          JSON.stringify(e),
        ],
      );
    });
    return true;
  } catch (err) {
    await fail(
      deps,
      tenantId,
      id,
      err instanceof TooLarge
        ? "Too many rows for one file. Choose a shorter period or one branch."
        : "The file could not be built. Try again; if it keeps failing, contact support.",
    );
    return false;
  }
}

async function fail(
  deps: ExportJobDeps,
  tenantId: string,
  id: string,
  message: string,
): Promise<void> {
  await withTenantTx(deps.pool, { tenantId, requestId: "job-reporting-export" }, (tx) =>
    tx.query(
      `update reporting.exports set status = 'failed', error = $3, finished_at = $4
        where tenant_id = $1 and id = $2 and status = 'running'`,
      [tenantId, id, message, deps.now()],
    ),
  );
}

/**
 * One row per sale line, read in keyset pages (one short transaction each) and compressed as it goes. In Excel,
 * quantities are numbers (at most 4 decimals, exact in a double); CSV keeps the stored text.
 */
async function render(
  deps: ExportJobDeps,
  tenantId: string,
  p: Params,
): Promise<{ bytes: Uint8Array[]; rows: number }> {
  const xlsx = p.format === "xlsx";
  const sink = xlsx ? createXlsxWriter("Sale lines") : csvSink();
  const write = (cells: readonly (string | number)[]) => {
    sink.row(cells);
  };
  write(HEADER);

  let rows = 0;
  let afterDate = "0001-01-01";
  let afterSale = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const page = await withTenantTx(
      deps.pool,
      { tenantId, requestId: "job-reporting-export" },
      async (tx) =>
        (
          await tx.query<SaleRow>(
            `select sale_id, business_date::text as business_date, status, branch_id, terminal_id, operator_id, lines,
                    tenders
               from reporting.sale_facts
              where tenant_id = $1 and business_date between $2 and $3
                and ($4::uuid[] is null or branch_id = any($4::uuid[]))
                and (business_date, sale_id) > ($5::date, $6::uuid)
              order by business_date, sale_id limit $7`,
            [tenantId, p.from, p.to, p.branchIds, afterDate, afterSale, PAGE],
          )
        ).rows,
    );
    for (const s of page) {
      const pay = s.tenders.map((t) => `${t.kind} ${String(t.amountMinor)}`).join("; ");
      for (const l of s.lines) {
        rows += 1;
        if (rows > MAX_EXPORT_ROWS) throw new TooLarge();
        write([
          s.business_date,
          s.sale_id,
          s.status,
          s.branch_id,
          s.terminal_id,
          s.operator_id ?? "",
          l.sku,
          xlsx ? Number(l.qty) : l.qty,
          l.discountMinor,
          l.taxMinor,
          l.totalMinor,
          pay,
        ]);
      }
    }
    await sink.drain();
    const last = page.at(-1);
    if (page.length < PAGE || last === undefined) break;
    afterDate = last.business_date;
    afterSale = last.sale_id;
  }
  return { bytes: await sink.end(), rows };
}
