"use client";

import { useParams } from "next/navigation";

import cf from "@/components/card-face.module.css";
import { CardFace } from "@/components/card-face.tsx";
import {
  Button,
  Empty,
  ErrorState,
  LinkButton,
  Row,
  SkeletonRows,
  Stack,
  styles,
} from "@/components/ui.tsx";
import { isNotFound } from "@/lib/api.ts";
import { useThemeState } from "@/lib/branding.ts";
import { DEFAULT_CARD, cardCode, cardNumber, cardVars, useCardTemplate } from "@/lib/cards.ts";
import { useCustomer, useLoyaltyAccount } from "@/lib/customers.ts";
import { useTiers } from "@/lib/loyalty.ts";
import { useTenant } from "@/lib/tenant.tsx";

/** One CR80 card, front then back: each prints on its own 85.6 x 54 mm page. */
export default function CustomerCardPage() {
  const { id } = useParams<{ id: string }>();
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const customer = useCustomer(t, id);
  const template = useCardTemplate(t);
  const theme = useThemeState(t);
  const tiers = useTiers(t);
  // Not enrolled (404) or no tier yet: the tier block stays empty.
  const account = useLoyaltyAccount(t, id);

  const failed = customer.error ?? template.error;
  if (failed !== null)
    return isNotFound(failed) ? (
      <Empty title="Customer not found">It may have been erased, or your role cannot see it.</Empty>
    ) : (
      <ErrorState
        error={failed}
        onRetry={() => {
          void customer.refetch();
          void template.refetch();
        }}
      />
    );
  const c = customer.data;
  // Theme falls back to the platform look; tiers to no tier line. Neither blocks the card.
  if (c === undefined || template.isPending || theme.isPending)
    return <SkeletonRows label="Loading card" />;

  const design = template.data ?? DEFAULT_CARD;
  const tierId = account.data?.tierId ?? null;
  const tier = tiers.data?.find((x) => x.id === tierId)?.name ?? null;
  const data = {
    business: tenant.name,
    name: c.displayName,
    number: cardNumber(c.id),
    tier,
    code: cardCode(c.id),
  };
  const vars = cardVars(theme.data);

  return (
    <Stack>
      <div className={cf.noPrint}>
        <Row spread>
          <div>
            <h1>Loyalty card</h1>
            <p className={styles.muted}>
              {c.displayName}. Print on CR80 card stock (85.6 x 54 mm), or save as PDF. Set margins
              to none and keep background graphics on.
            </p>
          </div>
          <Row>
            <LinkButton variant="secondary" href={`/customers/${c.id}`}>
              Back to customer
            </LinkButton>
            <Button
              onClick={() => {
                globalThis.print();
              }}
            >
              Print card
            </Button>
          </Row>
        </Row>
      </div>
      <div className={cf.sheet}>
        <CardFace side="front" blocks={design.front} kind={design.code} data={data} vars={vars} />
        <CardFace side="back" blocks={design.back} kind={design.code} data={data} vars={vars} />
      </div>
    </Stack>
  );
}
