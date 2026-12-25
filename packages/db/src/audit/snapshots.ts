import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

import { appendAudit } from "./append.ts";

import type { AuditEntry } from "./append.ts";
import type { TxHandle } from "../tx.ts";
import type pg from "pg";

/**
 * Snapshot store for restorable platform writes (ADR 0054). It touches audit.snapshots and the audit log only: the
 * owning module captures and restores its own rows. Callers are wb_platform transactions in tenant scope.
 */

/** The allowlist. Audit rows, platform flags, platform admins and approvals are never restorable. */
export const RESTORABLE_KINDS = ["billing.trial.extend"] as const;
export type RestorableKind = (typeof RESTORABLE_KINDS)[number];

/** The business columns a command owns, as stored (timestamps as text, ciphertext untouched). null = row absent. */
export type RowImage = Readonly<Record<string, string | number | boolean | null>> | null;
export type CapturedRow = Readonly<{ key: string; values: RowImage }>;

/** What an owning module supplies per kind. */
export interface Restorable {
  /** Lock (FOR UPDATE) and read the rows the command owns, in this transaction's tenant. */
  capture(tx: TxHandle, tenantId: string): Promise<readonly CapturedRow[]>;
  /** Write these images back (null = remove the row). Counters only move forward; returns the new version. */
  restore(tx: TxHandle, tenantId: string, rows: readonly CapturedRow[]): Promise<number>;
}

/** A hash per field, so a restore can name what changed without keeping the after-values. */
type AfterHash = "absent" | Readonly<Record<string, string>>;
export type Snapshot = Readonly<{
  kind: RestorableKind;
  rows: readonly Readonly<{ key: string; before: RowImage; afterHash: AfterHash }>[];
}>;
export type ChangedRow = Readonly<{ key: string; fields: readonly string[] }>;

/** Uncompressed cap; the compressed one is the column's CHECK. Either fails the write. */
const MAX_JSON = 1024 * 1024;
const MAX_GZIP = 256 * 1024;

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

const imageHash = (v: RowImage): AfterHash =>
  v === null
    ? "absent"
    : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sha256(JSON.stringify(x))]));

const isKind = (k: string): k is RestorableKind =>
  (RESTORABLE_KINDS as readonly string[]).includes(k);

/**
 * Append the write's audit row and its snapshot in the caller's transaction. `before` and `after` are two captures;
 * a row in only one of them was inserted or deleted. The audit row's `after` gains snapshotId and snapshotHash.
 */
export async function writeSnapshot(
  tx: TxHandle,
  input: {
    id: string;
    kind: RestorableKind;
    restoredFrom?: string;
    before: readonly CapturedRow[];
    after: readonly CapturedRow[];
    audit: AuditEntry & { after: Readonly<Record<string, unknown>> };
  },
): Promise<void> {
  const { id, kind, audit } = input;
  if (!isKind(kind)) throw new TypeError(`writeSnapshot: ${String(kind)} is not restorable`);
  const before = new Map(input.before.map((r) => [r.key, r.values]));
  const after = new Map(input.after.map((r) => [r.key, r.values]));
  const rows = [...new Set([...before.keys(), ...after.keys()])].map((key) => ({
    key,
    before: before.get(key) ?? null,
    afterHash: imageHash(after.get(key) ?? null),
  }));
  const json = JSON.stringify({ kind, rows });
  if (Buffer.byteLength(json) > MAX_JSON) throw new TypeError("writeSnapshot: payload too large");
  const payload = gzipSync(json);
  if (payload.length > MAX_GZIP) throw new TypeError("writeSnapshot: payload too large");
  // The audit row's public_id is the snapshot id (a UUIDv7): wb_platform cannot read a generated one back.
  await appendAudit(tx, [
    {
      ...audit,
      publicId: id,
      after: { ...audit.after, snapshotId: id, snapshotHash: sha256(payload) },
    },
  ]);
  await tx.query(
    `insert into audit.snapshots (tenant_id, id, kind, actor_id, request_id, restored_from, audit_public_id, payload)
     values (nullif(current_setting('app.tenant_id', true), '')::uuid, $1, $2, $3, $4, $5, $1, $6)`,
    [id, kind, audit.actorId, audit.requestId, input.restoredFrom ?? null, payload],
  );
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isRecordOf = (v: unknown, ok: (x: unknown) => boolean): boolean =>
  isObject(v) && Object.values(v).every(ok);
const isScalar = (x: unknown): boolean =>
  x === null || ["string", "number", "boolean"].includes(typeof x);
const isRow = (r: unknown): boolean =>
  isObject(r) &&
  typeof r.key === "string" &&
  r.key !== "" &&
  (r.before === null || isRecordOf(r.before, isScalar)) &&
  (r.afterHash === "absent" || isRecordOf(r.afterHash, (x) => typeof x === "string"));

/**
 * Shape only: the owning module validates its own field names and values. null for anything else, including a payload
 * over the uncompressed cap. The hashed payload names the kind too, so the column cannot be repointed.
 */
function decode(payload: Buffer, kind: RestorableKind): Snapshot | null {
  let v: unknown;
  try {
    v = JSON.parse(gunzipSync(payload, { maxOutputLength: MAX_JSON }).toString("utf8"));
  } catch {
    return null;
  }
  if (!isObject(v) || v.kind !== kind || !Array.isArray(v.rows)) return null;
  return v.rows.length > 0 && v.rows.every(isRow) ? (v as Snapshot) : null;
}

/**
 * The snapshot of this transaction's tenant, or null when there is none, its kind is not on the allowlist, the audit
 * row does not vouch for it (id and payload hash), or the payload is malformed. Index: snapshots_pkey, then
 * audit_log_pkey.
 */
export async function readSnapshot(tx: TxHandle, id: string): Promise<Snapshot | null> {
  const res = await tx.query<{ kind: string; payload: Buffer; linked: boolean }>(
    `select kind, payload, audit.snapshot_linked(id) as linked from audit.snapshots
      where tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid and id = $1`,
    [id],
  );
  const row = res.rows[0];
  if (row === undefined || !row.linked || !isKind(row.kind)) return null;
  return decode(row.payload, row.kind);
}

/** Rows, and their fields, that are not as the snapshot's write left them. */
export function changedRows(snapshot: Snapshot, current: readonly CapturedRow[]): ChangedRow[] {
  const now = new Map(current.map((r) => [r.key, r.values]));
  return snapshot.rows.flatMap(({ key, afterHash: was }) => {
    const is = imageHash(now.get(key) ?? null);
    const a = was === "absent" ? {} : was;
    const b = is === "absent" ? {} : is;
    const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
      (f) => a[f] !== b[f],
    );
    return fields.length > 0 || (was === "absent") !== (is === "absent") ? [{ key, fields }] : [];
  });
}

/**
 * Retention (wb_worker pool). The row-level policy also enforces the 90 days. Index: snapshots_created_idx.
 * shortcut: one unbatched DELETE, batch it if platform writes ever reach thousands a day.
 */
export async function pruneSnapshots(pool: Pick<pg.Pool, "query">): Promise<number> {
  const res = await pool.query(
    "delete from audit.snapshots where created_at < now() - interval '90 days'",
  );
  return res.rowCount ?? 0;
}
