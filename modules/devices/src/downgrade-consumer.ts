import { SubscriptionDowngradedV1 } from "@wise-biz/contracts";

import { suspendExcessDevices } from "./application/devices.ts";

import type { TxHandle } from "@wise-biz/db";

/** Structural twin of @wise-biz/events ConsumerDefinition (see tenancy's invite-email consumer). */
export interface DowngradeConsumer {
  readonly name: string;
  readonly events: readonly string[];
  readonly maxAttempts: number;
  readonly handle: (
    event: { readonly id?: string; readonly payload: unknown },
    ctx: { readonly client: TxHandle },
  ) => Promise<void>;
}

/** `billing.subscription.downgraded`: suspend terminals over the new terminals.max (null = unlimited: nothing to do). */
export function createDowngradeConsumer(deps: {
  readonly ids: { uuidv7(): string };
  readonly now: () => Date;
}): DowngradeConsumer {
  return {
    name: "devices.downgrade",
    events: [SubscriptionDowngradedV1.key],
    maxAttempts: 5,
    handle: async (event, ctx) => {
      const { tenantId, limits } = SubscriptionDowngradedV1.parse(event.payload).data;
      if (limits.terminals === null) return;
      await suspendExcessDevices(ctx.client, {
        tenantId,
        max: limits.terminals,
        requestId: "job-devices-downgrade",
        now: deps.now(),
        ids: deps.ids,
      });
    },
  };
}
