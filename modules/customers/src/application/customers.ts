import { appendAudit, appendOutbox } from "@wise-biz/db";
import { createHlc, HlcDriftError, parseHlc, serializeHlc } from "@wise-biz/ids";

import { currentConsents } from "../domain/consent.ts";
import { normalizeEmail } from "../domain/email.ts";
import { mergeFields, MERGE_FIELDS } from "../domain/merge.ts";
import { callingCodeFor, normalizePhone } from "../domain/phone.ts";
import {
  ConsentRecordedV1,
  CustomerCreatedV1,
  CustomerErasedV1,
  CustomerMergedV1,
  CustomerUpdatedV1,
} from "../events.ts";

import {
  buildEvent,
  conflict,
  customersEvent,
  decodeCursor,
  encodeCursor,
  invalid,
  notFound,
  page,
  uniqueViolation,
} from "./shared.ts";
import { eraseStats, foldStats, lockStats } from "./stats.ts";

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
import type { CreateCustomerCommand } from "@wise-biz/contracts";
import type { TxHandle } from "@wise-biz/db";
import type { HlcTimestamp } from "@wise-biz/ids";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";
import type { z } from "zod";

const SUMMARY_COLS = `id, coalesce(display_name, '') as display_name, group_id, phone_hash is not null as has_phone,
  email_hash is not null as has_email, created_at, updated_at, possible_duplicate_of, merged_into`;

interface SummaryRow {
  id: string;
  display_name: string;
  group_id: string | null;
  has_phone: boolean;
  has_email: boolean;
  created_at: Date;
  updated_at: Date;
  possible_duplicate_of: string | null;
  merged_into: string | null;
}

/** No decrypted PII: only presence flags. Terminal-safe: no duplicate or merge links (ADR 0027). */
export const toSummary = (r: SummaryRow) => ({
  id: r.id,
  displayName: r.display_name,
  groupId: r.group_id,
  hasPhone: r.has_phone,
  hasEmail: r.has_email,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

/** Console view: adds the duplicate flag and the merge tombstone link. Never sent to a terminal. */
export const toAdminSummary = (r: SummaryRow) => ({
  ...toSummary(r),
  possibleDuplicateOf: r.possible_duplicate_of,
  mergedInto: r.merged_into,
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
function stampFor(now: Date, raw: string | undefined, existing: readonly string[]): HlcTimestamp {
  const hlc = createHlc({ node: "server", now: () => now.getTime() });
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

interface NewCustomer {
  tenantId: string;
  id: string;
  /** Client stamp (drift-checked) or server stamp. */
  hlc?: string | undefined;
  createdBy: string | null;
  createdByTerminal: string | null;
  /** Set only when neither a user nor a terminal created the row. */
  createdVia?: "storefront" | undefined;
  /** A customer that already holds this one's phone or email (terminal quick-create only). */
  possibleDuplicateOf?: string | undefined;
  displayName: string;
  groupId?: string | undefined;
  phone?: string | undefined;
  email?: string | undefined;
  note?: string | undefined;
}

/** Shared by the HTTP command and the terminal command: normalize, encrypt, insert. Unique violations propagate. */
async function insertCustomer(
  tx: TxHandle,
  now: Date,
  c: NewCustomer,
  ports: CustomersDeps,
  crypto: FieldCrypto,
): Promise<{ row: SummaryRow; fields: MergeField[] }> {
  const { tenantId, id } = c;
  const stamp = serializeHlc(stampFor(now, c.hlc, []));
  const phone =
    c.phone === undefined ? undefined : await normalized(tx, tenantId, ports, "phone", c.phone);
  const email =
    c.email === undefined ? undefined : await normalized(tx, tenantId, ports, "email", c.email);
  if (c.groupId !== undefined) await assertGroup(tx, tenantId, c.groupId);

  const [phoneHash, phoneEnc, emailHash, emailEnc, noteEnc] = await Promise.all([
    phone === undefined ? null : crypto.lookupHash(tenantId, phone),
    phone === undefined ? null : crypto.encrypt(tenantId, id, "phone", phone),
    email === undefined ? null : crypto.lookupHash(tenantId, email),
    email === undefined ? null : crypto.encrypt(tenantId, id, "email", email),
    c.note === undefined ? null : crypto.encrypt(tenantId, id, "note", c.note),
  ]);
  const fields: MergeField[] = MERGE_FIELDS.filter(
    (f) => f === "displayName" || c[f] !== undefined,
  );
  const stamps = Object.fromEntries(fields.map((f) => [f, stamp]));
  const r = await tx.query<SummaryRow>(
    `insert into customers.customers (tenant_id, id, display_name, group_id, phone_hash, phone_enc, email_hash,
       email_enc, note_enc, field_hlc, created_by, created_by_terminal, created_via, possible_duplicate_of, created_at,
       updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $15, $13, $14, $14)
     returning ${SUMMARY_COLS}`,
    [
      tenantId,
      id,
      c.displayName,
      c.groupId ?? null,
      phoneHash,
      phoneEnc,
      emailHash,
      emailEnc,
      noteEnc,
      JSON.stringify(stamps),
      c.createdBy,
      c.createdByTerminal,
      c.possibleDuplicateOf ?? null,
      now,
      c.createdVia ?? null,
    ],
  );
  return { row: r.rows[0] ?? notFound(), fields };
}

export async function createCustomerCommand(
  tx: TxHandle,
  ctx: CommandContext,
  b: Input<typeof CreateCustomerSchema>,
  ports: CustomersDeps,
  crypto: FieldCrypto,
): Promise<CommandResult> {
  const id = b.id ?? ctx.ids.uuidv7();
  let made: Awaited<ReturnType<typeof insertCustomer>>;
  try {
    made = await insertCustomer(
      tx,
      ctx.now,
      { ...b, tenantId: ctx.tenant.tenantId, id, createdBy: ctx.userId, createdByTerminal: null },
      ports,
      crypto,
    );
  } catch (e) {
    const c = uniqueViolation(e);
    if (c !== undefined) throw conflict(dupMessage(c));
    throw e;
  }
  const { row, fields } = made;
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

/** What sync knows about the terminal (the same shape as sales' TerminalContext; no module import). */
export interface TerminalCustomerContext {
  readonly tenantId: string;
  readonly terminalId: string;
  readonly branchId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
}

export interface TerminalCustomerDeps {
  readonly ports: CustomersDeps;
  readonly crypto: FieldCrypto;
}

const byId = (tx: TxHandle, tenantId: string, id: string) =>
  tx
    .query<SummaryRow>(
      `select ${SUMMARY_COLS} from customers.customers where tenant_id = $1 and id = $2`,
      [tenantId, id],
    )
    .then((r) => r.rows[0]);

/**
 * Quick create from a till (ADR 0027). Idempotent on customerId; a phone or email that already belongs to a customer
 * answers with that customer. The insert runs in a savepoint so a unique violation does not abort the sync
 * transaction. Indexes: PK (tenant_id, id); customers_phone_uq / customers_email_uq via lookupSql.
 */
export async function createCustomerFromTerminal(
  tx: TxHandle,
  deps: TerminalCustomerDeps,
  t: TerminalCustomerContext,
  cmd: CreateCustomerCommand,
): Promise<{ body: ReturnType<typeof toSummary>; replayed: boolean }> {
  const { tenantId } = t;
  await deps.crypto.warm(tenantId);
  const seen = await byId(tx, tenantId, cmd.customerId);
  if (seen !== undefined) return { body: toSummary(seen), replayed: true };

  const c: NewCustomer = {
    tenantId,
    id: cmd.customerId,
    displayName: cmd.displayName,
    phone: cmd.phone,
    email: cmd.email,
    createdBy: null,
    createdByTerminal: t.terminalId,
  };
  // At most phone and email can clash, so three tries cover every case.
  let made: Awaited<ReturnType<typeof insertCustomer>> | undefined;
  while (made === undefined) {
    await tx.query("savepoint create_customer");
    try {
      made = await insertCustomer(tx, t.now, c, deps.ports, deps.crypto);
      await tx.query("release savepoint create_customer");
    } catch (e) {
      const constraint = uniqueViolation(e);
      if (constraint === undefined) throw e;
      await tx.query("rollback to savepoint create_customer");
      const kind: Kind | undefined = constraint.includes("phone")
        ? "phone"
        : constraint.includes("email")
          ? "email"
          : undefined;
      const raw = kind === undefined ? undefined : c[kind];
      if (kind === undefined || raw === undefined) {
        // the same id raced in: the winner is the answer
        const row = await byId(tx, tenantId, cmd.customerId);
        if (row !== undefined) return { body: toSummary(row), replayed: true };
        throw e;
      }
      // Keep the till's id (its queued sales name it); drop the clashing field and remember who holds it.
      const n = await normalized(tx, tenantId, deps.ports, kind, raw);
      const holder = await tx.query<{ id: string }>(lookupSql(kind), [
        tenantId,
        await deps.crypto.lookupHash(tenantId, n),
      ]);
      c[kind] = undefined;
      c.possibleDuplicateOf ??= holder.rows[0]?.id;
    }
  }

  const { row, fields } = made;
  await appendAudit(tx, [
    {
      actorType: "device",
      actorId: t.terminalId,
      deviceId: t.terminalId,
      requestId: t.requestId,
      action: "customers.customer.created",
      entity: "customers.customer",
      entityId: cmd.customerId,
      after: { fields, possibleDuplicate: c.possibleDuplicateOf !== undefined },
    },
  ]);
  await appendOutbox(tx, [
    buildEvent(
      CustomerCreatedV1,
      {
        tenantId,
        now: t.now,
        requestId: t.requestId,
        ids: t.ids,
        actor: { type: "device", id: t.terminalId },
      },
      `customer/${cmd.customerId}`,
      { customerId: cmd.customerId, fields },
    ),
  ]);
  return { body: toSummary(row), replayed: false };
}

/** What the storefront knows when a shopper signs in (no user, no terminal). */
export interface ShopperCustomerContext {
  readonly tenantId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
}

/**
 * Storefront sign-in: the live customer holding this email, or a new one. The display name stays generic so no
 * plaintext PII lands in display_name. A concurrent sign-in with the same email answers with the winner.
 * Index: customers_email_uq via lookupSql.
 */
export async function findOrCreateCustomerByEmail(
  tx: TxHandle,
  deps: TerminalCustomerDeps,
  t: ShopperCustomerContext,
  rawEmail: string,
): Promise<{ customerId: string; created: boolean }> {
  const { tenantId } = t;
  await deps.crypto.warm(tenantId);
  const email = await normalized(tx, tenantId, deps.ports, "email", rawEmail);
  const hash = await deps.crypto.lookupHash(tenantId, email);
  const find = () =>
    tx.query<{ id: string }>(lookupSql("email"), [tenantId, hash]).then((r) => r.rows[0]?.id);
  const found = await find();
  if (found !== undefined) return { customerId: found, created: false };

  const id = t.ids.uuidv7();
  await tx.query("savepoint shopper_customer");
  let fields: MergeField[];
  try {
    ({ fields } = await insertCustomer(
      tx,
      t.now,
      {
        tenantId,
        id,
        displayName: "Online shopper",
        email,
        createdBy: null,
        createdByTerminal: null,
        createdVia: "storefront",
      },
      deps.ports,
      deps.crypto,
    ));
    await tx.query("release savepoint shopper_customer");
  } catch (e) {
    if (uniqueViolation(e) === undefined) throw e;
    await tx.query("rollback to savepoint shopper_customer");
    const winner = await find();
    if (winner === undefined) throw e;
    return { customerId: winner, created: false };
  }
  await appendAudit(tx, [
    {
      actorType: "system",
      actorId: "storefront",
      requestId: t.requestId,
      action: "customers.customer.created",
      entity: "customers.customer",
      entityId: id,
      after: { fields, source: "storefront" },
    },
  ]);
  await appendOutbox(tx, [
    buildEvent(
      CustomerCreatedV1,
      {
        tenantId,
        now: t.now,
        requestId: t.requestId,
        ids: t.ids,
        actor: { type: "system", id: "storefront" },
      },
      `customer/${id}`,
      { customerId: id, fields },
    ),
  ]);
  return { customerId: id, created: true };
}

interface LockedRow extends SummaryRow {
  field_hlc: Record<string, string>;
}

/** Locks a live (not erased) customer for the rest of the transaction, so two edits cannot interleave. */
async function lockCustomer(tx: TxHandle, tenantId: string, id: string): Promise<LockedRow> {
  const r = await tx.query<LockedRow>(
    `select ${SUMMARY_COLS}, field_hlc from customers.customers
      where tenant_id = $1 and id = $2 and erased_at is null and merged_at is null for update`,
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
  const stamp = stampFor(ctx.now, b.hlc, Object.values(cur.field_hlc));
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
  const where = ["tenant_id = $1", "erased_at is null", "merged_at is null"];
  const p = (v: unknown) => {
    params.push(v);
    return `$${String(params.length)}`;
  };
  if (q.q !== undefined && q.q !== "") {
    where.push(`name_key ^@ lower(${p(q.q)})`);
  }
  if (q.duplicates === "true") where.push("possible_duplicate_of is not null");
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
  return { items: p.items.map(toAdminSummary), nextCursor: p.nextCursor };
}

/** Index: customers_phone_uq / customers_email_uq (partial unique on the hash). */
export const lookupSql = (kind: Kind) =>
  `select ${SUMMARY_COLS} from customers.customers where tenant_id = $1 and ${kind}_hash = $2 and erased_at is null and merged_at is null`;

export async function findByContact(
  tx: TxHandle,
  tenantId: string,
  b: Input<typeof LookupSchema>,
  ports: CustomersDeps,
  crypto: FieldCrypto,
): Promise<SummaryRow | undefined> {
  const kind: Kind = b.phone === undefined ? "email" : "phone";
  const raw = b.phone ?? b.email;
  if (raw === undefined) return invalid("body", "exactly one of phone or email");
  const n = await normalized(tx, tenantId, ports, kind, raw);
  const r = await tx.query<SummaryRow>(lookupSql(kind), [
    tenantId,
    await crypto.lookupHash(tenantId, n),
  ]);
  return r.rows[0];
}

export async function lookupCustomer(...args: Parameters<typeof findByContact>) {
  const row = await findByContact(...args);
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
    ...toAdminSummary(row),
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
  await eraseStats(tx, tenantId, id);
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

// ---------------------------------------------------------------- duplicates and merge

export async function dismissDuplicateCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const cur = await lockCustomer(tx, tenantId, id);
  const flagged = cur.possible_duplicate_of !== null;
  const r = await tx.query<SummaryRow>(
    `update customers.customers set possible_duplicate_of = null, updated_at = $3
      where tenant_id = $1 and id = $2 returning ${SUMMARY_COLS}`,
    [tenantId, id, flagged ? ctx.now : cur.updated_at],
  );
  const changed = flagged ? ["possibleDuplicateOf"] : [];
  return {
    status: 200,
    body: toAdminSummary(r.rows[0] ?? notFound()),
    audit: [
      {
        action: "customers.customer.updated",
        entity: "customers.customer",
        entityId: id,
        after: { changed },
      },
    ],
    ...(flagged
      ? {
          events: [
            customersEvent(CustomerUpdatedV1, ctx, `customer/${id}`, { customerId: id, changed }),
          ],
        }
      : { noEvents: true }),
  };
}

interface MergeRow {
  id: string;
  phone_hash: Buffer | null;
  phone_enc: Buffer | null;
  email_hash: Buffer | null;
  email_enc: Buffer | null;
  note_enc: Buffer | null;
  field_hlc: Record<string, string>;
  possible_duplicate_of: string | null;
  erased_at: Date | null;
  merged_at: Date | null;
}

/**
 * Merges `id` (source) into `intoId` (target) in one transaction. The target keeps its own fields; the source's phone,
 * email and note move over only where the target has none (re-encrypted under the target id: ciphertext is bound to the
 * row id). Addresses and consent records are re-pointed. The source becomes a PII-free tombstone (name and group cleared).
 * Indexes: PK (tenant_id, id) for the two-row lock, customers_possible_dup_idx, addresses_customer_idx.
 */
export async function mergeCustomerCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  intoId: string,
  crypto: FieldCrypto,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  if (id === intoId) invalid("intoId", "cannot merge a customer into itself");
  // Stats locks BEFORE the row locks: the consumer's stats insert takes a key-share lock on the customer row (FK), so
  // the other order could deadlock. Id order; the consumer only takes them along merged_into hops (acyclic).
  for (const k of [id, intoId].sort()) await lockStats(tx, tenantId, k);
  // one statement, id order: two concurrent merges of a pair cannot deadlock
  const locked = await tx.query<MergeRow>(
    `select id, phone_hash, phone_enc, email_hash, email_enc, note_enc, field_hlc, possible_duplicate_of,
       erased_at, merged_at
       from customers.customers where tenant_id = $1 and id in ($2, $3) order by id for update`,
    [tenantId, id, intoId],
  );
  const src = locked.rows.find((r) => r.id === id);
  const dst = locked.rows.find((r) => r.id === intoId);
  if (src === undefined || dst === undefined) return notFound();
  if (
    src.erased_at !== null ||
    src.merged_at !== null ||
    dst.erased_at !== null ||
    dst.merged_at !== null
  ) {
    throw conflict("Customer is already merged or erased");
  }

  const moved: string[] = [];
  const sets: string[] = [];
  const params: unknown[] = [tenantId, intoId];
  const set = (col: string, v: unknown) => {
    params.push(v);
    sets.push(`${col} = $${String(params.length)}`);
  };
  for (const f of ["phone", "email", "note"] as const) {
    const enc = src[`${f}_enc`];
    if (enc === null || dst[`${f}_enc`] !== null) continue;
    moved.push(f);
    const plain = await crypto.decrypt(tenantId, id, f, enc);
    set(`${f}_enc`, await crypto.encrypt(tenantId, intoId, f, plain));
    if (f !== "note") set(`${f}_hash`, src[`${f}_hash`]);
  }
  // Source first: clearing its hashes frees the partial unique indexes before the target takes them.
  await tx.query(
    `update customers.customers set phone_hash = null, phone_enc = null, email_hash = null, email_enc = null,
       note_enc = null, display_name = null, group_id = null, possible_duplicate_of = null, merged_into = $3, merged_at = $4, updated_at = $4
      where tenant_id = $1 and id = $2`,
    [tenantId, id, intoId, ctx.now],
  );
  if (moved.length > 0) {
    const stamp = serializeHlc(stampFor(ctx.now, undefined, Object.values(dst.field_hlc)));
    const hlc = { ...dst.field_hlc, ...Object.fromEntries(moved.map((f) => [f, stamp])) };
    set("field_hlc", JSON.stringify(hlc));
  }
  set("updated_at", ctx.now);
  if (dst.possible_duplicate_of === id) sets.push("possible_duplicate_of = null");
  await tx.query(
    `update customers.customers set ${sets.join(", ")} where tenant_id = $1 and id = $2`,
    params,
  );
  // Flags on other customers that named the source now name the target.
  await tx.query(
    `update customers.customers set possible_duplicate_of = $3
      where tenant_id = $1 and possible_duplicate_of = $2 and id <> $3`,
    [tenantId, id, intoId],
  );
  // A moved default must not become a second default.
  const addr = await tx.query(
    `update customers.addresses set customer_id = $3,
       is_default = is_default and not exists
         (select 1 from customers.addresses t where t.tenant_id = $1 and t.customer_id = $3)
      where tenant_id = $1 and customer_id = $2`,
    [tenantId, id, intoId],
  );
  const addressesMoved = addr.rowCount ?? 0;
  // Consents follow the person: an opt-out on the source must still bind the target.
  await tx.query(
    "update customers.consents set customer_id = $3 where tenant_id = $1 and customer_id = $2",
    [tenantId, id, intoId],
  );
  // RFM stats follow the person too.
  await foldStats(tx, tenantId, id, intoId, ctx.now);
  const mergedAt = ctx.now.toISOString();
  return {
    status: 200,
    body: { customerId: id, intoId, mergedAt, moved, addressesMoved },
    audit: [
      {
        action: "customers.customer.merged",
        entity: "customers.customer",
        entityId: id,
        after: { intoId, moved, addressesMoved },
      },
    ],
    events: [
      customersEvent(CustomerMergedV1, ctx, `customer/${id}`, { customerId: id, intoId, mergedAt }),
    ],
  };
}
