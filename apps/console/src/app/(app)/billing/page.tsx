"use client";

import { useState } from "react";

import {
  Alert,
  Badge,
  Button,
  Empty,
  ErrorState,
  Row,
  SelectField,
  SkeletonRows,
  Stack,
} from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { mayShow, useHeldPermissions } from "@/lib/permissions.ts";
import { keys, useApiMutation, useSubscription, useUsage } from "@/lib/queries.ts";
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

const PLANS = [
  { value: "starter", label: "Starter" },
  { value: "growth", label: "Growth" },
  { value: "enterprise", label: "Enterprise" },
] as const;

/** Plan, status, usage, and a self-serve upgrade (billing:manage). The API refuses a non-upgrade; the message shows here. */
function UpgradeForm({
  tenantId,
  current,
}: {
  readonly tenantId: string;
  readonly current: string;
}) {
  const [planCode, setPlanCode] = useState<string>(
    PLANS.find((p) => p.value !== current)?.value ?? "growth",
  );
  const upgrade = useApiMutation(
    () => api("POST", "/v1/billing/upgrade", { body: { planCode, currency: "LKR" } }),
    [keys.billing(tenantId)],
  );
  return (
    <Stack>
      <SelectField
        label="Upgrade to"
        options={PLANS.filter((p) => p.value !== current)}
        value={planCode}
        onChange={(e) => {
          setPlanCode(e.target.value);
        }}
      />
      <Button
        busy={upgrade.isPending}
        onClick={() => {
          upgrade.mutate(undefined);
        }}
      >
        Upgrade now
      </Button>
      {upgrade.isError ? <Alert tone="danger">{upgrade.error.message}</Alert> : null}
      {upgrade.isSuccess ? (
        <Alert tone="success">
          Upgraded. A prorated invoice for the rest of this period was issued.
        </Alert>
      ) : null}
    </Stack>
  );
}

export default function BillingPage() {
  const { tenant } = useTenant();
  const sub = useSubscription(tenant.tenantId);
  const usage = useUsage(tenant.tenantId);
  const canManage = mayShow(useHeldPermissions(tenant.tenantId).data, "billing:manage");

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
      {canManage && status !== "canceled" ? (
        <UpgradeForm tenantId={tenant.tenantId} current={plan.code} />
      ) : null}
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
