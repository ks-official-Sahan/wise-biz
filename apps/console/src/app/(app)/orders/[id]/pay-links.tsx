"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { ConfirmAction } from "@/components/confirm-action.tsx";
import { Badge, Button, ErrorState, SkeletonRows, styles } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { ordersKeys, usePayLinks } from "@/lib/orders.ts";
import { formatPrice } from "@/lib/pricing.ts";
import { useReturnFocus } from "@/lib/procurement.ts";

import s from "../orders.module.css";

import type { Order, PayLinkStatus, PayLinkView } from "@/lib/orders.ts";

const STATUS_LABEL: Readonly<Record<PayLinkStatus, string>> = {
  active: "Active",
  expired: "Expired",
  revoked: "Revoked",
};

const STATUS_TONE: Readonly<Record<PayLinkStatus, "neutral" | "accent">> = {
  active: "accent",
  expired: "neutral",
  revoked: "neutral",
};

/**
 * The order's pay links. Staff revoke a link sent to the wrong person or for the wrong amount; the customer's page
 * then shows "not found". A payment already made through the link stays on the order.
 */
export function PayLinks({
  t,
  order,
  canRevoke,
}: {
  readonly t: string;
  readonly order: Order;
  readonly canRevoke: boolean;
}) {
  const q = usePayLinks(t, order.id, true);
  const qc = useQueryClient();
  const focus = useReturnFocus();
  const [revoking, setRevoking] = useState<PayLinkView | null>(null);
  const close = () => {
    setRevoking(null);
    focus.restore();
  };
  const m = (minor: number | null) =>
    minor === null ? "What is owed" : formatPrice(minor, order.currency);

  return (
    <>
      <h2>Pay links</h2>
      {q.isPending ? (
        <SkeletonRows rows={2} label="Loading pay links" />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : q.data.items.length === 0 ? (
        <p className={styles.muted}>No pay links yet.</p>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="sr-only">Pay links for {order.orderRef}</caption>
            <thead>
              <tr>
                <th scope="col">Created</th>
                <th scope="col" className={s.num}>
                  Amount
                </th>
                <th scope="col">Works until</th>
                <th scope="col">Status</th>
                {canRevoke ? (
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((l) => (
                <tr key={l.id}>
                  <td>{new Date(l.createdAt).toLocaleString()}</td>
                  <td className={s.num}>{m(l.amountMinor)}</td>
                  <td>{new Date(l.expiresAt).toLocaleString()}</td>
                  <td>
                    <Badge tone={STATUS_TONE[l.status]}>{STATUS_LABEL[l.status]}</Badge>
                  </td>
                  {canRevoke ? (
                    <td>
                      {l.status === "active" ? (
                        <Button
                          variant="ghost"
                          aria-label={`Revoke the pay link created ${new Date(l.createdAt).toLocaleString()}`}
                          onClick={(e) => {
                            focus.remember(e.currentTarget);
                            setRevoking(l);
                          }}
                        >
                          Revoke
                        </Button>
                      ) : null}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {revoking === null ? null : (
        <ConfirmAction
          title="Revoke this pay link?"
          confirmLabel="Revoke link"
          danger
          onClose={close}
          run={async (key) => {
            await api("POST", `/v1/payments/links/${encodeURIComponent(revoking.id)}/revoke`, {
              body: {},
              idempotencyKey: key,
            });
            await qc.invalidateQueries({ queryKey: ordersKeys.payLinks(t, order.id) });
          }}
        >
          <p>
            The customer can no longer open it. A payment already made through it stays on the
            order.
          </p>
        </ConfirmAction>
      )}
    </>
  );
}
