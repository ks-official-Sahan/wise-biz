import { createHmac, randomBytes } from "node:crypto";

import { withTenantTx } from "@wise-biz/db";

import { open, seal } from "./wrapper.ts";

import type { KeyWrapper } from "./wrapper.ts";
import type pg from "pg";

/** Encrypts PII fields and hashes lookup values. One instance per process; keys are cached unwrapped (bounded LRU). */
export interface FieldCrypto {
  encrypt(tenantId: string, recordId: string, field: string, plaintext: string): Promise<Buffer>;
  decrypt(tenantId: string, recordId: string, field: string, blob: Uint8Array): Promise<string>;
  /** HMAC-SHA256 of an already-normalized value under the tenant's lookup key. */
  lookupHash(tenantId: string, normalized: string): Promise<Buffer>;
  /** Adds DEK version max+1; new writes use it, older rows still decrypt. Returns the new active version. */
  rotate(tenantId: string): Promise<number>;
  /** Loads the tenant's keys (creating them on first use) in their own transaction. Call before opening a request transaction. */
  warm(tenantId: string): Promise<void>;
}

export const CACHE_MAX = 1000;
const FORMAT = 0x01;
const HEADER = 1 + 4;
const MIN_LEN = HEADER + 12 + 16;

const fieldAad = (tenantId: string, recordId: string, field: string) =>
  `${tenantId}|${recordId}|${field}`;
const dekAad = (tenantId: string, version: number) =>
  `customers/dek|${tenantId}|${String(version)}`;
const lookupAad = (tenantId: string) => `customers/lookup|${tenantId}`;

interface Dek {
  version: number;
  key: Buffer;
}

/**
 * Key rows are written and read ONLY in their own committed transaction on `pool`, never inside a command transaction,
 * and only committed keys are cached: a rolled-back command can never leave a cached key whose wrapped copy was not
 * stored (that would make everything encrypted with it unreadable).
 */
export function createFieldCrypto(wrapper: KeyWrapper, pool: pg.Pool): FieldCrypto {
  const cache = new Map<string, Buffer | Dek>(); // insertion order = LRU order
  const inflight = new Map<string, Promise<unknown>>();
  // bumped by rotate(): a read that started before a rotate must not cache its (now stale) active DEK
  const epochs = new Map<string, number>();
  const epochOf = (tenantId: string) => epochs.get(tenantId) ?? 0;

  const cached = (k: string): Buffer | Dek | undefined => {
    const v = cache.get(k);
    if (v === undefined) return undefined;
    cache.delete(k);
    cache.set(k, v);
    return v;
  };
  const cachedKey = (k: string) => cached(k) as Buffer | undefined;
  const cachedDek = (k: string) => cached(k) as Dek | undefined;
  const remember = (k: string, v: Buffer | Dek): void => {
    cache.delete(k);
    cache.set(k, v);
    const oldest = cache.keys().next();
    if (cache.size > CACHE_MAX && oldest.done !== true) cache.delete(oldest.value);
  };
  /** Concurrent callers for the same key share one database round trip. */
  const once = <T>(k: string, fn: () => Promise<T>): Promise<T> => {
    const p = inflight.get(k) as Promise<T> | undefined;
    if (p !== undefined) return p;
    const q: Promise<T> = fn().finally(() => {
      if (inflight.get(k) === q) inflight.delete(k); // rotate() may have replaced it
    });
    inflight.set(k, q);
    return q;
  };
  const tx = <T>(tenantId: string, fn: (q: pg.ClientBase["query"]) => Promise<T>) =>
    withTenantTx(pool, { tenantId, requestId: "customers-keys" }, (t) =>
      fn(t.query.bind(t) as pg.ClientBase["query"]),
    );

  const unwrapDek = (
    tenantId: string,
    row: { version: number; dek_wrapped: Buffer; kek_id: string },
  ): Dek => {
    if (row.kek_id !== wrapper.kekId) throw new Error(`unknown kek ${row.kek_id}`);
    return {
      version: row.version,
      key: Buffer.from(wrapper.unwrap(row.dek_wrapped, dekAad(tenantId, row.version))),
    };
  };

  /** First use: create the lookup key and DEK v1 (conflict-safe), then read what is committed. */
  const ensure = (tenantId: string): Promise<void> =>
    once(`ensure|${tenantId}`, async () => {
      if (cached(`lookup|${tenantId}`) !== undefined) return;
      await tx(tenantId, async (q) => {
        await q(
          `insert into customers.tenant_keys (tenant_id, lookup_key_wrapped, kek_id) values ($1, $2, $3)
           on conflict do nothing`,
          [
            tenantId,
            Buffer.from(wrapper.wrap(randomBytes(32), lookupAad(tenantId))),
            wrapper.kekId,
          ],
        );
        await q(
          `insert into customers.tenant_deks (tenant_id, version, dek_wrapped, kek_id) values ($1, 1, $2, $3)
           on conflict do nothing`,
          [
            tenantId,
            Buffer.from(wrapper.wrap(randomBytes(32), dekAad(tenantId, 1))),
            wrapper.kekId,
          ],
        );
      });
    });

  const lookupKey = async (tenantId: string): Promise<Buffer> => {
    const hit = cachedKey(`lookup|${tenantId}`);
    if (hit !== undefined) return hit;
    await ensure(tenantId);
    return once(`lookup|${tenantId}`, async () => {
      const r = await tx(tenantId, (q) =>
        q<{ lookup_key_wrapped: Buffer; kek_id: string }>(
          "select lookup_key_wrapped, kek_id from customers.tenant_keys where tenant_id = $1",
          [tenantId],
        ),
      );
      const row = r.rows[0];
      if (row === undefined) throw new Error("tenant key missing");
      if (row.kek_id !== wrapper.kekId) throw new Error(`unknown kek ${row.kek_id}`);
      const key = Buffer.from(wrapper.unwrap(row.lookup_key_wrapped, lookupAad(tenantId)));
      remember(`lookup|${tenantId}`, key);
      return key;
    });
  };

  // shortcut: lookupKey/activeDek/dekFor open their own transaction on a cache miss. Callers warm() first, so a miss
  // inside a request transaction only happens after LRU eviction mid-request; raise CACHE_MAX if that shows up.
  const activeDek = async (tenantId: string): Promise<Dek> => {
    const hit = cachedDek(`active|${tenantId}`);
    if (hit !== undefined) return hit;
    await ensure(tenantId);
    return once(`active|${tenantId}`, async () => {
      const epoch = epochOf(tenantId);
      const r = await tx(tenantId, (q) =>
        q<{ version: number; dek_wrapped: Buffer; kek_id: string }>(
          `select version, dek_wrapped, kek_id from customers.tenant_deks where tenant_id = $1
           order by version desc limit 1`,
          [tenantId],
        ),
      );
      const row = r.rows[0];
      if (row === undefined) throw new Error("tenant dek missing");
      const dek = unwrapDek(tenantId, row);
      if (epoch === epochOf(tenantId)) remember(`active|${tenantId}`, dek);
      remember(`dek|${tenantId}|${String(dek.version)}`, dek);
      return dek;
    });
  };

  const dekFor = async (tenantId: string, version: number): Promise<Dek> => {
    const k = `dek|${tenantId}|${String(version)}`;
    const hit = cachedDek(k);
    if (hit !== undefined) return hit;
    return once(k, async () => {
      const r = await tx(tenantId, (q) =>
        q<{ version: number; dek_wrapped: Buffer; kek_id: string }>(
          `select version, dek_wrapped, kek_id from customers.tenant_deks where tenant_id = $1 and version = $2`,
          [tenantId, version],
        ),
      );
      const row = r.rows[0];
      if (row === undefined) throw new Error("unknown dek version");
      const dek = unwrapDek(tenantId, row);
      remember(k, dek);
      return dek;
    });
  };

  const warm = async (tenantId: string): Promise<void> => {
    if (cached(`lookup|${tenantId}`) !== undefined && cached(`active|${tenantId}`) !== undefined)
      return;
    await ensure(tenantId);
    await once(`warm|${tenantId}`, async () => {
      const epoch = epochOf(tenantId);
      const { k, d } = await tx(tenantId, async (q) => ({
        k: await q<{ lookup_key_wrapped: Buffer; kek_id: string }>(
          "select lookup_key_wrapped, kek_id from customers.tenant_keys where tenant_id = $1",
          [tenantId],
        ),
        d: await q<{ version: number; dek_wrapped: Buffer; kek_id: string }>(
          "select version, dek_wrapped, kek_id from customers.tenant_deks where tenant_id = $1 order by version",
          [tenantId],
        ),
      }));
      const row = k.rows[0];
      if (row === undefined) throw new Error("tenant key missing");
      if (row.kek_id !== wrapper.kekId) throw new Error(`unknown kek ${row.kek_id}`);
      remember(
        `lookup|${tenantId}`,
        Buffer.from(wrapper.unwrap(row.lookup_key_wrapped, lookupAad(tenantId))),
      );
      let active: Dek | undefined;
      for (const r of d.rows) {
        active = unwrapDek(tenantId, r);
        remember(`dek|${tenantId}|${String(active.version)}`, active);
      }
      if (active === undefined) throw new Error("tenant dek missing");
      if (epoch === epochOf(tenantId)) remember(`active|${tenantId}`, active);
    });
  };

  return {
    warm,
    async encrypt(tenantId, recordId, field, plaintext) {
      const dek = await activeDek(tenantId);
      const head = Buffer.alloc(HEADER);
      head[0] = FORMAT;
      head.writeUInt32BE(dek.version, 1);
      return Buffer.concat([
        head,
        seal(dek.key, fieldAad(tenantId, recordId, field), Buffer.from(plaintext, "utf8")),
      ]);
    },
    async decrypt(tenantId, recordId, field, blob) {
      const b = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
      if (b.length < MIN_LEN || b[0] !== FORMAT) throw new Error("bad ciphertext");
      const dek = await dekFor(tenantId, b.readUInt32BE(1));
      return open(dek.key, fieldAad(tenantId, recordId, field), b.subarray(HEADER)).toString(
        "utf8",
      );
    },
    async lookupHash(tenantId, normalized) {
      return createHmac("sha256", await lookupKey(tenantId))
        .update(normalized, "utf8")
        .digest();
    },
    async rotate(tenantId) {
      await ensure(tenantId);
      await tx(tenantId, async (q) => {
        const m = await q<{ v: number }>(
          "select coalesce(max(version), 0)::int as v from customers.tenant_deks where tenant_id = $1",
          [tenantId],
        );
        const next = (m.rows[0]?.v ?? 0) + 1;
        await q(
          `insert into customers.tenant_deks (tenant_id, version, dek_wrapped, kek_id) values ($1, $2, $3, $4)
           on conflict do nothing`,
          [
            tenantId,
            next,
            Buffer.from(wrapper.wrap(randomBytes(32), dekAad(tenantId, next))),
            wrapper.kekId,
          ],
        );
      });
      // re-read the committed max (a concurrent rotate may have won); drop reads that started before this rotate
      epochs.set(tenantId, epochOf(tenantId) + 1);
      cache.delete(`active|${tenantId}`);
      inflight.delete(`active|${tenantId}`);
      inflight.delete(`warm|${tenantId}`);
      return (await activeDek(tenantId)).version;
    },
  };
}
