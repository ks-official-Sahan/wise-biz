import {
  auditPartitionHorizon,
  createPool,
  instrumentPool,
  openDeadLettersByConsumer,
  oldestUnpublishedAgeMs,
  pruneIdempotencyKeys,
  pruneSnapshots,
} from "@wise-biz/db";
import {
  assertProductionEnv,
  chainerEnv,
  customerEnv,
  storageEnv,
  consoleEnv,
  defineEnv,
  inviteEnv,
  mailEnv,
  observabilityEnv,
  paymentsEnv,
  redisEnv,
  storefrontEnv,
  workerEnv,
} from "@wise-biz/env";
import { uuidv7 } from "@wise-biz/ids";
import { createMailer, mailerLogHooks } from "@wise-biz/mailer";
import {
  createAnchorJob,
  createAuditChainer,
  createPartitionJob,
  createPeriodic,
} from "@wise-biz/module-audit";
import { runDowngrades, runLifecycle, runUsageInvoices } from "@wise-biz/module-billing";
import { runImportSweep } from "@wise-biz/module-catalog";
import {
  createFieldCrypto,
  customerEmail,
  envKeyWrapper,
  runCampaignSends,
} from "@wise-biz/module-customers";
import { pruneHeartbeats, runMissedHeartbeats } from "@wise-biz/module-devices";
import { runDeadLetterReplays } from "@wise-biz/module-infra";
import {
  ensureInventoryPartitions,
  exclusive,
  runDriftCheck,
  releaseReservations,
  runExpiringBatches,
} from "@wise-biz/module-inventory";
import { runAbandonSweep, runExpirySweep } from "@wise-biz/module-loyalty";
import { createExpoPush, runDeliveries } from "@wise-biz/module-notifications";
import { runCustomerMessages, runOrderExpirySweep } from "@wise-biz/module-orders";
import { runExpiry, runRefunds, runSettlement, runUnclaimed } from "@wise-biz/module-payments";
import { createEcbProvider, runFxRefresh } from "@wise-biz/module-pricing";
import { runDailyDigests, runExports } from "@wise-biz/module-reporting";
import { cloudflarePurger } from "@wise-biz/module-storefront";
import { letterhead } from "@wise-biz/module-tenancy";
import { captureQuotaBlocked } from "@wise-biz/observability";
import { createSimulatorClient } from "@wise-biz/payments-adapters/simulator";
import { createMemoryStore, guardFromEnv, storeFromEnv } from "@wise-biz/storage";

import { BUS_ENV, createBus, startBusInBackground } from "./bus.ts";
import { createConsumers } from "./consumers.ts";
import { createLogger } from "./logger.ts";
import { OLDEST_UNCHAINED_SQL, createMetrics } from "./metrics.ts";
import { createRealtimePublisher } from "./realtime.ts";
import { createRelay } from "./relay.ts";
import { settleSteps } from "./shutdown.ts";

import type { EnvSource } from "@wise-biz/env";
import type { ConsumerDefinition, EventBus, OnMetric } from "@wise-biz/events";
import type { AuditOnMetric } from "@wise-biz/module-audit";
import type { CampaignMailer } from "@wise-biz/module-customers";
import type { MailPort, PushPort } from "@wise-biz/module-notifications";
import type { Logger } from "pino";

/** REDIS_URL is optional here: without it the workers skip realtime hints and terminals fall back to their poll. */
export const WORKER_ENV = {
  ...observabilityEnv,
  ...workerEnv,
  ...chainerEnv,
  ...paymentsEnv,
  ...BUS_ENV,
  REDIS_URL: redisEnv.REDIS_URL.optional(),
};
/** Only the default consumer set needs these (invite email); an explicit consumer list does not require them. */
export const CONSUMER_ENV = {
  ...mailEnv,
  ...inviteEnv,
  ...consoleEnv,
  ...storageEnv,
  ...customerEnv,
  ...storefrontEnv,
};
const POOL_MAX = 10;
const CHAINER_POOL_MAX = 4;
const JOB_SLOTS = 3;
const HOUR_MS = 3_600_000;
const PRUNE_BATCH = 1000;
const DELIVERY_INTERVAL_MS = 10_000;

export interface RunningWorker {
  logger: Logger;
  /** Finish the in-flight batch, stop the bus, close the pool. */
  stop(): Promise<void>;
}

/** Validate env, wire pool -> pg bus -> relay, start the loop. `source` is a parameter for tests. */
export function startWorker(
  source: EnvSource = process.env,
  consumers?: readonly ConsumerDefinition[],
  onMetricOverride?: OnMetric,
  onAuditMetricOverride?: AuditOnMetric,
  busOverride?: EventBus,
): RunningWorker {
  assertProductionEnv(source);
  const env = defineEnv(WORKER_ENV, source);
  const logger = createLogger(env.LOG_LEVEL);
  const consumerEnv = consumers === undefined ? defineEnv(CONSUMER_ENV, source) : undefined;
  const poolError = (name: string) => (err: Error) => {
    logger.warn({ err, pool: name }, "idle postgres client error");
  };
  const pool = createPool(env.DATABASE_WORKER_URL, {
    max: POOL_MAX,
    applicationName: "wb-workers",
    onError: poolError("worker"),
  });
  if (env.NODE_ENV !== "production") instrumentPool(pool);
  const realtime = createRealtimePublisher(env.REDIS_URL, logger);
  // Object store for jobs that write files (exports). Tests that pass their own consumers get an in-memory one.
  const guard =
    consumerEnv === undefined
      ? undefined
      : guardFromEnv(storeFromEnv(consumerEnv), consumerEnv, {
          logger,
          onBlocked: captureQuotaBlocked,
        });
  void guard?.start();
  const store = guard?.store ?? createMemoryStore();
  // The default consumer set needs the mailer, and so does the delivery loop that sends what its notifications flagged
  // (ADR 0018). Tests that pass their own consumers get neither.
  const ports: {
    mail?: MailPort;
    push?: PushPort;
    campaigns?: { mailer: CampaignMailer; kek: Buffer };
  } = {};
  const consumerSet =
    consumers ??
    (() => {
      const e = consumerEnv ?? defineEnv(CONSUMER_ENV, source);
      const mailer = createMailer({ ...e, NODE_ENV: env.NODE_ENV }, mailerLogHooks(logger));
      ports.mail = { send: (m) => mailer.send(m), consoleUrl: e.CONSOLE_URL };
      ports.push = createExpoPush();
      // Campaigns use the marketing send: its own category, no copies, half the daily quota (OTP mail keeps the rest).
      ports.campaigns = {
        mailer: { send: (m) => mailer.sendMarketing(m) },
        kek: Buffer.from(e.CUSTOMER_KEK, "base64url"),
      };
      return createConsumers({
        notify: realtime.notify,
        mailer,
        consoleUrl: e.CONSOLE_URL,
        inviteSecret: e.INVITE_SECRET,
        ...(e.CF_ZONE_ID !== undefined &&
          e.CF_API_TOKEN !== undefined && {
            purger: cloudflarePurger({ zoneId: e.CF_ZONE_ID, apiToken: e.CF_API_TOKEN }),
          }),
        imports: {
          pool,
          store,
          onError: (err, importId) => {
            logger.error(
              { err, importId },
              "catalog import job failed; the import sweep retries it",
            );
          },
        },
      });
    })();
  // Audit: separate least-privilege pool (wb_chainer), never shared with the relay pool.
  const chainerPool = createPool(env.DATABASE_CHAINER_URL, {
    max: CHAINER_POOL_MAX,
    applicationName: "wb-audit-chainer",
    onError: poolError("chainer"),
  });
  // Real sink by default (tests may override): counters/gauges flushed as a structured log line every 60 s.
  const metrics = createMetrics({
    logger,
    oldestUnchainedAgeMs: async () => {
      const r = await chainerPool.query<{ age_ms: string | null }>(OLDEST_UNCHAINED_SQL);
      const v = r.rows[0]?.age_ms;
      return v === null || v === undefined ? null : Number(v);
    },
    partitionHorizonMonths: () => auditPartitionHorizon(chainerPool),
    relayLagMs: () => oldestUnpublishedAgeMs(pool),
    deadLettersOpen: () => openDeadLettersByConsumer(pool),
  });
  const onMetric = onMetricOverride ?? metrics.onMetric;
  const onAuditMetric = onAuditMetricOverride ?? metrics.onAuditMetric;
  const bus =
    busOverride ??
    createBus(env, { pool, logger, onMetric, handlerTimeoutMs: env.WORKER_HANDLER_TIMEOUT_MS });
  for (const c of consumerSet) bus.subscribe(c);
  // Kafka consumers must run even when the outbox is idle; retried in the background, never blocks the relay.
  const stopBusStart = env.EVENT_BUS === "kafka" ? startBusInBackground(bus, logger) : undefined;
  const relay = createRelay({
    pool,
    bus,
    logger,
    batchSize: env.WORKER_RELAY_BATCH,
    idleMs: env.WORKER_IDLE_MS,
    leaseMs: env.WORKER_LEASE_MS,
    maxAttempts: env.WORKER_MAX_ATTEMPTS,
    onMetric,
  });
  relay.start();

  const chainer = createAuditChainer({
    pool: chainerPool,
    logger,
    intervalMs: env.AUDIT_CHAIN_INTERVAL_MS,
    onMetric: onAuditMetric,
  });
  const anchorJob = createAnchorJob({ pool: chainerPool, logger, onMetric: onAuditMetric });
  const partitionJob = createPartitionJob({ pool: chainerPool, logger, onMetric: onAuditMetric });
  const pruneJob = createPeriodic({
    name: "idempotency-prune",
    intervalMs: HOUR_MS,
    logger,
    onMetric: onAuditMetric,
    run: async () => {
      let n: number;
      do {
        n = await pruneIdempotencyKeys(pool, { batch: PRUNE_BATCH });
      } while (n >= PRUNE_BATCH);
    },
  });
  // Inventory jobs (ADR 0013): one replica at a time via a session advisory lock; each is idempotent.
  const inventoryDeps = { pool, ids: { uuidv7 }, now: () => new Date() };
  // Each job pins a lock connection, then queries on a second one. All 17 starting at once starved the pool
  // (POOL_MAX 10) until its connect timeout, so at most JOB_SLOTS run together; the rest leave room for the relay.
  let busySlots = 0;
  const slotWaiters: (() => void)[] = [];
  const withJobSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (busySlots < JOB_SLOTS) busySlots++;
    else await new Promise<void>((resolve) => slotWaiters.push(resolve));
    try {
      return await fn();
    } finally {
      const next = slotWaiters.shift(); // hand the slot straight to the next waiter
      if (next === undefined) busySlots--;
      else next();
    }
  };
  const inventoryJob = (name: string, intervalMs: number, run: () => Promise<unknown>) =>
    createPeriodic({
      name,
      intervalMs,
      logger,
      onMetric: onAuditMetric,
      run: async () => {
        const result = await withJobSlot(() => exclusive(pool, name, run));
        if (result !== undefined && result !== 0)
          logger.info({ job: name, result }, "inventory job done");
      },
    });
  // Payment intent expiry and refund retries (P2-08a) need a gateway; the dev simulator lives in the API process.
  const gateway =
    env.PAYMENTS_SIMULATOR_SECRET !== undefined && env.PAYMENTS_SIMULATOR_API_URL !== undefined
      ? createSimulatorClient({
          secret: env.PAYMENTS_SIMULATOR_SECRET,
          apiUrl: `${env.PAYMENTS_SIMULATOR_API_URL.replace(/\/+$/, "")}/v1/payments/sim`,
        })
      : undefined;
  const paymentsDeps = gateway === undefined ? undefined : { ...inventoryDeps, gateway, logger };
  const inventoryLoops = [
    inventoryJob("inventory-partitions", 24 * HOUR_MS, () => ensureInventoryPartitions(pool)),
    inventoryJob("inventory-expiring", 6 * HOUR_MS, () =>
      runExpiringBatches(inventoryDeps, env.INVENTORY_EXPIRY_HORIZON_DAYS),
    ),
    // Staff-requested dead-letter replays (P2-01e): only the consumer named on the row, in-process, either bus.
    inventoryJob("infra-dead-letter-replay", 5_000, () =>
      runDeadLetterReplays({
        pool,
        consumers: consumerSet,
        logger,
        onMetric,
      }),
    ),
    inventoryJob("billing-downgrades", HOUR_MS, () => runDowngrades(inventoryDeps)),
    inventoryJob("inventory-drift", 24 * HOUR_MS, () => runDriftCheck(inventoryDeps)),
    inventoryJob("reporting-digest", HOUR_MS, () =>
      runDailyDigests({ pool, ids: { uuidv7 }, now: () => new Date() }),
    ),
    inventoryJob("reporting-exports", 30_000, () =>
      runExports({ pool, store, ids: { uuidv7 }, now: () => new Date() }),
    ),
    // Imports a crash left queued or running restart after 10 quiet minutes (P1-02c follow-up).
    inventoryJob("catalog-import-sweep", 5 * 60_000, () =>
      runImportSweep(
        { pool, store, ids: { uuidv7 }, clock: { now: () => Date.now() } },
        10 * 60_000,
      ),
    ),
    inventoryJob("loyalty-abandon-holds", 5 * 60_000, () => runAbandonSweep(inventoryDeps)),
    inventoryJob("loyalty-expiry", HOUR_MS, () => runExpirySweep(inventoryDeps)),
    // Unpaid order holds past their deadline are cancelled and released; stale quotes expire (P2-06a).
    inventoryJob("orders-expiry", 5 * 60_000, () =>
      runOrderExpirySweep({
        ...inventoryDeps,
        inventory: { releaseReservations },
        docs: { letterhead },
      }),
    ),
    // Heartbeats older than 90 days are deleted (P1-01a follow-up); the age is fixed in the SQL function.
    inventoryJob("devices-heartbeat-prune", 24 * HOUR_MS, () => pruneHeartbeats(pool)),
    // Platform-write snapshots are kept 90 days (ADR 0054); a row-level policy enforces the age too.
    inventoryJob("audit-snapshot-prune", 24 * HOUR_MS, () => pruneSnapshots(pool)),
    inventoryJob("devices-missed-heartbeats", 5 * 60_000, () =>
      runMissedHeartbeats(inventoryDeps, env.DEVICE_SILENT_MINUTES),
    ),
    // Trial end, unpaid invoices, grace and suspension (P2-09 #30). Hourly: the steps are day-scale.
    inventoryJob("billing-lifecycle", HOUR_MS, () => runLifecycle(inventoryDeps)),
    // Pay-as-you-go usage invoice for the month just closed (P2-09 #35). Hourly and idempotent: one per tenant per period.
    inventoryJob("billing-usage-invoices", HOUR_MS, () => runUsageInvoices(inventoryDeps)),
    // ECB publishes once a working day; hourly keeps a missed run cheap. Rows dedupe on the as-of time.
    ...(env.FX_PROVIDER === "ecb"
      ? [
          inventoryJob("pricing-fx-refresh", HOUR_MS, () =>
            runFxRefresh({ ...inventoryDeps, provider: createEcbProvider(), logger }),
          ),
        ]
      : []),
    ...(paymentsDeps === undefined
      ? []
      : [
          inventoryJob("payments-expiry", 60_000, () => runExpiry(paymentsDeps)),
          inventoryJob("payments-refunds", 60_000, () => runRefunds(paymentsDeps)),
          // Hourly and idempotent: imports yesterday's settlement report and reconciles it per tenant (P2-08d).
          inventoryJob("payments-settlement", 3_600_000, () => runSettlement(paymentsDeps)),
          inventoryJob("payments-unclaimed", 3_600_000, () => runUnclaimed(paymentsDeps)),
        ]),
  ];
  // Stage 2 of notification delivery (ADR 0018): claims flagged rows and sends outside any transaction. Rows are leased,
  // so several replicas can run it at once.
  const deliveryLoops =
    ports.mail === undefined && ports.push === undefined
      ? []
      : [
          createPeriodic({
            name: "notifications-delivery",
            intervalMs: DELIVERY_INTERVAL_MS,
            logger,
            onMetric: onAuditMetric,
            run: async () => {
              const sent = await runDeliveries({
                pool,
                mail: ports.mail,
                push: ports.push,
                onError: (err, tenantId, notificationId, channel) => {
                  logger.warn(
                    { err, tenant_id: tenantId, notificationId, channel },
                    "notification delivery failed; retried after the lease",
                  );
                },
              });
              if (sent > 0) logger.info({ sent }, "notifications delivered");
            },
          }),
        ];
  // Campaign sends (ADR 0029): needs the mailer and CUSTOMER_KEK, so only with the default consumer set. One replica at a time.
  const campaigns = ports.campaigns;
  const campaignCrypto =
    campaigns === undefined ? undefined : createFieldCrypto(envKeyWrapper(campaigns.kek), pool);
  const mail = ports.mail;
  const campaignLoops =
    campaigns === undefined || campaignCrypto === undefined || mail === undefined
      ? []
      : [
          inventoryJob("customers-campaigns", 60_000, () =>
            runCampaignSends({
              pool,
              crypto: campaignCrypto,
              mailer: campaigns.mailer,
              ids: { uuidv7 },
              now: () => new Date(),
              logger,
            }),
          ),
          // Order and quote status emails (P2-06b): transactional mail, address looked up per send, never stored.
          inventoryJob("orders-messages", 60_000, () =>
            runCustomerMessages({
              pool,
              contacts: {
                email: (tenantId, customerId) =>
                  customerEmail(pool, campaignCrypto, tenantId, customerId),
              },
              mailer: { send: (m) => mail.send(m) },
              now: () => new Date(),
              logger,
            }),
          ),
        ];
  const loops = [
    chainer,
    anchorJob,
    partitionJob,
    pruneJob,
    ...inventoryLoops,
    ...deliveryLoops,
    ...campaignLoops,
  ];
  for (const l of loops) l.start();
  metrics.start();
  logger.info({ consumers: consumerSet.map((c) => c.name) }, "worker started");
  return {
    logger,
    stop: async () => {
      guard?.stop();
      // Every step runs even if an earlier one failed; the bus and both pools are ALWAYS closed.
      const failed = [
        ...(await settleSteps(
          [
            { name: "bus-start", run: () => Promise.resolve(stopBusStart?.()) },
            { name: "relay", run: () => relay.stop() },
            ...loops.map((l, i) => ({ name: `loop-${String(i)}`, run: () => l.stop() })),
          ],
          logger,
        )),
        ...(await settleSteps([{ name: "metrics", run: () => metrics.stop() }], logger)),
        ...(await settleSteps([{ name: "bus", run: () => bus.stop() }], logger)),
        ...(await settleSteps([{ name: "realtime", run: () => realtime.stop() }], logger)),
        ...(await settleSteps(
          [
            { name: "pool", run: () => pool.end() },
            { name: "chainer-pool", run: () => chainerPool.end() },
          ],
          logger,
        )),
      ];
      logger.info({ failed }, "worker stopped");
      if (failed.length > 0) throw new Error(`worker stop failed: ${failed.join(", ")}`);
    },
  };
}
