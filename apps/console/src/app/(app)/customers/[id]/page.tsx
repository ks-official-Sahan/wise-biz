"use client";

import { useParams, useRouter } from "next/navigation";
import { useEffect, useMemo } from "react";

import {
  Empty,
  ErrorState,
  LinkButton,
  Row,
  SkeletonRows,
  Stack,
  styles,
} from "@/components/ui.tsx";
import { isNotFound } from "@/lib/api.ts";
import { contactText, useCustomer, useGroups } from "@/lib/customers.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "../customers.module.css";

import { AddressesPanel } from "./addresses-panel.tsx";
import { ConsentsPanel } from "./consents-panel.tsx";
import { LoyaltyPanel } from "./loyalty-panel.tsx";
import { MergePanel } from "./merge-panel.tsx";
import { PrivacyPanel } from "./privacy-panel.tsx";
import { ProfileForm } from "./profile-form.tsx";

export default function CustomerPage() {
  const { id } = useParams<{ id: string }>();
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const router = useRouter();
  const detail = useCustomer(t, id);
  const groups = useGroups(t);
  const c = detail.data;
  const mergedInto = c?.mergedInto ?? null;
  const groupName = useMemo(
    () => new Map((groups.data ?? []).map((g) => [g.id, g.name] as const)),
    [groups.data],
  );

  // A merged record is a tombstone: send the person to the record it was merged into.
  useEffect(() => {
    if (mergedInto !== null) router.replace(`/customers/${mergedInto}`);
  }, [mergedInto, router]);

  if (detail.isError)
    return isNotFound(detail.error) ? (
      <Empty title="Customer not found">It may have been erased, or your role cannot see it.</Empty>
    ) : (
      <ErrorState
        error={detail.error}
        onRetry={() => {
          void detail.refetch();
        }}
      />
    );
  if (c === undefined) return <SkeletonRows label="Loading customer" />;
  if (mergedInto !== null)
    return <SkeletonRows label="Opening the customer this one merged into" />;

  return (
    <Stack>
      <Row spread>
        <div>
          <h1>{c.displayName}</h1>
          <p className={styles.muted}>
            {contactText(c)} · Last changed {c.updatedAt.slice(0, 10)}
          </p>
        </div>
        <div className={s.actions}>
          <LinkButton variant="secondary" href={`/customers/${c.id}/card`}>
            Print loyalty card
          </LinkButton>
          <LinkButton variant="secondary" href="/customers">
            All customers
          </LinkButton>
        </div>
      </Row>

      {c.possibleDuplicateOf === null ? null : (
        <MergePanel customer={c} otherId={c.possibleDuplicateOf} groupName={groupName} />
      )}

      <div className={s.split}>
        {/* Keyed by customer, not version: a refetch must not drop what the user is typing. */}
        <ProfileForm key={id} customer={c} groups={groups.data ?? []} />
        <LoyaltyPanel customerId={id} />
      </div>

      <ConsentsPanel customerId={id} consents={c.consents} key={id} />
      <AddressesPanel customerId={id} addresses={c.addresses} key={id} />
      <PrivacyPanel customerId={id} customerName={c.displayName} />
    </Stack>
  );
}
