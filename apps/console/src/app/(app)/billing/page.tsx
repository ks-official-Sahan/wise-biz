"use client";

import { Badge, Empty, ErrorState, Row, SkeletonRows, Stack } from "@/components/ui.tsx";
import { useSubscription, useUsage } from "@/lib/queries.ts";
import { useTenant } from "@/lib/tenant.tsx";
import { usageBar } from "@/lib/usage.ts";

const STATUS_LABEL = {
  trialing: "Trial",
  active: "Active",
  past_due: "Payment overdue",
  grace: "Grace period",
  suspended: "Suspended",
  canceled: "Canceled",
} as const;

const date = (iso: string | null): string | null =>
  iso === null ? null : new Date(iso).toLocaleDateString();

/** Read-only in the tracer: plan and status. Plan changes and invoices arrive in later billing steps. */
export default function BillingPage() {
  const { tenant } = useTenant();
  const sub = useSubscription(tenant.tenantId);
  const usage = useUsage(tenant.tenantId);

  if (sub.isPending) return <SkeletonRows label="Loading plan" />;
  if (sub.isError) return <ErrorState error={sub.error} />;
  const { plan, status, trialEndsAt, currentPeriodEnd } = sub.data;
  const until = date(status === "trialing" ? trialEndsAt : currentPeriodEnd);
  return (
    <Stack>
      <h1>Billing</h1>
      <Row>
        <strong>{plan.name}</strong>
        <Badge tone={status === "active" || status === "trialing" ? "accent" : "warning"}>
          {STATUS_LABEL[status]}
        </Badge>
      </Row>
      {until === null ? (
        <Empty title="No renewal date yet" />
      ) : (
        <p>{status === "trialing" ? `Trial ends ${until}` : `Current period ends ${until}`}</p>
      )}
      {usage.data?.items.map((item) => {
        const bar = usageBar(item);
        return (
          <div key={item.key}>
            <Row>
              <span id={`usage-${item.key}`}>{bar.label}</span>
              <strong>{bar.text}</strong>
            </Row>
            {bar.percent === null ? null : (
              <progress
                aria-labelledby={`usage-${item.key}`}
                max={100}
                value={bar.percent}
                data-tone={bar.tone}
              />
            )}
          </div>
        );
      })}
    </Stack>
  );
}
