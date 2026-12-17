import {
  BILLING_TOPIC,
  EntitlementsChangedV1,
  SubscriptionCanceledV1,
  SubscriptionChangedV1,
  SubscriptionGraceV1,
  SubscriptionPastDueV1,
  SubscriptionSuspendedV1,
} from "@wise-biz/contracts";

import type { OutboxEvent } from "@wise-biz/db";
import type { SubscriptionStatus } from "@wise-biz/entitlements";
import type { ModuleDeps } from "@wise-biz/module-kit";

export const DAY_MS = 86_400_000;

/** What every billing producer knows when it writes an event: who, when, which request. */
export interface EventEnv {
  tenantId: string;
  now: Date;
  ids: ModuleDeps["ids"];
  requestId: string;
  actor: { type: "user" | "system"; id: string };
  source?: string;
}

/**
 * The one outbox builder: a full, parsed event envelope as payload (consumers read `payload.data`). Keyed by tenant.
 * A producer that skips the envelope breaks the sync consumer, so none builds an outbox row by hand.
 */
export function billingEvent(
  def: { type: string; version: number; parse: (v: unknown) => unknown },
  e: EventEnv,
  data: object,
): OutboxEvent {
  const id = e.ids.uuidv7();
  const payload = def.parse({
    id,
    type: def.type,
    version: def.version,
    source: e.source ?? "modules/billing",
    tenantId: e.tenantId,
    time: e.now.toISOString(),
    correlationId: e.requestId,
    actor: e.actor,
    subject: e.tenantId,
    data,
  });
  return {
    id,
    topic: BILLING_TOPIC,
    key: e.tenantId,
    type: def.type,
    version: def.version,
    payload,
  };
}

export const entitlementsChanged = (e: EventEnv, version: number): OutboxEvent =>
  billingEvent(EntitlementsChangedV1, e, { tenantId: e.tenantId, version });

const NAMED = {
  past_due: SubscriptionPastDueV1,
  grace: SubscriptionGraceV1,
  suspended: SubscriptionSuspendedV1,
  canceled: SubscriptionCanceledV1,
} as const;

export type ChangeCause = "upgrade" | "downgrade" | "platform" | "payment" | "manual";

/**
 * Everything a subscription change publishes, in one place: the named state event (`past_due|grace|suspended|canceled`)
 * when the status moved into one, else `billing.subscription.changed` with the cause; plus `entitlements.changed`
 * so every cache reloads. `version` is the row's entitlements_version after the write.
 */
export function subscriptionEvents(
  e: EventEnv,
  p: {
    from: SubscriptionStatus | null;
    to: SubscriptionStatus | null;
    nextStepAt?: Date | null;
    cause: ChangeCause;
    version: number;
  },
): OutboxEvent[] {
  const named =
    p.to !== null && p.to !== p.from && p.to in NAMED ? NAMED[p.to as keyof typeof NAMED] : null;
  const main =
    named !== null && p.from !== null
      ? billingEvent(named, e, {
          tenantId: e.tenantId,
          from: p.from,
          to: p.to,
          nextStepAt: p.nextStepAt?.toISOString() ?? null,
        })
      : billingEvent(SubscriptionChangedV1, e, {
          tenantId: e.tenantId,
          cause: p.cause,
          from: p.from,
          to: p.to,
        });
  return [main, entitlementsChanged(e, p.version)];
}
