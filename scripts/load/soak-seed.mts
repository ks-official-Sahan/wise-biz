/**
 * Seeds one load tenant for the Kafka soak (docs/runbooks/kafka-soak.md part 2). Staging only.
 *
 *   SENTRY_ENVIRONMENT=staging DATABASE_URL=... DATABASE_WORKER_URL=... \
 *   node scripts/load/soak-seed.mts --out <keys file> [--devices 300] [--devices-per-branch 5] [--variants 50]
 *
 * The keys file holds the device secret keys (mode 0600, never printed) and must not exist: that refuses a second run.
 * Shifts open through the signed sync path and stock is received as ledger movements. Devices, prices and tax rows are
 * inserted directly, as the sync tests do; `pricing.variant_facts` is a projection only the worker role may write.
 * A failed run leaves a partial tenant: seed again (a new tenant id) with a new keys file.
 */
import { closeSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { generateKeyPair } from "../../packages/crypto/src/index.ts";
import {
  appendAudit,
  appendOutbox,
  createPool,
  withTenantTx,
} from "../../packages/db/src/index.ts";
import { databaseEnv, defineEnv, workerEnv } from "../../packages/env/src/index.ts";
import { uuidv7 } from "../../packages/ids/src/index.ts";
import { createMemoryStore } from "../../packages/storage/src/index.ts";
import { GENESIS_HASH, toBase64 } from "../../packages/sync/src/chain.ts";
import { createSyncPorts } from "../../apps/api/src/sync-ports.ts";
import { recordMovements } from "../../modules/inventory/src/index.ts";
import { applyBatch } from "../../modules/sync/src/index.ts";
import { drizzleTenancyRepository, seedDemoTenant } from "../../modules/tenancy/src/index.ts";

import { assertStaging, chained, PRICE_MINOR, TAX_BPS } from "./soak-signer-core.mts";

import type { SoakDevice, SoakKeys } from "./soak-signer-core.mts";

/** Units received per branch and variant: far beyond a 24 h run (about 7 million units in total). */
const STOCK_PER_ROW = "100000000";
const REQUEST_ID = "soak-seed";

export interface SeedSoakInput {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** `wb_app` pool. */
  readonly pool: ReturnType<typeof createPool>;
  /** `wb_worker` pool, for the variant facts projection. */
  readonly workerPool: ReturnType<typeof createPool>;
  /** One per k6 VU. */
  readonly devices: number;
  readonly devicesPerBranch?: number;
  readonly variants?: number;
  readonly tenantId?: string;
}

export async function seedSoak(input: SeedSoakInput): Promise<SoakKeys> {
  assertStaging(input.env);
  const { pool, workerPool, devices, devicesPerBranch = 5, variants = 50 } = input;
  for (const n of [devices, devicesPerBranch, variants]) {
    if (!Number.isInteger(n) || n < 1) throw new Error("counts must be positive integers");
  }
  const tenantId = input.tenantId ?? uuidv7();
  const ownerUserId = uuidv7();
  const operatorId = uuidv7();
  const ctx = { tenantId, requestId: REQUEST_ID };
  const now = new Date();

  const created = await seedDemoTenant(pool, {
    tenantId,
    ownerUserId,
    members: [{ userId: operatorId, roles: ["cashier"], scope: "all" }],
    now,
    ids: { uuidv7 },
    requestId: REQUEST_ID,
  });
  if (created === "exists") throw new Error(`tenant ${tenantId} already exists: not seeding twice`);

  const priceListId = uuidv7();
  const regionId = uuidv7();
  const variantIds = Array.from({ length: variants }, () => uuidv7());
  // Invoice numbers are gapless per branch, so devices are spread over branches (as in sync-burst).
  const branches = Array.from({ length: Math.ceil(devices / devicesPerBranch) }, () => ({
    branchId: uuidv7(),
    locationId: uuidv7(),
  }));
  const fleet = Array.from({ length: devices }, (_, i) => {
    const branch = branches[Math.floor(i / devicesPerBranch)];
    if (branch === undefined) throw new Error("no branch for device");
    return { ...branch, deviceId: uuidv7(), shiftId: uuidv7(), keys: generateKeyPair() };
  });

  await withTenantTx(pool, ctx, async (tx) => {
    for (const [i, b] of branches.entries()) {
      await drizzleTenancyRepository.insertBranch(tx, {
        tenantId,
        branchId: b.branchId,
        name: `Soak ${String(i + 1)}`,
        kind: "store",
        timezone: "Asia/Colombo",
        currency: "LKR",
        taxRegion: "LK",
        businessDayCutoff: "00:00",
        createdAt: now,
      });
      await drizzleTenancyRepository.insertLocation(tx, {
        tenantId,
        locationId: b.locationId,
        branchId: b.branchId,
        name: "Shop floor",
        kind: "sales_floor",
        createdAt: now,
      });
    }
    await tx.query(
      `insert into pricing.tax_regions (id, tenant_id, code, name, inclusive, strategy)
       values ($1, $2, 'lk', 'LK', false, 'per-line')`,
      [regionId, tenantId],
    );
    await tx.query(
      `insert into pricing.tax_rules (tenant_id, region_id, name, rate_bps, categories, ord)
       values ($1, $2, 'VAT', $3, '{standard}', 0)`,
      [tenantId, regionId, TAX_BPS],
    );
    await tx.query(
      `insert into pricing.price_lists (id, tenant_id, name, currency, tax_region_id)
       values ($1, $2, 'Soak', 'LKR', $3)`,
      [priceListId, tenantId, regionId],
    );
    await tx.query(
      `insert into pricing.prices (tenant_id, price_list_id, variant_id, price_minor)
       select $1, $2, v, $3 from unnest($4::uuid[]) as v`,
      [tenantId, priceListId, PRICE_MINOR, variantIds],
    );
    await tx.query(
      `insert into devices.devices (id, tenant_id, branch_id, name, platform, app_version, status, public_key, enrolled_by)
       select d.id, $1, d.branch_id, 'Soak till', 'linux', '1.0.0', 'active', decode(d.public_key, 'base64'), $2
       from jsonb_to_recordset($3::jsonb) as d(id uuid, branch_id uuid, public_key text)`,
      [
        tenantId,
        ownerUserId,
        JSON.stringify(
          fleet.map((d) => ({
            id: d.deviceId,
            branch_id: d.branchId,
            public_key: toBase64(d.keys.publicKey),
          })),
        ),
      ],
    );
    await appendAudit(tx, [
      {
        actorType: "system",
        actorId: ownerUserId,
        action: "platform.soak.seeded",
        entity: "tenancy.tenant",
        entityId: tenantId,
        requestId: REQUEST_ID,
        after: { branches: branches.length, devices, variants },
      },
    ]);
  });

  await withTenantTx(workerPool, ctx, (tx) =>
    tx.query(
      `insert into pricing.variant_facts (tenant_id, variant_id, tax_category, source_time)
       select $1, v, 'standard', now() from unnest($2::uuid[]) as v`,
      [tenantId, variantIds],
    ),
  );

  // Stock is a ledger: one receive per branch, its outbox events in the same transaction.
  for (const b of branches) {
    const receiptId = uuidv7();
    await withTenantTx(pool, ctx, async (tx) => {
      const recorded = await recordMovements(
        tx,
        { tenant: ctx, userId: ownerUserId, requestId: REQUEST_ID, now, ids: { uuidv7 } },
        { type: "soak_seed", id: receiptId, occurredAt: now, currency: "LKR" },
        variantIds.map((variantId, line) => ({
          locationId: b.locationId,
          variantId,
          qty: STOCK_PER_ROW,
          reason: "receive",
          sourceLine: line,
          unitCostMinor: 300,
        })),
      );
      await appendOutbox(tx, recorded.events);
      await appendAudit(tx, [
        {
          actorType: "system",
          actorId: ownerUserId,
          action: "inventory.soak.received",
          entity: "inventory.receipt",
          entityId: receiptId,
          requestId: REQUEST_ID,
        },
      ]);
    });
  }

  const policyVersion = await withTenantTx(pool, ctx, async (tx) => {
    const r = await tx.query<{ v: number }>(
      "select permissions_version v from tenancy.tenants where tenant_id = $1",
      [tenantId],
    );
    return Number(r.rows[0]?.v);
  });

  // Each shift opens the way a terminal does it, so the chain the signer continues is the server's own.
  const unwired = () => Promise.reject(new Error("not used by the soak"));
  const deps = {
    ...createSyncPorts(
      createMemoryStore(),
      { createFromTerminal: unwired },
      { advance: unwired, complete: unwired, redeemQuote: unwired },
    ),
    pool,
    clock: { now: () => Date.now() },
    ids: { uuidv7 },
  };
  const seeded: SoakDevice[] = [];
  for (const d of fleet) {
    const open = chained(
      "open_shift",
      {
        id: d.shiftId,
        operatorId,
        businessDate: now.toISOString().slice(0, 10),
        openedAt: new Date().toISOString(),
        currency: "LKR",
        openingFloatMinor: 0,
      },
      { seq: 0, prevHash: toBase64(GENESIS_HASH) },
      d.keys.secretKey,
    );
    const result = await applyBatch(
      deps,
      { tenantId, deviceId: d.deviceId, branchId: d.branchId },
      REQUEST_ID,
      [open.command],
    );
    if (result.acks[0]?.status !== "applied") {
      throw new Error(`open_shift failed: ${result.acks[0]?.error?.code ?? "no ack"}`);
    }
    seeded.push({
      deviceId: d.deviceId,
      branchId: d.branchId,
      locationId: d.locationId,
      shiftId: d.shiftId,
      secretKey: toBase64(d.keys.secretKey),
      ...open.head,
    });
  }
  return { tenantId, operatorId, priceListId, policyVersion, variantIds, devices: seeded };
}

async function main(): Promise<void> {
  assertStaging(process.env);
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      devices: { type: "string", default: "300" },
      "devices-per-branch": { type: "string", default: "5" },
      variants: { type: "string", default: "50" },
    },
  });
  if (values.out === undefined) throw new Error("--out <keys file> is required");
  const env = defineEnv({ ...databaseEnv, ...workerEnv }, process.env);
  // Claim the file before any write: `wx` refuses an existing one, so a second run stops here.
  const file = openSync(values.out, "wx", 0o600);
  const pool = createPool(env.DATABASE_URL, { max: 2, applicationName: "wb-soak-seed" });
  const workerPool = createPool(env.DATABASE_WORKER_URL, {
    max: 1,
    applicationName: "wb-soak-seed-worker",
  });
  try {
    const keys = await seedSoak({
      env: process.env,
      pool,
      workerPool,
      devices: Number(values.devices),
      devicesPerBranch: Number(values["devices-per-branch"]),
      variants: Number(values.variants),
    });
    writeFileSync(file, JSON.stringify(keys));
    process.stdout.write(
      `soak tenant ${keys.tenantId}: ${String(keys.devices.length)} devices, keys in ${values.out}\n`,
    );
  } catch (err) {
    unlinkSync(values.out);
    throw err;
  } finally {
    closeSync(file);
    await pool.end();
    await workerPool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`soak-seed failed: ${err instanceof Error ? err.message : "error"}\n`);
    process.exitCode = 1;
  });
}
