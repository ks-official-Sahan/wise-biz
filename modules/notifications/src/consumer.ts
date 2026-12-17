import { z } from "zod";

import { markDeliveries } from "./delivery.ts";
import { notify } from "./notify.ts";

import type { Kind } from "./kinds.ts";
import type { PoolClient } from "pg";

export const NOTIFICATIONS_CONSUMER = "notifications.fanout";

const EVENTS = [
  "inventory.balance.low@v1",
  "inventory.batch.expiring@v1",
  "devices.heartbeat.missed@v1",
  "devices.device.quarantined@v1",
  "reporting.export.ready@v1",
  "reporting.digest.ready@v1",
  "billing.subscription.past_due@v1",
  "billing.subscription.grace@v1",
  "billing.subscription.suspended@v1",
  "billing.grant.expiring@v1",
  "billing.subscription.suspension_due@v1",
] as const;

export interface NotificationsDeps {
  /** Which channels stage 1 flags for delivery (the worker loop sends them; see runDeliveries). Omit for in-app only. */
  readonly channels?: { readonly email?: boolean; readonly push?: boolean };
  /** Active people who hold a permission (the owner always counts). Built from tenancy at the composition root. */
  readonly holders: (
    client: PoolClient,
    tenantId: string,
    permission: string,
    scope: { locationIds?: readonly string[]; branchIds?: readonly string[]; tenantWide?: boolean },
  ) => Promise<string[]>;
}

export interface NotificationsConsumer {
  readonly name: string;
  readonly events: readonly string[];
  readonly maxAttempts: number;
  readonly handle: (
    event: {
      readonly id: string;
      readonly tenantId: string;
      readonly type: string;
      readonly payload: unknown;
    },
    ctx: { readonly client: PoolClient },
  ) => Promise<void>;
}

/** The bus hands over the whole event envelope; the business fields are under data. */
const envelope = <T extends z.ZodType>(data: T) => z.object({ data });
const Low = z.object({ locationId: z.string(), qty: z.coerce.string(), minQty: z.coerce.string() });
const Missed = z.object({
  branchId: z.string(),
  name: z.string(),
  silentMinutes: z.number(),
});
const Quarantined = z.object({
  branchId: z.string(),
  reason: z.enum(["bad_signature", "chain_broken"]),
});
const Digest = z.object({
  businessDate: z.string(),
  totals: z.array(
    z.object({
      currency: z.string(),
      salesCount: z.number(),
      netMinor: z.number(),
      voidsCount: z.number(),
      returnsCount: z.number(),
    }),
  ),
});

/** 12345 + USD -> "$123.45"; the minor-unit digits come from the currency itself (JPY 0, KWD 3). */
function money(minor: number, currency: string): string {
  const f = new Intl.NumberFormat("en", { style: "currency", currency });
  const digits = f.resolvedOptions().maximumFractionDigits ?? 2;
  return f.format(minor / 10 ** digits);
}
const GrantExpiring = z.object({ key: z.string(), endsAt: z.string() });
const SuspensionDue = z.object({ suspendsAt: z.string() });
const STATUS_TEXT: Record<string, { title: string; body: string }> = {
  "billing.subscription.past_due": {
    title: "Your subscription payment is overdue",
    body: "Pay the outstanding invoice in Billing to avoid a limited account.",
  },
  "billing.subscription.grace": {
    title: "Your account is in grace",
    body: "You can keep selling, but new branches, terminals and users are paused until the invoice is paid.",
  },
  "billing.subscription.suspended": {
    title: "Your subscription is suspended",
    body: "Open shifts keep running. Pay the outstanding invoice in Billing to open new shifts and make changes.",
  },
};
const ExportReady = z.object({
  exportId: z.string(),
  requestedBy: z.string(),
  rowCount: z.number(),
});
const Expiring = z.object({
  lotCode: z.string().nullable(),
  expiresOn: z.string(),
  stock: z.array(z.object({ locationId: z.string() })),
});

/**
 * Turns stock events into in-app notifications for the people who can act on them. The notification links to the stock
 * screen, never to a URL outside the app.
 */
export function createNotificationsConsumer(deps: NotificationsDeps): NotificationsConsumer {
  /** Flags what this event's notifications need sent; the delivery loop does the sending outside any transaction. */
  const deliver = (client: PoolClient, tenantId: string, eventId: string): Promise<void> =>
    markDeliveries(client, tenantId, eventId, deps.channels ?? {});

  const tell = async (
    client: PoolClient,
    tenantId: string,
    kind: Kind,
    permission: string,
    scope: { locationIds?: readonly string[]; branchIds?: readonly string[]; tenantWide?: boolean },
    title: string,
    body: string,
    eventId: string,
    link = "/stock",
  ): Promise<void> => {
    const people = await deps.holders(client, tenantId, permission, scope);
    await notify(client, tenantId, people, {
      kind,
      title,
      body,
      link,
      dedupeKey: eventId,
    });
    await deliver(client, tenantId, eventId);
  };

  return {
    name: NOTIFICATIONS_CONSUMER,
    events: EVENTS,
    maxAttempts: 5,
    handle: async (event, ctx) => {
      if (event.type === "inventory.balance.low") {
        const p = envelope(Low).parse(event.payload).data;
        await tell(
          ctx.client,
          event.tenantId,
          "low_stock",
          "inventory:read",
          { locationIds: [p.locationId] },
          "Stock is running low",
          `On hand is ${p.qty}, below the minimum of ${p.minQty}. Reorder soon.`,
          event.id,
        );
      } else if (event.type === "inventory.batch.expiring") {
        const p = envelope(Expiring).parse(event.payload).data;
        const lot = p.lotCode === null ? "A batch" : `Batch ${p.lotCode}`;
        await tell(
          ctx.client,
          event.tenantId,
          "expiring",
          "inventory:read",
          { locationIds: p.stock.map((x) => x.locationId) },
          "Stock is about to expire",
          `${lot} expires on ${p.expiresOn}. Sell it first or mark it down.`,
          event.id,
        );
      } else if (event.type === "reporting.export.ready") {
        // Only the person who asked is told, not everyone who can read reports.
        const p = envelope(ExportReady).parse(event.payload).data;
        await notify(ctx.client, event.tenantId, [p.requestedBy], {
          kind: "export_ready",
          title: "Your export is ready",
          body: `Sale lines: ${String(p.rowCount)} rows. Download it from Reports; it stays available for 7 days.`,
          link: "/reports",
          dedupeKey: event.id,
        });
        await deliver(ctx.client, event.tenantId, event.id);
      } else if (event.type === "reporting.digest.ready") {
        const p = envelope(Digest).parse(event.payload).data;
        const lines = p.totals.map(
          (t) => `${String(t.salesCount)} sales, ${money(t.netMinor, t.currency)} net of returns`,
        );
        await tell(
          ctx.client,
          event.tenantId,
          "daily_summary",
          "reporting:read",
          // Tenant-wide totals: only people who may see every branch (a branch-limited reader would learn other branches' sales).
          { tenantWide: true },
          `Sales on ${p.businessDate}`,
          `${lines.join("; ")}. Open Reports for the detail.`,
          event.id,
          "/reports",
        );
      } else if (event.type in STATUS_TEXT) {
        // past_due | grace | suspended: one named event each; the type's last segment is the status.
        const t = STATUS_TEXT[event.type];
        if (t === undefined) return;
        await tell(
          ctx.client,
          event.tenantId,
          "subscription",
          "billing:view",
          { tenantWide: true },
          t.title,
          t.body,
          event.id,
          "/billing",
        );
      } else if (event.type === "billing.grant.expiring") {
        const p = envelope(GrantExpiring).parse(event.payload).data;
        await tell(
          ctx.client,
          event.tenantId,
          "subscription",
          "billing:view",
          { tenantWide: true },
          "A plan exception is ending soon",
          `Access to ${p.key} ends on ${p.endsAt.slice(0, 10)}. Open Billing to pick a plan that includes it.`,
          event.id,
          "/billing",
        );
      } else if (event.type === "billing.subscription.suspension_due") {
        const p = envelope(SuspensionDue).parse(event.payload).data;
        await tell(
          ctx.client,
          event.tenantId,
          "subscription",
          "billing:view",
          { tenantWide: true },
          "Your subscription will be suspended soon",
          `Suspension starts on ${p.suspendsAt.slice(0, 10)} unless the invoice is paid. Open Billing to pay.`,
          event.id,
          "/billing",
        );
      } else if (event.type === "devices.heartbeat.missed") {
        const p = envelope(Missed).parse(event.payload).data;
        await tell(
          ctx.client,
          event.tenantId,
          "device_offline",
          "devices:read",
          { branchIds: [p.branchId] },
          `${p.name} went offline`,
          `No signal from this terminal for ${String(p.silentMinutes)} minutes. Check its power and network.`,
          event.id,
          "/devices",
        );
      } else if (event.type === "devices.device.quarantined") {
        // Told to the people who can reactivate it: a reactivation must be a decision, not a reflex.
        const p = envelope(Quarantined).parse(event.payload).data;
        const why =
          p.reason === "bad_signature"
            ? "sent a sale or change with a signature that did not match"
            : "sent its records out of order";
        await tell(
          ctx.client,
          event.tenantId,
          "device_quarantined",
          "devices:manage",
          { branchIds: [p.branchId] },
          "A terminal was suspended",
          `A terminal ${why}, so sync suspended it. Its unsent records stay on the terminal. Check the device in Terminals before you reactivate it.`,
          event.id,
          "/devices",
        );
      }
    },
  };
}
