"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useMemo, useRef, useState } from "react";

import { ConfirmAction } from "@/components/confirm-action.tsx";
import {
  Alert,
  Badge,
  Button,
  cx,
  Empty,
  ErrorState,
  LinkButton,
  Row,
  SkeletonRows,
  Stack,
  styles,
} from "@/components/ui.tsx";
import { api, isNotFound } from "@/lib/api.ts";
import {
  CHANNEL_LABEL,
  KIND_LABEL,
  METHOD_LABEL,
  ORDER_STATUS_LABEL,
  PAY_KIND_LABEL,
  completeOutcome,
  orderActionsFor,
  orderErrorText,
  orderTimeline,
  ordersKeys,
  owedMinor,
  postOrderAction,
  settleKey,
  useOrder,
} from "@/lib/orders.ts";
import { mayShow, useHeldPermissions } from "@/lib/permissions.ts";
import { formatPrice, useVariantNames } from "@/lib/pricing.ts";
import { useAttemptKey, useReturnFocus } from "@/lib/procurement.ts";
import { useLocations } from "@/lib/queries.ts";
import { useTenant } from "@/lib/tenant.tsx";

import { MessageHistory } from "../message-history.tsx";
import s from "../orders.module.css";

import { PayLinkDialog } from "./pay-link-dialog.tsx";
import { PayLinks } from "./pay-links.tsx";
import { PaymentDialog } from "./payment-dialog.tsx";

import type { AdvanceTarget, OrderStatus } from "@/lib/orders.ts";
import type { MouseEvent } from "react";

type ActionDialog = "pay" | "link" | "complete" | "cancel";

const ADVANCE_LABEL: Readonly<Record<AdvanceTarget, string>> = {
  picking: "Start picking",
  packed: "Mark packed",
  ready: "Mark ready",
};

const STEP_WORD = { done: "Done", current: "Current", todo: "To do" } as const;

const BADGE_TONE: Readonly<Record<OrderStatus, "neutral" | "accent" | "warning">> = {
  pending: "warning",
  confirmed: "accent",
  picking: "accent",
  packed: "accent",
  ready: "accent",
  completed: "accent",
  cancelled: "neutral",
};

export default function OrderPage() {
  const { id } = useParams<{ id: string }>();
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const qc = useQueryClient();
  const order = useOrder(t, id);
  const held = useHeldPermissions(t);
  const x = order.data;
  const names = useVariantNames(t, [...new Set(x?.lines.map((l) => l.variantId) ?? [])]);
  const titles = useMemo(
    () =>
      new Map(
        [...names].map(([variantId, v]) => [variantId, `${v.productName} · ${v.name}`] as const),
      ),
    [names],
  );
  const locations = useLocations(t, x?.branchId ?? null);
  const keyFor = useAttemptKey();
  const focus = useReturnFocus();
  const [dialog, setDialog] = useState<ActionDialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const inFlight = useRef(false);

  if (order.isPending || x === undefined) return <SkeletonRows label="Loading order" />;
  if (order.isError)
    return isNotFound(order.error) ? (
      <Empty title="Order not found">It may have been removed, or your role cannot see it.</Empty>
    ) : (
      <ErrorState
        error={order.error}
        onRetry={() => {
          void order.refetch();
        }}
      />
    );

  const actions = orderActionsFor(x, held.data);
  const owed = owedMinor(x);
  const m = (minor: number) => formatPrice(minor, x.currency);
  const place = locations.data?.find((l) => l.locationId === x.locationId)?.name ?? "…";
  const orderPath = `/v1/orders/orders/${encodeURIComponent(x.id)}` as const;
  const open = (kind: ActionDialog, e: MouseEvent<HTMLButtonElement>) => {
    focus.remember(e.currentTarget);
    setDialog(kind);
  };
  const close = () => {
    setDialog(null);
    focus.restore();
  };

  /** Confirm and advance take no form: one POST each, one key per attempt, a refusal shows inline. */
  async function step(path: `/v1/${string}`, body: object) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setActionError(null);
    try {
      await api("POST", path, {
        body,
        idempotencyKey: keyFor(`${path}|${JSON.stringify(body)}`),
      });
      await qc.invalidateQueries({ queryKey: ordersKeys.all(t) });
    } catch (err) {
      settleKey(keyFor, err);
      setActionError(orderErrorText(err, "Could not do this. Try again."));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <Stack>
      <Row spread>
        <div>
          <h1>{x.orderRef}</h1>
          <p className={styles.muted}>
            {`${KIND_LABEL[x.kind]} · ${CHANNEL_LABEL[x.channel]} · ${x.fulfilment === "pickup" ? "Pickup" : "Delivery"} · ${place}`}
          </p>
        </div>
        <div className={s.actions}>
          <LinkButton variant="secondary" href="/orders">
            All orders
          </LinkButton>
          {actions.cancel ? (
            <Button
              variant="secondary"
              onClick={(e) => {
                open("cancel", e);
              }}
            >
              Cancel order
            </Button>
          ) : null}
          {actions.pay ? (
            <Button
              variant="secondary"
              onClick={(e) => {
                open("pay", e);
              }}
            >
              Record payment
            </Button>
          ) : null}
          {actions.payLink ? (
            <Button
              variant="secondary"
              onClick={(e) => {
                open("link", e);
              }}
            >
              Send pay link
            </Button>
          ) : null}
          {actions.complete ? (
            <Button
              onClick={(e) => {
                open("complete", e);
              }}
            >
              Complete order
            </Button>
          ) : null}
          {actions.advance === null ? null : (
            <Button
              busy={busy}
              onClick={() => {
                void step(`${orderPath}/advance`, { to: actions.advance });
              }}
            >
              {ADVANCE_LABEL[actions.advance]}
            </Button>
          )}
          {actions.confirm ? (
            <Button
              busy={busy}
              onClick={() => {
                void step(`${orderPath}/confirm`, {});
              }}
            >
              Confirm order
            </Button>
          ) : null}
        </div>
      </Row>

      <p>
        <Badge tone={BADGE_TONE[x.status]}>{ORDER_STATUS_LABEL[x.status]}</Badge>
      </p>
      {actionError === null ? null : <Alert tone="danger">{actionError}</Alert>}

      <dl className={s.facts}>
        <dt>Total</dt>
        <dd className={s.total}>{m(x.totalMinor)}</dd>
        <dt>Paid</dt>
        <dd>{m(x.paidMinor)}</dd>
        <dt>Still owed</dt>
        <dd>{m(owed)}</dd>
        <dt>Created</dt>
        <dd>{new Date(x.createdAt).toLocaleDateString()}</dd>
        {x.holdExpiresAt === null ? null : (
          <>
            <dt>Hold ends</dt>
            <dd>{new Date(x.holdExpiresAt).toLocaleString()}</dd>
          </>
        )}
        {x.outcome === null ? null : (
          <>
            <dt>Outcome</dt>
            <dd>{x.outcome === "picked_up" ? "Picked up" : "Delivered"}</dd>
          </>
        )}
      </dl>
      {x.notes === "" ? null : <p>{x.notes}</p>}

      <h2>Status</h2>
      <ol className={s.steps} aria-label="Order status">
        {orderTimeline(x.status).map((step) => (
          <li
            key={step.status}
            className={cx(
              s.step,
              step.state === "current" && s.stepCurrent,
              step.state === "done" && s.stepDone,
            )}
            aria-current={step.state === "current" ? "step" : undefined}
          >
            {`${ORDER_STATUS_LABEL[step.status]}: ${STEP_WORD[step.state]}`}
          </li>
        ))}
      </ol>

      <h2>Lines</h2>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <caption className="sr-only">Lines of {x.orderRef}</caption>
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col" className={s.num}>
                Qty
              </th>
              <th scope="col" className={s.num}>
                Unit price
              </th>
              <th scope="col" className={s.num}>
                Discount
              </th>
              <th scope="col" className={s.num}>
                Tax
              </th>
              <th scope="col" className={s.num}>
                Line total
              </th>
            </tr>
          </thead>
          <tbody>
            {x.lines.map((l) => (
              <tr key={l.line}>
                <th scope="row">{titles.get(l.variantId) ?? "…"}</th>
                <td className={s.num}>{l.qty}</td>
                <td className={s.num}>{m(l.unitPriceMinor)}</td>
                <td className={s.num}>{m(l.discountMinor)}</td>
                <td className={s.num}>{m(l.taxMinor)}</td>
                <td className={s.num}>{m(l.totalMinor)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>Payments</h2>
      {x.payments.length === 0 ? (
        <p className={styles.muted}>No payments yet.</p>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="sr-only">Payments on {x.orderRef}</caption>
            <thead>
              <tr>
                <th scope="col">Recorded</th>
                <th scope="col">Kind</th>
                <th scope="col">Method</th>
                <th scope="col">Reference</th>
                <th scope="col" className={s.num}>
                  Amount
                </th>
              </tr>
            </thead>
            <tbody>
              {x.payments.map((p) => (
                <tr key={p.id}>
                  <td>{new Date(p.recordedAt).toLocaleString()}</td>
                  <td>{PAY_KIND_LABEL[p.kind]}</td>
                  <td>{METHOD_LABEL[p.method]}</td>
                  <td>{p.reference}</td>
                  <td className={s.num}>{m(p.amountMinor)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {x.kind === "layaway" && x.schedule.length > 0 ? (
        <>
          <h2>Instalments</h2>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <caption className="sr-only">Instalment schedule for {x.orderRef}</caption>
              <thead>
                <tr>
                  <th scope="col">Instalment</th>
                  <th scope="col">Due</th>
                  <th scope="col" className={s.num}>
                    Amount
                  </th>
                </tr>
              </thead>
              <tbody>
                {x.schedule.map((i) => (
                  <tr key={i.seq}>
                    <th scope="row">{String(i.seq)}</th>
                    <td>{i.dueOn}</td>
                    <td className={s.num}>{m(i.amountMinor)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}

      {mayShow(held.data, "payments:read") ? (
        <PayLinks t={t} order={x} canRevoke={mayShow(held.data, "payments:write")} />
      ) : null}

      <MessageHistory t={t} doc="order" id={x.id} docRef={x.orderRef} />

      {dialog === "pay" ? <PaymentDialog order={x} onClose={close} /> : null}
      {dialog === "link" ? <PayLinkDialog order={x} onClose={close} /> : null}
      {dialog === "complete" ? (
        <ConfirmAction
          title={`Complete ${x.orderRef}?`}
          confirmLabel="Complete order"
          onClose={close}
          run={async (key) => {
            await postOrderAction(
              `${orderPath}/complete`,
              { outcome: completeOutcome(x.fulfilment) },
              key,
              "Could not complete the order.",
            );
            await qc.invalidateQueries({ queryKey: ordersKeys.all(t) });
          }}
        >
          <p>Stock goes out. An order that is not fully paid cannot complete.</p>
        </ConfirmAction>
      ) : null}
      {dialog === "cancel" ? (
        <ConfirmAction
          title={`Cancel ${x.orderRef}?`}
          confirmLabel="Cancel order"
          danger
          onClose={close}
          run={async (key) => {
            await postOrderAction(`${orderPath}/cancel`, {}, key, "Could not cancel the order.");
            await qc.invalidateQueries({ queryKey: ordersKeys.all(t) });
          }}
        >
          <p>
            Reserved stock is released. Money already paid is refunded, less any layaway
            cancellation fee.
          </p>
        </ConfirmAction>
      ) : null}
    </Stack>
  );
}
