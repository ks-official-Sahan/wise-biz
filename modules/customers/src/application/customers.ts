import { createHlc, HlcDriftError, parseHlc, serializeHlc } from "@wise-biz/ids";

import { currentConsents } from "../domain/consent.ts";
import { normalizeEmail } from "../domain/email.ts";
import { mergeFields, MERGE_FIELDS } from "../domain/merge.ts";
import { callingCodeFor, normalizePhone } from "../domain/phone.ts";
import {
  ConsentRecordedV1,
  CustomerCreatedV1,
  CustomerErasedV1,
  CustomerUpdatedV1,
} from "../events.ts";

import {
  conflict,
  customersEvent,
  decodeCursor,
  encodeCursor,
  invalid,
  notFound,
  page,
  uniqueViolation,
} from "./shared.ts";

import type { FieldCrypto } from "../crypto/index.ts";
import type { MergeField } from "../domain/merge.ts";
import type { CustomersDeps } from "../port.ts";
import type {
  AddressSchema,
  ConsentSchema,
  CreateCustomerSchema,
  CustomerListQuery,
  LookupSchema,
  PatchCustomerSchema,
} from "../schemas.ts";
import type { TxHandle } from "@wise-biz/db";
import type { HlcTimestamp } from "@wise-biz/ids";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";
import type { z } from "zod";

const SUMMARY_COLS = `id, display_name, group_id, phone_hash is not null as has_phone,
  email_hash is not null as has_email, created_at, updated_at`;

interface SummaryRow {
  id: string;
  display_name: string;
  group_id: string | null;
  has_phone: boolean;
  has_email: boolean;
  created_at: Date;
  updated_at: Date;
}

/** No decrypted PII: only presence flags. */
export const toSummary = (r: SummaryRow) => ({
  id: r.id,
  displayName: r.display_name,
  groupId: r.group_id,
  hasPhone: r.has_phone,
  hasEmail: r.has_email,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

type Kind = "phone" | "email";

async function normalized(
  tx: TxHandle,
  tenantId: string,
  ports: CustomersDeps,
  kind: Kind,
  raw: string,
): Promise<string> {
  if (kind === "email") return normalizeEmail(raw) ?? invalid("email", "invalid email address");
  const country = await ports.refs.tenantCountry(tx, tenantId);
  const code = country === null ? null : callingCodeFor(country);
  return normalizePhone(raw, code) ?? invalid("phone", "invalid phone number");
}

/** Client stamp (drift-checked) or a server stamp that sorts after every stamp the row already has. */
function stampFor(
  ctx: CommandContext,
  raw: string | undefined,
  existing: readonly string[],
): HlcTimestamp {
  const hlc = createHlc({ node: "server", now: () => ctx.now.getTime() });
  try {
    if (raw !== undefined) {
      const remote = parseHlc(raw);
      hlc.receive(remote);
      return remote;
    }
    for (const s of existing) hlc.receive(parseHlc(s));
    return hlc.now();
  } catch (e) {
    return invalid("hlc", e instanceof HlcDriftError ? "clock drift too large" : "invalid hlc");
  }
}

async function assertGroup(tx: TxHandle, tenantId: string, groupId: string): Promise<void> {
  const r = await tx.query(
    "select 1 from customers.groups where tenant_id = $1 and id = $2 and archived_at is null",
    [tenantId, groupId],
  );
  if (r.rows.length === 0) invalid("groupId", "unknown group");
}

const dupMessage = (constraint: string): string =>
  constraint.includes("phone")
    ? "A customer with this phone number already exists"
    : constraint.includes("email")
      ? "A customer with this email address already exists"
      : "Customer already exists";

type Input<S extends z.ZodType> = z.infer<S>;

export async function createCustomerCommand(
  tx: TxHandle,
  ctx: CommandContext,
  b: Input<typeof CreateCustomerSchema>,
  ports: CustomersDeps,
  crypto: FieldCrypto,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const id = b.id ?? ctx.ids.uuidv7();
  const stamp = serializeHlc(stampFor(ctx, b.hlc, []));
  const phone =
    b.phone === undefined ? undefined : await normalized(tx, tenantId, ports, "phone", b.phone);
  const email =
    b.email === undefined ? undefined : await normalized(tx, tenantId, ports, "email", b.email);
  if (b.groupId !== undefined) await assertGroup(tx, tenantId, b.groupId);

  const [phoneHash, phoneEnc, emailHash, emailEnc, noteEnc] = await Promise.all([
    phone === undefined ? null : crypto.lookupHash(tenantId, phone),
    phone === undefined ? null : crypto.encrypt(tenantId, id, "phone", phone),
    email === undefined ? null : crypto.lookupHash(tenantId, email),
    email === undefined ? null : crypto.encrypt(tenantId, id, "email", email),
    b.note === undefined ? null : crypto.encrypt(tenantId, id, "note", b.note),
  ]);
  const fields: MergeField[] = MERGE_FIELDS.filter(
    (f) => f === "displayName" || b[f] !== undefined,
  );
  const stamps = Object.fromEntries(fields.map((f) => [f, stamp]));

  let row: SummaryRow | undefined;
  try {
    const r = await tx.query<SummaryRow>(
      `insert into customers.customers (tenant_id, id, display_name, group_id, phone_hash, phone_enc, email_hash,
         email_enc, note_enc, field_hlc, created_by, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $12)
       returning ${SUMMARY_COLS}`,
      [
        tenantId,
        id,
        b.displayName,
        b.groupId ?? null,
        phoneHash,
        phoneEnc,
        emailHash,
        emailEnc,
        noteEnc,
        JSON.stringify(stamps),
        ctx.userId,
        ctx.now,
      ],
    );
    row = r.rows[0];
  } catch (e) {
    const c = uniqueViolation(e);
    if (c !== undefined) throw conflict(dupMessage(c));
    throw e;
  }
  if (row === undefined) return notFound();
  return {
    status: 201,
    body: toSummary(row),
    audit: [
      {
        action: "customers.customer.created",
        entity: "customers.customer",
        entityId: id,
        after: { fields },
      },
    ],
    events: [customersEvent(CustomerCreatedV1, ctx, `customer/${id}`, { customerId: id, fields })],
  };
}

interface LockedRow extends SummaryRow {
  field_hlc: Record<string, string>;
}

/** Locks a live (not erased) customer for the rest of the transaction, so two edits cannot interleave. */
async function lockCustomer(tx: TxHandle, tenantId: string, id: string): Promise<LockedRow> {
  const r = await tx.query<LockedRow>(
    `select ${SUMMARY_COLS}, field_hlc from customers.customers
      where tenant_id = $1 and id = $2 and erased_at is null for update`,
    [tenantId, id],
  );
  return r.rows[0] ?? notFound();
}

export async function patchCustomerCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  b: Input<typeof PatchCustomerSchema>,
  ports: CustomersDeps,
  crypto: FieldCrypto,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const incoming = MERGE_FIELDS.filter((f) => b[f] !== undefined);
  if (incoming.length === 0) invalid("body", "nothing to change");
  const cur = await lockCustomer(tx, tenantId, id);
  const stamp = stampFor(ctx, b.hlc, Object.values(cur.field_hlc));
  const { apply, ignored } = mergeFields(cur.field_hlc, incoming, stamp);

  const sets: string[] = [];
  const params: unknown[] = [tenantId, id];
  const set = (col: string, v: unknown) => {
    params.push(v);
    sets.push(`${col} = $${String(params.length)}`);
  };
  for (const f of apply) {
    if (f === "displayName") set("display_name", b.displayName);
    else if (f === "groupId") {
      if (b.groupId !== null && b.groupId !== undefined) await assertGroup(tx, tenantId, b.groupId);
      set("group_id", b.groupId);
    } else if (f === "note") {
      set(
        "note_enc",
        b.note === null || b.note === undefined
          ? null
          : await crypto.encrypt(tenantId, id, "note", b.note),
      );
    } else {
      const raw = b[f];
      const n =
        raw === null || raw === undefined ? null : await normalized(tx, tenantId, ports, f, raw);
      set(`${f}_hash`, n === null ? null : await crypto.lookupHash(tenantId, n));
      set(`${f}_enc`, n === null ? null : await crypto.encrypt(tenantId, id, f, n));
    }
  }

  let row: SummaryRow = cur;
  if (apply.length > 0) {
    set(
      "field_hlc",
      JSON.stringify({
        ...cur.field_hlc,
        ...Object.fromEntries(apply.map((f) => [f, serializeHlc(stamp)])),
      }),
    );
    set("updated_at", ctx.now);
    try {
      const r = await tx.query<SummaryRow>(
        `update customers.customers set ${sets.join(", ")} where tenant_id = $1 and id = $2 returning ${SUMMARY_COLS}`,
        params,
      );
      row = r.rows[0] ?? notFound();
    } catch (e) {
      const c = uniqueViolation(e);
      if (c !== undefined) throw conflict(dupMessage(c));
      throw e;
    }
  }
  return {
    status: 200,
    body: { ...toSummary(row), ignored },
    audit: [
      {
        action: "customers.customer.updated",
        entity: "customers.customer",
        entityId: id,
        after: { changed: apply, ignored },
      },
    ],
    ...(apply.length > 0
      ? {
          events: [
            customersEvent(CustomerUpdatedV1, ctx, `customer/${id}`, {
              customerId: id,
              changed: apply,
            }),
          ],
        }
      : { noEvents: true }),
  };
}

// ---------------------------------------------------------------- reads

/**
 * Builds the list query. Index: customers_name_idx. name_key is collation "C", so `^@` (starts_with) gets
 * planner-derived >= / < bounds, which are leakproof and so stay index conditions under RLS. lower() runs in
 * Postgres, the same function that fills name_key.
 */
export function buildListQuery(tenantId: string, q: Input<typeof CustomerListQuery>) {
  const params: unknown[] = [tenantId];
  const where = ["tenant_id = $1", "erased_at is null"];
  const p = (v: unknown) => {
    params.push(v);
    return `$${String(params.length)}`;
  };
  if (q.q !== undefined && q.q !== "") {
    where.push(`name_key ^@ lower(${p(q.q)})`);
  }
  if (q.groupId !== undefined) where.push(`group_id = ${p(q.groupId)}`);
  if (q.after !== undefined) {
    const c = decodeCursor(q.after);
    where.push(`(name_key, id) > (${p(c.key)}, ${p(c.id)})`);
  }
  const text = `select ${SUMMARY_COLS}, name_key as sort_key from customers.customers
    where ${where.join(" and ")} order by name_key, id limit ${p(q.limit + 1)}`;
  return { text, params };
}

export async function listCustomers(
  tx: TxHandle,
  tenantId: string,
  q: Input<typeof CustomerListQuery>,
) {
  const { text, params } = buildListQuery(tenantId, q);
  const r = await tx.query<SummaryRow & { sort_key: string }>(text, params);
  const p = page(r.rows, q.limit, (last) => encodeCursor(last.sort_key, last.id));
  return { items: p.items.map(toSummary), nextCursor: p.nextCursor };
}

/** Index: customers_phone_uq / customers_email_uq (partial unique on the hash). */
export const lookupSql = (kind: Kind) =>
  `select ${SUMMARY_COLS} from customers.customers where tenant_id = $1 and ${kind}_hash = $2 and erased_at is null`;

export async function lookupCustomer(
  tx: TxHandle,
  tenantId: string,
  b: Input<typeof LookupSchema>,
  ports: CustomersDeps,
  crypto: FieldCrypto,
) {
  const kind: Kind = b.phone === undefined ? "email" : "phone";
  const raw = b.phone ?? b.email;
  if (raw === undefined) return invalid("body", "exactly one of phone or email");
  const n = await normalized(tx, tenantId, ports, kind, raw);
  const r = await tx.query<SummaryRow>(lookupSql(kind), [
    tenantId,
    await crypto.lookupHash(tenantId, n),
  ]);
  const row = r.rows[0];
  return row === undefined ? notFound() : toSummary(row);
}

interface DetailRow extends SummaryRow {
  phone_enc: Buffer | null;
  email_enc: Buffer | null;
  note_enc: Buffer | null;
}

/** Decrypted profile. Queries by (tenant_id, id) and (tenant_id, customer_id): PK and addresses/consents indexes. */
export async function loadProfile(
  tx: TxHandle,
  crypto: FieldCrypto,
  tenantId: string,
  id: string,
  history: boolean,
) {
  const c = await tx.query<DetailRow>(
    `select ${SUMMARY_COLS}, phone_enc, email_enc, note_enc from customers.customers
      where tenant_id = $1 and id = $2 and erased_at is null`,
    [tenantId, id],
  );
  const a = await tx.query<{ id: string; data_enc: Buffer; is_default: boolean }>(
    `select id, data_enc, is_default from customers.addresses
      where tenant_id = $1 and customer_id = $2 order by created_at, id`,
    [tenantId, id],
  );
  const k = await tx.query<{
    id: string;
    purpose: string;
    granted: boolean;
    source: string;
    recorded_at: Date;
  }>(
    `select id, purpose, granted, source, recorded_at from customers.consents
      where tenant_id = $1 and customer_id = $2 order by recorded_at, id`,
    [tenantId, id],
  );
  const row = c.rows[0] ?? notFound();
  const dec = (f: string, b: Buffer | null) =>
    b === null ? Promise.resolve(null) : crypto.decrypt(tenantId, id, f, b);
  const [phone, email, note, addresses] = await Promise.all([
    dec("phone", row.phone_enc),
    dec("email", row.email_enc),
    dec("note", row.note_enc),
    Promise.all(
      a.rows.map(async (r) => ({
        ...(JSON.parse(await crypto.decrypt(tenantId, r.id, "address", r.data_enc)) as Record<
          string,
          unknown
        >),
        id: r.id,
        isDefault: r.is_default,
      })),
    ),
  ]);
  const records = k.rows.map((r) => ({
    id: r.id,
    purpose: r.purpose,
    granted: r.granted,
    source: r.source,
    recordedAt: r.recorded_at,
  }));
  const out = (r: (typeof records)[number]) => ({ ...r, recordedAt: r.recordedAt.toISOString() });
  return {
    ...toSummary(row),
    phone,
    email,
    note,
    addresses,
    consents: currentConsents(records).map(out),
    ...(history ? { consentHistory: records.map(out) } : {}),
  };
}

// ---------------------------------------------------------------- consents, addresses, export, erase

export async function recordConsentCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  b: Input<typeof ConsentSchema>,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  await lockCustomer(tx, tenantId, id);
  const consentId = ctx.ids.uuidv7();
  // clock_timestamp() is read after lockCustomer, so recorded_at follows the order writers took the lock;
  // ctx.now (request start) could order a later write before an earlier one and flip the current consent.
  const r = await tx.query<{ recorded_at: Date }>(
    `insert into customers.consents (tenant_id, id, customer_id, purpose, granted, source, recorded_by, recorded_at)
     values ($1, $2, $3, $4, $5, $6, $7, clock_timestamp()) returning recorded_at`,
    [tenantId, consentId, id, b.purpose, b.granted, b.source, ctx.userId],
  );
  const recordedAt = (r.rows[0] as { recorded_at: Date }).recorded_at.toISOString();
  return {
    status: 201,
    body: { id: consentId, purpose: b.purpose, granted: b.granted, source: b.source, recordedAt },
    audit: [
      {
        action: "customers.consent.recorded",
        entity: "customers.customer",
        entityId: id,
        after: { purpose: b.purpose, granted: b.granted, source: b.source },
      },
    ],
    events: [
      customersEvent(ConsentRecordedV1, ctx, `customer/${id}`, {
        customerId: id,
        purpose: b.purpose,
        granted: b.granted,
      }),
    ],
  };
}

export async function addAddressCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  b: Input<typeof AddressSchema>,
  crypto: FieldCrypto,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  await lockCustomer(tx, tenantId, id);
  const n = await tx.query<{ n: number }>(
    "select count(*)::int as n from customers.addresses where tenant_id = $1 and customer_id = $2",
    [tenantId, id],
  );
  const isDefault = (n.rows[0]?.n ?? 0) === 0; // the first address is the default; removal promotes the next
  const addressId = ctx.ids.uuidv7();
  // the label ("Grandma's") is PII too: sealed with the rest, and kept out of the replayable response body
  await tx.query(
    `insert into customers.addresses (tenant_id, id, customer_id, data_enc, is_default, created_at)
     values ($1, $2, $3, $4, $5, $6)`,
    [
      tenantId,
      addressId,
      id,
      await crypto.encrypt(tenantId, addressId, "address", JSON.stringify(b)),
      isDefault,
      ctx.now,
    ],
  );
  return {
    status: 201,
    body: { id: addressId, isDefault },
    audit: [
      {
        action: "customers.address.added",
        entity: "customers.customer",
        entityId: id,
        after: { addressId },
      },
    ],
    events: [
      customersEvent(CustomerUpdatedV1, ctx, `customer/${id}`, {
        customerId: id,
        changed: ["addresses"],
      }),
    ],
  };
}

export async function removeAddressCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  addressId: string,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  await lockCustomer(tx, tenantId, id);
  const r = await tx.query<{ is_default: boolean }>(
    "delete from customers.addresses where tenant_id = $1 and customer_id = $2 and id = $3 returning is_default",
    [tenantId, id, addressId],
  );
  const gone = r.rows[0] ?? notFound();
  if (gone.is_default) {
    await tx.query(
      `update customers.addresses set is_default = true
        where tenant_id = $1 and id = (select id from customers.addresses
          where tenant_id = $1 and customer_id = $2 order by created_at, id limit 1)`,
      [tenantId, id],
    );
  }
  return {
    status: 200,
    body: { id: addressId },
    audit: [
      {
        action: "customers.address.removed",
        entity: "customers.customer",
        entityId: id,
        after: { addressId },
      },
    ],
    events: [
      customersEvent(CustomerUpdatedV1, ctx, `customer/${id}`, {
        customerId: id,
        changed: ["addresses"],
      }),
    ],
  };
}

export async function exportCustomerCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  crypto: FieldCrypto,
): Promise<CommandResult> {
  const profile = await loadProfile(tx, crypto, ctx.tenant.tenantId, id, true);
  return {
    status: 200,
    body: profile,
    audit: [
      {
        action: "customers.customer.exported",
        entity: "customers.customer",
        entityId: id,
        after: {},
      },
    ],
    noEvents: true,
  };
}

export async function eraseCustomerCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  await lockCustomer(tx, tenantId, id);
  await tx.query("delete from customers.addresses where tenant_id = $1 and customer_id = $2", [
    tenantId,
    id,
  ]);
  await tx.query(
    `update customers.customers set display_name = null, group_id = null, phone_hash = null, phone_enc = null, email_hash = null,
       email_enc = null, note_enc = null, field_hlc = '{}'::jsonb, erased_at = $3, updated_at = $3
      where tenant_id = $1 and id = $2`,
    [tenantId, id, ctx.now],
  );
  return {
    status: 200,
    body: { id, erasedAt: ctx.now.toISOString() },
    audit: [
      {
        action: "customers.customer.erased",
        entity: "customers.customer",
        entityId: id,
        after: { erased: true },
      },
    ],
    events: [customersEvent(CustomerErasedV1, ctx, `customer/${id}`, { customerId: id })],
  };
}
