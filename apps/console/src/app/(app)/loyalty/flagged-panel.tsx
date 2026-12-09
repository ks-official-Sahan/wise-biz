"use client";

import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";

import {
  Alert,
  Button,
  Dialog,
  Empty,
  ErrorState,
  Row,
  SkeletonRows,
  Stack,
  TextField,
  styles,
} from "@/components/ui.tsx";
import { api, isNotFound } from "@/lib/api.ts";
import { useCommand } from "@/lib/command.ts";
import {
  flagText,
  loyaltyKeys,
  redemptionTime,
  useFlagged,
  useLoyaltySettings,
} from "@/lib/loyalty.ts";
import { mayShow, useHeldPermissions } from "@/lib/permissions.ts";
import { formatPrice } from "@/lib/pricing.ts";
import { useReturnFocus } from "@/lib/procurement.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "./loyalty.module.css";

import type { LoyaltyRedemption } from "@/lib/loyalty.ts";

/**
 * Redemptions that need a person to look at them. Resolving closes the item and moves no points: correct a balance
 * with an adjustment on the customer's page.
 */
export function FlaggedPanel() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const flagged = useFlagged(t);
  const settings = useLoyaltySettings(t);
  const canResolve = mayShow(useHeldPermissions(t).data, "loyalty:adjust");
  const [resolving, setResolving] = useState<LoyaltyRedemption | null>(null);
  const focus = useReturnFocus();

  if (flagged.isPending || settings.isPending)
    return <SkeletonRows label="Loading flagged redemptions" />;
  if (flagged.isError) {
    return isNotFound(flagged.error) ? (
      <Empty title="Loyalty is not open to your role">Ask an owner to grant loyalty access.</Empty>
    ) : (
      <ErrorState
        error={flagged.error}
        onRetry={() => {
          void flagged.refetch();
        }}
      />
    );
  }
  const rows = flagged.data.pages.flatMap((p) => p.items);
  const currency = settings.data?.currency ?? "";
  if (rows.length === 0)
    return (
      <Empty title="Nothing to review">
        Redemptions flagged for a manager show here until they are resolved.
      </Empty>
    );

  return (
    <Stack>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <caption className="sr-only">Flagged redemptions, newest first</caption>
          <thead>
            <tr>
              <th scope="col" className={s.nowrap}>
                When
              </th>
              <th scope="col">Sale</th>
              <th scope="col">Customer</th>
              <th scope="col" className={s.num}>
                Points
              </th>
              <th scope="col" className={s.num}>
                Value
              </th>
              <th scope="col">Flags</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td className={s.nowrap}>
                  {redemptionTime(r.id).toLocaleString("en-US", {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </td>
                <td className={s.nowrap}>
                  <Link href={`/sales/${r.saleId}`}>{`Sale ${r.saleId.slice(-8)}`}</Link>
                </td>
                <td>
                  {r.customerId === null ? (
                    "No customer"
                  ) : (
                    <Link href={`/customers/${r.customerId}`}>Open customer</Link>
                  )}
                </td>
                <td className={s.num}>{r.points}</td>
                <td className={s.num}>
                  {currency === "" ? String(r.valueMinor) : formatPrice(r.valueMinor, currency)}
                </td>
                <td>{r.flags.map(flagText).join(", ")}</td>
                <td>
                  {canResolve ? (
                    <Button
                      variant="secondary"
                      aria-label={`Resolve redemption for sale ${r.saleId.slice(-8)}`}
                      onClick={(e) => {
                        focus.remember(e.currentTarget);
                        setResolving(r);
                      }}
                    >
                      Resolve
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {flagged.hasNextPage ? (
        <Button
          variant="secondary"
          busy={flagged.isFetchingNextPage}
          onClick={() => {
            void flagged.fetchNextPage();
          }}
        >
          Load more
        </Button>
      ) : null}
      {resolving === null ? null : (
        <ResolveDialog
          redemption={resolving}
          onClose={() => {
            setResolving(null);
            focus.restore();
          }}
        />
      )}
    </Stack>
  );
}

function ResolveDialog({
  redemption,
  onClose,
}: {
  readonly redemption: LoyaltyRedemption;
  readonly onClose: () => void;
}) {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const [note, setNote] = useState("");

  const resolve = useCommand<null>(async (_, key) => {
    const body = note.trim() === "" ? {} : { note: note.trim() };
    await api("POST", `/v1/loyalty/redemptions/${encodeURIComponent(redemption.id)}/resolve`, {
      body,
      idempotencyKey: key,
    });
    await qc.invalidateQueries({ queryKey: loyaltyKeys.flagged(t) });
    onClose();
  });

  return (
    <Dialog open title="Resolve this redemption?" onClose={onClose}>
      <form
        className={s.form}
        onSubmit={(e) => {
          e.preventDefault();
          void resolve.submit(null);
        }}
      >
        <Stack>
          <p className={styles.muted}>
            Resolving closes this item. It does not change any points. To correct a balance, adjust
            points on the customer&apos;s page.
          </p>
          {resolve.error === null ? null : <Alert tone="danger">{resolve.error}</Alert>}
          <TextField
            label="Note (optional)"
            autoComplete="off"
            maxLength={500}
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
            }}
          />
          <Row spread>
            <Button variant="ghost" disabled={resolve.busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" busy={resolve.busy}>
              Resolve
            </Button>
          </Row>
        </Stack>
      </form>
    </Dialog>
  );
}
